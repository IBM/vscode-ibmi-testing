import { CancellationToken, ExtensionContext, LogLevel, RelativePattern, TestController, TestItem, TestRunProfile, TestRunProfileKind, TestRunRequest, tests, TestTag, TextDocument, TextDocumentChangeEvent, Uri, window, workspace, WorkspaceFolder } from "vscode";
import * as path from "path";
import { IBMiTestRunner } from "./runner";
import { IBMiFileCoverage } from "./fileCoverage";
import { getInstance } from "./extensions/ibmi";
import { ApiUtils } from "@ibm/ibmi-testing-api/apiUtils";
import { Configuration, Section } from "./configuration";
import { testOutputLogger } from "./extension";
import { TestData, TestFileData } from "./testData";
import { LocalConfigHandler, QsysConfigHandler } from "@ibm/ibmi-testing-api/config";
import { CompileMode, TestSuitePatterns } from "@ibm/ibmi-testing-api/types";
import { TestLogger } from "@ibm/ibmi-testing-api/testLogger";
import { TestRunResult } from "./types";
import { GLOBAL_CONFIG_DIRECTORY, TESTING_CONFIG_BASENAME } from "../api/config";

export class IBMiTestManager {
    public context: ExtensionContext;
    public testMap: WeakMap<TestItem, TestData>;
    public controller: TestController;
    public profiles: TestRunProfile[];
    private localTestPatterns: Map<string, TestSuitePatterns> = new Map();
    private qsysTestPatterns: Map<string, TestSuitePatterns> = new Map();

    constructor(context: ExtensionContext) {
        this.context = context;
        this.testMap = new WeakMap<TestItem, TestData>();
        this.controller = tests.createTestController('IBMi', 'IBM i Testing');
        this.controller.resolveHandler = async (item: TestItem | undefined) => {
            if (!item) {
                this.startWatchingWorkspace();
                return;
            }

            await this.loadFileOrMember(item.uri!, true);
        };
        this.controller.refreshHandler = async () => {
            await this.refreshTests();
        };

        this.profiles = [];

        // Profiles for running tests
        ['Run Tests', 'Run Tests (Force Compile)', 'Run Tests (Skip Compile)'].forEach((profile, index) => {
            const compileMode = index === 0 ? 'check' : index === 1 ? 'force' : 'skip';
            const runProfile = this.controller.createRunProfile(profile, TestRunProfileKind.Run, async (request: TestRunRequest, token: CancellationToken) => {
                try {
                    await this.createTestRun(request, token, compileMode);
                } catch (error) { }
            }, index === 0, undefined, false);
            this.profiles.push(runProfile);
        });

        // Profiles for running tests with line coverage
        ['Run Tests with Line Coverage', 'Run Tests with Line Coverage (Force Compile)', 'Run Tests with Line Coverage (Skip Compile)'].forEach((profile, index) => {
            const compileMode = index === 0 ? 'check' : index === 1 ? 'force' : 'skip';
            const lineCoverageProfile = this.controller.createRunProfile(profile, TestRunProfileKind.Coverage, async (request: TestRunRequest, token: CancellationToken) => {
                try {
                    await this.createTestRun(request, token, compileMode);
                } catch (error) { }
            }, index === 0, undefined, false);
            lineCoverageProfile.loadDetailedCoverage = IBMiFileCoverage.loadDetailedCoverage;
            this.profiles.push(lineCoverageProfile);
        });

        // Profiles for running tests with procedure coverage
        ['Run Tests with Procedure Coverage', 'Run Tests with Procedure Coverage (Force Compile)', 'Run Tests with Procedure Coverage (Skip Compile)'].forEach((profile, index) => {
            const compileMode = index === 0 ? 'check' : index === 1 ? 'force' : 'skip';
            const procedureCoverageProfile = this.controller.createRunProfile(profile, TestRunProfileKind.Coverage, async (request: TestRunRequest, token: CancellationToken) => {
                try {
                    await this.createTestRun(request, token, compileMode);
                } catch (error) { }
            }, false, undefined, false);
            procedureCoverageProfile.loadDetailedCoverage = IBMiFileCoverage.loadDetailedCoverage;
            this.profiles.push(procedureCoverageProfile);
        });

        context.subscriptions.push(
            this.controller,
            workspace.onDidOpenTextDocument(async (document: TextDocument) => {
                const uri = document.uri;
                await this.loadFileOrMember(uri, true);
            }),
            workspace.onDidChangeTextDocument(async (event: TextDocumentChangeEvent) => {
                const uri = event.document.uri;
                await this.loadFileOrMember(uri, true, true);
            })
        );

        this.loadInitialTests();
    }

