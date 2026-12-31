
import { MergedCoverageData, BasicUri, CODECOV, CommandOverrides, CompilationStatus, DeploymentStatus, Env, LogLevel, MappedCoverageData, RUCALLTST, RUCRTCBL, RUCRTRPG, TestBucket, TestCase, TestCaseResult, TestMetrics, TestRequest, TestSuite, WrapperCmd, TestOutcome, AssertionResult } from "./types";
import { TestLogger } from "./testLogger";
import { ILELibrarySettings } from "vscode-ibmi/src/api/types";
import IBMi from "vscode-ibmi/src/api/IBMi";
import { ApiUtils } from "./apiUtils";
import { IBMiTestStorage } from "./storage";
import { CodeCoverageParser } from "./codeCoverageParser";
import { XMLParser } from "./xmlParser";
import * as xmljs from "xml-js";
import * as path from "path";
import Cache from "vscode-rpgle/language/models/cache";

export interface TestCallbacks {
    getDocs: (uri: string, content: string) => Promise<Cache | undefined>;
    deploy: (workspaceFolderPath: string) => Promise<DeploymentStatus>;
    getDeployDirectory(workspaceFolderPath: string): string;
    getLibraryList(workspaceFolderPath?: string): Promise<ILELibrarySettings>
    isDiagnosticsCleared: () => boolean;
    clearDiagnostics: () => Promise<void>;
    loadDiagnostics: (qualifiedObject: string, workspaceFolderPath?: string) => Promise<void>;
    getEnvConfig: (workspaceFolderPath: string) => Promise<Env>;
    getProductLibrary: () => string;
    getBaseExecutionParams: (tstpgm: string, xmlStmf: string, tstPrc?: string) => RUCALLTST;
    setIsCompiled: (uri: BasicUri, isCompiled: boolean) => Promise<void>;
    started: (uri: BasicUri) => Promise<void>;
    skipped: (uri: BasicUri) => Promise<void>;
    passed: (uri: BasicUri, duration?: number) => Promise<void>;
    failed: (uri: BasicUri, assertionResults: AssertionResult[], duration?: number) => Promise<void>;
    errored: (uri: BasicUri, assertionResults: AssertionResult[], duration?: number) => Promise<void>;
    addCoverageDatasets(mergedCoverageDatasets: MergedCoverageData[]): void;
    shouldLogCoverage: () => boolean;
    getCoverageThresholds: () => string[];
    isCancellationRequested: () => boolean;
    end: () => Promise<void>;
}

export class Runner {
    private connection: IBMi;
    private testRequest: TestRequest;
    private testCallbacks: TestCallbacks;
    private testLogger: TestLogger;
    private testMetrics: TestMetrics;
    private mappedCoverageDatasets: MappedCoverageData[] | undefined;

    constructor(connection: IBMi, testRequest: TestRequest, testCallbacks: TestCallbacks, testLogger: TestLogger) {
        this.connection = connection;
        this.testRequest = testRequest;
        this.testCallbacks = testCallbacks;
        this.testLogger = testLogger;
        this.testMetrics = {
            duration: 0,
            assertions: 0,
            deployments: { success: 0, errored: 0, skipped: 0, cancelled: 0 },
            compilations: { success: 0, errored: 0, skipped: 0, cancelled: 0 },
            testFiles: { passed: 0, failed: 0, errored: 0, skipped: 0, cancelled: 0 },
            testCases: { passed: 0, failed: 0, errored: 0, skipped: 0, cancelled: 0 }
        };
    }

    getTestMetrics(): TestMetrics {
        return this.testMetrics;
    }

