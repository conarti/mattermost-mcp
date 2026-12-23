import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND } from "../authentication/constants.js";
import { MattermostClient, MattermostRequestError } from "../client.js";
import { DownloadFileArgs, FileInfo, GetFileInfoArgs, UploadFileArgs, UploadFileStreamInput } from "../types.js";
import { createErrorResult } from "./errorResult.js";
import { isValidMattermostId } from "./mattermostId.js";
import { formatFile } from "./postFormatting.js";

export const DOWNLOAD_DIRECTORY_NAME = "mattermost-mcp";
export const PARTIAL_FILE_SUFFIX = ".part";
export const INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
/** Только растровые форматы: SVG и редкие типы клиенты MCP отвергают */
export const INLINE_IMAGE_MIME_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const MAX_POST_ATTACHMENTS = 5;
export const INVALID_FILE_ID_MESSAGE = "Invalid file_id: expected a 26-character Mattermost id";
export const INVALID_CHANNEL_ID_MESSAGE = "Invalid channel_id: expected a 26-character Mattermost id";
export const INVALID_FILE_IDS_MESSAGE = "Invalid file_ids: expected an array of 26-character Mattermost ids";
export const INVALID_FILE_PATHS_MESSAGE = "Invalid file_paths: expected an array of local file paths";
export const INVALID_FILE_PATH_MESSAGE = "Invalid file_path: expected a non-empty string";
export const INVALID_FILENAME_MESSAGE = "Invalid filename: expected a single file name without path separators";
export const TOO_MANY_ATTACHMENTS_MESSAGE = `Too many attachments: Mattermost allows at most ${MAX_POST_ATTACHMENTS} files per post`;
export const MISSING_UPLOADED_FILE_INFO_MESSAGE = "Failed to upload file: server response did not include file metadata";
export const INLINE_SKIPPED_SIZE_REASON = "Inline skipped: file is larger than 1 MB";
export const INLINE_SKIPPED_READ_FAILED_REASON = "Inline skipped: the saved file could not be read";

const FILE_NOT_FOUND_ERROR_CODE = "ENOENT";
const NOT_FOUND_ERROR_CODES = ["ENOENT", "ENOTDIR"];
const PERMISSION_DENIED_ERROR_CODES = ["EACCES", "EPERM"];
const HOME_DIRECTORY_SHORTCUT = "~";
const HOME_DIRECTORY_PREFIXES = ["~/", "~\\"];
const PATH_SEPARATOR_PATTERN = /[\\/]/;
const TRAILING_SEPARATORS_PATTERN = /[\\/]+$/;
const NAMES_OUTSIDE_DIRECTORY = ["", ".", ".."];

export function createInlineSkippedTypeReason(mimeType: string): string {
  return `Inline skipped: ${mimeType} is not one of ${INLINE_IMAGE_MIME_TYPES.join(", ")}`;
}

export function createFileNotFoundMessage(fileId: string): string {
  return `File ${fileId} not found or not accessible`;
}

export function createFileForbiddenMessage(fileId: string): string {
  return `No permission to access file ${fileId}`;
}

export function createLocalFileNotFoundMessage(filePath: string): string {
  return `Local file not found: ${filePath}`;
}

export function createNotRegularFileMessage(filePath: string): string {
  return `Path is not a regular file: ${filePath}`;
}

export function createLocalFilePermissionDeniedMessage(filePath: string): string {
  return `No permission to read local file: ${filePath}`;
}

/** Операции с диском после скачивания, подменяются в тестах без глобальных моков */
export interface DownloadFileSystem {
  rm(path: string, options: { force: boolean }): Promise<void>;
  stat(path: string): Promise<{ size: number; isDirectory(): boolean }>;
  readFile(path: string): Promise<Buffer>;
}

export interface DownloadFileDependencies {
  temporaryDirectory: string;
  homeDirectory: string;
  cwd: string;
  fileSystem?: DownloadFileSystem;
}

/** Операции чтения локального файла перед загрузкой, подменяются в тестах */
export interface UploadFileSystem {
  stat(path: string): Promise<{ size: number; isFile(): boolean; isDirectory(): boolean }>;
  access(path: string, mode?: number): Promise<void>;
  createReadStream(path: string, options?: { start?: number; end?: number }): NodeJS.ReadableStream;
}

export interface UploadFileDependencies {
  homeDirectory: string;
  cwd: string;
  fileSystem?: UploadFileSystem;
}

const NODE_FILE_SYSTEM: DownloadFileSystem = { rm, stat, readFile };
const NODE_UPLOAD_FILE_SYSTEM: UploadFileSystem = {
  stat,
  access,
  createReadStream: (path, options) => createReadStream(path, options),
};

