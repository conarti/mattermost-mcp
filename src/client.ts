import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import fetch from 'node-fetch';
import { AuthenticationMode, Config, loadConfig } from './config.js';
import {
  AUTHENTICATION_ERROR_CODES,
  AUTHENTICATION_MODES,
  AUTHORIZATION_HEADER_NAME,
  BEARER_TOKEN_PREFIX,
  CONTENT_LENGTH_HEADER_NAME,
  CONTENT_TYPE_HEADER_NAME,
  CURRENT_USER_API_PATH,
  HTTP_GET_METHOD,
  HTTP_POST_METHOD,
  HTTP_PUT_METHOD,
  HTTP_STATUS_UNAUTHORIZED,
  JSON_CONTENT_TYPE,
  MULTIPART_FORM_DATA_CONTENT_TYPE_PREFIX,
} from './authentication/constants.js';
import { MattermostAuthenticationError, createStderrAuthenticationLogger } from './authentication/runtime.js';
import {
  BACKGROUND_CALL_CONTEXT,
  RequestCallContext,
  TokenProvider,
  createTokenProvider,
} from './authentication/session.js';
import {
  Channel,
  FileInfo,
  Post,
  User,
  UserProfile,
  Reaction,
  PostsResponse,
  ChannelsResponse,
  UsersResponse,
  UploadFileStreamInput,
  UploadFilesResponse,
  HttpFetch,
  HttpRequest,
  HttpResponse
} from './types.js';

const REQUEST_STILL_UNAUTHORIZED_MESSAGE = 'request still unauthorized after sign-in';
const UNAUTHORIZED_AFTER_SIGN_IN_STATUS_DESCRIPTION = `${HTTP_STATUS_UNAUTHORIZED} Unauthorized after sign-in`;
const REQUEST_CANCELLED_LOG_MESSAGE = 'caller cancelled, request not sent';
const REQUEST_CANCELLED_DESCRIPTION = 'request cancelled by caller';
const MULTIPART_BOUNDARY_PREFIX = '----mattermost-mcp-';
const MULTIPART_LINE_BREAK = '\r\n';
const OCTET_STREAM_CONTENT_TYPE = 'application/octet-stream';
const CURRENT_USER_FAILURE_MESSAGE = 'Failed to get current user';

const authenticationLogger = createStderrAuthenticationLogger();

/** Срезает обрамляющие пробелы и двоеточия (`:thumbsup:` -> `thumbsup`), сохраняя имена вроде `+1` */
function normalizeEmojiName(emojiName: string): string {
  return emojiName.trim().replace(/^:+|:+$/g, '');
}

function escapeMultipartHeaderParameter(value: string): string {
  return value.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
}