    async run(): Promise<void> {
        // Setup RPGUNIT and CODECOV storage directories
        IBMiTestStorage.setupTestStorage(this.connection);

        let isDiagnosticsCleared = this.testCallbacks.isDiagnosticsCleared();

        for (const testBucket of this.testRequest.testBuckets) {
            if (testBucket.uri.scheme === 'file') {
                // Log workspace
                const workspaceFolderName = testBucket.name;
                const workspaceFolderPath = testBucket.uri.fsPath;
                await this.testLogger.logWorkspace(workspaceFolderName, testBucket.testSuites.length);

                // Check for cancellation request before deployment
                if (this.testCallbacks.isCancellationRequested()) {
                    await this.testLogger.logDeployment(workspaceFolderName, 'cancelled');
                    this.testMetrics.deployments.cancelled++;

                    // Skip all test suites since user requested cancellation
                    for (const testSuite of testBucket.testSuites) {
                        await this.testLogger.logTestSuite(testSuite.name, testSuite.systemName, testSuite.testCases.length);
                        await this.testLogger.logCompilation(testSuite.name, 'cancelled', []);
                        this.testMetrics.compilations.cancelled++;
                        this.testMetrics.testFiles.cancelled++;

                        for (const testCase of testSuite.testCases) {
                            await this.testLogger.logTestCaseCancelled(testCase.name);
                            await this.testCallbacks.skipped(testCase.uri);
                            this.testMetrics.testCases.cancelled++;
                        }
                    }
                    break;
                }

                // Deploy workspace
                const deploymentStatus = this.testRequest.compileMode === 'skip' ? 'skipped' :
                    await this.testCallbacks.deploy(workspaceFolderPath);
                await this.testLogger.logDeployment(workspaceFolderName, deploymentStatus);

                // Check deployment status
                if (deploymentStatus === 'success') {
                    this.testMetrics.deployments.success++;
                } else if (deploymentStatus === 'errored') {
                    this.testMetrics.deployments.errored++;

                    // Skip all test suites since deployment failed
                    for (const testSuite of testBucket.testSuites) {
                        await this.testLogger.logTestSuite(testSuite.name, testSuite.systemName, testSuite.testCases.length);
                        await this.testLogger.logCompilation(testSuite.name, 'skipped', []);
                        this.testMetrics.compilations.skipped++;
                        this.testMetrics.testFiles.skipped++;

                        for (const testCase of testSuite.testCases) {
                            await this.testLogger.logTestCaseSkipped(testCase.name);
                            await this.testCallbacks.skipped(testCase.uri);
                            this.testMetrics.testCases.skipped++;
                        }
                    }
                    continue;
                } else {
                    this.testMetrics.deployments.skipped++;
                }
            } else if (testBucket.uri.scheme === 'streamfile') {
                // Log IFS directory
                const ifsDirectoryName = testBucket.name;
                await this.testLogger.logIfsDirectory(ifsDirectoryName, testBucket.testSuites.length);
            } else if (testBucket.uri.scheme === 'object') {
                // Log library
                const libraryName = testBucket.name;
                await this.testLogger.logLibrary(libraryName, testBucket.testSuites.length);
            }

            for (const testSuite of testBucket.testSuites) {
                // Log test suite
                await this.testLogger.logTestSuite(testSuite.name, testSuite.systemName, testSuite.testCases.length);

                // Check for cancellation request before compile
                if (this.testCallbacks.isCancellationRequested()) {
                    await this.testLogger.logCompilation(testSuite.name, 'cancelled', []);
                    this.testMetrics.compilations.cancelled++;
                    this.testMetrics.testFiles.cancelled++;

                    // Skip all test cases since user requested cancellation
                    for (const testCase of testSuite.testCases) {
                        await this.testLogger.logTestCaseCancelled(testCase.name);
                        await this.testCallbacks.skipped(testCase.uri);
                        this.testMetrics.testCases.cancelled++;
                    }
                    continue;
                }

                // Compile test suite if needed
                let isCompiled = this.testRequest.compileMode === 'skip' ? true :
                    this.testRequest.compileMode === 'force' ? false :
                        testSuite.isCompiled;
                if (isCompiled) {
                    await this.testLogger.logCompilation(testSuite.name, 'skipped', []);
                    this.testMetrics.compilations.skipped++;
                } else {
                    if (!isDiagnosticsCleared) {
                        this.testCallbacks.clearDiagnostics();
                        isDiagnosticsCleared = true;
                    }

                    const compilationStatus = await this.compileTest(testBucket, testSuite);
                    isCompiled = compilationStatus === 'success';
                }

                // Check compilation status
                if (!isCompiled) {
                    // Error out all test cases since compile failed
                    for (const testCase of testSuite.testCases) {
                        await this.testLogger.logTestCaseErrored(testCase.name, 0);
                        await this.testCallbacks.errored(testCase.uri, []);
                        this.testMetrics.testCases.errored++;
                    }

                    // Error out the test suite
                    this.testMetrics.testFiles.errored++;
                    continue;
                }

                // Check for cancellation request before run
                if (this.testCallbacks.isCancellationRequested()) {
                    this.testMetrics.testFiles.cancelled++;

                    // Skip all test cases since user requested cancellation
                    for (const testCase of testSuite.testCases) {
                        await this.testLogger.logTestCaseCancelled(testCase.name);
                        await this.testCallbacks.skipped(testCase.uri);
                        this.testMetrics.testCases.cancelled++;
                    }
                    continue;
                }

                // Run test
                await this.testCallbacks.started(testSuite.uri);
                await this.runTest(testBucket, testSuite);
            }
        }

        if (this.mappedCoverageDatasets) {
            const mergedCoverageDatasets = this.mergeCoverageDatasets(this.mappedCoverageDatasets);
            this.testCallbacks.addCoverageDatasets(mergedCoverageDatasets);

            const shouldLogCoverage = this.testCallbacks.shouldLogCoverage();
            if (shouldLogCoverage) {
                const coverageThresholds = this.testCallbacks.getCoverageThresholds();
                await this.testLogger.logCoverage(mergedCoverageDatasets, coverageThresholds);
            }
        }
        await this.testLogger.logMetrics(this.testMetrics);
        await this.testCallbacks.end();
    }

