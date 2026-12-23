import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND } from "../authentication/constants.js";
import { MattermostClient, MattermostRequestError } from "../client.js";
import { 
  PostMessageArgs, 
  ReplyToThreadArgs, 
  AddReactionArgs, 
  GetThreadRepliesArgs,
  GetPostArgs,
  EditPostArgs
} from "../types.js";
import { createErrorResult } from "./errorResult.js";
import {
  INVALID_CHANNEL_ID_MESSAGE,
  INVALID_FILE_IDS_MESSAGE,
  INVALID_FILE_ID_MESSAGE,
  INVALID_FILE_PATHS_MESSAGE,
  MAX_POST_ATTACHMENTS,
  TOO_MANY_ATTACHMENTS_MESSAGE,
  UploadFileDependencies,
  createDefaultUploadFileDependencies,
  prepareLocalFilesForUpload,
  uploadPreparedFiles,
} from "./files.js";
import { isValidMattermostId } from "./mattermostId.js";
import { formatPostAttachments } from "./postFormatting.js";

export const INVALID_POST_ID_MESSAGE = "Invalid post_id: expected a 26-character Mattermost id";
export const INVALID_MESSAGE_MESSAGE = "Invalid message: expected a string";
export const EMPTY_MESSAGE_WITHOUT_ATTACHMENTS_MESSAGE = "Message text is required when no attachments are provided";
export const EDIT_POST_FORBIDDEN_HINT =
  "Only the post author or a user with permission to edit others' posts can edit this post.";

export function createPostNotFoundMessage(postId: string): string {
  return `Post ${postId} not found or not accessible`;
}

export function formatUploadedFileIdsSuffix(uploadedFileIds: readonly string[]): string {
  return uploadedFileIds.length === 0 ? "" : ` (uploaded file_ids: ${uploadedFileIds.join(", ")})`;
}

function validateAttachmentInputs(
  fileIds: unknown,
  filePaths: unknown
): { ok: true; baseFileIds: string[] | undefined; filePaths: unknown[] } | { ok: false; error: string } {
  let baseFileIds: string[] | undefined;
  if (fileIds !== undefined) {
    if (!Array.isArray(fileIds)) {
      return { ok: false, error: INVALID_FILE_IDS_MESSAGE };
    }
    for (const fileId of fileIds) {
      if (typeof fileId !== "string" || !isValidMattermostId(fileId)) {
        return { ok: false, error: INVALID_FILE_ID_MESSAGE };
      }
    }
    baseFileIds = Array.from(new Set(fileIds));
  }

  if (filePaths !== undefined && !Array.isArray(filePaths)) {
    return { ok: false, error: INVALID_FILE_PATHS_MESSAGE };
  }

  return {
    ok: true,
    baseFileIds,
    filePaths: filePaths ?? [],
  };
}

// Tool definition for posting a message
export const postMessageTool: Tool = {
  name: "mattermost_post_message",
  description:
    "Post a new message to a Mattermost channel, optionally attaching local files (file_paths) or already uploaded file IDs (file_ids)",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel to post to (26 characters)",
      },
      message: {
        type: "string",
        description: "The message text to post. Optional when file_paths or file_ids is non-empty.",
      },
      file_paths: {
        type: "array",
        items: { type: "string" },
        description:
          "Local file paths to upload and attach (up to 5 files per post). A leading ~ expands to the home directory, relative paths resolve from the server working directory.",
      },
      file_ids: {
        type: "array",
        items: { type: "string" },
        description: "IDs of already uploaded Mattermost files to attach (up to 5 files per post)",
      },
    },
    required: ["channel_id"],
  },
};

// Tool definition for replying to a thread
export const replyToThreadTool: Tool = {
  name: "mattermost_reply_to_thread",
  description:
    "Reply to a specific message thread in Mattermost, optionally attaching local files (file_paths) or already uploaded file IDs (file_ids)",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel containing the thread (26 characters)",
      },
      post_id: {
        type: "string",
        description: "The ID of the parent message to reply to (26 characters)",
      },
      message: {
        type: "string",
        description: "The reply text. Optional when file_paths or file_ids is non-empty.",
      },
      file_paths: {
        type: "array",
        items: { type: "string" },
        description:
          "Local file paths to upload and attach (up to 5 files per post). A leading ~ expands to the home directory, relative paths resolve from the server working directory.",
      },
      file_ids: {
        type: "array",
        items: { type: "string" },
        description: "IDs of already uploaded Mattermost files to attach (up to 5 files per post)",
      },
    },
    required: ["channel_id", "post_id"],
  },
};