    public async getWorkspacePatterns(workspaceFolder: WorkspaceFolder): Promise<TestSuitePatterns> {
        let patterns = this.localTestPatterns.get(workspaceFolder.uri.toString());
        if (!patterns) {
            const config = await LocalConfigHandler.getGlobalConfig(workspaceFolder.uri.fsPath);
            patterns = config?.testSuites ?? Configuration.getOrFallback<TestSuitePatterns>(Section.localTestSuites);
            this.localTestPatterns.set(workspaceFolder.uri.toString(), patterns);
        }
        return patterns;
    }

    public async getQsysPatterns(connection: any, library: string): Promise<TestSuitePatterns> {
        const upperLib = connection.upperCaseName(library);
        let patterns = this.qsysTestPatterns.get(upperLib);
        if (!patterns) {
            const config = await QsysConfigHandler.getGlobalConfig(connection, library);
            patterns = config?.testSuites ?? Configuration.getOrFallback<TestSuitePatterns>(Section.qsysTestSuites);
            this.qsysTestPatterns.set(upperLib, patterns);
        }
        return patterns;
    }

    async refreshTests(): Promise<void> {
        // Clear cached test patterns
        this.localTestPatterns.clear();
        this.qsysTestPatterns.clear();

        // Remove all existing test items
        this.controller.items.forEach((item) => {
            this.controller.items.delete(item.id);
        });
        this.testMap = new WeakMap<TestItem, TestData>();

        // Reload all test items
        await this.loadInitialTests();
    }

    async loadInitialTests(): Promise<void> {
        // Load local tests from workspace folders
        const workspaceFolders = workspace.workspaceFolders;
        if (workspaceFolders) {
            for (const workspaceFolder of workspaceFolders) {
                const patterns = await this.getWorkspacePatterns(workspaceFolder);
                await TestLogger.logSearch(testOutputLogger, 'local', workspaceFolder.name, patterns);
                const includes = patterns.include && patterns.include.length > 0 ? patterns.include : ApiUtils.DEFAULT_LOCAL_TEST_INCLUDES;
                for (const includePattern of includes) {
                    const caseInsensitivePattern = ApiUtils.toCaseInsensitiveGlob(includePattern);
                    const relativePattern = new RelativePattern(workspaceFolder, caseInsensitivePattern);
                    const fileUris = await workspace.findFiles(relativePattern);
                    for (const uri of fileUris) {
                        const relativePath = workspace.asRelativePath(uri, false);
                        if (ApiUtils.isLocalTestFile(relativePath, patterns)) {
                            await this.loadFileOrMember(uri, false);
                        }
                    }
                }
            }
        }

        // Fully load test cases for opened documents
        const visibleTextEditors = window.visibleTextEditors;
        for await (const document of workspace.textDocuments) {
            const isVisible = visibleTextEditors.some((editor) => editor.document.uri.toString() === document.uri.toString());
            if (isVisible) {
                const uri = document.uri;
                await this.loadFileOrMember(uri, true);
            }
        }

        const ibmi = getInstance();
        const connection = ibmi!.getConnection()!;

        // Get search parameters for tests in library list
        let libraries: string[] = [];
        if (workspaceFolders && workspaceFolders.length > 0) {
            for (const workspaceFolder of workspaceFolders) {
                const libraryList = await ibmi!.getLibraryList(connection, workspaceFolder);

                if (libraryList.currentLibrary) {
                    libraries.push(libraryList.currentLibrary);
                }

                libraries.push(...libraryList.libraryList);
            }
            libraries = Array.from(new Set(libraries));
        } else {
            const libraryList = await ibmi!.getLibraryList(connection);

            if (libraryList.currentLibrary) {
                libraries.push(libraryList.currentLibrary);
            }

            libraries.push(...libraryList.libraryList);
        }
        const excludedLibraries = Configuration.getExcludedLibraries(connection);
        libraries = Array.from(new Set(libraries))
            .filter(library => !excludedLibraries.includes(connection.upperCaseName(library)));

        // Load tests from library list
        for (const library of libraries) {
            const qsysPatterns = await this.getQsysPatterns(connection, library);
            await TestLogger.logSearch(testOutputLogger, 'qsys', `${library}.LIB:`, qsysPatterns);
            const testMembers = await ApiUtils.getMemberList(connection as any, [library], qsysPatterns);
            for (const testMember of testMembers) {
                const memberPath = testMember.asp ?
                    path.posix.join(testMember.asp, testMember.library, testMember.file, `${testMember.name}.${testMember.extension}`) :
                    path.posix.join(testMember.library, testMember.file, `${testMember.name}.${testMember.extension}`);
                const uri = Uri.from({ scheme: 'member', path: `/${memberPath}` });
                await this.loadFileOrMember(uri, false);
            }
        }
    }

