import IBMi from "vscode-ibmi/src/api/IBMi";
import { IBMiMember } from "vscode-ibmi/src/api/types";
import * as fs from "fs";
import path from "path";
import { minimatch } from "minimatch";
import { TestSuitePatterns } from "./types";

export type Env = Record<string, string>;

export namespace ApiUtils {
    export const KNOWN_RPGLE_EXTENSIONS = [
        ".RPGLE",
        ".SQLRPGLE"
    ];

    export const KNOWN_COBOL_EXTENSIONS = [
        ".CBLLE",
        ".SQLCBLLE"
    ];

    export const DEFAULT_LOCAL_TEST_INCLUDES = [
        "**/*.TEST.RPGLE",
        "**/*.TEST.SQLRPGLE",
        "**/*.TEST.CBLLE",
        "**/*.TEST.SQLCBLLE"
    ];

    export const DEFAULT_LOCAL_TEST_EXCLUDES: string[] = [];

    export const DEFAULT_IFS_TEST_INCLUDES = [
        "**/*.TEST.RPGLE",
        "**/*.TEST.SQLRPGLE",
        "**/*.TEST.CBLLE",
        "**/*.TEST.SQLCBLLE"
    ];

    export const DEFAULT_IFS_TEST_EXCLUDES: string[] = [];

    export const DEFAULT_QSYS_TEST_INCLUDES = [
        "QTESTSRC/*.RPGLE",
        "QTESTSRC/*.SQLRPGLE",
        "QTESTSRC/*.CBLLE",
        "QTESTSRC/*.SQLCBLLE"
    ];

    export const DEFAULT_QSYS_TEST_EXCLUDES: string[] = [];

    export interface QsysPattern {
        file: string;
        member: string;
        extension: string;
    }

    export function parseQsysPattern(pattern: string): QsysPattern {
        const normalized = pattern.trim().toUpperCase();
        const slashIndex = normalized.indexOf('/');
        let filePart = '*';
        let memberWithExt = normalized;

        if (slashIndex !== -1) {
            filePart = normalized.substring(0, slashIndex) || '*';
            memberWithExt = normalized.substring(slashIndex + 1) || '*.*';
        }

        const dotIndex = memberWithExt.lastIndexOf('.');
        let memberPart = '*';
        let extPart = '*';

        if (dotIndex !== -1) {
            memberPart = memberWithExt.substring(0, dotIndex) || '*';
            extPart = memberWithExt.substring(dotIndex + 1) || '*';
        } else {
            memberPart = memberWithExt || '*';
            extPart = '*';
        }

        return {
            file: filePart,
            member: memberPart,
            extension: extPart
        };
    }

    export function isLocalTestFile(relativePath: string, patterns?: TestSuitePatterns): boolean {
        const includes = patterns?.include && patterns.include.length > 0 ? patterns.include : DEFAULT_LOCAL_TEST_INCLUDES;
        const excludes = patterns?.exclude || DEFAULT_LOCAL_TEST_EXCLUDES;

        const normalizedPath = relativePath.replace(/\\/g, '/');

        const isIncluded = includes.some(pattern => minimatch(normalizedPath, pattern, { nocase: true, dot: true }));
        if (!isIncluded) {
            return false;
        }

        const isExcluded = excludes.some(pattern => minimatch(normalizedPath, pattern, { nocase: true, dot: true }));
        return !isExcluded;
    }

    export function isIfsTestFile(relativePath: string, patterns?: TestSuitePatterns): boolean {
        const includes = patterns?.include && patterns.include.length > 0 ? patterns.include : DEFAULT_IFS_TEST_INCLUDES;
        const excludes = patterns?.exclude || DEFAULT_IFS_TEST_EXCLUDES;

        const normalizedPath = relativePath.replace(/\\/g, '/');

        const isIncluded = includes.some(pattern => minimatch(normalizedPath, pattern, { nocase: true, dot: true }));
        if (!isIncluded) {
            return false;
        }

        const isExcluded = excludes.some(pattern => minimatch(normalizedPath, pattern, { nocase: true, dot: true }));
        return !isExcluded;
    }

    /**
     * Convert a glob pattern into a case-insensitive glob pattern for VS Code file searching/watching.
     * E.g. ".TEST.RPGLE" -> ".[tT][eE][sS][tT].[rR][pP][gG][lL][eE]"
     */
    export function toCaseInsensitiveGlob(pattern: string): string {
        return pattern.replace(/[a-zA-Z]/g, (char) => `[${char.toLocaleLowerCase()}${char.toLocaleUpperCase()}]`);
    }

