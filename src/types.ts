// Type definitions for Mattermost API responses and MCP tool arguments

// Tool argument types
export interface ListChannelsArgs {
  limit?: number;
  page?: number;
  include_private?: boolean;
}

export interface PostMessageArgs {
  channel_id: string;
  message?: string;
  file_paths?: string[];
  file_ids?: string[];
}

export interface ReplyToThreadArgs {
  channel_id: string;
  post_id: string;
  message?: string;
  file_paths?: string[];
  file_ids?: string[];
}

export interface AddReactionArgs {
  channel_id: string;
  post_id: string;
  emoji_name: string;
}

export interface GetChannelHistoryArgs {
  channel_id: string;
  limit?: number;
  page?: number;
  since_date?: string;
  before_date?: string;
  before_post_id?: string;
  after_post_id?: string;
}

export interface GetThreadRepliesArgs {
  channel_id: string;
  post_id: string;
}

export interface GetUsersArgs {
  page?: number;
  limit?: number;
}

export interface GetUserProfileArgs {
  user_id: string;
}

export interface GetFileInfoArgs {
  file_id: string;
}

export interface DownloadFileArgs {
  file_id: string;
  output_path?: string;
  inline?: boolean;
}

export interface UploadFileArgs {
  channel_id: string;
  file_path: string;
  filename?: string;
}

export interface GetPostArgs {
  post_id: string;
}

export interface EditPostArgs {
  post_id: string;
  message?: string;
  file_paths?: string[];
  file_ids?: string[];
}

// Mattermost API response types
export interface Channel {
  id: string;
  team_id: string;
  display_name: string;
  name: string;
  type: string;
  header: string;
  purpose: string;
  create_at: number;
  update_at: number;
  delete_at: number;
  total_msg_count: number;
  creator_id: string;
}

export interface Post {
  id: string;
  create_at: number;
  update_at: number;
  delete_at: number;
  edit_at: number;
  user_id: string;
  channel_id: string;
  root_id: string;
  original_id: string;
  message: string;
  type: string;
  props: Record<string, any>;
  hashtags: string;
  pending_post_id: string;
  reply_count: number;
  file_ids?: string[];
  metadata?: PostMetadata;
}

export interface FileInfo {
  id: string;
  name: string;
  extension: string;
  size: number;
  mime_type: string;
  width?: number;
  height?: number;
  post_id?: string;
  create_at?: number;
}

export interface PostMetadata {
  files?: FileInfo[];
  [key: string]: unknown;
}

export interface User {
  id: string;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  nickname: string;
  position: string;
  roles: string;
  locale: string;
  timezone: Record<string, any>;
  is_bot: boolean;
  bot_description: string;
  create_at: number;
  update_at: number;
  delete_at: number;
}

export interface UserProfile extends User {
  last_picture_update: number;
  auth_service: string;
  email_verified: boolean;
  notify_props: Record<string, any>;
  props: Record<string, any>;
  terms_of_service_id: string;
  terms_of_service_create_at: number;
}

export interface Reaction {
  user_id: string;
  post_id: string;
  emoji_name: string;
  create_at: number;
}

export interface PostsResponse {
  posts: Record<string, Post>;
  order: string[];
  next_post_id: string;
  prev_post_id: string;
}

export interface ChannelsResponse {
  channels: Channel[];
  total_count: number;
}

export interface UsersResponse {
  users: User[];
  total_count: number;
}

export interface UploadFileStreamInput {
  fileName: string;
  byteLength: number;
  createStream: () => NodeJS.ReadableStream;
}

export interface UploadFilesResponse {
  file_infos: FileInfo[];
  client_ids?: string[];
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT';
  headers: Record<string, string>;
  body?: string | NodeJS.ReadableStream;
  signal?: AbortSignal;
  /** Без значения запрос следует редиректам, как в 1.1.2 */
  redirect?: 'follow' | 'manual' | 'error';
}

export interface HttpResponse {
  ok: boolean;
  status: number;
  statusText: string;
  json(): Promise<unknown>;
  text(): Promise<string>;
  /** Поток тела ответа, null только у ответов без тела */
  body: NodeJS.ReadableStream | null;
}

export type HttpFetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;