    private async startWatchingWorkspace(): Promise<void> {
        const workspaceFolders = workspace.workspaceFolders;
        if (!workspaceFolders) {
            return;
        }

        for (const workspaceFolder of workspaceFolders) {
            const patterns = await this.getWorkspacePatterns(workspaceFolder);
            const includes = patterns.include && patterns.include.length > 0 ? patterns.include : ApiUtils.DEFAULT_LOCAL_TEST_INCLUDES;
            for (const includePattern of includes) {
                const caseInsensitivePattern = ApiUtils.toCaseInsensitiveGlob(includePattern);
                const relativePattern = new RelativePattern(workspaceFolder, caseInsensitivePattern);
                const watcher = workspace.createFileSystemWatcher(relativePattern);
                this.context.subscriptions.push(watcher);

                watcher.onDidCreate(async (uri: Uri) => {
                    const relativePath = workspace.asRelativePath(uri, false);
                    if (ApiUtils.isLocalTestFile(relativePath, patterns)) {
                        await this.loadFileOrMember(uri, false);
                    }
                });
                // TODO: Handle remote source member changes
                watcher.onDidChange(async (uri: Uri) => {
                    const relativePath = workspace.asRelativePath(uri, false);
                    if (ApiUtils.isLocalTestFile(relativePath, patterns)) {
                        await this.loadFileOrMember(uri, true, true);
                    }
                });
                watcher.onDidDelete(async (uri: Uri) => {
                    await this.deleteTestItem(uri);
                });
            }

            // Watch global testing configuration for changes
            const configWatcher = workspace.createFileSystemWatcher(new RelativePattern(workspaceFolder, path.join(GLOBAL_CONFIG_DIRECTORY, TESTING_CONFIG_BASENAME)));
            this.context.subscriptions.push(configWatcher);
            const onConfigChange = async () => {
                await this.refreshTests();
            };
            configWatcher.onDidCreate(onConfigChange);
            configWatcher.onDidChange(onConfigChange);
            configWatcher.onDidDelete(onConfigChange);
        }
    }