    export function isQsysTestMember(connection: IBMi, file: string, name: string, extension: string, patterns?: TestSuitePatterns): boolean {
        const includes = patterns?.include && patterns.include.length > 0 ? patterns.include : DEFAULT_QSYS_TEST_INCLUDES;
        const excludes = patterns?.exclude || DEFAULT_QSYS_TEST_EXCLUDES;

        const upperFile = connection.upperCaseName(file);
        const upperName = connection.upperCaseName(name);
        const upperExt = connection.upperCaseName(extension);
        const memberPath = path.posix.join(upperFile, `${upperName}.${upperExt}`);

        const isIncluded = includes.some(pattern => minimatch(memberPath, connection.upperCaseName(pattern), { nocase: true }));
        if (!isIncluded) {
            return false;
        }

        const isExcluded = excludes.some(pattern => minimatch(memberPath, connection.upperCaseName(pattern), { nocase: true }));
        return !isExcluded;
    }

    /**
     * Reuse logic used in Source Orbit to convert a given file name to a 10 character system name.
     * 
     * Explanation:     https://ibm.github.io/sourceorbit/#/./pages/general/rules?id=long-file-names
     * Original Source: https://github.com/IBM/sourceorbit/blob/main/cli/src/utils.ts#L12
     */
    export function getSystemNameFromPath(inputName: string) {
        const isTest = inputName.toUpperCase().endsWith(`.TEST`);
        if (isTest) {
            // Remove the .TEST part
            inputName = inputName.substring(0, inputName.length - 5);
        }

        const baseName = inputName.includes(`-`) ? inputName.split(`-`)[0] : inputName;

        // Test -> If the name with test prefix T is of valid length, return it
        if (isTest && `T${baseName}`.length <= 10) {
            return `T${baseName}`.toUpperCase();
        }

        // Non-test -> If the name is of valid length, return it
        if (!isTest && baseName.length <= 10) {
            return baseName.toUpperCase();
        }

        // We also support prefixes to the name, such as UA_
        let prefix = ``;
        let name = baseName;

        if (baseName.includes(`_`)) {
            const parts = baseName.split(`_`);
            prefix = parts[0];
            name = parts[1];
        }

        // We start the system name with the suppliedPrefix
        let systemName = prefix;

        for (let i = 0; i < name.length && systemName.length < 10; i++) {
            const char = name[i];
            if (char === char.toUpperCase() || i === 0) {
                systemName += char;
            }
        }

        // If we only have one character, then no capitals were used in the name. Let's just use the first 10 characters
        if (systemName.length === 1) {
            systemName = name.substring(0, 10);
        }

        // If it is a test, we prefix it with T
        if (isTest) {
            systemName = `T${systemName}`;
        }

        // System name could exceed 10 characters (ie. if prefix is long, name is all uppercase, or because of T prefix) so substring one last time
        return systemName.substring(0, 10).toUpperCase();
    }

    /**
     * Retrieve the environment variables defined in a workspace folder's `.env` file. This implementation
     * is a modified version of the original source to include `&` as a prefix for each key.
     * 
     * Original Source: https://github.com/codefori/vscode-ibmi/blob/master/src/filesystems/local/env.ts#L20
     */
    export async function getEnvConfig(workspaceFolderPath: string) {
        const env: Env = {};
        const prefix = `&`;

        const envPath = path.join(workspaceFolderPath, `.env`);
        if (await envExists(envPath)) {
            const envContent = await fs.promises.readFile(envPath, { encoding: 'utf8' });
            const envLines = envContent.replace(new RegExp(`\\\r`, `g`), ``).split(`\n`);

            // Parse out the env lines
            envLines.forEach(line => {
                // Ignore commented lines
                const trimmedLine = line.trim();
                if (trimmedLine.startsWith(`#`)) {
                    return;
                }

                // Split on the first `=` only so values can contain `=`
                const separatorIndex = trimmedLine.indexOf(`=`);
                if (separatorIndex === -1) {
                    return;
                }

                const key = trimmedLine.substring(0, separatorIndex).trim();
                const value = trimmedLine.substring(separatorIndex + 1).trim();
                if (key.length > 0 && value.length > 0) {
                    env[`${prefix}${key}`] = value;
                }
            });
        }

        return env;
    }

    /**
     * Check if a `.env` file exists in a workspace folder.
     * 
     * Original Source: https://github.com/codefori/vscode-ibmi/blob/master/src/filesystems/local/env.ts#L8
     */
    async function envExists(envPath: string): Promise<boolean> {
        try {
            const stats = await fs.promises.stat(envPath);
            return stats.isFile();
        } catch (err) {
            return false;
        }
    }

    export function isRPGLE(fsPath: string): boolean {
        const upperPath = fsPath.toLocaleUpperCase();
        return KNOWN_RPGLE_EXTENSIONS.some(ext => upperPath.endsWith(ext));
    }