// Tool definition for adding a reaction
export const addReactionTool: Tool = {
  name: "mattermost_add_reaction",
  description: "Add a reaction emoji to a message",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel containing the message",
      },
      post_id: {
        type: "string",
        description: "The ID of the message to react to",
      },
      emoji_name: {
        type: "string",
        description: "The name of the emoji reaction (without colons)",
      },
    },
    required: ["channel_id", "post_id", "emoji_name"],
  },
};

// Tool definition for getting thread replies
export const getThreadRepliesTool: Tool = {
  name: "mattermost_get_thread_replies",
  description: "Get all replies in a message thread",
  inputSchema: {
    type: "object",
    properties: {
      channel_id: {
        type: "string",
        description: "The ID of the channel containing the thread",
      },
      post_id: {
        type: "string",
        description: "The ID of the parent message",
      },
    },
    required: ["channel_id", "post_id"],
  },
};

async function createPostWithAttachments(
  client: MattermostClient,
  options: {
    channelId: string;
    message?: string;
    rootId?: string;
    fileIds?: string[];
    filePaths?: string[];
    errorLogPrefix: string;
  },
  dependencies: UploadFileDependencies
): Promise<{ ok: true; post: Awaited<ReturnType<MattermostClient["createPost"]>> } | { ok: false; result: ReturnType<typeof createErrorResult> }> {
  const { channelId, message, rootId, fileIds, filePaths, errorLogPrefix } = options;
  if (!isValidMattermostId(channelId)) {
    return { ok: false, result: createErrorResult(INVALID_CHANNEL_ID_MESSAGE) };
  }
  if (rootId !== undefined && !isValidMattermostId(rootId)) {
    return { ok: false, result: createErrorResult(INVALID_POST_ID_MESSAGE) };
  }
  if (message !== undefined && typeof message !== "string") {
    return { ok: false, result: createErrorResult(INVALID_MESSAGE_MESSAGE) };
  }

  const attachmentInputs = validateAttachmentInputs(fileIds, filePaths);
  if (!attachmentInputs.ok) {
    return { ok: false, result: createErrorResult(attachmentInputs.error) };
  }

  const baseFileIds = attachmentInputs.baseFileIds ?? [];
  const totalRequestedAttachments = baseFileIds.length + attachmentInputs.filePaths.length;
  const hasAttachments = totalRequestedAttachments > 0;

  if (!hasAttachments) {
    if (typeof message !== "string") {
      return { ok: false, result: createErrorResult(INVALID_MESSAGE_MESSAGE) };
    }
    if (message === "") {
      return { ok: false, result: createErrorResult(EMPTY_MESSAGE_WITHOUT_ATTACHMENTS_MESSAGE) };
    }
  }

  if (totalRequestedAttachments > MAX_POST_ATTACHMENTS) {
    return { ok: false, result: createErrorResult(TOO_MANY_ATTACHMENTS_MESSAGE) };
  }

  let preparedFiles;
  try {
    preparedFiles = await prepareLocalFilesForUpload(attachmentInputs.filePaths, dependencies);
  } catch (error) {
    console.error(`${errorLogPrefix}:`, error);
    return { ok: false, result: createErrorResult(error instanceof Error ? error.message : String(error)) };
  }
  if (!preparedFiles.ok) {
    return { ok: false, result: createErrorResult(preparedFiles.error) };
  }

  let uploadedFileIds: string[] = [];
  try {
    if (preparedFiles.files.length > 0) {
      const uploadedFiles = await uploadPreparedFiles(client, channelId, preparedFiles.files);
      uploadedFileIds = uploadedFiles.map((file) => file.id);
    }

    const finalFileIds = Array.from(new Set([...baseFileIds, ...uploadedFileIds]));
    const post = await client.createPost(
      channelId,
      message ?? "",
      rootId,
      finalFileIds.length > 0 ? finalFileIds : undefined
    );
    return { ok: true, post };
  } catch (error) {
    console.error(`${errorLogPrefix}:`, error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      result: createErrorResult(`${errorMessage}${formatUploadedFileIdsSuffix(uploadedFileIds)}`),
    };
  }
}