function buildMultipartUploadRequest(
  channelId: string,
  files: readonly UploadFileStreamInput[],
  boundary: string,
): { headers: Record<string, string>; body: NodeJS.ReadableStream } {
  const channelPart = Buffer.from(
    `--${boundary}${MULTIPART_LINE_BREAK}` +
      `Content-Disposition: form-data; name="channel_id"${MULTIPART_LINE_BREAK}${MULTIPART_LINE_BREAK}` +
      `${channelId.replace(/\r(?!\n)|(?<!\r)\n/g, MULTIPART_LINE_BREAK)}${MULTIPART_LINE_BREAK}`,
    'utf8',
  );
  const fileTrailer = Buffer.from(MULTIPART_LINE_BREAK, 'utf8');
  const closingPart = Buffer.from(`--${boundary}--${MULTIPART_LINE_BREAK}`, 'utf8');

  const preparedParts = files.map((file) => ({
    file,
    header: Buffer.from(
      `--${boundary}${MULTIPART_LINE_BREAK}` +
        `Content-Disposition: form-data; name="files"; filename="${escapeMultipartHeaderParameter(file.fileName)}"${MULTIPART_LINE_BREAK}` +
        `Content-Type: ${OCTET_STREAM_CONTENT_TYPE}${MULTIPART_LINE_BREAK}${MULTIPART_LINE_BREAK}`,
      'utf8',
    ),
  }));

  const contentLength =
    channelPart.byteLength +
    preparedParts.reduce((sum, { file, header }) => sum + header.byteLength + file.byteLength + fileTrailer.byteLength, 0) +
    closingPart.byteLength;

  const body = Readable.from(
    (async function* (): AsyncGenerator<Buffer> {
      yield channelPart;
      for (const { file, header } of preparedParts) {
        yield header;
        let yieldedBytes = 0;
        if (file.byteLength > 0) {
          for await (const chunk of file.createStream()) {
            const bufferChunk = Buffer.isBuffer(chunk)
              ? chunk
              : typeof chunk === 'string'
                ? Buffer.from(chunk, 'utf8')
                : Buffer.from(chunk as Uint8Array);
            yieldedBytes += bufferChunk.byteLength;
            yield bufferChunk;
          }
        }
        if (yieldedBytes !== file.byteLength) {
          throw new Error(`File size changed during upload of ${file.fileName}`);
        }
        yield fileTrailer;
      }
      yield closingPart;
    })(),
    { objectMode: false },
  );

  return {
    headers: {
      [CONTENT_TYPE_HEADER_NAME]: `${MULTIPART_FORM_DATA_CONTENT_TYPE_PREFIX}${boundary}`,
      [CONTENT_LENGTH_HEADER_NAME]: contentLength.toString(),
    },
    body,
  };
}

const nodeFetchImplementation: HttpFetch = (url, request) =>
  fetch(url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    ...(request.redirect === undefined ? {} : { redirect: request.redirect }),
  });

export interface MattermostClientDependencies {
  config?: Config;
  tokenProvider?: TokenProvider;
  fetchImplementation?: HttpFetch;
  callContext?: RequestCallContext;
  createMultipartBoundary?: () => string;
}

interface CachedCurrentUser {
  readonly token: string;
  readonly userId: string;
}

interface CurrentUserCache {
  current?: CachedCurrentUser;
}

interface MattermostRequestOptions {
  method: HttpRequest['method'];
  url: string;
  body?: unknown;
  /** Фабрика потокового тела и заголовков: создаётся заново при повторе после 401 */
  createRawRequest?: () => { headers: Record<string, string>; body: NodeJS.ReadableStream };
  /** Асинхронная подготовка JSON-тела под конкретный токен, включая повтор после 401 */
  prepareBodyForToken?: (
    token: string,
  ) => Promise<{ ok: true; body: unknown } | { ok: false; unauthorizedResponse: HttpResponse }>;
  failureMessage: string;
  includeResponseBodyInError: boolean;
  /** Статус ответа и тело ошибки в stderr, как делал getChannels в 1.1.2 */
  logResponseDiagnostics?: boolean;
  /** Без значения запрос объявляет JSON тело, как все запросы 1.1.2 */
  sendJsonContentType?: boolean;
}

/** Ошибка ответа Mattermost со статусом, текст сообщения прежний */
export class MattermostRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class MattermostClient {
  private readonly config: Config;
  private readonly tokenProvider: TokenProvider;
  private readonly fetchImplementation: HttpFetch;
  private readonly callContext: RequestCallContext;
  private readonly createMultipartBoundary: () => string;
  /** Кэш user_id текущего пользователя, привязанный к токену и разделяемый между представлениями withCallContext */
  private currentUserCache: CurrentUserCache = {};
  private baseUrl: string;
  private teamId: string;

  constructor(dependencies: MattermostClientDependencies = {}) {
    this.config = dependencies.config ?? loadConfig();
    this.fetchImplementation = dependencies.fetchImplementation ?? nodeFetchImplementation;
    this.tokenProvider = dependencies.tokenProvider ?? createTokenProvider(this.config, this.fetchImplementation);
    this.callContext = dependencies.callContext ?? BACKGROUND_CALL_CONTEXT;
    this.createMultipartBoundary = dependencies.createMultipartBoundary ?? (() => `${MULTIPART_BOUNDARY_PREFIX}${randomUUID()}`);
    this.baseUrl = this.config.mattermostUrl;
    this.teamId = this.config.teamId;
  }