    /**
     * Flatten compile parameters and convert to strings.
     */
    export function flattenCommandParams(commandParams: any): any {
        const flattenedCompileParams: any = { ...commandParams };
        for (const key of Object.keys(commandParams) as (keyof typeof commandParams)[]) {
            const value = commandParams[key];
            if (Array.isArray(value)) {
                flattenedCompileParams[key] = value.join(' ');
            } else if (typeof value === 'number') {
                flattenedCompileParams[key] = value.toString();
            }
        }

        return flattenedCompileParams;
    }

    export async function getMemberList(connection: IBMi, libraries: string[], patterns?: TestSuitePatterns): Promise<IBMiMember[]> {
        if (!libraries.length) {
            return [];
        }

        const includes = patterns?.include && patterns.include.length > 0 ? patterns.include : DEFAULT_QSYS_TEST_INCLUDES;
        const parsedIncludes = includes.map(parseQsysPattern);

        const conditions: string[] = [
            `LIBRARY IN (${libraries.map(library => `'${library}'`).join(`,`)})`
        ];

        const hasWildcardSourceFile = parsedIncludes.some(p => p.file === '*');
        if (!hasWildcardSourceFile) {
            const exactFiles = parsedIncludes.filter(p => !p.file.includes('*')).map(p => `'${p.file}'`);
            const wildcardFiles = parsedIncludes.filter(p => p.file.includes('*')).map(p => `SOURCE_FILE LIKE '${p.file.replace(/\*/g, '%')}'`);

            const fileConditions: string[] = [];
            if (exactFiles.length > 0) {
                fileConditions.push(`SOURCE_FILE IN (${Array.from(new Set(exactFiles)).join(',')})`);
            }
            if (wildcardFiles.length > 0) {
                fileConditions.push(...wildcardFiles);
            }
            if (fileConditions.length > 0) {
                conditions.push(`(${fileConditions.join(' OR ')})`);
            }
        }

        const hasWildcardExt = parsedIncludes.some(p => p.extension === '*');
        if (!hasWildcardExt) {
            const exactExts = parsedIncludes.filter(p => !p.extension.includes('*')).map(p => `'${p.extension}'`);
            const wildcardExts = parsedIncludes.filter(p => p.extension.includes('*')).map(p => `TYPE LIKE '${p.extension.replace(/\*/g, '%')}'`);

            const extConditions: string[] = [];
            if (exactExts.length > 0) {
                extConditions.push(`TYPE IN (${Array.from(new Set(exactExts)).join(',')})`);
            }
            if (wildcardExts.length > 0) {
                extConditions.push(...wildcardExts);
            }
            if (extConditions.length > 0) {
                conditions.push(`(${extConditions.join(' OR ')})`);
            }
        }

        const statement =
            `WITH MEMBERS AS (
                        SELECT RTRIM(CAST(a.SYSTEM_TABLE_SCHEMA AS CHAR(10))) AS LIBRARY,
                            RTRIM(CAST(a.SYSTEM_TABLE_NAME AS CHAR(10))) AS SOURCE_FILE,
                            RTRIM(CAST(b.SYSTEM_TABLE_MEMBER AS CHAR(10))) AS NAME,
                            COALESCE(RTRIM(CAST(b.SOURCE_TYPE AS VARCHAR(10))), '') AS TYPE
                            FROM QSYS2.SYSTABLES AS a
                                JOIN QSYS2.SYSPARTITIONSTAT AS b
                                    ON (b.SYSTEM_TABLE_SCHEMA, b.SYSTEM_TABLE_NAME) = (a.SYSTEM_TABLE_SCHEMA, a.SYSTEM_TABLE_NAME)
                    )
                    SELECT *
                        FROM MEMBERS
                        WHERE ${conditions.join(' AND ')}
                        ORDER BY NAME DESC`;

        const results = await connection.runSQL(statement);
        if (results.length) {
            const matchingResults = results.filter(result =>
                isQsysTestMember(connection, String(result.SOURCE_FILE), String(result.NAME), String(result.TYPE), patterns)
            );

            return Promise.all(matchingResults.map(async result => ({
                asp: await connection.getLibraryIAsp(String(result.LIBRARY)),
                library: connection.sysNameInLocal(String(result.LIBRARY)),
                file: connection.sysNameInLocal(String(result.SOURCE_FILE)),
                name: connection.sysNameInLocal(String(result.NAME)),
                extension: connection.sysNameInLocal(String(result.TYPE)),
            } as IBMiMember)));
        } else {
            return [];
        }
    }

    export async function readMember(connection: IBMi, library: string, file: string, member: string): Promise<string> {
        const rFilePath = `${library}/${file}(${member})`;
        const result = await connection.sendCommand({ command: `/QOpenSys/usr/bin/Rfile -rQ "${rFilePath}"` });
        if (result.code === 0) {
            return result.stdout;
        } else {
            throw new Error('Failed to read member: ' + result.stderr);
        }
    }
}