// Tool handler for posting a message
export async function handlePostMessage(
  client: MattermostClient,
  args: PostMessageArgs,
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
) {
  const { channel_id, message, file_ids, file_paths } = args;
  const outcome = await createPostWithAttachments(
    client,
    {
      channelId: channel_id,
      message,
      fileIds: file_ids,
      filePaths: file_paths,
      errorLogPrefix: "Error posting message",
    },
    dependencies
  );
  if (!outcome.ok) {
    return outcome.result;
  }

  const response = outcome.post;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          id: response.id,
          channel_id: response.channel_id,
          message: response.message,
          create_at: new Date(response.create_at).toISOString(),
          ...formatPostAttachments(response),
        }, null, 2),
      },
    ],
  };
}

// Tool handler for replying to a thread
export async function handleReplyToThread(
  client: MattermostClient,
  args: ReplyToThreadArgs,
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
) {
  const { channel_id, post_id, message, file_ids, file_paths } = args;
  const outcome = await createPostWithAttachments(
    client,
    {
      channelId: channel_id,
      message,
      rootId: post_id,
      fileIds: file_ids,
      filePaths: file_paths,
      errorLogPrefix: "Error replying to thread",
    },
    dependencies
  );
  if (!outcome.ok) {
    return outcome.result;
  }

  const response = outcome.post;
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          id: response.id,
          channel_id: response.channel_id,
          root_id: response.root_id,
          message: response.message,
          create_at: new Date(response.create_at).toISOString(),
          ...formatPostAttachments(response),
        }, null, 2),
      },
    ],
  };
}

// Tool handler for adding a reaction
export async function handleAddReaction(
  client: MattermostClient,
  args: AddReactionArgs
) {
  const { post_id, emoji_name } = args;
  
  try {
    const response = await client.addReaction(post_id, emoji_name);
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            post_id: response.post_id,
            user_id: response.user_id,
            emoji_name: response.emoji_name,
            create_at: new Date(response.create_at).toISOString(),
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error adding reaction:", error);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        },
      ],
      isError: true,
    };
  }
}

// Tool handler for getting thread replies
export async function handleGetThreadReplies(
  client: MattermostClient,
  args: GetThreadRepliesArgs
) {
  const { post_id } = args;
  
  try {
    const response = await client.getPostThread(post_id);
    
    // Format the posts for better readability
    const formattedPosts = response.order.map(postId => {
      const post = response.posts[postId];
      return {
        id: post.id,
        user_id: post.user_id,
        message: post.message,
        create_at: new Date(post.create_at).toISOString(),
        root_id: post.root_id || null,
        ...formatPostAttachments(post),
      };
    });
    
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            posts: formattedPosts,
            root_post: response.posts[post_id] ? {
              id: response.posts[post_id].id,
              user_id: response.posts[post_id].user_id,
              message: response.posts[post_id].message,
              create_at: new Date(response.posts[post_id].create_at).toISOString(),
              ...formatPostAttachments(response.posts[post_id]),
            } : null,
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting thread replies:", error);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        },
      ],
      isError: true,
    };
  }
}

export const getPostTool: Tool = {
  name: "mattermost_get_post",
  description: "Get a single message by its ID, including edit time and attachments",
  inputSchema: {
    type: "object",
    properties: {
      post_id: {
        type: "string",
        description: "The ID of the message",
      },
    },
    required: ["post_id"],
  },
};

export const editPostTool: Tool = {
  name: "mattermost_edit_post",
  description:
    "Edit the text and/or file attachments of an existing message. " +
    'Mattermost marks an edited post as "Edited" for everyone in the channel. ' +
    "Only the post author or a user with permission to edit others' posts can edit it. " +
    "Passing only file_paths appends new files to the existing attachments; passing file_ids (including []) sets the base list of attachments to keep before appending file_paths.",
  inputSchema: {
    type: "object",
    properties: {
      post_id: {
        type: "string",
        description: "The ID of the message to edit (26 characters)",
      },
      message: {
        type: "string",
        description: "The new message text that replaces the current one. Omit when changing only attachments to keep the current text.",
      },
      file_paths: {
        type: "array",
        items: { type: "string" },
        description:
          "Local file paths to upload and attach (up to 5 files per post). Without file_ids, new files are appended to existing attachments.",
      },
      file_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Base list of Mattermost file IDs to keep on the post (pass [] to remove existing attachments, or combine with file_paths)",
      },
    },
    required: ["post_id"],
  },
};

function formatOptionalTimestamp(timestamp: number): string | null {
  return timestamp ? new Date(timestamp).toISOString() : null;
}