  /** Представление клиента для одного вызова инструмента: общий провайдер токена и кэш пользователя, свой контекст */
  withCallContext(callContext: RequestCallContext): MattermostClient {
    const view = new MattermostClient({
      config: this.config,
      tokenProvider: this.tokenProvider,
      fetchImplementation: this.fetchImplementation,
      callContext,
      createMultipartBoundary: this.createMultipartBoundary,
    });
    view.currentUserCache = this.currentUserCache;
    return view;
  }

  get authenticationMode(): AuthenticationMode {
    return this.tokenProvider.mode;
  }

  /** Отмена вызова учитывается только в браузерном режиме: статический режим, как в 1.1.2, от неё не зависит */
  private get cancellationSignal(): AbortSignal | undefined {
    return this.tokenProvider.mode === AUTHENTICATION_MODES.BROWSER ? this.callContext.cancellationSignal : undefined;
  }

  private async request<ResponseBody>(options: MattermostRequestOptions): Promise<ResponseBody> {
    const { response } = await this.authorizedSend(options);
    return (await response.json()) as ResponseBody;
  }

  /** Тело отдаётся потоком без чтения в память, читает его вызывающий */
  private async requestBinary(options: MattermostRequestOptions): Promise<NodeJS.ReadableStream> {
    const { response } = await this.authorizedSend({ ...options, sendJsonContentType: false });
    if (response.body === null) {
      throw new Error(`${options.failureMessage}: empty response body`);
    }
    return response.body;
  }

  /** Ровно один повтор после 401: провайдер получает отвергнутый токен, в статическом режиме повтора нет */
  private async authorizedSend(options: MattermostRequestOptions): Promise<{ response: HttpResponse; token: string }> {
    let token = await this.tokenProvider.getToken(this.callContext);
    this.throwIfCallCancelled(options);
    let response = await this.sendWithPreparedBody(options, token);

    if (response.status === HTTP_STATUS_UNAUTHORIZED) {
      if (this.currentUserCache.current?.token === token) {
        this.currentUserCache.current = undefined;
      }
      const recoveredToken = await this.tokenProvider.recoverFromUnauthorized(token, this.callContext);
      if (recoveredToken === undefined) {
        throw await this.createFailureError(options, response);
      }
      /* Непрочитанное тело отвергнутого ответа держит соединение до сборки мусора */
      await response.text().catch(() => undefined);
      this.throwIfCallCancelled(options);
      token = recoveredToken;
      response = await this.sendWithPreparedBody(options, token);
      if (response.status === HTTP_STATUS_UNAUTHORIZED) {
        authenticationLogger(REQUEST_STILL_UNAUTHORIZED_MESSAGE);
        throw new MattermostAuthenticationError(
          AUTHENTICATION_ERROR_CODES.UNAUTHORIZED_AFTER_RETRY,
          `${options.failureMessage}: ${UNAUTHORIZED_AFTER_SIGN_IN_STATUS_DESCRIPTION}`,
        );
      }
    }

    if (!response.ok) {
      throw await this.createFailureError(options, response);
    }

    return { response, token };
  }

  private async sendWithPreparedBody(options: MattermostRequestOptions, token: string): Promise<HttpResponse> {
    if (options.prepareBodyForToken === undefined) {
      return this.send(options, token);
    }
    const prepared = await options.prepareBodyForToken(token);
    if (!prepared.ok) {
      return prepared.unauthorizedResponse;
    }
    this.throwIfCallCancelled(options);
    return this.send({ ...options, body: prepared.body }, token);
  }