    async compileTest(testBucket: TestBucket, testSuite: TestSuite): Promise<CompilationStatus> {
        const content = this.connection.getContent();
        const config = this.connection.getConfig();

        let testBucketPath: string;
        let testSuitePath: string;

        let deployDirectory: string | undefined;

        let replacementVariables: { [key: string]: string | undefined } = {};
        let compileParams: RUCRTRPG | RUCRTCBL;

        if (testSuite.uri.scheme === 'file') {
            testBucketPath = testBucket.uri.fsPath;
            testSuitePath = testSuite.uri.fsPath;

            // Use current library as the test library
            const libraryList = await this.testCallbacks.getLibraryList(testBucketPath);
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            // Get relative local path to test
            const relativePathToTest = path.relative(testBucketPath, testSuitePath).replace(/\\/g, '/');

            // Construct remote path to test
            deployDirectory = this.testCallbacks.getDeployDirectory(testBucketPath);
            const srcStmf = path.posix.join(deployDirectory, relativePathToTest);

            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&NAME': testSuite.name,
                '&SHORTNAME': testSuite.systemName,
                '&FULLPATH': srcStmf,
            };
            compileParams = {
                tstPgm: '&CURLIB/&SHORTNAME',
                srcStmf: '&FULLPATH'
            };
        } else if (testSuite.uri.scheme === 'streamfile') {
            testBucketPath = testBucket.uri.path;
            testSuitePath = testSuite.uri.path;

            // Use current library as the test library
            const libraryList = await this.testCallbacks.getLibraryList();
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            deployDirectory = testBucketPath;
            const srcStmf = testSuitePath;

            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&NAME': testSuite.name,
                '&SHORTNAME': testSuite.systemName,
                '&FULLPATH': srcStmf,
            };
            compileParams = {
                tstPgm: '&CURLIB/&SHORTNAME',
                srcStmf: '&FULLPATH'
            };
        } else if (testSuite.uri.scheme === 'member') {
            testBucketPath = testBucket.uri.path;
            testSuitePath = testSuite.uri.path;

            const libraryList = await this.testCallbacks.getLibraryList();
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            const parsedPath = this.connection.parserMemberPath(testSuitePath);

            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&OPENLIB': parsedPath.library,
                '&OPENSPF': parsedPath.file,
                '&OPENMBR': testSuite.systemName,
            };
            compileParams = {
                tstPgm: '&OPENLIB/&OPENMBR',
                srcFile: '&OPENLIB/&OPENSPF',
                srcMbr: '&OPENMBR',
            };
        } else {
            return 'errored';
        }

        let proxyCmd: string | undefined;
        let wrapperCmd: WrapperCmd | undefined;

        const isRPGLE = ApiUtils.isRPGLE(testSuitePath);
        if (isRPGLE) {
            const rucrtrpg = testSuite.testingConfig?.rpgunit?.rucrtrpg;
            proxyCmd = testSuite.testingConfig?.rpgunit?.rucrtrpg?.proxyCmd;
            wrapperCmd = testSuite.testingConfig?.rpgunit?.rucrtrpg?.wrapperCmd;
            if (rucrtrpg) {
                delete (rucrtrpg as CommandOverrides).proxyCmd;
                delete (rucrtrpg as CommandOverrides).wrapperCmd;
            }

            compileParams = {
                ...compileParams,
                ...rucrtrpg
            };

            if (!(compileParams as RUCRTRPG).rpgPpOpt) {
                (compileParams as RUCRTRPG).rpgPpOpt = "*LVL2";
            }
        } else {
            const rucrtcbl = testSuite.testingConfig?.rpgunit?.rucrtcbl;
            proxyCmd = testSuite.testingConfig?.rpgunit?.rucrtcbl?.proxyCmd;
            wrapperCmd = testSuite.testingConfig?.rpgunit?.rucrtcbl?.wrapperCmd;
            if (rucrtcbl) {
                delete (rucrtcbl as CommandOverrides).proxyCmd;
                delete (rucrtcbl as CommandOverrides).wrapperCmd;
            }

            compileParams = {
                ...compileParams,
                ...rucrtcbl
            };
        }

        // Perform variable replacement
        const keys = ['tstPgm', 'srcFile', 'srcMbr', 'srcStmf'] as const;
        for (const key of keys) {
            if (compileParams[key]) {
                for (const [variable, value] of Object.entries(replacementVariables)) {
                    if (value) {
                        compileParams[key] = compileParams[key].replaceAll(variable, value);
                    }
                }

                if (key !== 'srcStmf') {
                    compileParams[key] = this.connection.upperCaseName(compileParams[key]);
                }
            }
        }

        // Set TGTCCSID to *JOB by default
        if (!compileParams.tgtCcsid) {
            compileParams.tgtCcsid = "*JOB";
        }

        // SET COPTION to *EVEVENTF by default to be able to later get diagnostic messages
        if (!compileParams.cOption || compileParams.cOption.length === 0) {
            compileParams.cOption = ["*EVENTF"];
        }

        // Set DBGVIEW to *SOURCE by default for code coverage to get proper line numbers
        if (!compileParams.dbgView) {
            compileParams.dbgView = "*SOURCE";
        }

        if (compileParams.incDir) {
            // Resolve relative include directories with the deploy directory for local files
            if (deployDirectory) {
                const resolvedIncDir: string[] = [];
                for (const incDir of compileParams.incDir) {
                    if (!path.isAbsolute(incDir)) {
                        resolvedIncDir.push(path.posix.join(deployDirectory, incDir));
                    } else {
                        resolvedIncDir.push(incDir);
                    }
                }

                compileParams.incDir = resolvedIncDir;
            }
        } else {
            compileParams.incDir = [];
        }

        // Add the deploy directory to the include directories
        if (deployDirectory) {
            compileParams.incDir.push(deployDirectory);
        }

        // Wrap all include directories in quotes
        compileParams.incDir = compileParams.incDir.map((dir) => `'${dir}'`);

        // Wrap additional compiler and linker parameters in quotes
        if (compileParams.cmpparm) {
            compileParams.cmpparm = `'${compileParams.cmpparm}'`
        }
        if (compileParams.lnkparm) {
            compileParams.lnkparm = `'${compileParams.lnkparm}'`
        }

        // Flatten compile parameters and convert to strings
        const flattenedCompileParams = ApiUtils.flattenCommandParams(compileParams);
        const incDirs = flattenedCompileParams.incDir;
        delete flattenedCompileParams.incDir;

        // Build compile command
        const productLibrary = this.testCallbacks.getProductLibrary();
        const languageSpecificCommand = isRPGLE ? 'RUCRTRPG' : 'RUCRTCBL';
        const compileCommandName = proxyCmd || `${productLibrary}/${languageSpecificCommand}`;
        let compileCommand = content.toCl(compileCommandName, flattenedCompileParams as any);

        if (incDirs) {
            compileCommand += ` INCDIR(${incDirs})`;
        }

        // Wrap compile command if a wrapper command is specified
        if (wrapperCmd && wrapperCmd.cmd) {
            const cmd = `${wrapperCmd.cmd}(${compileCommand})`;
            const params = wrapperCmd.params || {};
            compileCommand = content.toCl(cmd, params);
        }
        await this.testLogger.testOutputLogger.log(LogLevel.Info, `Compiling ${testSuite.name}: ${compileCommand}`);

        let compileResult: any;
        try {
            const env = testBucket.uri.scheme === 'file' ? await this.testCallbacks.getEnvConfig(testBucketPath) : {};
            compileResult = await this.connection.runCommand({ command: compileCommand, environment: `ile`, env: env, getSpooledFiles: true });
        } catch (error: any) {
            await this.testLogger.logCompilation(testSuite.name, 'errored', [error.message ? error.message : error]);
            this.testMetrics.compilations.errored++;
            return 'errored';
        }

        try {
            // Retrieve diagnostics messages
            if (compileParams.cOption.includes('*EVENTF')) {
                const ext = path.parse(testSuitePath).ext;
                await this.testCallbacks.loadDiagnostics(`${compileParams.tstPgm}${ext}`, testBucketPath);
            }
        } catch (error: any) {
            await this.testLogger.testOutputLogger.log(LogLevel.Error, `Failed to retrieve diagnostics messages: ${error}`);
        }

        if (compileResult.stderr.length > 0) {
            await this.testLogger.testOutputLogger.log(LogLevel.Error, `${testSuite.name} compile error(s):\n${compileResult.stderr}`);
        }

        const isCompiled = compileResult.code === 0;
        await this.testCallbacks.setIsCompiled(testSuite.uri, isCompiled);
        if (isCompiled) {
            await this.testLogger.logCompilation(testSuite.name, 'success', []);
            this.testMetrics.compilations.success++;
            return 'success';
        } else {
            await this.testLogger.logCompilation(testSuite.name, 'errored', compileResult.stderr.split('\n'));
            this.testMetrics.compilations.errored++;
            return 'errored';
        }
    }

    async runTest(testBucket: TestBucket, testSuite: TestSuite): Promise<void> {
        const content = this.connection.getContent();
        const config = this.connection.getConfig();

        let testBucketPath: string;
        let testSuitePath: string;

        let tstPgm: { name: string, library?: string };
        let replacementVariables: { [key: string]: string | undefined } = {};

        if (testSuite.uri.scheme === 'file') {
            testBucketPath = testBucket.uri.fsPath;
            testSuitePath = testSuite.uri.fsPath;

            // Use current library as the test library
            const libraryList = await this.testCallbacks.getLibraryList(testBucketPath);
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            tstPgm = { name: testSuite.systemName, library: currentLibrary };
            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&NAME': testSuite.name,
                '&SHORTNAME': testSuite.systemName
            };
        } else if (testSuite.uri.scheme === 'streamfile') {
            testBucketPath = testBucket.uri.path;
            testSuitePath = testSuite.uri.path;

            // Use current library as the test library
            const libraryList = await this.testCallbacks.getLibraryList();
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            tstPgm = { name: testSuite.systemName, library: currentLibrary };
            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&NAME': testSuite.name,
                '&SHORTNAME': testSuite.systemName
            };
        } else if (testSuite.uri.scheme === 'member') {
            testBucketPath = testBucket.uri.path;
            testSuitePath = testSuite.uri.path;

            const libraryList = await this.testCallbacks.getLibraryList();
            const currentLibrary = libraryList?.currentLibrary || config.currentLibrary;

            const parsedPath = this.connection.parserMemberPath(testSuitePath);
            const tstLibrary = parsedPath.library;

            tstPgm = { name: testSuite.systemName, library: tstLibrary };
            replacementVariables = {
                '&CURLIB': currentLibrary,
                '&OPENLIB': tstLibrary,
                '&OPENMBR': testSuite.systemName,
            };
        } else {
            return;
        }

        const qualifiedTstPgm = this.connection.upperCaseName(tstPgm.library ? `${tstPgm.library}/${tstPgm.name}` : tstPgm.name);

        const testCases: (TestCase | undefined)[] = [];
        if (testSuite.isEntireSuite) {
            for (const testCase of testSuite.testCases) {
                await this.testCallbacks.started(testCase.uri);
            }

            testCases.push(undefined);
        } else {
            testCases.push(...testSuite.testCases);
        }

        // Precedence used to roll test case outcomes up into a test file status
        const OUTCOME_SEVERITY: Record<TestOutcome, number> = {
            success: 0,
            failure: 1,
            error: 2
        };

        // Track the overall status of the test file across all executions
        let testFileStatus: TestOutcome = 'success';
        const updateTestFileStatus = (outcome: TestOutcome) => {
            if (OUTCOME_SEVERITY[outcome] > OUTCOME_SEVERITY[testFileStatus]) {
                testFileStatus = outcome;
            }
        };

        // Error out the given test case or all test cases if the entire suite was executed
        const errorOutTestCases = async (testCase: TestCase | undefined, messages: string[]) => {
            if (testCase) {
                const assertionResults: AssertionResult[] = messages.map(message => ({
                    outcome: 'error',
                    message: message
                }));
                await this.testLogger.logTestCaseErrored(testCase.name, 0);
                await this.testCallbacks.errored(testCase.uri, assertionResults);
                await this.testLogger.logAssertionResult(assertionResults);
                this.testMetrics.testCases.errored++;
            } else {
                await this.testLogger.logTestSuiteError(messages);
                for (const suiteTestCase of testSuite.testCases) {
                    await this.testLogger.logTestCaseErrored(suiteTestCase.name, 0);
                    await this.testCallbacks.errored(suiteTestCase.uri, []);
                    this.testMetrics.testCases.errored++;
                }
            }

            updateTestFileStatus('error');
        };

        for (const testCase of testCases) {
            if (testCase) {
                await this.testCallbacks.started(testCase.uri);
            }

            const testStorage = IBMiTestStorage.getTestStorage(this.connection, `${tstPgm.name}${testCase?.name ? `_${testCase?.name}` : ``}`);
            await this.testLogger.testOutputLogger.log(LogLevel.Info, `Test storage for ${testSuite.name}: ${JSON.stringify(testStorage)}`);
            const xmlStmf = testStorage.RPGUNIT;

            // Merge base execution params (ie. from VS Code settings) and execution params from config file
            const baseExecutionParams = this.testCallbacks.getBaseExecutionParams(qualifiedTstPgm, xmlStmf, testCase?.name);
            const rucalltst = testSuite.testingConfig?.rpgunit?.rucalltst;
            const rucalltstProxyCmd = testSuite.testingConfig?.rpgunit?.rucalltst?.proxyCmd;
            const rucalltstWrapperCmd = testSuite.testingConfig?.rpgunit?.rucalltst?.wrapperCmd;
            if (rucalltst) {
                delete (rucalltst as CommandOverrides).proxyCmd;
                delete (rucalltst as CommandOverrides).wrapperCmd;
            }
            const testParams: RUCALLTST = {
                ...baseExecutionParams,
                ...rucalltst
            };

            // Perform variable replacement
            const keys = ['tstPgm'] as const;
            for (const key of keys) {
                if (testParams[key]) {
                    for (const [variable, value] of Object.entries(replacementVariables)) {
                        if (value) {
                            testParams[key] = testParams[key].replaceAll(variable, value);
                        }
                    }

                    testParams[key] = this.connection.upperCaseName(testParams[key]);
                }
            }

            // Build call tests command
            const productLibrary = this.testCallbacks.getProductLibrary();
            const testCommandName = rucalltstProxyCmd || `${productLibrary}/RUCALLTST`;
            let testCommand = content.toCl(testCommandName, testParams as any);

            // Wrap call tests command if a wrapper command is specified
            if (rucalltstWrapperCmd && rucalltstWrapperCmd.cmd) {
                const cmd = `${rucalltstWrapperCmd.cmd}(${testCommand})`;
                const params = rucalltstWrapperCmd.params || {};
                testCommand = content.toCl(cmd, params);
            }

            // Build CODECOV command if code coverage is enabled
            let coverageParams: CODECOV | undefined;
            if (testSuite.ccLvl) {
                const codecovProxyCmd = testSuite.testingConfig?.codecov?.proxyCmd;
                const codecovWrapperCmd = testSuite.testingConfig?.codecov?.wrapperCmd;
                coverageParams = {
                    cmd: testCommand,
                    module: [],
                    ccLvl: testSuite.ccLvl,
                    outStmf: testStorage.CODECOV,
                };

                // Add the service program under test and modules from the testing config
                coverageParams.module.push(`${qualifiedTstPgm} *SRVPGM *ALL`);
                if (testSuite.testingConfig?.codecov?.module) {
                    coverageParams.module.push(...testSuite.testingConfig.codecov.module);
                }
                coverageParams.module = coverageParams.module.map((m: string) => `(${m})`);

                const flattenedCoverageParams = ApiUtils.flattenCommandParams(coverageParams);
                const codecovCommandName = codecovProxyCmd || `QDEVTOOLS/CODECOV`;
                let codecovCommand = `${codecovCommandName} CMD(${flattenedCoverageParams.cmd}) MODULE(${flattenedCoverageParams.module}) CCLVL(${flattenedCoverageParams.ccLvl}) OUTSTMF('${flattenedCoverageParams.outStmf}')`;

                // Append extra params from the codecov config (anything beyond the fields already in the hand-rolled command)
                const knownCodecovKeys = new Set<string>([...Object.keys(flattenedCoverageParams), `proxyCmd`, `wrapperCmd`]);
                const extraCodecovParams = Object.fromEntries(
                    Object.entries(testSuite.testingConfig?.codecov || {}).filter(([key]) => !knownCodecovKeys.has(key))
                );
                const flattenedExtraCodecovParams = ApiUtils.flattenCommandParams(extraCodecovParams);
                codecovCommand = content.toCl(codecovCommand, flattenedExtraCodecovParams);

                // Wrap code coverage command if a wrapper command is specified
                if (codecovWrapperCmd && codecovWrapperCmd.cmd) {
                    const cmd = `${codecovWrapperCmd.cmd}(${codecovCommand})`;
                    const params = codecovWrapperCmd.params || {};
                    testCommand = content.toCl(cmd, params);
                } else {
                    testCommand = codecovCommand;
                }
            }
            await this.testLogger.testOutputLogger.log(LogLevel.Info, `Running ${testSuite.name}: ${testCommand}`);

            let testResult: any;
            try {
                const env = testBucket.uri.scheme === 'file' ? await this.testCallbacks.getEnvConfig(testBucketPath) : {};
                testResult = await this.connection.runCommand({ command: testCommand, environment: `ile`, env: env, getSpooledFiles: true });
            } catch (error: any) {
                // Error out since execution failed
                await errorOutTestCases(testCase, [error.message ? error.message : error]);
                continue;
            }

            let resolvedXmlStmf: string | undefined;
            const hasStdOut = testResult.stdout.length > 0;
            const hasStdErr = testResult.stderr.length > 0;
            if (hasStdOut) {
                await this.testLogger.testOutputLogger.log(LogLevel.Info, `${testSuite.name} execution output:\n${testResult.stdout}`);

                const match = testResult.stdout.match(/XML file\s*:\s*([\s\S]*?)XML type\s*:/);
                if (match && match.length >= 2) {
                    resolvedXmlStmf = match[1]
                        .split(/\r?\n/)
                        .map((line: string) => line.trim().slice(1, -1))
                        .filter((line: string) => line.length > 0)
                        .join('');
                } else {
                    await this.testLogger.testOutputLogger.log(LogLevel.Warning, `Failed to extract resolved XML file from standard output`);
                }
            } else {
                await this.testLogger.testOutputLogger.log(LogLevel.Warning, `${testSuite.name} execution output:\nNone`);
            }

            if (hasStdErr) {
                await this.testLogger.testOutputLogger.log(LogLevel.Error, `${testSuite.name} execution error(s):\n${testResult.stderr}`);

                if (!hasStdOut) {
                    const match = testResult.stderr.match(/Created XML file\s*\([^)]*\)\s*:\s*(.+)$/m);
                    if (match && match.length >= 2) {
                        resolvedXmlStmf = match[1];
                    } else {
                        await this.testLogger.testOutputLogger.log(LogLevel.Warning, `Failed to extract resolved XML file from standard error`);
                    }
                }
            } else {
                await this.testLogger.testOutputLogger.log(LogLevel.Warning, `${testSuite.name} execution error(s):\nNone`);
            }

            if (testSuite.ccLvl) {
                if (!this.mappedCoverageDatasets) {
                    this.mappedCoverageDatasets = [];
                }

                const codeCoverageParser = new CodeCoverageParser(this.connection, this.testCallbacks, this.testLogger, testSuite.ccLvl);
                const codeCoverage = await codeCoverageParser.getCoverage(coverageParams!.outStmf);
                if (codeCoverage) {
                    for (const coverageData of codeCoverage) {
                        let uri: BasicUri;
                        if (testSuite.uri.scheme === 'file') {
                            // Map code coverage results from deploy directory to local workspace
                            const deployDirectory = this.testCallbacks.getDeployDirectory(testBucketPath);

                            if (`/${coverageData.path}`.startsWith(deployDirectory)) {
                                // Get relative remote path to test
                                const relativePathToTest = path.posix.relative(deployDirectory, `/${coverageData.path}`);

                                // Construct local path to test
                                const localPath = path.join(testBucketPath, relativePathToTest);
                                uri = { scheme: 'file', fsPath: localPath, path: localPath, fragment: '' };
                            } else {
                                uri = { scheme: 'file', fsPath: coverageData.localPath, path: coverageData.localPath, fragment: '' };
                            }
                        } else if (testSuite.uri.scheme === 'streamfile') {
                            // Map code coverage results to IFS source files
                            const ifsPath = `/${coverageData.path}`;
                            uri = { scheme: 'streamfile', fsPath: ifsPath, path: ifsPath, fragment: '' };
                        } else {
                            // Map code coverage results to source members
                            let memberPath: string = '';
                            const parts = coverageData.path.split('/');

                            if (parts.length === 3 && parts[1].toLocaleUpperCase().endsWith('.FILE')) {
                                // This is a temporary hack due to https://github.com/IBM/vscode-ibmi-testing/issues/70
                                const library = parts[1].split('.')[0];
                                const sourceFile = parts[0];
                                const member = parts[2];
                                memberPath = `/${library}/${sourceFile}/${member}`;
                            } else {
                                for (let index = 0; index < parts.length; index++) {
                                    if (index !== parts.length - 1) {
                                        const partName = parts[index].split('.');
                                        if (partName.length > 0) {
                                            memberPath += `/${partName[0]}`;
                                        }
                                    } else {
                                        memberPath += `/${parts[index]}`;
                                    }
                                }
                            }

                            uri = { scheme: 'member', fsPath: memberPath, path: memberPath, fragment: '' };
                        }

                        this.mappedCoverageDatasets.push({
                            uri: uri,
                            ccLvl: testSuite.ccLvl,
                            coverageData: coverageData
                        });
                    }
                }
            }

            const handleNoXmlStmf = async () => {
                // Check standard error for any error messages
                const messages: string[] = [];
                if (hasStdErr) {
                    const lines = testResult.stderr.split('\n');
                    for (const line of lines) {
                        const trimmedLine = line.trim();
                        if (
                            trimmedLine.length === 0 ||
                            trimmedLine.startsWith(`CPC2198`) || // Current library changed
                            trimmedLine.startsWith(`CPC2101`) // Library list changed
                        ) {
                            continue;
                        }
                        messages.push(trimmedLine);
                    }
                }

                if (messages.length === 0) {
                    messages.push(`Failed to resolve XML file (${testParams.xmlStmf})`);
                }

                // Error out since XML file was not resolved
                await errorOutTestCases(testCase, messages);
            };

            // Parse XML test case results
            let testCaseResults: TestCaseResult[] = [];
            try {
                if (resolvedXmlStmf) {
                    const xmlStmfContent = (await content.downloadStreamfileRaw(resolvedXmlStmf)).toString();
                    const xmlAsJs = xmljs.xml2js(xmlStmfContent, { compact: false, alwaysChildren: true });
                    testCaseResults = XMLParser.parseTestResults(xmlAsJs, testSuite.uri.scheme === 'file' || testSuite.uri.scheme === 'streamfile');
                } else {
                    // Resolved XML file path was not found
                    await handleNoXmlStmf();
                    continue;
                }
            } catch (error: any) {
                const noFile = error?.code === 2 && error?.message === `No such file`;
                if (noFile) {
                    // Resolved XML file path was found, but does not exist
                    await handleNoXmlStmf();
                } else {
                    // Error out since parsing the XML file failed
                    await errorOutTestCases(testCase, [error.message ? error.message : error]);
                }
                continue;
            }

            // Process test case results
            for (const testCaseResult of testCaseResults) {
                // const parentItem = isTestCase ? item.parent! : item;

                const mappedTestCase = testSuite.testCases.find(testCase => testCase.name.toLocaleUpperCase() === testCaseResult.name);
                if (mappedTestCase) {
                    // Test case result is mapped to a test item
                    if (testCaseResult.outcome === 'success') {
                        await this.testLogger.logTestCasePassed(mappedTestCase.name, testCaseResult.results?.length || 0, testCaseResult.time);
                        await this.testCallbacks.passed(mappedTestCase.uri, testCaseResult.time);
                        this.testMetrics.testCases.passed++;
                    } else if (testCaseResult.outcome === 'failure') {
                        updateTestFileStatus(testCaseResult.outcome);
                        await this.testLogger.logTestCaseFailed(mappedTestCase.name, testCaseResult.results?.length || 0, testCaseResult.time);
                        await this.testCallbacks.failed(mappedTestCase.uri, testCaseResult.results || [], testCaseResult.time);
                        this.testMetrics.testCases.failed++;
                    } else if (testCaseResult.outcome === 'error') {
                        updateTestFileStatus(testCaseResult.outcome);
                        await this.testLogger.logTestCaseErrored(mappedTestCase.name, testCaseResult.results?.length || 0, testCaseResult.time);
                        await this.testCallbacks.errored(mappedTestCase.uri, testCaseResult.results || [], testCaseResult.time);
                        this.testMetrics.testCases.errored++;
                    }

                    this.testMetrics.duration += testCaseResult.time || 0;
                    this.testMetrics.assertions += testCaseResult.assertions || 0;
                } else {
                    // Test case result is not mapped to a test item (ie. setUpSuite, setUp, tearDown, tearDownSuite)
                    if (testCaseResult.outcome === 'success') {
                        // This should never happened
                        await this.testLogger.testOutputLogger.log(LogLevel.Error, `Test case ${testCaseResult.name} passed${testCaseResult.time !== undefined ? ` in ${testCaseResult.time}s` : ``} but was not mapped to a test item`);
                    } else if (testCaseResult.outcome === 'failure') {
                        updateTestFileStatus(testCaseResult.outcome);
                        await this.testLogger.logTestCaseFailed(testCaseResult.name, testCaseResult.results?.length || 0, testCaseResult.time);
                        await this.testCallbacks.failed(testSuite.uri, testCaseResult.results || [], testCaseResult.time);
                    } else if (testCaseResult.outcome === 'error') {
                        updateTestFileStatus(testCaseResult.outcome);
                        await this.testLogger.logTestCaseErrored(testCaseResult.name, testCaseResult.results?.length || 0, testCaseResult.time);
                        await this.testCallbacks.errored(testSuite.uri, testCaseResult.results || [], testCaseResult.time);
                    }

                    this.testMetrics.duration += testCaseResult.time || 0;
                    this.testMetrics.assertions += testCaseResult.assertions || 0;
                }

                if (testCaseResult.results) {
                    await this.testLogger.logAssertionResult(testCaseResult.results);
                }
            }
        }

        if (testFileStatus === 'success') {
            this.testMetrics.testFiles.passed++;
        } else if (testFileStatus === 'failure') {
            this.testMetrics.testFiles.failed++;
        } else if (testFileStatus === 'error') {
            this.testMetrics.testFiles.errored++;
        }
    }

    mergeCoverageDatasets(mappedCoverageDatasets: MappedCoverageData[]): MergedCoverageData[] {
        const mergedCoverageDatasets: MergedCoverageData[] = [];

        for (const mappedCoverageData of mappedCoverageDatasets) {
            const existingIndex = mergedCoverageDatasets.findIndex(mergedData =>
                mergedData.uri.fsPath === mappedCoverageData.uri.fsPath &&
                mergedData.ccLvl === mappedCoverageData.ccLvl
            );

            if (existingIndex === -1) {
                // Add new coverage data
                mergedCoverageDatasets.push({
                    uri: mappedCoverageData.uri,
                    ccLvl: mappedCoverageData.ccLvl,
                    activeLines: mappedCoverageData.coverageData.coverage.activeLines
                });
            } else {
                // Merge coverage data
                const existingData = mergedCoverageDatasets[existingIndex];
                const existingLines = existingData.activeLines;
                const newLines = mappedCoverageData.coverageData.coverage.activeLines;

                for (const [lineStr, info] of Object.entries(newLines)) {
                    const line = Number(lineStr);
                    if (line in existingLines) {
                        existingLines[line].executed = existingLines[line].executed || info.executed;
                    } else {
                        existingLines[line] = info;
                    }
                }
            }
        }

        return mergedCoverageDatasets;
    }
}