function describeGetPostError(error: unknown, postId: string): string {
  if (error instanceof MattermostRequestError && error.status === HTTP_STATUS_NOT_FOUND) {
    return createPostNotFoundMessage(postId);
  }
  return error instanceof Error ? error.message : String(error);
}

function describeEditPostError(error: unknown): string {
  if (error instanceof MattermostRequestError && error.status === HTTP_STATUS_FORBIDDEN) {
    return `${error.message} ${EDIT_POST_FORBIDDEN_HINT}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function handleGetPost(
  client: MattermostClient,
  args: GetPostArgs
) {
  const { post_id } = args;
  if (!isValidMattermostId(post_id)) {
    return createErrorResult(INVALID_POST_ID_MESSAGE);
  }

  try {
    const post = await client.getPost(post_id);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            id: post.id,
            channel_id: post.channel_id,
            user_id: post.user_id,
            message: post.message,
            create_at: new Date(post.create_at).toISOString(),
            edit_at: formatOptionalTimestamp(post.edit_at),
            root_id: post.root_id || null,
            ...formatPostAttachments(post),
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting post:", error);
    return createErrorResult(describeGetPostError(error, post_id));
  }
}

export async function handleEditPost(
  client: MattermostClient,
  args: EditPostArgs,
  dependencies: UploadFileDependencies = createDefaultUploadFileDependencies()
) {
  const { post_id, message, file_ids, file_paths } = args;
  if (!isValidMattermostId(post_id)) {
    return createErrorResult(INVALID_POST_ID_MESSAGE);
  }
  if (message !== undefined && typeof message !== "string") {
    return createErrorResult(INVALID_MESSAGE_MESSAGE);
  }

  const attachmentInputs = validateAttachmentInputs(file_ids, file_paths);
  if (!attachmentInputs.ok) {
    return createErrorResult(attachmentInputs.error);
  }

  const hasAttachmentUpdate =
    attachmentInputs.baseFileIds !== undefined || attachmentInputs.filePaths.length > 0;
  if (message === undefined && !hasAttachmentUpdate) {
    return createErrorResult(INVALID_MESSAGE_MESSAGE);
  }

  if (
    attachmentInputs.filePaths.length > MAX_POST_ATTACHMENTS ||
    (attachmentInputs.baseFileIds !== undefined &&
      attachmentInputs.baseFileIds.length + attachmentInputs.filePaths.length > MAX_POST_ATTACHMENTS)
  ) {
    return createErrorResult(TOO_MANY_ATTACHMENTS_MESSAGE);
  }

  let preparedFiles;
  try {
    preparedFiles = await prepareLocalFilesForUpload(attachmentInputs.filePaths, dependencies);
  } catch (error) {
    console.error("Error preparing files for edit post:", error);
    return createErrorResult(error instanceof Error ? error.message : String(error));
  }
  if (!preparedFiles.ok) {
    return createErrorResult(preparedFiles.error);
  }

  let uploadedFileIds: string[] = [];
  try {
    let baseFileIds = attachmentInputs.baseFileIds ?? [];
    if (preparedFiles.files.length > 0) {
      let existingPost;
      try {
        existingPost = await client.getPost(post_id);
      } catch (error) {
        console.error("Error getting post before uploading attachments:", error);
        return createErrorResult(describeGetPostError(error, post_id));
      }

      if (attachmentInputs.baseFileIds === undefined) {
        baseFileIds = Array.from(new Set(existingPost.file_ids ?? []));
      }
      /* Суммарный лимит с уже существующими вложениями проверяется до отправки файлов */
      if (baseFileIds.length + preparedFiles.files.length > MAX_POST_ATTACHMENTS) {
        return createErrorResult(TOO_MANY_ATTACHMENTS_MESSAGE);
      }

      const uploadedFiles = await uploadPreparedFiles(client, existingPost.channel_id, preparedFiles.files);
      uploadedFileIds = uploadedFiles.map((file) => file.id);
    }

    const finalFileIds = hasAttachmentUpdate
      ? Array.from(new Set([...baseFileIds, ...uploadedFileIds]))
      : undefined;
    const post = await client.patchPost(post_id, message, finalFileIds);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            id: post.id,
            message: post.message,
            edit_at: formatOptionalTimestamp(post.edit_at),
            ...formatPostAttachments(post),
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error editing post:", error);
    return createErrorResult(`${describeEditPostError(error)}${formatUploadedFileIdsSuffix(uploadedFileIds)}`);
  }
}
