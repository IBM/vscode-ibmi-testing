import { TestRunRequest, TestItem, TestRun, workspace, TestRunProfileKind, Uri, commands, TestMessage, Position, Location, CancellationToken, TestMessageStackFrame } from "vscode";
import { IBMiTestManager } from "./manager";
import { getDeployTools, getInstance } from "./extensions/ibmi";
import { Configuration, LibraryListValidation, Section } from "./configuration";
import { IBMiFileCoverage } from "./fileCoverage";
import { RPGUnit } from "./components/rpgUnit/rpgUnit";
import { RPGUnitInfo } from "./components/rpgUnit/info";
import { CodeCovInfo } from "./components/codeCov/info";
import { Runner, TestCallbacks } from "@ibm/ibmi-testing-api/runner";
import { MergedCoverageData, BasicUri, ConfigHandler, DeploymentStatus, Env, LogLevel, RUCALLTST, TestBucket, TestRequest, CCLVL, CompileMode, AssertionResult } from "@ibm/ibmi-testing-api/types";
import { TestLogger } from "@ibm/ibmi-testing-api/testLogger";
import { TestResultLogger } from "./loggers/testResultLogger";
import { ILELibrarySettings } from "@halcyontech/vscode-ibmi-types/typings";
import { testOutputLogger } from "./extension";
import { TestCaseData, TestFileData } from "./testData";
import { ApiUtils } from "@ibm/ibmi-testing-api/apiUtils";
import * as path from "path";
import { IfsConfigHandler, LocalConfigHandler, QsysConfigHandler } from "@ibm/ibmi-testing-api/config";
import Parser from "vscode-rpgle/language/ile/parser";
import { TestRunResult } from "./types";

export class IBMiTestRunner {
    private manager: IBMiTestManager;
    private request: TestRunRequest;
    private token: CancellationToken | undefined;
    private compileMode: CompileMode;

    constructor(manager: IBMiTestManager, request: TestRunRequest, token: CancellationToken | undefined, compileMode: CompileMode) {
        this.manager = manager;
        this.request = request;
        this.token = token;
        this.compileMode = compileMode;
    }

    private async buildTestBucket(testRun: TestRun): Promise<TestBucket[]> {
        const testBuckets: TestBucket[] = [];

        // Gather initial set of requested test items to run
        let requestedItems: any = [];
        if (this.request.include) {
            requestedItems = this.request.include;
        } else {
            this.manager.controller.items.forEach((item) => {
                requestedItems.push(item);
            });
        }

        for (const requestItem of requestedItems) {
            await this.processRequestItems(testRun, testBuckets, requestItem);
        }

        // Convert test bucket to logabble format to reduce duplicate information
        const loggableTestBuckets = testBuckets.map(bucket => ({
            name: bucket.name,
            path: bucket.uri.fsPath,
            testSuites: bucket.testSuites.map(suite => ({
                name: suite.name,
                systemName: suite.systemName,
                path: suite.uri.fsPath,
                ccLvl: suite.ccLvl,
                testingConfig: suite.testingConfig,
                testCases: suite.testCases.map(testCase => ({
                    name: testCase.name
                }))
            }))
        }));
        await testOutputLogger.log(LogLevel.Info, `Test buckets: ${JSON.stringify(loggableTestBuckets, null, 2)}`);

        return testBuckets;
    }

    private async processRequestItems(testRun: TestRun, testBuckets: TestBucket[], item: TestItem): Promise<void> {
        // Check for cancellation request before processing requested test items
        if (this.token?.isCancellationRequested) {
            return;
        }

        if (this.request.exclude?.includes(item)) {
            return;
        }

        const data = this.manager.testMap.get(item)!;
        if (data.type === 'directory' || data.type === 'object') {
            // Request is a test directory or test object so process children
            const childRequestItems: any = [];
            item.children.forEach((item) => {
                childRequestItems.push(item);
            });
            for (const childRequestItem of childRequestItems) {
                await this.processRequestItems(testRun, testBuckets, childRequestItem);
            }
        } if (data.type === 'file' && data instanceof TestFileData) {
            // Request is a test file so ensure test cases are loaded
            await data.load();

            await this.addToTestBucket(testRun, testBuckets, data);
        } else if (data.type === 'case' && data instanceof TestCaseData) {
            if (!this.request.exclude?.includes(data.item)) {
                await this.addToTestBucket(testRun, testBuckets, data);
            }
        }
    }