export function createDefaultUploadFileDependencies(): UploadFileDependencies {
  return {
    homeDirectory: homedir(),
    cwd: process.cwd(),
  };
}

export type InlineImageDecision = { inline: true } | { inline: false; reason: string };

export interface DownloadTargetOptions {
  outputPath?: string;
  fileInfo: Pick<FileInfo, "id" | "name">;
  temporaryDirectory: string;
  homeDirectory: string;
  cwd: string;
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

export const getFileInfoTool: Tool = {
  name: "mattermost_get_file_info",
  description: "Get metadata of a file attached to a Mattermost post: name, extension, size, MIME type, image width and height, post ID. File IDs come from file_ids and files in channel history and thread replies.",
  inputSchema: {
    type: "object",
    properties: {
      file_id: {
        type: "string",
        description: "The ID of the file (26 characters)",
      },
    },
    required: ["file_id"],
  },
};

export const downloadFileTool: Tool = {
  name: "mattermost_download_file",
  description: "Download a file attached to a Mattermost post to the local disk and return its absolute path and metadata. Without output_path the file is saved to the system temporary directory as mattermost-mcp/{file_id}_{name}. An existing file at the target path is overwritten. With inline=true a PNG, JPEG, GIF or WebP image up to 1 MB is also returned as image content; for other types or larger files the response explains why inline was skipped.",
  inputSchema: {
    type: "object",
    properties: {
      file_id: {
        type: "string",
        description: "The ID of the file (26 characters)",
      },
      output_path: {
        type: "string",
        description: "Where to save the file. An existing directory or a path ending with / or \\ is a directory: the file is saved inside it with its original name and missing directories are created. Any other path is the file path, missing parent directories are created. A leading ~ is expanded to the home directory, relative paths are resolved from the server working directory.",
      },
      inline: {
        type: "boolean",
        description: "If true, also return the image as image content when it is image/png, image/jpeg, image/gif or image/webp and not larger than 1 MB",
        default: false,
      },
    },
    required: ["file_id"],
  },
};

export const uploadFileTool: Tool = {
  name: "mattermost_upload_file",
  description:
    "Upload a local file to Mattermost for a channel and return its file ID and metadata (name, extension, size, MIME type, image width and height). " +
    "The returned id can be passed in file_ids of mattermost_post_message, mattermost_reply_to_thread or mattermost_edit_post. " +
    "A leading ~ in file_path is expanded to the home directory, relative paths are resolved from the server working directory.",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel where the file will be posted (26 characters)",
      },
      file_path: {
        type: "string",
        description: "Path to the local file to upload. A leading ~ expands to the home directory, relative paths resolve from the server working directory.",
      },
      filename: {
        type: "string",
        description: "Optional file name to use in Mattermost instead of the local file's basename (must not contain path separators)",
      },
    },
    required: ["channel_id", "file_path"],
  },
};

/** Имя с сервера сводится к basename, чтобы не выйти из папки назначения */
export function sanitizeFileName(name: string, fallback: string): string {
  const baseName = name.split(PATH_SEPARATOR_PATTERN).pop() ?? "";
  return NAMES_OUTSIDE_DIRECTORY.includes(baseName) ? fallback : baseName;
}

/** Раскрывается только ведущая ~ текущего пользователя, ~user остаётся как есть */
export function expandHomeDirectory(outputPath: string, homeDirectory: string): string {
  if (outputPath === HOME_DIRECTORY_SHORTCUT) {
    return homeDirectory;
  }
  const prefix = HOME_DIRECTORY_PREFIXES.find((homePrefix) => outputPath.startsWith(homePrefix));
  if (prefix === undefined) {
    return outputPath;
  }
  return join(homeDirectory, outputPath.slice(prefix.length));
}

function isErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

export async function resolveDownloadTarget(options: DownloadTargetOptions): Promise<string> {
  const { outputPath, fileInfo, temporaryDirectory, homeDirectory, cwd, stat: statPath = stat } = options;
  const fileName = sanitizeFileName(fileInfo.name, fileInfo.id);

  if (outputPath === undefined || outputPath === "") {
    return resolve(temporaryDirectory, DOWNLOAD_DIRECTORY_NAME, `${fileInfo.id}_${fileName}`);
  }

  const expandedPath = expandHomeDirectory(outputPath, homeDirectory);
  if (TRAILING_SEPARATORS_PATTERN.test(expandedPath)) {
    const directoryPath = expandedPath.replace(TRAILING_SEPARATORS_PATTERN, "");
    return join(resolve(cwd, directoryPath === "" ? expandedPath : directoryPath), fileName);
  }

  const absolutePath = resolve(cwd, expandedPath);
  try {
    const stats = await statPath(absolutePath);
    return stats.isDirectory() ? join(absolutePath, fileName) : absolutePath;
  } catch (error) {
    if (isErrorWithCode(error, FILE_NOT_FOUND_ERROR_CODE)) {
      return absolutePath;
    }
    throw error;
  }
}