  private async resolveCurrentUserIdForToken(
    token: string,
  ): Promise<{ ok: true; userId: string } | { ok: false; unauthorizedResponse: HttpResponse }> {
    if (this.currentUserCache.current?.token === token) {
      return { ok: true, userId: this.currentUserCache.current.userId };
    }

    this.currentUserCache.current = undefined;
    const currentUserOptions: MattermostRequestOptions = {
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}${CURRENT_USER_API_PATH}`,
      failureMessage: CURRENT_USER_FAILURE_MESSAGE,
      includeResponseBodyInError: false,
    };
    const response = await this.send(currentUserOptions, token);
    if (response.status === HTTP_STATUS_UNAUTHORIZED) {
      return { ok: false, unauthorizedResponse: response };
    }
    if (!response.ok) {
      throw await this.createFailureError(currentUserOptions, response);
    }

    const user = (await response.json()) as UserProfile;
    if (typeof user.id !== 'string' || user.id.length === 0) {
      throw new Error(`${CURRENT_USER_FAILURE_MESSAGE}: missing user id`);
    }
    this.currentUserCache.current = { token, userId: user.id };
    return { ok: true, userId: user.id };
  }

  /** Вход, дождавшийся отмены вызова, сохраняет токен в сессии, но действие вызова уже не отправляется */
  private throwIfCallCancelled(options: MattermostRequestOptions): void {
    if (this.cancellationSignal?.aborted) {
      authenticationLogger(REQUEST_CANCELLED_LOG_MESSAGE);
      throw new MattermostAuthenticationError(
        AUTHENTICATION_ERROR_CODES.REQUEST_CANCELLED,
        `${options.failureMessage}: ${REQUEST_CANCELLED_DESCRIPTION}`,
      );
    }
  }

  private async send(options: MattermostRequestOptions, token: string): Promise<HttpResponse> {
    const rawRequest = options.createRawRequest?.();
    const response = await this.fetchImplementation(options.url, {
      method: options.method,
      headers: {
        [AUTHORIZATION_HEADER_NAME]: `${BEARER_TOKEN_PREFIX}${token}`,
        ...(rawRequest !== undefined
          ? rawRequest.headers
          : options.sendJsonContentType === false
            ? {}
            : { [CONTENT_TYPE_HEADER_NAME]: JSON_CONTENT_TYPE }),
      },
      body: rawRequest !== undefined ? rawRequest.body : options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: this.cancellationSignal,
    });

    if (options.logResponseDiagnostics) {
      console.error(`Response status: ${response.status} ${response.statusText}`);
    }

    return response;
  }

  private async createFailureError(options: MattermostRequestOptions, response: HttpResponse): Promise<MattermostRequestError> {
    const failureDescription = `${options.failureMessage}: ${response.status} ${response.statusText}`;
    if (!options.includeResponseBodyInError) {
      return new MattermostRequestError(failureDescription, response.status);
    }

    const errorText = await response.text();
    if (options.logResponseDiagnostics) {
      console.error(`Error response body: ${errorText}`);
    }
    return new MattermostRequestError(`${failureDescription} - ${errorText}`, response.status);
  }

  async getChannels(limit: number = 100, page: number = 0): Promise<ChannelsResponse> {
    const url = new URL(`${this.baseUrl}/teams/${this.teamId}/channels`);
    url.searchParams.append('page', page.toString());
    url.searchParams.append('per_page', limit.toString());

    console.error(`Fetching channels from URL: ${url.toString()}`);

    try {
      /* API возвращает массив каналов, а ChannelsResponse ожидает объект со списком */
      const channelsArray = await this.request<Channel[] | ChannelsResponse>({
        method: HTTP_GET_METHOD,
        url: url.toString(),
        failureMessage: 'Failed to get channels',
        includeResponseBodyInError: true,
        logResponseDiagnostics: true,
      });

      console.error(`Response data type: ${typeof channelsArray}, isArray: ${Array.isArray(channelsArray)}`);

      if (Array.isArray(channelsArray)) {
        return {
          channels: channelsArray,
          total_count: channelsArray.length
        };
      }

      return channelsArray;
    } catch (error) {
      console.error(`Error fetching channels: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async getChannel(channelId: string): Promise<Channel> {
    return this.request<Channel>({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/channels/${channelId}`,
      failureMessage: 'Failed to get channel',
      includeResponseBodyInError: false,
    });
  }

  async createPost(channelId: string, message: string, rootId?: string, fileIds?: string[]): Promise<Post> {
    return this.request<Post>({
      method: HTTP_POST_METHOD,
      url: `${this.baseUrl}/posts`,
      body: {
        channel_id: channelId,
        message,
        root_id: rootId || '',
        ...(fileIds === undefined ? {} : { file_ids: fileIds }),
      },
      failureMessage: 'Failed to create post',
      includeResponseBodyInError: false,
    });
  }

  async getPostsForChannel(
    channelId: string,
    limit: number = 30,
    page: number = 0,
    options?: {
      /** Unix-время в миллисекундах */
      since?: number;
      before?: string;
      after?: string;
    }
  ): Promise<PostsResponse> {
    const url = new URL(`${this.baseUrl}/channels/${channelId}/posts`);
    url.searchParams.append('page', page.toString());
    url.searchParams.append('per_page', limit.toString());

    if (options?.since) {
      url.searchParams.append('since', options.since.toString());
    }
    if (options?.before) {
      url.searchParams.append('before', options.before);
    }
    if (options?.after) {
      url.searchParams.append('after', options.after);
    }

    return this.request<PostsResponse>({
      method: HTTP_GET_METHOD,
      url: url.toString(),
      failureMessage: 'Failed to get posts',
      includeResponseBodyInError: false,
    });
  }

  async getAllPostsForChannel(
    channelId: string,
    options?: {
      since?: number;
      before?: string;
      after?: string;
      /** По умолчанию без ограничения */
      maxPosts?: number;
    }
  ): Promise<PostsResponse> {
    const allPosts: Record<string, Post> = {};
    const allOrder: string[] = [];
    /* Максимум Mattermost API на одну страницу */
    const perPage = 200;
    let page = 0;
    let hasMore = true;
    const maxPosts = options?.maxPosts || Infinity;

    while (hasMore && allOrder.length < maxPosts) {
      const response = await this.getPostsForChannel(channelId, perPage, page, {
        since: options?.since,
        before: options?.before,
        after: options?.after,
      });

      if (response.order.length === 0) {
        hasMore = false;
        break;
      }

      Object.assign(allPosts, response.posts);
      allOrder.push(...response.order);

      hasMore = response.order.length === perPage;
      page++;

      if (allOrder.length >= maxPosts) {
        break;
      }
    }

    return {
      order: allOrder.slice(0, maxPosts),
      posts: allPosts,
      next_post_id: '',
      prev_post_id: '',
    };
  }

  async getPost(postId: string): Promise<Post> {
    return this.request<Post>({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/posts/${postId}`,
      failureMessage: 'Failed to get post',
      includeResponseBodyInError: false,
    });
  }

  async patchPost(postId: string, message?: string, fileIds?: string[]): Promise<Post> {
    return this.request<Post>({
      method: HTTP_PUT_METHOD,
      url: `${this.baseUrl}/posts/${postId}/patch`,
      body: {
        ...(message === undefined ? {} : { message }),
        ...(fileIds === undefined ? {} : { file_ids: fileIds }),
      },
      failureMessage: 'Failed to edit post',
      /* Текст сервера объясняет отказ при 400 и 403 */
      includeResponseBodyInError: true,
    });
  }

  async getPostThread(postId: string): Promise<PostsResponse> {
    return this.request<PostsResponse>({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/posts/${postId}/thread`,
      failureMessage: 'Failed to get post thread',
      includeResponseBodyInError: false,
    });
  }

  async getFileInfo(fileId: string): Promise<FileInfo> {
    return this.request<FileInfo>({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/files/${fileId}/info`,
      failureMessage: 'Failed to get file info',
      includeResponseBodyInError: false,
    });
  }

  async downloadFile(fileId: string): Promise<NodeJS.ReadableStream> {
    return this.requestBinary({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/files/${fileId}`,
      failureMessage: 'Failed to download file',
      includeResponseBodyInError: false,
    });
  }

  async uploadFiles(channelId: string, files: readonly UploadFileStreamInput[]): Promise<FileInfo[]> {
    if (files.length === 0) {
      throw new Error('Failed to upload file: no files provided');
    }
    const response = await this.request<UploadFilesResponse>({
      method: HTTP_POST_METHOD,
      url: `${this.baseUrl}/files`,
      createRawRequest: () => buildMultipartUploadRequest(channelId, files, this.createMultipartBoundary()),
      failureMessage: 'Failed to upload file',
      includeResponseBodyInError: true,
    });
    return Array.isArray(response.file_infos) ? response.file_infos : [];
  }

  async addReaction(postId: string, emojiName: string): Promise<Reaction> {
    const normalizedEmojiName = normalizeEmojiName(emojiName);
    return this.request<Reaction>({
      method: HTTP_POST_METHOD,
      url: `${this.baseUrl}/reactions`,
      prepareBodyForToken: async (token) => {
        const currentUser = await this.resolveCurrentUserIdForToken(token);
        if (!currentUser.ok) {
          return currentUser;
        }
        return {
          ok: true,
          body: {
            user_id: currentUser.userId,
            post_id: postId,
            emoji_name: normalizedEmojiName,
          },
        };
      },
      failureMessage: 'Failed to add reaction',
      includeResponseBodyInError: false,
    });
  }

  async getUsers(limit: number = 100, page: number = 0): Promise<UsersResponse> {
    const url = new URL(`${this.baseUrl}/users`);
    url.searchParams.append('page', page.toString());
    url.searchParams.append('per_page', limit.toString());

    const usersArray = await this.request<User[] | UsersResponse>({
      method: HTTP_GET_METHOD,
      url: url.toString(),
      failureMessage: 'Failed to get users',
      includeResponseBodyInError: false,
    });

    if (Array.isArray(usersArray)) {
      return {
        users: usersArray,
        total_count: usersArray.length
      };
    }

    return usersArray;
  }

  async getUserProfile(userId: string): Promise<UserProfile> {
    return this.request<UserProfile>({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}/users/${userId}`,
      failureMessage: 'Failed to get user profile',
      includeResponseBodyInError: false,
    });
  }

  async getMe(): Promise<UserProfile> {
    const { response, token } = await this.authorizedSend({
      method: HTTP_GET_METHOD,
      url: `${this.baseUrl}${CURRENT_USER_API_PATH}`,
      failureMessage: CURRENT_USER_FAILURE_MESSAGE,
      includeResponseBodyInError: false,
    });
    const user = (await response.json()) as UserProfile;
    if (typeof user.id === 'string' && user.id.length > 0) {
      this.currentUserCache.current = { token, userId: user.id };
    }
    return user;
  }

  /** Включает приватные каналы и личные сообщения */
  async getMyChannels(limit: number = 100, page: number = 0): Promise<ChannelsResponse> {
    const url = new URL(`${this.baseUrl}${CURRENT_USER_API_PATH}/channels`);
    url.searchParams.append('page', page.toString());
    url.searchParams.append('per_page', limit.toString());

    try {
      const channelsArray = await this.request<Channel[] | ChannelsResponse>({
        method: HTTP_GET_METHOD,
        url: url.toString(),
        failureMessage: 'Failed to get user channels',
        includeResponseBodyInError: true,
      });

      if (Array.isArray(channelsArray)) {
        return {
          channels: channelsArray,
          total_count: channelsArray.length
        };
      }

      return channelsArray;
    } catch (error) {
      console.error(`Error fetching user channels: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async createDirectMessageChannel(otherUserId: string): Promise<Channel> {
    const me = await this.getMe();

    return this.request<Channel>({
      method: HTTP_POST_METHOD,
      url: `${this.baseUrl}/channels/direct`,
      body: [me.id, otherUserId],
      failureMessage: 'Failed to create direct message channel',
      includeResponseBodyInError: true,
    });
  }
}