    private async addToTestBucket(testRun: TestRun, testBuckets: TestBucket[], data: TestFileData | TestCaseData): Promise<void> {
        let testBucketItem: TestItem;
        let testFileItem: TestItem;
        let testFileData: TestFileData;
        let testCaseItem: TestItem | undefined;

        if (data instanceof TestFileData) {
            testBucketItem = data.rootItem;
            testFileItem = data.item;
            testFileData = data;
        } else {
            testBucketItem = data.rootItem;
            testFileItem = data.fileItem;
            testFileData = this.manager.testMap.get(data.fileItem)! as TestFileData;
            testCaseItem = data.item;
        }

        // Add test bucket
        let existingTestBucketIndex = testBuckets.findIndex((testBucket) => testBucket.uri.fsPath === testBucketItem.uri!.fsPath);
        if (existingTestBucketIndex < 0) {
            testBuckets.push({
                name: testBucketItem.label,
                uri: {
                    scheme: testBucketItem.uri!.scheme as any,
                    path: testBucketItem.uri!.path,
                    fsPath: testBucketItem.uri!.fsPath,
                    fragment: ''
                },
                testSuites: []
            });
            existingTestBucketIndex = testBuckets.length - 1;
        }
        testRun.enqueued(testBucketItem);

        // Add test suite
        let existingTestSuiteIndex = testBuckets[existingTestBucketIndex].testSuites.findIndex((testSuite) => testSuite.uri.fsPath === testFileItem.uri!.fsPath);
        if (existingTestSuiteIndex < 0) {
            let ccLvl: CCLVL | undefined;
            if (this.request.profile?.kind === TestRunProfileKind.Coverage) {
                ccLvl = this.request.profile.label.includes('Line Coverage') ? '*LINE' : '*PROC';
            } else {
                ccLvl = undefined;
            }

            const ibmi = getInstance();
            const connection = ibmi!.getConnection()!;

            // Get testing config
            let configHandler: ConfigHandler;
            if (testFileItem.uri!.scheme === 'file') {
                configHandler = new LocalConfigHandler(testOutputLogger, testBucketItem.uri!.fsPath, testFileItem.uri!.fsPath);
            } else if (testFileItem.uri!.scheme === 'member') {
                configHandler = new QsysConfigHandler(connection as any, testOutputLogger, testFileItem.uri!.path);
            } else {
                configHandler = new IfsConfigHandler(connection as any, testOutputLogger, testBucketItem.uri!.path, testFileItem.uri!.fsPath);
            }
            const testingConfig = await configHandler.getConfig();

            testBuckets[existingTestBucketIndex].testSuites.push({
                name: testFileItem.label,
                systemName: ApiUtils.getSystemNameFromPath(path.parse(testFileItem.uri!.fsPath).name),
                uri: {
                    scheme: testFileItem.uri!.scheme as any,
                    path: testFileItem.uri!.path,
                    fsPath: testFileItem.uri!.fsPath,
                    fragment: ''
                },
                testCases: [],
                isCompiled: testFileData.isCompiled,
                isEntireSuite: true,
                ccLvl: ccLvl,
                testingConfig: testingConfig
            });
            existingTestSuiteIndex = testBuckets[existingTestBucketIndex].testSuites.length - 1;
        }
        testRun.enqueued(testFileItem);

        // Add test cases
        if (testCaseItem) {
            if (!this.request.exclude?.includes(testCaseItem)) {
                testBuckets[existingTestBucketIndex].testSuites[existingTestSuiteIndex].testCases.push({
                    name: testCaseItem.label,
                    uri: {
                        scheme: testCaseItem.uri!.scheme as any,
                        path: testCaseItem.uri!.path,
                        fsPath: testCaseItem.uri!.fsPath,
                        fragment: testCaseItem.label
                    }
                });
                testBuckets[existingTestBucketIndex].testSuites[existingTestSuiteIndex].isEntireSuite = false;
                testRun.enqueued(testCaseItem);
            }
        } else {
            testFileItem.children.forEach((childItem) => {
                if (!this.request.exclude?.includes(childItem)) {
                    testBuckets[existingTestBucketIndex].testSuites[existingTestSuiteIndex].testCases.push({
                        name: childItem.label,
                        uri: {
                            scheme: childItem.uri!.scheme as any,
                            path: childItem.uri!.path,
                            fsPath: childItem.uri!.fsPath,
                            fragment: childItem.label
                        }
                    });
                    testRun.enqueued(childItem);
                } else {
                    testBuckets[existingTestBucketIndex].testSuites[existingTestSuiteIndex].isEntireSuite = false;
                }
            });
        }
    }