    public async getOrCreateFile(uri: Uri): Promise<{ item: TestItem; data: TestData; } | undefined> {
        // Check if test item already exists
        const allTestItems = this.getFlattenedTestItems();
        const existingItem = allTestItems.find((item) => item.uri!.toString() === uri.toString());
        if (existingItem) {
            const existingData = this.testMap.get(existingItem);
            if (existingData) {
                return {
                    item: existingItem,
                    data: existingData
                };
            }
        } else {
            if (uri.scheme === 'file') {
                // Get workspace folder for the file
                const workspaceFolder = workspace.getWorkspaceFolder(uri);
                if (!workspaceFolder) {
                    return;
                }

                // Create workspace test item if it does not exist
                let workspaceItem = this.controller.items.get(workspaceFolder.uri.toString());
                if (!workspaceItem) {
                    workspaceItem = this.createTestItem(workspaceFolder.uri.toString(), workspaceFolder.uri, path.parse(workspaceFolder.uri.path).base);
                    this.controller.items.add(workspaceItem);
                    await testOutputLogger.log(LogLevel.Info, `Created workspace test item for ${workspaceFolder.uri.toString()}`);

                    const workspaceData = new TestData(workspaceItem, 'directory');
                    this.testMap.set(workspaceItem, workspaceData);
                }

                // Create directory test items if they do not exist
                let parentItem = workspaceItem;
                const relativePathToTest = path.relative(workspaceFolder.uri.fsPath, path.parse(uri.fsPath).dir);
                const directoryNames = relativePathToTest.split(path.sep).filter((directoryName) => directoryName !== '');
                for (const directoryName of directoryNames) {
                    const directoryUri = Uri.joinPath(workspaceFolder.uri, directoryName);
                    let directoryItem = parentItem.children.get(directoryUri.toString());
                    if (!directoryItem) {
                        directoryItem = this.createTestItem(directoryUri.toString(), directoryUri, directoryName);
                        parentItem.children.add(directoryItem);
                        await testOutputLogger.log(LogLevel.Info, `Created directory test item for ${directoryUri.toString()}`);

                        const directoryData = new TestData(directoryItem, 'directory');
                        this.testMap.set(directoryItem, directoryData);
                    }

                    parentItem = directoryItem;
                }

                // Create file test item
                const fileItem = this.createTestItem(uri.toString(), uri, path.parse(uri.path).base);
                parentItem.children.add(fileItem);
                await testOutputLogger.log(LogLevel.Info, `Created file test item for ${uri.toString()}`);

                const fileData = new TestFileData(fileItem, workspaceItem);
                this.testMap.set(fileItem, fileData);

                return {
                    item: fileItem,
                    data: fileData
                };
            } else if (uri.scheme === 'streamfile') {
                // Create a directory test item for each directory in the path if it does not exist
                const directoryPath = path.posix.parse(uri.path).dir;
                const directoryNames = directoryPath.split(path.posix.sep).filter((directoryName) => directoryName !== '');
                if (directoryNames.length === 0) {
                    // Tests directly in the root directory are not supported since there is no directory to add them to
                    return;
                }

                let parentItem: TestItem | undefined;
                let currentPath: string = path.posix.sep;
                for (const directoryName of directoryNames) {
                    currentPath = path.posix.join(currentPath, directoryName);
                    const directoryUri = Uri.from({ scheme: 'streamfile', path: currentPath });
                    let directoryItem = parentItem ? parentItem.children.get(directoryUri.toString()) : this.controller.items.get(directoryUri.toString());
                    if (!directoryItem) {
                        directoryItem = this.createTestItem(directoryUri.toString(), directoryUri, directoryName);
                        if (parentItem) {
                            parentItem.children.add(directoryItem);
                        } else {
                            this.controller.items.add(directoryItem);
                        }
                        await testOutputLogger.log(LogLevel.Info, `Created IFS directory test item for ${directoryUri.toString()}`);

                        const directoryData = new TestData(directoryItem, 'directory');
                        this.testMap.set(directoryItem, directoryData);
                    }

                    parentItem = directoryItem;
                }

                // Create streamfile test item
                const directoryItem = parentItem!;
                const streamfileItem = this.createTestItem(uri.toString(), uri, path.posix.parse(uri.path).base);
                directoryItem.children.add(streamfileItem);
                await testOutputLogger.log(LogLevel.Info, `Created stream file test item for ${uri.toString()}`);

                const streamfileData = new TestFileData(streamfileItem, directoryItem);
                this.testMap.set(streamfileItem, streamfileData);

                return {
                    item: streamfileItem,
                    data: streamfileData
                };
            } else if (uri.scheme === 'member') {
                const ibmi = getInstance();
                const connection = ibmi!.getConnection()!;

                const parsedPath = connection.parserMemberPath(uri.path);

                // Create ASP test item if it does not exist
                let aspItem: TestItem | undefined;
                if (parsedPath.asp) {
                    const aspUri = Uri.from({ scheme: 'object', path: path.format({ name: parsedPath.asp }) });
                    aspItem = this.controller.items.get(aspUri.toString());
                    if (!aspItem) {
                        aspItem = this.createTestItem(aspUri.toString(), aspUri, path.parse(aspUri.path).base);
                        this.controller.items.add(aspItem);
                        await testOutputLogger.log(LogLevel.Info, `Created ASP test item for ${aspUri.toString()}`);

                        const aspData = new TestData(aspItem, 'object');
                        this.testMap.set(aspItem, aspData);
                    }
                }

                // Create library test item if it does not exist
                const libraryUri = Uri.from({ scheme: 'object', path: path.posix.join(parsedPath.asp || '/', parsedPath.library) });
                let libraryItem = aspItem ? aspItem.children.get(libraryUri.toString()) : this.controller.items.get(libraryUri.toString());
                if (!libraryItem) {
                    libraryItem = this.createTestItem(libraryUri.toString(), libraryUri, path.parse(libraryUri.path).base);
                    if (aspItem) {
                        aspItem.children.add(libraryItem);
                    } else {
                        this.controller.items.add(libraryItem);
                    }
                    await testOutputLogger.log(LogLevel.Info, `Created library test item for ${libraryUri.toString()}`);

                    const libraryData = new TestData(libraryItem, 'object');
                    this.testMap.set(libraryItem, libraryData);
                }

                // Create object test item if it does not exist
                const objectUri = Uri.from({ scheme: 'object', path: path.posix.join(parsedPath.asp || '/', parsedPath.library, parsedPath.file) });
                let objectItem = libraryItem.children.get(objectUri.toString());
                if (!objectItem) {
                    objectItem = this.createTestItem(objectUri.toString(), objectUri, path.parse(objectUri.path).base);
                    libraryItem.children.add(objectItem);
                    await testOutputLogger.log(LogLevel.Info, `Created object test item for ${objectUri.toString()}`);

                    const objectData = new TestData(objectItem, 'object');
                    this.testMap.set(objectItem, objectData);
                }

                // Create member test item
                const memberItem = this.createTestItem(uri.toString(), uri, path.posix.parse(uri.path).base);
                objectItem.children.add(memberItem);
                await testOutputLogger.log(LogLevel.Info, `Created member test item for ${uri.toString()}`);

                const memberData = new TestFileData(memberItem, aspItem || libraryItem);
                this.testMap.set(memberItem, memberData);

                return {
                    item: memberItem,
                    data: memberData
                };
            }
        }
    }