export function decideInlineImage(mimeType: string, byteLength: number): InlineImageDecision {
  if (!INLINE_IMAGE_MIME_TYPES.includes(mimeType)) {
    return { inline: false, reason: createInlineSkippedTypeReason(mimeType) };
  }
  if (byteLength > INLINE_IMAGE_MAX_BYTES) {
    return { inline: false, reason: INLINE_SKIPPED_SIZE_REASON };
  }
  return { inline: true };
}

function describeFileError(error: unknown, fileId: string): string {
  if (error instanceof MattermostRequestError) {
    if (error.status === HTTP_STATUS_NOT_FOUND) {
      return createFileNotFoundMessage(fileId);
    }
    if (error.status === HTTP_STATUS_FORBIDDEN) {
      return createFileForbiddenMessage(fileId);
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export async function handleGetFileInfo(
  client: MattermostClient,
  args: GetFileInfoArgs
) {
  const { file_id } = args;
  if (!isValidMattermostId(file_id)) {
    return createErrorResult(INVALID_FILE_ID_MESSAGE);
  }

  try {
    const fileInfo = await client.getFileInfo(file_id);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...formatFile(fileInfo),
            ...(fileInfo.post_id ? { post_id: fileInfo.post_id } : {}),
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting file info:", error);
    return createErrorResult(describeFileError(error, file_id));
  }
}

export async function handleDownloadFile(
  client: MattermostClient,
  args: DownloadFileArgs,
  dependencies: DownloadFileDependencies = {
    temporaryDirectory: tmpdir(),
    homeDirectory: homedir(),
    cwd: process.cwd(),
  }
) {
  const { file_id, output_path, inline = false } = args;
  if (!isValidMattermostId(file_id)) {
    return createErrorResult(INVALID_FILE_ID_MESSAGE);
  }
  const { fileSystem = NODE_FILE_SYSTEM, ...directories } = dependencies;

  let partialPath: string | undefined;
  try {
    const fileInfo = await client.getFileInfo(file_id);
    let inlineDecision = inline ? decideInlineImage(fileInfo.mime_type, fileInfo.size) : undefined;
    const targetPath = await resolveDownloadTarget({
      outputPath: output_path,
      fileInfo: { id: file_id, name: fileInfo.name },
      ...directories,
      stat: fileSystem.stat,
    });
    await mkdir(dirname(targetPath), { recursive: true });

    /* Запись во временный файл и rename: при сбое старый файл по тому же пути не тронут, параллельные загрузки не пересекаются */
    partialPath = `${targetPath}.${randomUUID()}${PARTIAL_FILE_SUFFIX}`;
    const body = await client.downloadFile(file_id);
    await pipeline(body, createWriteStream(partialPath));
    await rename(partialPath, targetPath);
    partialPath = undefined;

    let imageData: string | undefined;
    if (inlineDecision?.inline) {
      try {
        const actualSize = (await fileSystem.stat(targetPath)).size;
        if (actualSize > INLINE_IMAGE_MAX_BYTES) {
          inlineDecision = { inline: false, reason: INLINE_SKIPPED_SIZE_REASON };
        } else {
          imageData = (await fileSystem.readFile(targetPath)).toString("base64");
        }
      } catch (error) {
        /* Файл уже сохранён, поэтому сбой чтения для inline не должен превращать успех в ошибку */
        console.error("Error reading file for inline:", error);
        inlineDecision = { inline: false, reason: INLINE_SKIPPED_READ_FAILED_REASON };
      }
    }

    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      {
        type: "text",
        text: JSON.stringify({
          path: targetPath,
          id: fileInfo.id,
          name: fileInfo.name,
          size: fileInfo.size,
          mime_type: fileInfo.mime_type,
          ...(inlineDecision && !inlineDecision.inline ? { inline_skipped_reason: inlineDecision.reason } : {}),
        }, null, 2),
      },
    ];
    if (imageData !== undefined) {
      content.push({ type: "image", data: imageData, mimeType: fileInfo.mime_type });
    }

    return { content };
  } catch (error) {
    if (partialPath !== undefined) {
      await fileSystem.rm(partialPath, { force: true }).catch(() => undefined);
    }
    console.error("Error downloading file:", error);
    return createErrorResult(describeFileError(error, file_id));
  }
}

export function isValidExplicitFileName(fileName: unknown): fileName is string {
  return (
    typeof fileName === "string" &&
    !PATH_SEPARATOR_PATTERN.test(fileName) &&
    !NAMES_OUTSIDE_DIRECTORY.includes(fileName)
  );
}

export async function prepareLocalFileForUpload(
  filePath: unknown,
  explicitFileName: unknown,
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
): Promise<{ ok: true; file: UploadFileStreamInput } | { ok: false; error: string }> {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    return { ok: false, error: INVALID_FILE_PATH_MESSAGE };
  }
  if (explicitFileName !== undefined && !isValidExplicitFileName(explicitFileName)) {
    return { ok: false, error: INVALID_FILENAME_MESSAGE };
  }

  const { homeDirectory, cwd, fileSystem = NODE_UPLOAD_FILE_SYSTEM } = dependencies;
  const expandedPath = expandHomeDirectory(filePath, homeDirectory);
  const resolvedPath = resolve(cwd, expandedPath);

  let stats: { size: number; isFile(): boolean; isDirectory(): boolean };
  try {
    stats = await fileSystem.stat(resolvedPath);
  } catch (error) {
    if (NOT_FOUND_ERROR_CODES.some((code) => isErrorWithCode(error, code))) {
      return { ok: false, error: createLocalFileNotFoundMessage(filePath) };
    }
    if (PERMISSION_DENIED_ERROR_CODES.some((code) => isErrorWithCode(error, code))) {
      return { ok: false, error: createLocalFilePermissionDeniedMessage(filePath) };
    }
    throw error;
  }

  if (!stats.isFile()) {
    return { ok: false, error: createNotRegularFileMessage(filePath) };
  }

  try {
    await fileSystem.access(resolvedPath, fsConstants.R_OK);
  } catch (error) {
    if (NOT_FOUND_ERROR_CODES.some((code) => isErrorWithCode(error, code))) {
      return { ok: false, error: createLocalFileNotFoundMessage(filePath) };
    }
    if (PERMISSION_DENIED_ERROR_CODES.some((code) => isErrorWithCode(error, code))) {
      return { ok: false, error: createLocalFilePermissionDeniedMessage(filePath) };
    }
    throw error;
  }

  const resolvedName = explicitFileName ?? basename(resolvedPath);
  if (!isValidExplicitFileName(resolvedName)) {
    return { ok: false, error: createNotRegularFileMessage(filePath) };
  }

  return {
    ok: true,
    file: {
      fileName: resolvedName,
      byteLength: stats.size,
      createStream: () =>
        stats.size === 0
          ? Readable.from([], { objectMode: false })
          : fileSystem.createReadStream(resolvedPath, { start: 0, end: stats.size - 1 }),
    },
  };
}

export async function prepareLocalFilesForUpload(
  filePaths: readonly unknown[],
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
): Promise<{ ok: true; files: UploadFileStreamInput[] } | { ok: false; error: string }> {
  const files: UploadFileStreamInput[] = [];
  for (const filePath of filePaths) {
    const prepared = await prepareLocalFileForUpload(filePath, undefined, dependencies);
    if (!prepared.ok) {
      return prepared;
    }
    files.push(prepared.file);
  }
  return { ok: true, files };
}

export async function uploadPreparedFiles(
  client: MattermostClient,
  channelId: string,
  files: readonly UploadFileStreamInput[]
): Promise<FileInfo[]> {
  const uploadedFiles = await client.uploadFiles(channelId, files);
  if (uploadedFiles.length !== files.length) {
    throw new Error(MISSING_UPLOADED_FILE_INFO_MESSAGE);
  }
  return uploadedFiles;
}

export async function handleUploadFile(
  client: MattermostClient,
  args: UploadFileArgs,
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
) {
  const { channel_id, file_path, filename } = args;
  if (!isValidMattermostId(channel_id)) {
    return createErrorResult(INVALID_CHANNEL_ID_MESSAGE);
  }

  let prepared;
  try {
    prepared = await prepareLocalFileForUpload(file_path, filename, dependencies);
  } catch (error) {
    console.error("Error preparing file for upload:", error);
    return createErrorResult(error instanceof Error ? error.message : String(error));
  }
  if (!prepared.ok) {
    return createErrorResult(prepared.error);
  }

  try {
    const [fileInfo] = await uploadPreparedFiles(client, channel_id, [prepared.file]);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(formatFile(fileInfo), null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error uploading file:", error);
    return createErrorResult(error instanceof Error ? error.message : String(error));
  }
}