    async runHandler(): Promise<TestRunResult> {
        const ibmi = getInstance();
        const connection = ibmi!.getConnection()!;
        const config = connection.getConfig();

        // Create test run
        const testRun = this.manager.controller.createTestRun(this.request);

        // Create test logger
        const testResultLogger = new TestResultLogger(testRun);
        const testLogger = new TestLogger(testOutputLogger, testResultLogger);
        testOutputLogger.setStoredLogs({ shouldStore: true, logs: [] });

        // Check for cancellation request before checking if RPGUnit is installed
        if (this.token?.isCancellationRequested) {
            testRun.end();
            throw new Error(`Test run was cancelled before ${RPGUnitInfo.FRAMEWORK_NAME} installation check.`);
        }

        // Check if RPGUnit is installed
        const installation = await RPGUnit.checkIsInstalled();
        if (!installation.status) {
            if (installation.error) {
                // End test run
                await testLogger.logComponentError(installation.error);
                testRun.end();
                throw new Error(`${RPGUnitInfo.FRAMEWORK_NAME} is not installed. Error: ${installation.error}`);
            }
        }

        // Check if the user has approved using the configured product library
        const approval = await RPGUnit.checkIsApproved(connection);
        if (!approval.approved) {
            if (approval.error) {
                await testLogger.logComponentError(approval.error);
                testRun.end();
                throw new Error(`${RPGUnitInfo.FRAMEWORK_NAME} library not approved to be used. Error: ${approval.error}`);
            }
        }

        // Build test bucket and request
        const testBuckets = await this.buildTestBucket(testRun);
        const testRequest: TestRequest = {
            compileMode: this.compileMode,
            testBuckets: testBuckets
        };

        // Check for cancellation request before validating library list
        if (this.token?.isCancellationRequested) {
            testRun.end();
            throw new Error(`Test run was cancelled before library list validation.`);
        }

        // Validate library list has RPGUNIT and QDEVTOOLS
        await this.validateLibraryList(testBuckets);

        // Setup test callbacks
        const deployTools = getDeployTools();
        const allTestItems = this.manager.getFlattenedTestItems();
        const testCallbacks: TestCallbacks = {
            getDocs: async (uri: string, content: string): Promise<any | undefined> => {
                const rpgleParser = new Parser();
                return await rpgleParser.getDocs(uri, content);
            },
            deploy: async (workspaceFolderPath: string): Promise<DeploymentStatus> => {
                const workspaceFolder = workspace.getWorkspaceFolder(Uri.file(workspaceFolderPath))!;
                const defaultDeploymentMethod = config.defaultDeploymentMethod;
                const deployResult = await deployTools!.launchDeploy(workspaceFolder.index, defaultDeploymentMethod || undefined);
                const deploymentStatus = deployResult ? 'success' : 'errored';
                return deploymentStatus;
            },
            getDeployDirectory: (workspaceFolderPath: string): string => {
                const workspaceFolder = workspace.getWorkspaceFolder(Uri.file(workspaceFolderPath))!;
                const deployDirectory = deployTools!.getRemoteDeployDirectory(workspaceFolder)!;
                return deployDirectory;
            },
            getLibraryList: async (workspaceFolderPath?: string): Promise<ILELibrarySettings> => {
                const workspaceFolder = workspaceFolderPath ? workspace.getWorkspaceFolder(Uri.file(workspaceFolderPath)) : undefined;
                const libraryList = await ibmi!.getLibraryList(connection, workspaceFolder);
                const librarySetup: ILELibrarySettings = {
                    currentLibrary: libraryList.currentLibrary || `*CURLIB`,
                    libraryList: libraryList.libraryList || [],
                };

                return librarySetup;
            },
            isDiagnosticsCleared: (): boolean => {
                const clearErrorsBeforeBuild = workspace.getConfiguration('code-for-ibmi').get<boolean>('clearErrorsBeforeBuild');
                let isDiagnosticsCleared: boolean = clearErrorsBeforeBuild ? false : true;
                return isDiagnosticsCleared;
            },
            clearDiagnostics: async (): Promise<void> => {
                await commands.executeCommand('code-for-ibmi.clearDiagnostics');
            },
            loadDiagnostics: async (qualifiedObject: string, workspaceFolderPath?: string): Promise<void> => {
                const workspaceFolder = workspaceFolderPath ? workspace.getWorkspaceFolder(Uri.file(workspaceFolderPath)) : undefined;
                await commands.executeCommand('code-for-ibmi.openErrors', {
                    qualifiedObject: qualifiedObject,
                    workspace: workspaceFolder,
                    keepDiagnostics: true
                });
            },
            getEnvConfig: async (workspaceFolderPath: string): Promise<Env> => {
                return await ApiUtils.getEnvConfig(workspaceFolderPath) || {};
            },
            getProductLibrary: (): string => {
                const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
                return productLibrary;
            },
            getBaseExecutionParams: (tstpgm: string, xmlStmf: string, tstPrc?: string): RUCALLTST => {
                const testParams: RUCALLTST = {
                    tstPgm: tstpgm,
                    tstPrc: tstPrc,
                    order: Configuration.get<string>(Section.runOrder),
                    detail: Configuration.get<string>(Section.reportDetail),
                    output: Configuration.get<string>(Section.createReport),
                    libl: Configuration.get<string>(Section.libraryList),
                    jobD: Configuration.get<string>(Section.jobDescription),
                    rclRsc: Configuration.get<string>(Section.reclaimResources),
                    xmlStmf: xmlStmf,
                    xmlType: "*VSCODE1",
                    onFailure: Configuration.get<string>(Section.onFailure)
                };

                return testParams;
            },
            setIsCompiled: async (uri: BasicUri, isCompiled: boolean): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    const testData = this.manager.testMap.get(testItem);
                    if (testData && testData instanceof TestFileData) {
                        testData.isCompiled = isCompiled;
                    }
                }
            },
            started: async (uri: BasicUri): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    testRun.started(testItem);
                }
            },
            skipped: async (uri: BasicUri): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    testRun.skipped(testItem);
                }
            },
            passed: async (uri: BasicUri, duration?: number): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    testRun.passed(testItem, duration);
                }
            },
            failed: async (uri: BasicUri, assertionResults: AssertionResult[], duration?: number): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    // Add messages inline in the editor
                    const testMessages: TestMessage[] = [];
                    for (const assertionResult of assertionResults) {
                        if (assertionResult.message) {
                            const message = assertionResult.errorType ? `${assertionResult.errorType}: ${assertionResult.message}` : assertionResult.message;
                            const testMessage = new TestMessage(message);
                            const range = assertionResult.line !== undefined &&
                                Number.isInteger(assertionResult.line) &&
                                assertionResult.line >= 0 ?
                                new Position(assertionResult.line - 1, 0) : testItem.range;
                            testMessage.location = range ? new Location(testItem.uri!, range) : undefined;

                            if (assertionResult.expected) {
                                testMessage.expectedOutput = assertionResult.expected.value;
                            }

                            if (assertionResult.actual) {
                                testMessage.actualOutput = assertionResult.actual.value;
                            }

                            if (assertionResult.callstack && assertionResult.callstack.length > 0) {
                                const stackTrace: TestMessageStackFrame[] = [];
                                for (const callstackItem of assertionResult.callstack) {
                                    stackTrace.push({
                                        label: `${callstackItem.procedure} (${callstackItem.programLibrary}/${callstackItem.program}->${callstackItem.module}:${callstackItem.line})`
                                    });
                                }
                                testMessage.stackTrace = stackTrace;
                            }

                            if (assertionResult.messageReceiver && assertionResult.messageSender) {
                                const stackTrace: TestMessageStackFrame[] = [
                                    {
                                        label: `${assertionResult.messageReceiver.procedure} (${assertionResult.messageReceiver.programLibrary}/${assertionResult.messageReceiver.program}->${assertionResult.messageReceiver.module}:${assertionResult.messageReceiver.line})`
                                    },
                                    {
                                        label: `${assertionResult.messageSender.procedure} (${assertionResult.messageSender.programLibrary}/${assertionResult.messageSender.program}->${assertionResult.messageSender.module}:${assertionResult.messageSender.line})`
                                    }
                                ];

                                testMessage.stackTrace = stackTrace;
                            }

                            testMessages.push(testMessage);
                        }
                    }

                    testRun.failed(testItem, testMessages, duration);
                }
            },
            errored: async (uri: BasicUri, assertionResults: AssertionResult[], duration?: number): Promise<void> => {
                const testItem = allTestItems.find((item) =>
                    item.uri!.scheme === uri.scheme &&
                    item.uri!.fsPath === uri.fsPath &&
                    (!uri.fragment || item.label === uri.fragment));

                if (testItem) {
                    // Add messages inline in the editor
                    const testMessages: TestMessage[] = [];
                    for (const assertionResult of assertionResults) {
                        if (assertionResult.message) {
                            const message = assertionResult.errorType ? `${assertionResult.errorType}: ${assertionResult.message}` : assertionResult.message;
                            const testMessage = new TestMessage(message);
                            const range = assertionResult.line !== undefined &&
                                Number.isInteger(assertionResult.line) &&
                                assertionResult.line >= 0 ? new Position(assertionResult.line - 1, 0) : testItem.range;
                            testMessage.location = range ? new Location(testItem.uri!, range) : undefined;

                            if (assertionResult.expected) {
                                testMessage.expectedOutput = assertionResult.expected.value;
                            }

                            if (assertionResult.actual) {
                                testMessage.actualOutput = assertionResult.actual.value;
                            }

                            if (assertionResult.callstack && assertionResult.callstack.length > 0) {
                                const stackTrace: TestMessageStackFrame[] = [];
                                for (const callstackItem of assertionResult.callstack) {
                                    stackTrace.push({
                                        label: `${callstackItem.procedure} (${callstackItem.programLibrary}/${callstackItem.program}->${callstackItem.module}:${callstackItem.line})`
                                    });
                                }
                                testMessage.stackTrace = stackTrace;
                            }

                            if (assertionResult.messageReceiver && assertionResult.messageSender) {
                                const stackTrace: TestMessageStackFrame[] = [
                                    {
                                        label: `${assertionResult.messageReceiver.procedure} (${assertionResult.messageReceiver.programLibrary}/${assertionResult.messageReceiver.program}->${assertionResult.messageReceiver.module}:${assertionResult.messageReceiver.line})`
                                    },
                                    {
                                        label: `${assertionResult.messageSender.procedure} (${assertionResult.messageSender.programLibrary}/${assertionResult.messageSender.program}->${assertionResult.messageSender.module}:${assertionResult.messageSender.line})`
                                    }
                                ];

                                testMessage.stackTrace = stackTrace;
                            }

                            testMessages.push(testMessage);
                        }
                    }

                    testRun.errored(testItem, testMessages, duration);
                }
            },
            addCoverageDatasets: (mergedCoverageDatasets: MergedCoverageData[]): void => {
                for (const mergedCoverageData of mergedCoverageDatasets) {
                    const fileCoverage = new IBMiFileCoverage(mergedCoverageData);
                    testRun.addCoverage(fileCoverage);
                }
            },
            shouldLogCoverage: (): boolean => {
                // Not used
                return true;
            },
            getCoverageThresholds: (): string[] => {
                // Not used
                return [];
            },
            isCancellationRequested: (): boolean => {
                return this.token?.isCancellationRequested ? true : false;
            },
            end: async (): Promise<void> => {
                testRun.end();
            }
        };

        // Run test buckets
        const runner: Runner = new Runner(connection as any, testRequest, testCallbacks, testLogger);
        await runner.run();

        // Get stored logs
        const testResultLogs: string[] = testResultLogger.getStoredLogs().logs;
        const testOutputLogs: string[] = testOutputLogger.getStoredLogs().logs;
        testOutputLogger.setStoredLogs({ shouldStore: false, logs: [] });
        return {
            testResultLogs: testResultLogs,
            testOutputLogs: testOutputLogs
        };
    }

    private async validateLibraryList(testBuckets: TestBucket[]): Promise<void> {
        const libraryListValidation = Configuration.get<LibraryListValidation>(Section.libraryListValidation);
        if (libraryListValidation) {
            const ibmi = getInstance();
            const connection = ibmi!.getConnection()!;

            const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
            const qdevtoolsLibrary = CodeCovInfo.LIBRARY_NAME;

            const testBucketsMissingProductLibrary = [];
            const testBucketsMissingQDevToolsLibrary = [];

            for (const testBucket of testBuckets) {
                const workspaceFolders = workspace.workspaceFolders;
                const workspaceFolder = workspaceFolders && workspaceFolders.length > 0 ?
                    workspaceFolders.find(workspaceFolder => workspaceFolder.uri.scheme === testBucket.uri.scheme && workspaceFolder.uri.fsPath === testBucket.uri.fsPath)
                    : undefined;
                const libraryList = await ibmi!.getLibraryList(connection, workspaceFolder);

                // Check if RPGUnit is on the library list
                if (libraryListValidation.RPGUNIT) {
                    if (!libraryList.libraryList.includes(productLibrary)) {
                        testBucketsMissingProductLibrary.push(testBucket);
                    }
                }

                // Check if QDEVTOOLS is on the library list
                const isCodeCoverageEnabled = this.request.profile?.kind === TestRunProfileKind.Coverage;
                if (isCodeCoverageEnabled && libraryListValidation.QDEVTOOLS) {
                    if (!libraryList.libraryList.includes(qdevtoolsLibrary)) {
                        testBucketsMissingQDevToolsLibrary.push(testBucket);
                    }
                }
            }

            // Warn user which test buckets are missing the RPGUnit library
            if (testBucketsMissingProductLibrary.length > 0) {
                testOutputLogger.appendWithNotification(
                    LogLevel.Warning,
                    `${productLibrary}.LIB not found on the library list. This may impact resolving of include files for the following: ${testBucketsMissingProductLibrary.map(bucket => bucket.name).join(', ')}`,
                    undefined,
                    [
                        {
                            label: 'Ignore',
                            func: async () => {
                                await Configuration.set(Section.libraryListValidation, { ...libraryListValidation, RPGUNIT: false });
                            }
                        }
                    ]
                );
            }

            // Warn user which test buckets are missing the QDEVTOOLS library
            if (testBucketsMissingQDevToolsLibrary.length > 0) {
                testOutputLogger.appendWithNotification(
                    LogLevel.Warning,
                    `${qdevtoolsLibrary}.LIB not found on the library list. This may impact code coverage for the following: ${testBucketsMissingQDevToolsLibrary.map(bucket => bucket.name).join(', ')}`,
                    undefined,
                    [
                        {
                            label: 'Ignore',
                            func: async () => {
                                await Configuration.set(Section.libraryListValidation, { ...libraryListValidation, QDEVTOOLS: false });
                            }
                        }
                    ]
                );
            }
        }
    }
}