    public createTestItem(id: string, uri: Uri, label: string, canResolveChildren: boolean = true): TestItem {
        const testItem = this.controller.createTestItem(id, label, uri);
        testItem.canResolveChildren = canResolveChildren;

        const tagId = uri.scheme === 'file' ? 'local' : 
            uri.scheme === 'streamfile' ? 'ifs' : 'qsys';
        testItem.tags = [new TestTag(tagId)];

        return testItem;
    }

    private async deleteTestItem(uri: Uri) {
        const allTestItems = this.getFlattenedTestItems();
        const deletedItem = allTestItems.find((item) => item.uri?.toString() === uri.toString());

        if (!deletedItem) {
            // File not found in test collection
            return;
        }

        // Delete item associated with the file
        let parentItem = deletedItem.parent;
        parentItem?.children.delete(deletedItem.id);
        this.testMap.delete(deletedItem);
        await testOutputLogger.log(LogLevel.Info, `Deleted file test item for ${uri.toString()}`);

        // Recursively delete empty parents
        while (parentItem && parentItem.children.size === 0) {

            const grandParentItem = parentItem.parent;
            if (!grandParentItem) {
                // Delete workspace item when no grandparent
                this.controller.items.delete(parentItem.id);
                this.testMap.delete(parentItem);

                const rootType = parentItem.uri?.scheme === 'file' ? 'workspace' : parentItem.uri?.scheme === 'streamfile' ? 'IFS directory' : 'object';
                await testOutputLogger.log(LogLevel.Info, `Deleted ${rootType} test item for ${parentItem.uri?.toString()}`);
                break;
            }

            grandParentItem.children.delete(parentItem.id);
            this.testMap.delete(parentItem);
            parentItem = grandParentItem;
            const intermediateType = (parentItem.uri?.scheme === 'file' || parentItem.uri?.scheme === 'streamfile') ? 'directory' : 'object';
            await testOutputLogger.log(LogLevel.Info, `Deleted ${intermediateType} test item for ${parentItem.uri?.toString()}`);
        }
    }

