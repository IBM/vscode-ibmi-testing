import { ComponentIdentification, IBMiComponent, SecureComponentState } from "@halcyontech/vscode-ibmi-types/api/components/component";
import { Tools } from "@halcyontech/vscode-ibmi-types/api/Tools";
import IBMi from "@halcyontech/vscode-ibmi-types/api/IBMi";
import { Configuration, Section } from "../../configuration";
import { compareVersions } from 'compare-versions';
import { commands, env, ExtensionContext, LogLevel, ProgressLocation, QuickPickItem, QuickPickItemKind, Uri, window } from "vscode";
import { existsSync } from "fs";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { getInstance } from "../../extensions/ibmi";
import { testOutputLogger } from "../../extension";
import { RPGUnitInfo } from "./info";
import { GlobalState } from "../../globalState";
import { GitHub, Release } from "./github";

export class RPGUnit implements IBMiComponent {
    static readonly VERSION_REGEX = 'v\\d+(\\.\\d+){2}(\\.b\\d{1,3}|\\.r|\\.v)?';
    static context: ExtensionContext;

    private readonly localAssetPath: string;

    constructor(context: ExtensionContext) {
        RPGUnit.context = context;
        this.localAssetPath = path.join(context.extensionPath, `dist`, RPGUnitInfo.LOCAL_SAVE_FILE);
    }

    getIdentification(): ComponentIdentification {
        return {
            name: RPGUnitInfo.FRAMEWORK_NAME,
            version: RPGUnitInfo.MINIMUM_VERSION,
            userManaged: true
        } as any;
    }

    async getRemoteState(connection: IBMi, installDirectory: string): Promise<SecureComponentState> {
        const content = connection.getContent();

        const availableVersion = await this.getAvailableVersion();
        try {
            // Check if product library exists
            const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
            const productLibraryExists = await content.checkObject({ library: 'QSYS', name: productLibrary, type: '*LIB' });
            if (productLibraryExists) {
                // Get installed version of RPGUnit
                let installedVersion: string | undefined;

                try {
                    const copyrightResult = await connection.runSQL(`SELECT COPYRIGHT_STRINGS FROM QSYS2.PROGRAM_INFO WHERE PROGRAM_LIBRARY = '${productLibrary}' AND PROGRAM_NAME = 'RUTESTCASE' AND OBJECT_TYPE = '*SRVPGM'`);
                    if (copyrightResult.length > 0) {
                        const copyrightStrings = copyrightResult[0].COPYRIGHT_STRINGS;
                        if (copyrightStrings) {
                            // Parse the copyright strings
                            const copyrightJson = JSON.parse(String(copyrightStrings));
                            const copyrights = copyrightJson.COPYRIGHTS;

                            // Get installed version from copyright strings
                            for (const copyright of copyrights) {
                                const versionMatch = copyright.match(RPGUnit.VERSION_REGEX);
                                if (versionMatch && versionMatch[0]) {
                                    installedVersion = RPGUnitInfo.versionTagToVersion(versionMatch[0]);
                                    break;
                                }
                            }
                        }
                    }
                } catch (error: any) {
                    if (error.message.endsWith('42703, -206')) {
                        // [SQL0206] Column or global variable COPYRIGHT_STRINGS not found., 42703, -206
                        await testOutputLogger.log(LogLevel.Warning, `Failed to extract version from copyright strings (${error}). Falling back to extracting version from library text description.`);

                        const libraryInfo = await connection.runSQL(`SELECT OBJTEXT FROM TABLE(QSYS2.OBJECT_STATISTICS(OBJECT_SCHEMA => 'QSYS', OBJTYPELIST => '*LIB', OBJECT_NAME => '${productLibrary}'))`);
                        if (libraryInfo.length > 0 && libraryInfo[0].OBJTEXT) {
                            // Parse the library text description
                            const libraryText = String(libraryInfo[0].OBJTEXT);

                            // Get installed version from library text description
                            const versionMatch = libraryText.match(RPGUnit.VERSION_REGEX);
                            if (versionMatch && versionMatch[0]) {
                                installedVersion = RPGUnitInfo.versionTagToVersion(versionMatch[0]);
                            }
                        }
                    } else {
                        throw error;
                    }
                }

                if (installedVersion) {
                    // Compare installed version with minimum version
                    if (await this.compareVersions(installedVersion, RPGUnitInfo.MINIMUM_VERSION) >= 0) {
                        // Check if the available version is higher than what's installed
                        const hasUpdateAvailable = await this.compareVersions(availableVersion, installedVersion) > 0;
                        if (hasUpdateAvailable) {
                            await testOutputLogger.log(LogLevel.Info, `Installed version of ${RPGUnitInfo.FRAMEWORK_NAME} is v${installedVersion}, but v${availableVersion} is available`);
                            return { status: `UpdateAvailable`, installedVersion, availableVersion };
                        } else {
                            await testOutputLogger.log(LogLevel.Info, `Installed version of ${RPGUnitInfo.FRAMEWORK_NAME} is v${installedVersion}`);
                            return { status: `Installed`, installedVersion };
                        }
                    } else {
                        await testOutputLogger.log(LogLevel.Error, `Installed version of ${RPGUnitInfo.FRAMEWORK_NAME} (v${installedVersion}) is lower than minimum version (v${RPGUnitInfo.MINIMUM_VERSION})`);
                        return { status: `NeedsUpdate`, installedVersion, availableVersion };
                    }
                } else {
                    await testOutputLogger.log(LogLevel.Error, `Failed to parse installed version of ${RPGUnitInfo.FRAMEWORK_NAME}`);
                    return { status: `NeedsUpdate`, availableVersion };
                }
            } else {
                await testOutputLogger.log(LogLevel.Error, `Product library ${productLibrary}.LIB does not exist`);
                return { status: `NotInstalled`, availableVersion };
            }
        } catch (error) {
            await testOutputLogger.log(LogLevel.Error, `Failed to get remote state of ${RPGUnitInfo.FRAMEWORK_NAME} component. Error: ${error}`);
            return { status: `Error`, availableVersion };
        }
    }

