import * as vscode from 'vscode';
import * as path from 'path';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from 'zod';
import { resolveInputPath, listWorkspaceFolders, findOwningFolder, prefixDisplay, displayLabelFor, WORKSPACE_PARAM_DESCRIPTION, WORKSPACE_PARAM_LONG_DESCRIPTION } from '../utils/workspace';
import { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { fileFingerprint, recentReads, unchangedReadNotice, recordRead, repeatSavings } from '../utils/read-cache';
import { looksBinary } from './safety-tools';
import { writeLine as trafficWriteLine } from '../traffic-log';
import { CLIENT_BUDGET_MS } from '../utils/client-budget';

const readCache = recentReads();

export type FileListingResult = Array<{path: string, type: 'file' | 'directory', size?: number, modified?: number}>;

const NOISE_ENTRIES = new Set([
        '__pycache__',
        'node_modules',
        '.git',
        '.venv',
        'venv',
        '.mypy_cache',
        '.pytest_cache',
        '.ruff_cache',
        'dist',
        'out',
        '.next',
        '.cache'
]);

export function isNoiseEntry(name: string): boolean {
        return NOISE_ENTRIES.has(name) || name.endsWith('.pyc');
}

const IMAGE_FORMATS: Array<{ mime: string; match: (b: Buffer) => boolean }> = [
        { mime: 'image/png', match: b => b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
        { mime: 'image/jpeg', match: b => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
        { mime: 'image/gif', match: b => b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('latin1')) },
        { mime: 'image/webp', match: b => b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
        { mime: 'image/bmp', match: b => b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d }
];

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const VISION_LONG_EDGE = 1568;

export function detectImageMime(bytes: Buffer): string | undefined {
        for (const format of IMAGE_FORMATS) {
                if (format.match(bytes)) {
                        return format.mime;
                }
        }
        return undefined;
}

function imageDimensions(bytes: Buffer, mime: string): { width: number; height: number } | undefined {
        if (mime === 'image/png' && bytes.length >= 24) {
                return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
        }
        if (mime === 'image/gif' && bytes.length >= 10) {
                return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
        }
        if (mime === 'image/bmp' && bytes.length >= 26) {
                return { width: Math.abs(bytes.readInt32LE(18)), height: Math.abs(bytes.readInt32LE(22)) };
        }
        return undefined;
}

function estimatedImageTokens(dimensions: { width: number; height: number }): number {
        const longEdge = Math.max(dimensions.width, dimensions.height);
        const scale = longEdge > VISION_LONG_EDGE ? VISION_LONG_EDGE / longEdge : 1;
        return Math.ceil((Math.round(dimensions.width * scale) * Math.round(dimensions.height * scale)) / 750);
}

function fileExtension(name: string): string {
        const dot = name.lastIndexOf('.');
        const separator = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        return dot > separator ? name.slice(dot).toLowerCase() : '';
}

const IMAGE_LABELS: Record<string, string> = {
        'image/png': 'PNG',
        'image/jpeg': 'JPEG',
        'image/gif': 'GIF',
        'image/webp': 'WebP',
        'image/bmp': 'BMP'
};

function imageCaption(name: string, bytes: number, mime: string, dimensions: { width: number; height: number } | undefined): string {
        const parts = [`${name} is a ${IMAGE_LABELS[mime] ?? mime} image, ${formatSize(bytes)}`];
        if (dimensions && dimensions.width > 0 && dimensions.height > 0) {
                const downscaled = Math.max(dimensions.width, dimensions.height) > VISION_LONG_EDGE;
                parts.push(`${dimensions.width}x${dimensions.height}px${downscaled ? `, downscaled to a ${VISION_LONG_EDGE}px long edge on arrival` : ''}`);
                parts.push(`about ${estimatedImageTokens(dimensions)} tokens`);
        }
        parts.push('the bytes travel as a picture, not as text');
        return `${parts.join(', ')}. It is attached to this reply: look at it here, do not re-read it.`;
}

function oversizedImageMessage(name: string, bytes: number): string {
        return `"${name}" is ${formatSize(bytes)}, over the ${formatSize(MAX_IMAGE_BYTES)} image limit, so it was not sent. Inlining it would spend a base64 blob on context. For a document page, render it at a lower dpi with render_pdf_pages_code. For anything else, downscale the file first, or pass encoding "base64" if you really want the raw string.`;
}

function rangedImageMessage(name: string): string {
        return `"${name}" is a binary image, so startLine/endLine do not apply to it. Call it without a line range to get the picture.`;
}

const BINARY_TEXT_ROUTES: Record<string, string> = {
        '.pdf': 'ocr_pdf_code extracts its text; render_pdf_pages_code returns its pages as pictures you can look at directly, which is the better route for a diagram or a layout.'
};

function binaryTextMessage(name: string): string {
        const route = BINARY_TEXT_ROUTES[fileExtension(name)];
        const why = `"${name}" is binary, not text, so reading it as a string returns compressed bytes rather than the document.`;
        if (!route) {
                return `${why} No tool here decodes this format; convert or extract it first.`;
        }
        return `${why} ${route}\n\n[@vscode-mcp: ${name} is unreadable as text — next call: ocr_pdf_code {"pdfPath": ${JSON.stringify(name)}}]`;
}

function formatSize(bytes: number): string {
        if (bytes < 1024) {
                return `${bytes} B`;
        }
        if (bytes < 1024 * 1024) {
                return `${(bytes / 1024).toFixed(1)} KB`;
        }
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(ms: number): string {
        const d = new Date(ms);
        const hh = String(d.getHours()).padStart(2, '0');
        const mm = String(d.getMinutes()).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${dd} ${hh}:${mm}`;
}

export function listingEntryLine(entry: { path: string; type: 'file' | 'directory'; size?: number; modified?: number }): string {
        if (entry.type === 'directory') {
                return `  ${entry.path}/`;
        }
        const size = typeof entry.size === 'number' ? formatSize(entry.size) : '';
        const modified = typeof entry.modified === 'number' ? formatDate(entry.modified) : '';
        const tail = [size, modified].filter(Boolean).join('  ');
        return tail ? `  ${entry.path}  ${tail}` : `  ${entry.path}`;
}

export type FileListingCallback = (path: string, recursive: boolean, workspace?: string) => Promise<FileListingResult>;

const DEFAULT_MAX_CHARACTERS = 100000;

export async function listWorkspaceFiles(workspacePath: string, recursive: boolean = false, workspace?: string): Promise<FileListingResult> {
    console.log(`[listWorkspaceFiles] Starting with path: ${workspacePath}, recursive: ${recursive}`);

    const targetUri = resolveInputPath(workspacePath, workspace);
    console.log(`[listWorkspaceFiles] Target URI: ${targetUri.fsPath}`);

    const owner = findOwningFolder(targetUri);
    const rootPrefix =
        owner && prefixDisplay()
            ? displayLabelFor(owner)
            : owner
                ? ''
                : targetUri.fsPath.replace(/\\/g, '/');

    async function processDirectory(dirUri: vscode.Uri, currentPath: string = ''): Promise<FileListingResult> {
        const entries = await vscode.workspace.fs.readDirectory(dirUri);
        const result: FileListingResult = [];

        for (const [name, type] of entries) {
            if (isNoiseEntry(name)) {
                continue;
            }

            const entryPath = currentPath ? `${currentPath}/${name}` : name;
            const itemType: 'file' | 'directory' = (type & vscode.FileType.Directory) ? 'directory' : 'file';
            const entry: FileListingResult[number] = { path: entryPath, type: itemType };

            if (itemType === 'file') {
                try {
                    const stat = await vscode.workspace.fs.stat(vscode.Uri.joinPath(dirUri, name));
                    entry.size = stat.size;
                    entry.modified = stat.mtime;
                } catch {
                }
            }

            result.push(entry);

            if (recursive && itemType === 'directory') {
                const subDirUri = vscode.Uri.joinPath(dirUri, name);
                const subEntries = await processDirectory(subDirUri, entryPath);
                result.push(...subEntries);
            }
        }

        return result;
    }

    try {
        const result = await processDirectory(targetUri, rootPrefix);
        console.log(`[listWorkspaceFiles] Found ${result.length} entries`);
        return result;
    } catch (error) {
        console.error('[listWorkspaceFiles] Error:', error);
        throw error;
    }
}

function assertNotWorkspaceRoot(uri: vscode.Uri, action: string): void {
	const target = path.resolve(uri.fsPath);
	for (const folder of listWorkspaceFolders()) {
		const root = path.resolve(folder.uri.fsPath);

		if (target === root || target.toLowerCase() === root.toLowerCase()) {
			throw new Error(`Refusing to ${action} the workspace root "${folder.name}" itself — pass a path inside it.`);
		}
	}
}

// Answered before the client's 30 s disconnect, so the model gets a reply.
const DELETE_CONFIRM_TIMEOUT_MS = CLIENT_BUDGET_MS - 2000;

async function confirmDeletion(target: string, isDir: boolean): Promise<true | false | 'timeout'> {
	const choice = 'Delete';
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), DELETE_CONFIRM_TIMEOUT_MS); });
	try {
		const answer = await Promise.race([
			Promise.resolve(vscode.window.showWarningMessage(
				`MCP: delete ${isDir ? 'directory ' : ''}"${target}"?`,
				{ modal: true, detail: `An MCP client asks to delete ${isDir ? 'this directory and everything in it' : 'this file'}. It goes to the trash.` },
				choice
			)),
			timeout
		]);
		return answer === 'timeout' ? 'timeout' : answer === choice;
	} catch {
		return false;
	} finally {
		if (timer) { clearTimeout(timer); }
	}
}

export async function readWorkspaceFile(
    workspacePath: string,
    encoding: string = 'utf-8',
    maxCharacters: number = DEFAULT_MAX_CHARACTERS,
    startLine: number = -1,
    endLine: number = -1,
    workspace?: string
): Promise<{ text: string; totalLines: number }> {
    console.log(`[readWorkspaceFile] Starting with path: ${workspacePath}, encoding: ${encoding}, maxCharacters: ${maxCharacters}, startLine: ${startLine}, endLine: ${endLine}`);

    const fileUri = resolveInputPath(workspacePath, workspace);
    console.log(`[readWorkspaceFile] File URI: ${fileUri.fsPath}`);

    try {

        const fileContent = await vscode.workspace.fs.readFile(fileUri);
        console.log(`[readWorkspaceFile] File read successfully, size: ${fileContent.byteLength} bytes`);

        if (encoding !== 'base64' && looksBinary(fileContent)) {
            throw new Error(binaryTextMessage(workspacePath));
        }

        if (encoding === 'base64') {

            if (maxCharacters > 0 && fileContent.byteLength > maxCharacters) {
                throw new Error(`File is ${fileContent.byteLength} bytes, over the ${maxCharacters} limit — base64 cannot be truncated; raise maxCharacters or pass 0 for no limit`);
            }

            if (startLine >= 0 || endLine >= 0) {
                console.warn(`[readWorkspaceFile] Line numbers specified for base64 encoding, ignoring`);
            }

            return { text: Buffer.from(fileContent).toString('base64'), totalLines: 0 };
        } else {

            const textDecoder = new TextDecoder(encoding);
            const decoded = textDecoder.decode(fileContent);
            const allLines = decoded.split('\n');
            let textContent = decoded;

            if (startLine >= 0 || endLine >= 0) {

                const effectiveStartLine = startLine >= 0 ? startLine : 0;
                const effectiveEndLine = endLine >= 0 ? Math.min(endLine, allLines.length - 1) : allLines.length - 1;

                if (effectiveStartLine >= allLines.length) {
                    throw new Error(`Start line ${effectiveStartLine + 1} is out of range (1-${allLines.length})`);
                }

                if (effectiveEndLine < effectiveStartLine) {
                    throw new Error(`End line ${effectiveEndLine + 1} is less than start line ${effectiveStartLine + 1}`);
                }

                textContent = allLines.slice(effectiveStartLine, effectiveEndLine + 1).join('\n');
                console.log(`[readWorkspaceFile] Returning lines ${effectiveStartLine + 1}-${effectiveEndLine + 1}, length: ${textContent.length} characters`);
            }

            if (maxCharacters > 0 && textContent.length > maxCharacters) {
                const note = `\n\n[File truncated: showing characters 1-${maxCharacters} of ${textContent.length}. Raise maxCharacters (0 = no limit) or use startLine/endLine to read specific sections.]`;
                textContent = textContent.slice(0, maxCharacters) + note;
            }

            return { text: textContent, totalLines: allLines.length };
        }
    } catch (error) {
        console.error('[readWorkspaceFile] Error:', error);
        throw error;
    }
}

export function registerFileTools(
    server: McpServer,
    fileListingCallback: FileListingCallback,

    clusterFolders?: () => { lines: string[]; windowsFooter: string } | undefined
): void {
    server.tool(
        'list_workspace_folders_code',
        `Lists every root folder open in the window with its 1-based index and name.

WHEN TO USE: multi-root workspaces. The names and indices returned here are the values accepted by the optional "workspace" parameter of path-based tools.

${WORKSPACE_PARAM_LONG_DESCRIPTION}`,
        {},
        async (): Promise<CallToolResult> => {
            const folders = listWorkspaceFolders();
            if (folders.length === 0) {
                return { content: [{ type: 'text', text: 'No workspace folder is open.' }] };
            }
            const cluster = clusterFolders?.();
            if (cluster) {

                const text = [
                    `Open workspace folders (${cluster.lines.length}, cluster-wide):`,
                    ...cluster.lines,
                    `Windows: ${cluster.windowsFooter}`
                ].join('\n');
                return { content: [{ type: 'text', text }] };
            }
            const lines = folders.map((f, i) => `${i + 1}. ${f.name} -> ${f.uri.fsPath}`);
            return { content: [{ type: 'text', text: `Open workspace folders (${folders.length}):\n${lines.join('\n')}` }] };
        }
    );

    server.tool(
        'list_files_code',
        `Explores directory structure in VS Code workspace.

WHEN TO USE: Understanding project structure, finding files before read/modify operations.

CRITICAL: NEVER set recursive=true on root directory (.) - output too large. Use recursive only on specific subdirectories.

Returns one line per entry: path, then size and last-modified for files. Start with path='.' to explore root, then dive into specific subdirectories with recursive=true. Supports pagination via limit/offset for large directories. Build noise (__pycache__, node_modules, .git, dist, out, virtualenvs) is skipped — you never need to list it.`,
        {
            path: z.string().optional().default('.').describe('The path to list files from'),
            recursive: z.boolean().optional().default(false).describe('Whether to list files recursively'),
            limit: z.number().optional().default(100).describe('Max entries to return (1-500, default 100) — pagination only kicks in when needed'),
            offset: z.number().optional().default(0).describe('Skip this many entries (pagination offset)'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ path, recursive = false, limit = 100, offset = 0, workspace }): Promise<CallToolResult> => {
            console.log(`[list_files] Tool called with path=${path}, recursive=${recursive}`);

            if (!fileListingCallback) {
                console.error('[list_files] File listing callback not set');
                throw new Error('File listing callback not set');
            }

            try {
                console.log('[list_files] Calling file listing callback');
                const raw = await fileListingCallback(path, recursive, workspace) as unknown as FileListingResult | { files: FileListingResult };
                const files: FileListingResult = Array.isArray(raw) ? raw : (raw as { files: FileListingResult }).files ?? (raw as unknown as FileListingResult);
                console.log(`[list_files] Callback returned ${files.length} items`);
                const total = files.length;
                const capped = Math.min(Math.max(limit, 1), 500);
                const slice = files.slice(offset, offset + capped);
                const more = offset + slice.length < total;
                const lines = slice.map(listingEntryLine).join('\n');
                const payload = more
                    ? `${lines}\n[${offset + slice.length}/${total} shown — call again with offset=${offset + slice.length} for more]`
                    : lines;

                const result: CallToolResult = {
                    content: [
                        {
                            type: 'text',
                            text: payload
                        }
                    ]
                };
                console.log('[list_files] Successfully completed');
                return result;
            } catch (error) {
                console.error('[list_files] Error in tool:', error);
                throw error;
            }
        }
    );

    server.tool(
        'read_file_code',
        `File contents with size limits and partial reading.

WHEN TO USE: reading code, config files, analyzing implementations.

Encoding: text encodings (utf-8, latin1, …); "base64" for the raw string. startLine/endLine (1-based) read a section of a large file.

Images: .png/.jpg/.gif/.webp/.bmp come back as a picture with pixel size and token cost.

A PDF, .docx or .zip is binary and refused: a PDF is read by ocr_pdf_code (text) or render_pdf_pages_code (page images).

Re-reading: a file read in the last 2 minutes comes back as a one-line notice. Ask again if you no longer have it.

No opener tool? get_agent_instructions_code returns the full guide.`,
        {
            path: z.string().describe('The path to the file to read'),
            encoding: z.string().optional().default('utf-8').describe('Encoding to convert the file content to a string. Use "base64" for base64-encoded string'),
            maxCharacters: z.number().optional().default(DEFAULT_MAX_CHARACTERS).describe('Maximum character count before truncation (default: 100,000). 0 disables the limit'),
            startLine: z.number().optional().default(-1).describe('The start line number (1-based, inclusive). Default: read from beginning, denoted by -1'),
            endLine: z.number().optional().default(-1).describe('The end line number (1-based, inclusive). Default: read to end, denoted by -1'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ path, encoding = 'utf-8', maxCharacters = DEFAULT_MAX_CHARACTERS, startLine = -1, endLine = -1, workspace }): Promise<CallToolResult> => {
            console.log(`[read_file] Tool called with path=${path}, encoding=${encoding}, maxCharacters=${maxCharacters}, startLine=${startLine}, endLine=${endLine}`);

            const zeroBasedStartLine = startLine > 0 ? startLine - 1 : startLine;
            const zeroBasedEndLine = endLine > 0 ? endLine - 1 : endLine;

            try {
                const cacheKey = `${workspace ?? ''}|${path}`;
                let fingerprint: string | undefined;
                try {
                    const stat = await vscode.workspace.fs.stat(resolveInputPath(path, workspace));
                    fingerprint = fileFingerprint({ size: stat.size, mtime: stat.mtime });
                } catch {
                }

                if (fingerprint) {
                    const notice = unchangedReadNotice(cacheKey, fingerprint, readCache, startLine, endLine);
                    if (notice) {
                        // A second request after this refusal means the content is gone from the client: serve it
                        readCache.clear();
                        const saved = repeatSavings();
                        trafficWriteLine(`read_file_code repeat refused path="${path}" startLine=${startLine} endLine=${endLine} — ${saved.refused} refused this session, ${saved.chars} characters not re-sent`);
                        return { content: [{ type: 'text', text: notice }] };
                    }
                }

                if (encoding === 'utf-8' && IMAGE_EXTENSIONS.has(fileExtension(path))) {
                    const bytes = Buffer.from(await vscode.workspace.fs.readFile(resolveInputPath(path, workspace)));
                    const mime = detectImageMime(bytes);
                    if (mime) {
                        if (startLine > 0 || endLine > 0) {
                            return { content: [{ type: 'text' as const, text: rangedImageMessage(path) }], isError: true };
                        }
                        if (bytes.length > MAX_IMAGE_BYTES) {
                            return { content: [{ type: 'text' as const, text: oversizedImageMessage(path, bytes.length) }], isError: true };
                        }
                        return {
                            content: [
                                { type: 'text' as const, text: imageCaption(path, bytes.length, mime, imageDimensions(bytes, mime)) },
                                { type: 'image' as const, data: bytes.toString('base64'), mimeType: mime }
                            ]
                        };
                    }
                }

                console.log('[read_file] Reading file');
                const read = await readWorkspaceFile(path, encoding, maxCharacters, zeroBasedStartLine, zeroBasedEndLine, workspace);
                const content = read.text;

                if (fingerprint && (content.length > 200 || (startLine > 0 || endLine > 0))) {
                    recordRead(readCache, cacheKey, fingerprint, content.length, read.totalLines, startLine, endLine);
                }

                const result: CallToolResult = {
                    content: [
                        {
                            type: 'text',
                            text: content
                        }
                    ]
                };
                console.log(`[read_file] File read successfully, length: ${content.length} characters`);
                return result;
            } catch (error) {
                console.error('[read_file] Error in tool:', error);
                throw error;
            }
        }
    );

    server.tool(
        'move_file_code',
        `Moves a file or directory to a new location using VS Code's WorkspaceEdit API.

WHEN TO USE: Reorganizing project structure, moving files between directories.

Uses refactoring, so all references to the moved file are updated across the workspace.`,
        {
            sourcePath: z.string().describe('The current path of the file or directory to move'),
            targetPath: z.string().describe('The new path where the file or directory should be moved to'),
            overwrite: z.boolean().optional().default(false).describe('Whether to overwrite if target already exists'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ sourcePath, targetPath, overwrite = false, workspace }): Promise<CallToolResult> => {
            console.log(`[move_file] Tool called with sourcePath=${sourcePath}, targetPath=${targetPath}, overwrite=${overwrite}`);

            const sourceUri = resolveInputPath(sourcePath, workspace);
            const targetUri = resolveInputPath(targetPath, workspace);
            assertNotWorkspaceRoot(sourceUri, 'move');

            try {
                console.log(`[move_file] Moving from ${sourceUri.fsPath} to ${targetUri.fsPath}`);

                const edit = new vscode.WorkspaceEdit();
                edit.renameFile(sourceUri, targetUri, { overwrite });

                const success = await vscode.workspace.applyEdit(edit);

                if (!success) {
                    throw new Error('Failed to apply file move operation; check if target and source are valid');
                }

                console.log('[move_file] File move completed successfully');

                const result: CallToolResult = {
                    content: [
                        {
                            type: 'text',
                            text: `Successfully moved ${sourcePath} to ${targetPath}`
                        }
                    ]
                };
                return result;
            } catch (error) {
                console.error('[move_file] Error in tool:', error);
                throw error;
            }
        }
    );

    server.tool(
        'rename_file_code',
        `Renames a file or directory using VS Code's WorkspaceEdit API.

WHEN TO USE: Renaming files to follow naming conventions, refactoring code.

Uses refactoring, so all references to the renamed file are updated across the workspace.`,
        {
            filePath: z.string().describe('The current path of the file or directory to rename'),
            newName: z.string().describe('The new name for the file or directory'),
            overwrite: z.boolean().optional().default(false).describe('Whether to overwrite if a file with the new name already exists'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ filePath, newName, overwrite = false, workspace }): Promise<CallToolResult> => {
            console.log(`[rename_file] Tool called with filePath=${filePath}, newName=${newName}, overwrite=${overwrite}`);

            const fileUri = resolveInputPath(filePath, workspace);
            assertNotWorkspaceRoot(fileUri, 'rename');
            const newFileUri = vscode.Uri.file(path.join(path.dirname(fileUri.fsPath), newName));

            try {
                console.log(`[rename_file] Renaming ${fileUri.fsPath} to ${newFileUri.fsPath}`);

                const edit = new vscode.WorkspaceEdit();
                edit.renameFile(fileUri, newFileUri, { overwrite });

                const success = await vscode.workspace.applyEdit(edit);

                if (!success) {
                    throw new Error('Failed to apply file rename operation; check if target and source are valid');
                }

                console.log('[rename_file] File rename completed successfully');

                const result: CallToolResult = {
                    content: [
                        {
                            type: 'text',
                            text: `Successfully renamed ${filePath} to ${newName}`
                        }
                    ]
                };
                return result;
            } catch (error) {
                console.error('[rename_file] Error in tool:', error);
                throw error;
            }
        }
    );

    server.tool(
        'delete_file_code',
        'Deletes a file inside the workspace (a directory needs recursive=true). The user approves in VS Code; it goes to the trash. Use instead of rm.',
        {
            path: z.string().describe('File or directory to delete'),
            recursive: z.boolean().optional().default(false).describe('Needed for a directory'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ path: target, recursive = false, workspace }): Promise<CallToolResult> => {
            const refuse = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });
            const uri = resolveInputPath(target, workspace, 'delete_file_code');
            if (!findOwningFolder(uri)) {
                return refuse(`Refusing to delete "${target}": it is outside the workspace folders. Nothing was deleted.`);
            }
            assertNotWorkspaceRoot(uri, 'delete');

            let stat: vscode.FileStat;
            try {
                stat = await vscode.workspace.fs.stat(uri);
            } catch {
                return refuse(`Nothing to delete: "${target}" does not exist.`);
            }
            const isDir = (stat.type & vscode.FileType.Directory) !== 0;
            if (isDir && !recursive) {
                return refuse(`"${target}" is a directory. Pass recursive=true to delete it and everything in it. Nothing was deleted.`);
            }

            const approved = await confirmDeletion(target, isDir);
            if (approved !== true) {
                return refuse(approved === 'timeout'
                    ? `Not deleted: nobody approved deleting "${target}" in VS Code in time. Ask the user to approve, then call again.`
                    : `Not deleted: the user declined deleting "${target}".`);
            }

            try {
                await vscode.workspace.fs.delete(uri, { recursive: isDir, useTrash: true });
            } catch (error) {
                return refuse(`Could not move "${target}" to the trash: ${error instanceof Error ? error.message : String(error)}. Nothing was deleted.`);
            }
            trafficWriteLine(`delete_file_code ${uri.fsPath}`);
            return { content: [{ type: 'text', text: `Deleted ${target}${isDir ? ' (directory)' : ''}. It is in the trash if it needs restoring.` }] };
        }
    );

    server.tool(
        'copy_file_code',
        `Copies a file to a new location.

WHEN TO USE: Creating backups, duplicating files for testing, creating template files.

LIMITATION: Only works for files, not directories.`,
        {
            sourcePath: z.string().describe('The path of the file to copy'),
            targetPath: z.string().describe('The path where the copy should be created'),
            overwrite: z.boolean().optional().default(false).describe('Whether to overwrite if target already exists'),
            workspace: z.string().optional().describe(WORKSPACE_PARAM_DESCRIPTION)
        },
        async ({ sourcePath, targetPath, overwrite = false, workspace }): Promise<CallToolResult> => {
            console.log(`[copy_file] Tool called with sourcePath=${sourcePath}, targetPath=${targetPath}, overwrite=${overwrite}`);

            const sourceUri = resolveInputPath(sourcePath, workspace);
            const targetUri = resolveInputPath(targetPath, workspace);

            try {
                console.log(`[copy_file] Copying from ${sourceUri.fsPath} to ${targetUri.fsPath}`);

                let targetExists = false;
                try {
                    await vscode.workspace.fs.stat(targetUri);
                    targetExists = true;
                } catch (error) {

                    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {

                        targetExists = false;
                    } else {

                        throw error;
                    }
                }

                if (targetExists && !overwrite) {
                    throw new Error(`Target file ${targetPath} already exists. Use overwrite=true to overwrite.`);
                }

                const fileContent = await vscode.workspace.fs.readFile(sourceUri);

                await vscode.workspace.fs.writeFile(targetUri, fileContent);

                console.log('[copy_file] File copy completed successfully');

                const result: CallToolResult = {
                    content: [
                        {
                            type: 'text',
                            text: `Successfully copied ${sourcePath} to ${targetPath}`
                        }
                    ]
                };
                return result;
            } catch (error) {
                console.error('[copy_file] Error in tool:', error);
                throw error;
            }
        }
    );
}