    public getFlattenedTestItems(): TestItem[] {
        const result: TestItem[] = [];

        function gatherChildren(item: TestItem) {
            result.push(item);
            for (const [, child] of item.children) {
                gatherChildren(child);
            }
        }

        for (const [, item] of this.controller.items) {
            gatherChildren(item);
        }

        return result;
    }


    private async loadFileOrMember(uri: Uri, loadTestCases: boolean, isChanged: boolean = false): Promise<void> {
        const ibmi = getInstance();
        const connection = ibmi!.getConnection()!;

        if (uri.scheme === 'file') {
            const workspaceFolder = workspace.getWorkspaceFolder(uri);
            if (!workspaceFolder) {
                return;
            }
            const patterns = this.localTestPatterns.get(workspaceFolder.uri.toString()) ?? Configuration.getOrFallback<TestSuitePatterns>(Section.localTestSuites);
            const relativePath = workspace.asRelativePath(uri, false);
            if (!ApiUtils.isLocalTestFile(relativePath, patterns)) {
                return;
            }
        } else if (uri.scheme === 'streamfile') {
            const patterns = Configuration.getOrFallback<TestSuitePatterns>(Section.ifsTestSuites);
            if (!ApiUtils.isIfsTestFile(uri.path, patterns)) {
                return;
            }
        } else if (uri.scheme === 'member') {
            const parsedPath = connection.parserMemberPath(uri.path);
            const excludedLibraries = Configuration.getExcludedLibraries(connection);
            if (excludedLibraries.includes(connection.upperCaseName(parsedPath.library))) {
                return;
            }
            const patterns = this.qsysTestPatterns.get(connection.upperCaseName(parsedPath.library)) ?? Configuration.getOrFallback<TestSuitePatterns>(Section.qsysTestSuites);
            if (!ApiUtils.isQsysTestMember(connection as any, parsedPath.file, parsedPath.name, parsedPath.extension, patterns)) {
                return;
            }
        } else {
            return;
        }

        const result = await this.getOrCreateFile(uri);
        if (result && result.data instanceof TestFileData) {
            if (isChanged) {
                result.data.isLoaded = false;
                result.data.isCompiled = false;
            }

            if (loadTestCases) {
                await result.data.load();
            }
        }
    }

    public async createTestRun(request: TestRunRequest, token: CancellationToken | undefined, compileMode: CompileMode): Promise<TestRunResult> {
        const runner = new IBMiTestRunner(this, request, token, compileMode);
        return await runner.runHandler();
    }
}