    async update(connection: IBMi, installDirectory: string): Promise<SecureComponentState> {
        const errorButtons = [
            {
                label: 'Try Again',
                func: async () => {
                    const componentManager = connection.getComponentManager();
                    await componentManager.installComponent(RPGUnitInfo.FRAMEWORK_NAME);
                }
            }
        ];

        // Get current component state
        const state = await this.getRemoteState(connection, installDirectory);

        // Create quick pick item for bundled save file
        const bundledQuickPickItem: QuickPickItem = {
            label: `$(package) v${RPGUnitInfo.BUNDLED_VERSION}`,
            description: `Recommended`,
            detail: `Install the bundled version shipped with this extension`
        };

        // Fetch GitHub releases
        const [releasesResponse, latestReleaseResponse] = await Promise.all([
            GitHub.getReleases(),
            GitHub.getLatestRelease()
        ]);

        // Create quick pick items for compatible GitHub releases
        const githubReleaseItems: (QuickPickItem & { release: Release })[] = [];
        if (releasesResponse.error) {
            await testOutputLogger.log(LogLevel.Error, `Failed to retrieve GitHub releases: ${releasesResponse.error}`);
        } else {
            for await (const release of releasesResponse.data) {
                const version = RPGUnitInfo.versionTagToVersion(release.name || release.tag_name);
                const isCompatible = await this.compareVersions(version, RPGUnitInfo.MINIMUM_VERSION) >= 0;
                const saveFileExists = release.assets.some(asset => asset.name === RPGUnitInfo.GITHUB_SAVE_FILE);
                if (isCompatible && saveFileExists) {
                    const publishedAt = release.published_at ? new Date(release.published_at).toLocaleString() : ``;
                    const description = [
                        publishedAt,
                        (release.prerelease ? `(Pre-release)` : ``),
                        (latestReleaseResponse.data?.id && release.id === latestReleaseResponse.data?.id ? `(Latest)` : ``),
                        (release.draft ? `- Draft` : ``),
                    ].filter(Boolean).join(` `);
                    githubReleaseItems.push({
                        label: `$(github) v${version}`,
                        description,
                        release
                    });
                }
            }
        }

        // Prompt user for installation source
        const selectedSource = await window.showQuickPick(
            [
                { label: `Bundled Save File`, kind: QuickPickItemKind.Separator },
                bundledQuickPickItem,
                { label: `GitHub Releases`, kind: QuickPickItemKind.Separator },
                ...githubReleaseItems
            ],
            {
                placeHolder: `Installation Source`,
                prompt: `Select where you would like the ${RPGUnitInfo.FRAMEWORK_NAME} save file to be installed from.`,
                ignoreFocusOut: true
            }
        );
        if (!selectedSource) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Installation aborted as installation source was not selected`, undefined, errorButtons);
            return state;
        }

        const content = connection.getContent();
        const config = connection.getConfig();
        const tempDir = connection.getTempDirectory();
        const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
        const tempLibrary = connection.upperCaseName(config.tempLibrary);
        const extensionVersion = RPGUnit.context.extension.packageJSON.version;

        let localAssetPath: string;
        let saveFileName: string;

        const isGitHubRelease = selectedSource !== bundledQuickPickItem;
        if (!isGitHubRelease) {
            // Prompt user to confirm bundled installation process
            const proceed = await window.showInformationMessage(
                `${RPGUnitInfo.FRAMEWORK_NAME} Installation via Bundled Save File`,
                {
                    modal: true,
                    detail: [
                        `IBM i Testing v${extensionVersion} is compatible with ${RPGUnitInfo.FRAMEWORK_NAME} ≥ v${RPGUnitInfo.MINIMUM_VERSION}. The following steps will be performed to install ${RPGUnitInfo.FRAMEWORK_NAME} v${RPGUnitInfo.BUNDLED_VERSION} bundled with this extension:`,
                        ``,
                        `  1. Locate the bundled save file (${RPGUnitInfo.LOCAL_SAVE_FILE}) shipped with the extension.`,
                        `  2. Delete the existing product library ${productLibrary}.LIB (if present).`,
                        `  3. Upload the bundled save file (${RPGUnitInfo.LOCAL_SAVE_FILE}) to a temporary IFS directory (${tempDir}).`,
                        `  4. Create a save file object (${RPGUnitInfo.LIBRARY_NAME}.FILE) in the temporary library (${tempLibrary}.LIB).`,
                        `  5. Copy the uploaded save file into the save file object.`,
                        `  6. Restore the save file contents into ${productLibrary}.LIB.`,
                        `  7. Delete all temporary files and objects.`
                    ].join(`\n`)
                },
                `Proceed`
            );
            if (proceed !== `Proceed`) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Installation aborted as permission was not granted to proceed with ${RPGUnitInfo.FRAMEWORK_NAME} installation via bundled save file`, undefined, errorButtons);
                return state;
            }

            testOutputLogger.show();

            // Check if bundled save file exists
            await testOutputLogger.log(LogLevel.Info, `Locating bundled ${RPGUnitInfo.LOCAL_SAVE_FILE}: ${this.localAssetPath}`);
            if (!existsSync(this.localAssetPath)) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Bundled save file not found at ${this.localAssetPath}`, undefined, [
                    ...errorButtons
                ]);
                return state;
            }

            localAssetPath = this.localAssetPath;
            saveFileName = RPGUnitInfo.LOCAL_SAVE_FILE;
        } else {
            // Prompt user to confirm GitHub installation process
            const selectedRelease = (selectedSource as QuickPickItem & { release: Release }).release;
            const releaseVersion = RPGUnitInfo.versionTagToVersion(selectedRelease?.name || selectedRelease?.tag_name);
            const releaseAsset = selectedRelease?.assets.find(asset => asset.name === RPGUnitInfo.GITHUB_SAVE_FILE)!;
            const proceed = await window.showInformationMessage(
                `${RPGUnitInfo.FRAMEWORK_NAME} Installation via GitHub Release`,
                {
                    modal: true,
                    detail: [
                        `IBM i Testing v${extensionVersion} is compatible with ${RPGUnitInfo.FRAMEWORK_NAME} ≥ v${RPGUnitInfo.MINIMUM_VERSION}. The following steps will be performed to install ${RPGUnitInfo.FRAMEWORK_NAME} v${releaseVersion} from GitHub:`,
                        ``,
                        `  1. Download the save file (${releaseAsset.name}) from the GitHub release.`,
                        `  2. Delete the existing product library ${productLibrary}.LIB (if present).`,
                        `  3. Upload the downloaded save file (${releaseAsset.name}) to a temporary IFS directory (${tempDir}).`,
                        `  4. Create a save file object (${RPGUnitInfo.LIBRARY_NAME}.FILE) in the temporary library (${tempLibrary}.LIB).`,
                        `  5. Copy the uploaded save file into the save file object.`,
                        `  6. Restore the save file contents into ${productLibrary}.LIB.`,
                        `  7. Delete all temporary files and objects.`
                    ].join(`\n`)
                },
                `Proceed`
            );
            if (proceed !== `Proceed`) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Installation aborted as permission was not granted to proceed with ${RPGUnitInfo.FRAMEWORK_NAME} installation via GitHub release`, undefined, errorButtons);
                return state;
            }

            testOutputLogger.show();

            // Download the release asset to a local temp directory
            const downloadDir = os.tmpdir();
            await testOutputLogger.log(LogLevel.Info, `Downloading ${releaseAsset.name} from GitHub release v${releaseVersion} to ${downloadDir}`);
            const downloadResult = await GitHub.downloadReleaseAsset(releaseAsset, downloadDir);
            if (!downloadResult.data) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to download ${releaseAsset.name} from GitHub`, downloadResult.error, errorButtons);
                return state;
            }

            localAssetPath = path.join(downloadDir, releaseAsset.name);
            saveFileName = releaseAsset.name;
        }

        const remotePath = path.posix.join(tempDir, saveFileName);

        // Check if product library exists
        const productLibraryExists = await content.checkObject({ library: 'QSYS', name: productLibrary, type: '*LIB' });
        if (productLibraryExists) {
            const result = await window.showInformationMessage('Delete product library',
                {
                    modal: true,
                    detail: `The product library ${productLibrary}.LIB already exists. Can it be deleted?`
                },
                'Yes', 'No'
            );
            if (result === 'Yes') {
                // Deleting product library
                const deleteLibCommand = content.toCl(`QSYS/DLTOBJ`, { 'OBJ': `QSYS/${productLibrary}`, 'OBJTYPE': `*LIB` });
                await testOutputLogger.log(LogLevel.Info, `Deleting product library ${productLibrary}.LIB: ${deleteLibCommand}`);
                const deleteLibResult = await connection.runCommand({ command: deleteLibCommand, environment: `ile`, noLibList: true });
                if (deleteLibResult.code !== 0) {
                    // Check for object locks on product library
                    let objectLockInfo: Tools.DB2Row[] | undefined;
                    try {
                        objectLockInfo = await connection.runSQL(`SELECT * FROM QSYS2.OBJECT_LOCK_INFO WHERE SYSTEM_OBJECT_SCHEMA = 'QSYS' AND SYSTEM_OBJECT_NAME = '${productLibrary}' AND OBJECT_TYPE = '*LIB'`);
                    } catch (error) { }
                    await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to delete product library ${productLibrary}.LIB`, deleteLibResult.stderr, errorButtons);
                    if (objectLockInfo && objectLockInfo.length > 0) {
                        await testOutputLogger.appendWithNotification(LogLevel.Error, `${objectLockInfo.length} object lock(s) found on ${productLibrary}.LIB`, `\n${JSON.stringify(objectLockInfo, null, 2)}`, errorButtons);
                    }
                    return state;
                }
            } else {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Installation aborted as product library was not deleted`, undefined, errorButtons);
                return state;
            }
        }

        // Uploading save file to IFS
        try {
            await testOutputLogger.log(LogLevel.Info, `Uploading ${saveFileName} to ${remotePath}`);
            await content.uploadFiles([{ local: localAssetPath, remote: remotePath }]);
        } catch (error: any) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to upload ${saveFileName}`, error, errorButtons);
            return state;
        }

        // Creating save file in temporary library
        const createSavfCommand = content.toCl(`QSYS/CRTSAVF`, {
            'FILE': `${tempLibrary}/${RPGUnitInfo.LIBRARY_NAME}`
        });
        await testOutputLogger.log(LogLevel.Info, `Creating ${RPGUnitInfo.GITHUB_SAVE_FILE} in ${tempLibrary}.LIB: ${createSavfCommand}`);
        const createSavfResult = await connection.runCommand({ command: createSavfCommand, environment: `ile`, noLibList: true });
        if (createSavfResult.code !== 0 && !createSavfResult.stderr.includes('CPF5813')) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to create ${RPGUnitInfo.GITHUB_SAVE_FILE}`, createSavfResult.stderr, errorButtons);
            return state;
        }

        // Transfering save file to temporary library
        const transferCommand = content.toCl(`QSYS/CPYFRMSTMF`, {
            'FROMSTMF': remotePath,
            'TOMBR': `\'/QSYS.LIB/${tempLibrary}.LIB/${RPGUnitInfo.LIBRARY_NAME}.FILE\'`,
            'STMFCCSID': 37,
            'MBROPT': `*REPLACE`
        });
        await testOutputLogger.log(LogLevel.Info, `Transferring ${saveFileName} to ${tempLibrary}.LIB: ${transferCommand}`);
        const transferResult = await connection.runCommand({ command: transferCommand, environment: `ile`, noLibList: true });
        if (transferResult.code !== 0) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to transfer ${saveFileName}`, transferResult.stderr, errorButtons);
            return state;
        }

        // Restoring library
        const restoreCommand = content.toCl(`QSYS/RSTLIB`, {
            'SAVLIB': RPGUnitInfo.LIBRARY_NAME,
            'DEV': `*SAVF`,
            'SAVF': `${tempLibrary}/${RPGUnitInfo.LIBRARY_NAME}`,
            'RSTLIB': productLibrary
        });
        await testOutputLogger.log(LogLevel.Info, `Restoring ${RPGUnitInfo.GITHUB_SAVE_FILE} contents into ${productLibrary}.LIB: ${restoreCommand}`);
        const restoreResult = await connection.runCommand({ command: restoreCommand, environment: `ile`, noLibList: true });
        if (restoreResult.code !== 0) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to restore ${RPGUnitInfo.GITHUB_SAVE_FILE} contents`, restoreResult.stderr, errorButtons);
            return state;
        }

        // Updating object references if product library has a different name
        if (productLibrary !== RPGUnitInfo.LIBRARY_NAME) {
            // Changing UPDLIB command to point to <productLibrary>/QBUILD instead of to RPGUNIT/QBUILD
            const chgCmd = content.toCl(`QSYS/CHGCMD`, {
                'CMD': `${productLibrary}/UPDLIB`,
                'PGM': `*REXX`,
                'REXSRCFILE': `${productLibrary}/QBUILD`,
                'HLPPNLGRP': `${productLibrary}/UPDLIBHLP`
            });
            await testOutputLogger.log(LogLevel.Info, `Changing update command to use the REXX procedure in ${productLibrary}.LIB: ${chgCmd}`);
            const chgCmdResult = await connection.runCommand({ command: chgCmd, environment: `ile`, noLibList: true });
            if (chgCmdResult.code !== 0) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to change update command to use the REXX procedure in ${productLibrary}.LIB`, chgCmdResult.stderr, errorButtons);
                return state;
            }

            // Updating the commands, programs, and job description from RPGUNIT to the product library
            const updLibCmd = content.toCl(`${productLibrary}/UPDLIB`, {
                'LIB': productLibrary
            });
            await testOutputLogger.log(LogLevel.Info, `Updating the commands, programs, and job description in ${productLibrary}.LIB: ${updLibCmd}`);
            const updLibResult = await connection.runCommand({ command: updLibCmd, environment: `ile`, noLibList: true });
            if (updLibResult.code !== 0) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to update the commands, programs, and job description in ${productLibrary}.LIB`, updLibResult.stderr, errorButtons);
                return state;
            }

            // UPDSRVPGM is only needed for iRPGUnit versions before v6.0.8, whose UPDLIB misses RUTESTCASE
            // It does no harm with v6.0.8 and later, so the extension can run it regardless
            const updSrvPgmCmd = content.toCl(`QSYS/UPDSRVPGM`, {
                'SRVPGM': `${productLibrary}/RUTESTCASE`,
                'MODULE': `*NONE`,
                'SRVPGMLIB': productLibrary
            });
            await testOutputLogger.log(LogLevel.Info, `Updating service program reference in ${productLibrary}.LIB: ${updSrvPgmCmd}`);
            const updSrvPgmResult = await connection.runCommand({ command: updSrvPgmCmd, environment: `ile`, noLibList: true });
            if (updSrvPgmResult.code !== 0) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to update service program reference in ${productLibrary}.LIB`, updSrvPgmResult.stderr, errorButtons);
                return state;
            }
        }

        // Deleting locally downloaded save file (GitHub release installation only)
        if (isGitHubRelease) {
            try {
                await testOutputLogger.log(LogLevel.Info, `Deleting locally downloaded save file: ${localAssetPath}`);
                await fs.promises.unlink(localAssetPath);
            } catch (error: any) {
                await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to delete locally downloaded save file: ${localAssetPath}`, error);
            }
        }

        // Deleting temporary file in the IFS
        try {
            await testOutputLogger.log(LogLevel.Info, `Deleting temporary file in the IFS: ${remotePath}`);
            await connection.sendCommand({ command: `rm -rf ${remotePath}` });
        } catch (error: any) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to delete ${remotePath}`, error);
        }

        // Deleting temporary save file object
        const deleteSavfCommand = content.toCl(`QSYS/DLTF`, {
            FILE: `${tempLibrary}/${RPGUnitInfo.LIBRARY_NAME}`
        });
        await testOutputLogger.log(LogLevel.Info, `Deleting ${RPGUnitInfo.GITHUB_SAVE_FILE} in ${tempLibrary}.LIB: ${deleteSavfCommand}`);
        const deleteSavfResult = await connection.runCommand({ command: deleteSavfCommand, environment: `ile`, noLibList: true });
        if (deleteSavfResult.code !== 0) {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `Failed to delete ${RPGUnitInfo.GITHUB_SAVE_FILE}`, deleteSavfResult.stderr, errorButtons);
        }

        // Get new component state
        const newState = await this.getRemoteState(connection, installDirectory);
        if (newState.status === 'Installed' || newState.status === 'UpdateAvailable') {
            // Approve usage of library if not already approved
            const state = GlobalState.get();
            const host = connection.currentHost;
            const approvedLibraries = state.approvedLibraries[host] ?? [];
            if (!approvedLibraries.includes(productLibrary)) {
                await GlobalState.set({ ...state, approvedLibraries: { ...state.approvedLibraries, [host]: [...approvedLibraries, productLibrary] } });
                await testOutputLogger.log(LogLevel.Info, `${productLibrary}.LIB approved for usage.`);
            }

            await testOutputLogger.appendWithNotification(LogLevel.Info, `${RPGUnitInfo.FRAMEWORK_NAME} v${newState.installedVersion} installed successfully into ${productLibrary}.LIB`);
        } else {
            await testOutputLogger.appendWithNotification(LogLevel.Error, `${RPGUnitInfo.FRAMEWORK_NAME} v${newState.installedVersion} failed to install into ${productLibrary}.LIB`, undefined, errorButtons);
        }
        return newState;
    }

    private async getAvailableVersion(): Promise<string> {
        try {
            const latestRelease = await GitHub.getLatestRelease();
            if (latestRelease.error) {
                await testOutputLogger.log(LogLevel.Error, `Failed to retrieve latest GitHub release: ${latestRelease.error}`);
            } else {
                const version = RPGUnitInfo.versionTagToVersion(latestRelease.data.name || latestRelease.data.tag_name);
                const isCompatible = await this.compareVersions(version, RPGUnitInfo.BUNDLED_VERSION) >= 0;
                const saveFileExists = latestRelease.data.assets.some(asset => asset.name === RPGUnitInfo.GITHUB_SAVE_FILE);
                if (isCompatible && saveFileExists) {
                    return version;
                }
            }
        } catch (error) {
            await testOutputLogger.log(LogLevel.Error, `Failed to retrieve latest GitHub release. Error: ${error}`);
        }

        // Fall back to bundled version if GitHub is unreachable
        return RPGUnitInfo.BUNDLED_VERSION;
    }

    async compareVersions(v1: string, v2: string): Promise<number> {
        try {
            return compareVersions(RPGUnitInfo.versionTagToVersion(v1), RPGUnitInfo.versionTagToVersion(v2));
        } catch (error) {
            await testOutputLogger.log(LogLevel.Error, `Failed to compare versions ${v1} and ${v2}. Error: ${error}`);
            return -1;
        }
    }

    static async checkIsInstalled(): Promise<{ status: boolean, error?: string }> {
        const ibmi = getInstance();
        const connection = ibmi!.getConnection()!;

        // Check current installation state
        const componentManager = connection.getComponentManager();
        const state = await componentManager.getRemoteState(RPGUnitInfo.FRAMEWORK_NAME);
        const status = state?.status;

        // RPGUnit is installed
        if (status === 'Installed' || status === 'UpdateAvailable') {
            return { status: true };
        }

        // RPGUnit needs to be installed or updated
        const extensionVersion = RPGUnit.context.extension.packageJSON.version;
        const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
        const title = status === 'NeedsUpdate' ?
            `${RPGUnitInfo.FRAMEWORK_NAME} Update Required` :
            `${RPGUnitInfo.FRAMEWORK_NAME} Installation Required`;
        const installMessage = status === 'NeedsUpdate' ?
            `${RPGUnitInfo.FRAMEWORK_NAME} must be updated to at least v${RPGUnitInfo.MINIMUM_VERSION} on the IBM i to use v${extensionVersion} of the IBM i Testing extension.` :
            `${RPGUnitInfo.FRAMEWORK_NAME} must be installed with at least v${RPGUnitInfo.MINIMUM_VERSION} on the IBM i to use v${extensionVersion} of the IBM i Testing extension.`;
        const installQuestion = status === 'NeedsUpdate' ?
            `Can it be updated in ${productLibrary}.LIB?` :
            `Can it be installed into ${productLibrary}.LIB?`;
        const installButton = status === 'NeedsUpdate' ? 'Update' : 'Install';
        const compatabilityMessage = `It is always recommended to stay current to leverage the latest enhancements. However if you would like to keep the current version of ${RPGUnitInfo.FRAMEWORK_NAME}, check the documentation to see what version of the extension is compatible.`;
        const configureProductLibraryMessage = `You can also maintain several different versions of ${RPGUnitInfo.FRAMEWORK_NAME} by installing it into a different library. Simply configure the product library in the extension settings and make sure to set your library list accordingly.`;
        const progressBarMessage = status === 'NeedsUpdate' ?
            `Updating ${RPGUnitInfo.FRAMEWORK_NAME}` :
            `Installing ${RPGUnitInfo.FRAMEWORK_NAME}`;

        // Prompt user to install or update RPGUnit
        return await window.showErrorMessage(title, { modal: true, detail: `${installMessage} ${installQuestion}\n\n${compatabilityMessage}\n\n${configureProductLibraryMessage}` }, installButton, 'Configure Product Library', 'View Documentation').then(async (value) => {
            if (value === installButton) {
                const state = await window.withProgress({ title: `Components`, location: ProgressLocation.Notification }, async (progress) => {
                    progress.report({ message: progressBarMessage });
                    return (await componentManager.installComponent(RPGUnitInfo.FRAMEWORK_NAME)).state;
                });
                if (state.status === `Installed`) {
                    return { status: true };
                }
            } else if (value === 'Configure Product Library') {
                await commands.executeCommand('workbench.action.openSettings', '@ext:IBM.vscode-ibmi-testing');
            } else if (value === 'View Documentation') {
                await env.openExternal(Uri.parse(`https://codefori.github.io/docs/developing/testing/overview/#2-${RPGUnitInfo.FRAMEWORK_NAME.toLowerCase()}`));
            }

            return { status: false, error: installMessage };
        });
    }

    static async checkIsApproved(connection: IBMi): Promise<{ approved: boolean, error?: string }> {
        // Check if user already approved the usage of the product library on the current IBM i
        const state = GlobalState.get();
        const host = connection.currentHost;
        const productLibrary = connection.upperCaseName(Configuration.getOrFallback<string>(Section.productLibrary));
        if (state.approvedLibraries[host]?.includes(productLibrary)) {
            return { approved: true };
        }

        // Helper to safely format a date value
        const safeIsoValue = (date: Date | undefined) => {
            try {
                return date ? date.toISOString().slice(0, 19).replace(`T`, ` `) : ``;
            } catch (error: any) {
                return `Unknown`;
            }
        };

        // Retrieve object statistics for the product library
        const objectInformation: string[] = [`${productLibrary}.LIB:`];
        try {
            const statsRows = await connection.runSQL(`
                SELECT OBJTEXT as TEXT,
                       OBJSIZE as SIZE,
                       OBJOWNER AS OWNER,
                       OBJDEFINER AS CREATED_BY,
                       EXTRACT(EPOCH FROM (OBJCREATED)) * 1000 AS CREATED,
                       EXTRACT(EPOCH FROM (CHANGE_TIMESTAMP)) * 1000 AS CHANGED
                FROM TABLE (
                    QSYS2.OBJECT_STATISTICS(
                        OBJECT_SCHEMA => 'QSYS',
                        OBJECT_NAME => '${productLibrary}',
                        OBJTYPELIST => '*LIB'
                    )
                )`);
            if (statsRows.length > 0) {
                const row = statsRows[0];
                objectInformation.push(`  • Text: ${row.TEXT ?? ``}`);
                objectInformation.push(`  • Size: ${row.SIZE ?? ``}`);
                objectInformation.push(`  • Owner: ${row.OWNER ?? ``}`);
                objectInformation.push(`  • Created By: ${row.CREATED_BY ?? ``}`);
                objectInformation.push(`  • Created: ${safeIsoValue(new Date(Number(row.CREATED)))}`);
                objectInformation.push(`  • Changed: ${safeIsoValue(new Date(Number(row.CHANGED)))}`);
            }
        } catch (error: any) {
            objectInformation.push(`  • Object statistics could not be retrieved.`);
        }

        // Retrieve authorities for the product library
        objectInformation.push(`  • Authorities:`);
        try {
            const authRows = await connection.runSQL(`
                SELECT AUTHORIZATION_NAME,
                       OBJECT_AUTHORITY
                FROM QSYS2.OBJECT_PRIVILEGES
                WHERE SYSTEM_OBJECT_SCHEMA = 'QSYS'
                    AND SYSTEM_OBJECT_NAME = '${productLibrary}'
                    AND OBJECT_TYPE = '*LIB'`);
            if (authRows.length > 0) {
                for (const row of authRows) {
                    objectInformation.push(`    ◦ ${row.AUTHORIZATION_NAME}: ${row.OBJECT_AUTHORITY}`);
                }
            } else {
                objectInformation.push(`    ◦ No authority information found.`);
            }
        } catch (error: any) {
            objectInformation.push(`    ◦ Authority information could not be retrieved.`);
        }
        await testOutputLogger.log(LogLevel.Info, objectInformation.join(`\n`));

        // Request user to approve usage of product library which exists on the current IBM i
        const useExisting = await window.showInformationMessage(
            `${RPGUnitInfo.FRAMEWORK_NAME} Usage Approval`,
            {
                modal: true,
                detail: [
                    `${RPGUnitInfo.FRAMEWORK_NAME} is installed in ${productLibrary}.LIB on the IBM i. Since it is the first time you are using this library via this extension, do you approve the usage of it to compile and run your unit tests? If you do not wish to use this existing library, you can configure a different product library and install your own version of ${RPGUnitInfo.FRAMEWORK_NAME}.`,
                    ``,
                    ...objectInformation,
                ].join(`\n`)
            },
            `Approve`,
            `Configure Product Library`
        );

        if (useExisting === `Approve`) {
            // User approved the library
            const existingApprovedLibraries = state.approvedLibraries[host] ?? [];
            await GlobalState.set({ ...state, approvedLibraries: { ...state.approvedLibraries, [host]: [...existingApprovedLibraries, productLibrary] } });
            await testOutputLogger.log(LogLevel.Info, `${productLibrary}.LIB approved for usage.`);
            return { approved: true };
        } else if (useExisting === `Configure Product Library`) {
            // User wants to use a different library
            await commands.executeCommand('workbench.action.openSettings', '@ext:IBM.vscode-ibmi-testing');
            return { approved: false, error: `${productLibrary}.LIB was not approved for usage. Configure the product library in the extension settings and install ${RPGUnitInfo.FRAMEWORK_NAME} into it before any running tests.` };
        } else {
            // User dismissed the dialog
            return { approved: false, error: `${productLibrary}.LIB was not approved for usage.` };
        }
    }
}
