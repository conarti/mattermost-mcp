import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { StaticTokenProvider } from '../../src/authentication/session.js';
import { MattermostClient } from '../../src/client.js';
import type { Config } from '../../src/config.js';
import {
  INVALID_CHANNEL_ID_MESSAGE,
  INVALID_FILE_IDS_MESSAGE,
  INVALID_FILE_ID_MESSAGE,
  INVALID_FILE_PATHS_MESSAGE,
  TOO_MANY_ATTACHMENTS_MESSAGE,
  createLocalFileNotFoundMessage,
} from '../../src/tools/files.js';
import {
  EDIT_POST_FORBIDDEN_HINT,
  EMPTY_MESSAGE_WITHOUT_ATTACHMENTS_MESSAGE,
  INVALID_MESSAGE_MESSAGE,
  INVALID_POST_ID_MESSAGE,
  createPostNotFoundMessage,
  editPostTool,
  handleAddReaction,
  handleEditPost,
  handleGetPost,
  handlePostMessage,
  handleReplyToThread,
} from '../../src/tools/messages.js';
import type { FileInfo, Post } from '../../src/types.js';
import { FakeHttp } from '../fixtures/fakeHttp.js';
import { removeDirectories } from '../fixtures/runProcess.js';

const MATTERMOST_URL = 'https://chat.example.test/api/v4';
const CONFIG: Config = { mattermostUrl: MATTERMOST_URL, token: 'static-secret-token-0001', teamId: 'team-test' };
const POST_ID = 'abcdefghijklmnopqrstuvwxyz';
const ROOT_POST_ID = '0123456789abcdefghijklmnop';
const CHANNEL_ID = 'channel0000000000000000001';
const EXISTING_FILE_ID = 'file0000000000000000000001';
const UPLOADED_FILE_ID_1 = 'file0000000000000000000002';
const UPLOADED_FILE_ID_2 = 'file0000000000000000000003';
const POSTS_URL = `${MATTERMOST_URL}/posts`;
const POST_URL = `${MATTERMOST_URL}/posts/${POST_ID}`;
const PATCH_URL = `${POST_URL}/patch`;
const FILES_UPLOAD_URL = `${MATTERMOST_URL}/files`;
const CREATE_AT = 1_700_000_000_000;
const EDIT_AT = 1_700_000_100_000;
const EDITED_MESSAGE = 'edited text';
const IMAGE_FILE: FileInfo = { id: 'file-image', name: 'screenshot.png', extension: 'png', size: 2048, mime_type: 'image/png' };
const FORBIDDEN_BODY = '{"id":"api.context.permissions.app_error","message":"You do not have the appropriate permissions.","status_code":403}';
const TIME_LIMIT_BODY =
  '{"id":"api.post.update_post.permissions_time_limit.app_error","message":"Post edit is only allowed for 300 seconds.","status_code":400}';

const temporaryDirectories: string[] = [];

after(() => removeDirectories(temporaryDirectories));

async function createUploadEnvironment(): Promise<{ homeDirectory: string; cwd: string }> {
  const rootDirectory = await mkdtemp(join(tmpdir(), 'mattermost-mcp-messages-'));
  temporaryDirectories.push(rootDirectory);
  const homeDirectory = join(rootDirectory, 'home');
  const cwd = join(rootDirectory, 'working');
  await Promise.all([mkdir(homeDirectory), mkdir(cwd)]);
  return { homeDirectory, cwd };
}

function createPost(overrides: Partial<Post>): Post {
  return {
    id: POST_ID,
    create_at: CREATE_AT,
    update_at: CREATE_AT,
    delete_at: 0,
    edit_at: 0,
    user_id: 'user-1',
    channel_id: 'channel-1',
    root_id: '',
    original_id: '',
    message: 'hello',
    type: '',
    props: {},
    hashtags: '',
    pending_post_id: '',
    reply_count: 0,
    ...overrides,
  };
}

function createClient(http: FakeHttp): MattermostClient {
  return new MattermostClient({ config: CONFIG, tokenProvider: new StaticTokenProvider(CONFIG.token), fetchImplementation: http.fetch });
}

interface ToolResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function parseTextContent(result: ToolResult): any {
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text ?? '');
}

test('E1: an invalid post_id returns isError without any HTTP request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: createPost({}) }));
  const client = createClient(http);

  for (const invalidId of ['../x', POST_ID.toUpperCase(), POST_ID.slice(1), `${POST_ID}/patch`]) {
    const results: ToolResult[] = [
      await handleGetPost(client, { post_id: invalidId }),
      await handleEditPost(client, { post_id: invalidId, message: EDITED_MESSAGE }),
    ];
    for (const result of results) {
      assert.equal(result.isError, true, invalidId);
      assert.equal(parseTextContent(result).error, INVALID_POST_ID_MESSAGE);
    }
  }

  for (const invalidMessage of [undefined, null, 42, { text: 'x' }]) {
    const result: ToolResult = await handleEditPost(client, { post_id: POST_ID, message: invalidMessage as unknown as string });
    assert.equal(result.isError, true, String(invalidMessage));
    assert.equal(parseTextContent(result).error, INVALID_MESSAGE_MESSAGE);
  }
  assert.equal(http.records.length, 0);
});

test('E2: get post returns the post fields and attachments', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const post = createPost({ edit_at: EDIT_AT, root_id: ROOT_POST_ID, file_ids: [IMAGE_FILE.id], metadata: { files: [IMAGE_FILE] } });
  const http = new FakeHttp(() => ({ status: 200, body: post }));

  const result: ToolResult = await handleGetPost(createClient(http), { post_id: POST_ID });

  assert.equal(result.isError, undefined);
  assert.deepEqual(parseTextContent(result), {
    id: POST_ID,
    channel_id: 'channel-1',
    user_id: 'user-1',
    message: 'hello',
    create_at: new Date(CREATE_AT).toISOString(),
    edit_at: new Date(EDIT_AT).toISOString(),
    root_id: ROOT_POST_ID,
    file_ids: [IMAGE_FILE.id],
    files: [{ id: 'file-image', name: 'screenshot.png', extension: 'png', size: 2048, mime_type: 'image/png' }],
  });
  assert.deepEqual(
    http.records.map(({ method, url }) => ({ method, url })),
    [{ method: 'GET', url: POST_URL }],
  );
});

test('E3: get post without edits, root and attachments returns null edit_at and root_id', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: createPost({}) }));

  const result: ToolResult = await handleGetPost(createClient(http), { post_id: POST_ID });

  const formatted = parseTextContent(result);
  assert.equal(formatted.edit_at, null);
  assert.equal(formatted.root_id, null);
  assert.equal('file_ids' in formatted, false);
  assert.equal('files' in formatted, false);
});

test('E4: get post 404 returns isError with a clear text', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 404 }));

  const result: ToolResult = await handleGetPost(createClient(http), { post_id: POST_ID });

  assert.equal(result.isError, true);
  assert.equal(parseTextContent(result).error, createPostNotFoundMessage(POST_ID));
});

test('E5: edit post sends PUT to the patch endpoint and returns id, message and edit_at', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 200, body: createPost({ message: EDITED_MESSAGE, edit_at: EDIT_AT }) }));

  const result: ToolResult = await handleEditPost(createClient(http), { post_id: POST_ID, message: EDITED_MESSAGE });

  assert.equal(result.isError, undefined);
  assert.deepEqual(parseTextContent(result), { id: POST_ID, message: EDITED_MESSAGE, edit_at: new Date(EDIT_AT).toISOString() });
  assert.deepEqual(
    http.records.map(({ method, url, body }) => ({ method, url, body })),
    [{ method: 'PUT', url: PATCH_URL, body: JSON.stringify({ message: EDITED_MESSAGE }) }],
  );
});

test('E6: edit post 403 returns the server text and the author hint', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 403, body: FORBIDDEN_BODY }));

  const result: ToolResult = await handleEditPost(createClient(http), { post_id: POST_ID, message: EDITED_MESSAGE });

  assert.equal(result.isError, true);
  const error: string = parseTextContent(result).error;
  assert.ok(error.includes(FORBIDDEN_BODY), error);
  assert.ok(error.endsWith(` ${EDIT_POST_FORBIDDEN_HINT}`), error);
});

test('E7: edit post 400 passes the server text through', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp(() => ({ status: 400, statusText: 'Bad Request', body: TIME_LIMIT_BODY }));

  const result: ToolResult = await handleEditPost(createClient(http), { post_id: POST_ID, message: EDITED_MESSAGE });

  assert.equal(result.isError, true);
  const error: string = parseTextContent(result).error;
  assert.equal(error, `Failed to edit post: 400 Bad Request - ${TIME_LIMIT_BODY}`);
  assert.equal(error.includes(EDIT_POST_FORBIDDEN_HINT), false);
});

test('E8: the edit tool description warns that the post is marked as Edited', () => {
  assert.ok(editPostTool.description?.includes('marks an edited post as "Edited" for everyone'), editPostTool.description);
});

test('E9: post_message and reply_to_thread without attachments keep text-only payloads and reject missing or empty message', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const http = new FakeHttp((_token, record) => {
    const parsed = JSON.parse(record.body ?? '{}');
    return { status: 200, body: createPost({ channel_id: CHANNEL_ID, message: parsed.message, root_id: parsed.root_id }) };
  });
  const client = createClient(http);

  const postResult: ToolResult = await handlePostMessage(client, { channel_id: CHANNEL_ID, message: 'hello channel' });
  assert.equal(postResult.isError, undefined);
  assert.deepEqual(parseTextContent(postResult), {
    id: POST_ID,
    channel_id: CHANNEL_ID,
    message: 'hello channel',
    create_at: new Date(CREATE_AT).toISOString(),
  });

  const replyResult: ToolResult = await handleReplyToThread(client, {
    channel_id: CHANNEL_ID,
    post_id: ROOT_POST_ID,
    message: 'hello thread',
  });
  assert.equal(replyResult.isError, undefined);
  assert.deepEqual(parseTextContent(replyResult), {
    id: POST_ID,
    channel_id: CHANNEL_ID,
    root_id: ROOT_POST_ID,
    message: 'hello thread',
    create_at: new Date(CREATE_AT).toISOString(),
  });

  assert.deepEqual(
    http.records.map(({ method, url, body }) => ({ method, url, body })),
    [
      { method: 'POST', url: POSTS_URL, body: JSON.stringify({ channel_id: CHANNEL_ID, message: 'hello channel', root_id: '' }) },
      { method: 'POST', url: POSTS_URL, body: JSON.stringify({ channel_id: CHANNEL_ID, message: 'hello thread', root_id: ROOT_POST_ID }) },
    ],
  );

  const invalidCases: Array<{ call: () => Promise<ToolResult>; expectedError: string }> = [
    { call: () => handlePostMessage(client, { channel_id: 'bad', message: 'x' }), expectedError: INVALID_CHANNEL_ID_MESSAGE },
    {
      call: () => handleReplyToThread(client, { channel_id: CHANNEL_ID, post_id: 'bad', message: 'x' }),
      expectedError: INVALID_POST_ID_MESSAGE,
    },
    { call: () => handlePostMessage(client, { channel_id: CHANNEL_ID }), expectedError: INVALID_MESSAGE_MESSAGE },
    { call: () => handlePostMessage(client, { channel_id: CHANNEL_ID, message: '' }), expectedError: EMPTY_MESSAGE_WITHOUT_ATTACHMENTS_MESSAGE },
    {
      call: () => handleReplyToThread(client, { channel_id: CHANNEL_ID, post_id: ROOT_POST_ID, message: '' }),
      expectedError: EMPTY_MESSAGE_WITHOUT_ATTACHMENTS_MESSAGE,
    },
  ];
  for (const { call, expectedError } of invalidCases) {
    const result = await call();
    assert.equal(result.isError, true, expectedError);
    assert.equal(parseTextContent(result).error, expectedError);
  }
  assert.equal(http.records.length, 2);
});

test('E10: post_message and reply_to_thread upload file_paths, combine with file_ids, allow omitted message and return attachments', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const environment = await createUploadEnvironment();
  await writeFile(join(environment.cwd, 'report.txt'), 'report body');
  await writeFile(join(environment.homeDirectory, 'image.png'), 'png bytes');

  const existingInfo: FileInfo = { id: EXISTING_FILE_ID, name: 'existing.pdf', extension: 'pdf', size: 100, mime_type: 'application/pdf' };
  const uploadedReport: FileInfo = { id: UPLOADED_FILE_ID_1, name: 'report.txt', extension: 'txt', size: 11, mime_type: 'text/plain' };
  const uploadedImage: FileInfo = {
    id: UPLOADED_FILE_ID_2,
    name: 'image.png',
    extension: 'png',
    size: 9,
    mime_type: 'image/png',
    width: 320,
    height: 200,
  };

  const http = new FakeHttp((_token, record) => {
    if (record.url === FILES_UPLOAD_URL) {
      return { status: 201, body: { file_infos: [uploadedReport, uploadedImage] } };
    }
    const parsed = JSON.parse(record.body ?? '{}');
    return {
      status: 200,
      body: createPost({
        channel_id: CHANNEL_ID,
        message: parsed.message,
        root_id: parsed.root_id,
        file_ids: parsed.file_ids,
        metadata: { files: [existingInfo, uploadedReport, uploadedImage] },
      }),
    };
  });

  const postResult: ToolResult = await handlePostMessage(
    createClient(http),
    {
      channel_id: CHANNEL_ID,
      file_ids: [EXISTING_FILE_ID, EXISTING_FILE_ID],
      file_paths: ['report.txt', '~/image.png'],
    },
    environment,
  );

  assert.equal(postResult.isError, undefined);
  assert.deepEqual(parseTextContent(postResult), {
    id: POST_ID,
    channel_id: CHANNEL_ID,
    message: '',
    create_at: new Date(CREATE_AT).toISOString(),
    file_ids: [EXISTING_FILE_ID, UPLOADED_FILE_ID_1, UPLOADED_FILE_ID_2],
    files: [
      existingInfo,
      uploadedReport,
      { id: UPLOADED_FILE_ID_2, name: 'image.png', extension: 'png', size: 9, mime_type: 'image/png', width: 320, height: 200 },
    ],
  });
  assert.equal(http.records.length, 2);
  assert.equal(http.records[0].url, FILES_UPLOAD_URL);
  assert.ok(http.records[0].body?.includes('filename="report.txt"'));
  assert.ok(http.records[0].body?.includes('filename="image.png"'));
  assert.equal(
    http.records[1].body,
    JSON.stringify({
      channel_id: CHANNEL_ID,
      message: '',
      root_id: '',
      file_ids: [EXISTING_FILE_ID, UPLOADED_FILE_ID_1, UPLOADED_FILE_ID_2],
    }),
  );

  const replyHttp = new FakeHttp((_token, record) => {
    const parsed = JSON.parse(record.body ?? '{}');
    return {
      status: 200,
      body: createPost({
        channel_id: CHANNEL_ID,
        root_id: ROOT_POST_ID,
        message: parsed.message,
        file_ids: parsed.file_ids,
        metadata: { files: [existingInfo] },
      }),
    };
  });
  const replyResult: ToolResult = await handleReplyToThread(
    createClient(replyHttp),
    { channel_id: CHANNEL_ID, post_id: ROOT_POST_ID, file_ids: [EXISTING_FILE_ID] },
    environment,
  );
  assert.equal(replyResult.isError, undefined);
  assert.deepEqual(parseTextContent(replyResult).file_ids, [EXISTING_FILE_ID]);
  assert.equal(replyHttp.records.length, 1);
  assert.equal(
    replyHttp.records[0].body,
    JSON.stringify({ channel_id: CHANNEL_ID, message: '', root_id: ROOT_POST_ID, file_ids: [EXISTING_FILE_ID] }),
  );
});

test('E11: invalid attachment inputs, >5 files, or a missing local file fail before any HTTP request', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const environment = await createUploadEnvironment();
  await writeFile(join(environment.cwd, 'first.txt'), 'ok');
  const http = new FakeHttp(() => ({ status: 200, body: createPost({}) }));
  const client = createClient(http);

  const fiveIds = [
    'file0000000000000000000001',
    'file0000000000000000000002',
    'file0000000000000000000003',
    'file0000000000000000000004',
    'file0000000000000000000005',
  ];

  const cases: Array<{ description: string; call: () => Promise<ToolResult>; expectedError: string }> = [
    {
      description: 'non-array file_ids',
      call: () => handlePostMessage(client, { channel_id: CHANNEL_ID, file_ids: 'bad' as unknown as string[] }, environment),
      expectedError: INVALID_FILE_IDS_MESSAGE,
    },
    {
      description: 'invalid id inside file_ids',
      call: () => handlePostMessage(client, { channel_id: CHANNEL_ID, file_ids: ['bad'] }, environment),
      expectedError: INVALID_FILE_ID_MESSAGE,
    },
    {
      description: 'non-array file_paths',
      call: () => handleEditPost(client, { post_id: POST_ID, file_paths: 'bad' as unknown as string[] }, environment),
      expectedError: INVALID_FILE_PATHS_MESSAGE,
    },
    {
      description: 'post exceeds 5 attachments',
      call: () => handlePostMessage(client, { channel_id: CHANNEL_ID, file_ids: fiveIds, file_paths: ['first.txt'] }, environment),
      expectedError: TOO_MANY_ATTACHMENTS_MESSAGE,
    },
    {
      description: 'edit exceeds 5 attachments locally',
      call: () => handleEditPost(client, { post_id: POST_ID, file_ids: fiveIds, file_paths: ['first.txt'] }, environment),
      expectedError: TOO_MANY_ATTACHMENTS_MESSAGE,
    },
    {
      description: 'second file_path missing prevents uploading first file_path',
      call: () => handlePostMessage(client, { channel_id: CHANNEL_ID, file_paths: ['first.txt', 'missing.txt'] }, environment),
      expectedError: createLocalFileNotFoundMessage('missing.txt'),
    },
    {
      description: 'missing file_path in edit_post fails before getPost',
      call: () => handleEditPost(client, { post_id: POST_ID, file_paths: ['missing.txt'] }, environment),
      expectedError: createLocalFileNotFoundMessage('missing.txt'),
    },
  ];

  for (const { description, call, expectedError } of cases) {
    const result = await call();
    assert.equal(result.isError, true, description);
    assert.equal(parseTextContent(result).error, expectedError, description);
  }
  assert.equal(http.records.length, 0);
});

test('E12: edit_post with only file_paths appends to existing attachments, keeps text when message is omitted, and enforces the 5-file cap before upload', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const environment = await createUploadEnvironment();
  await writeFile(join(environment.cwd, 'added.txt'), 'added');

  const existingFile: FileInfo = { id: EXISTING_FILE_ID, name: 'old.txt', extension: 'txt', size: 3, mime_type: 'text/plain' };
  const addedFile: FileInfo = { id: UPLOADED_FILE_ID_1, name: 'added.txt', extension: 'txt', size: 5, mime_type: 'text/plain' };

  const http = new FakeHttp((_token, record) => {
    if (record.method === 'GET' && record.url === POST_URL) {
      return { status: 200, body: createPost({ channel_id: CHANNEL_ID, file_ids: [EXISTING_FILE_ID] }) };
    }
    if (record.method === 'POST' && record.url === FILES_UPLOAD_URL) {
      return { status: 201, body: { file_infos: [addedFile] } };
    }
    return {
      status: 200,
      body: createPost({
        channel_id: CHANNEL_ID,
        edit_at: EDIT_AT,
        file_ids: [EXISTING_FILE_ID, UPLOADED_FILE_ID_1],
        metadata: { files: [existingFile, addedFile] },
      }),
    };
  });

  const result: ToolResult = await handleEditPost(createClient(http), { post_id: POST_ID, file_paths: ['added.txt'] }, environment);
  assert.equal(result.isError, undefined);
  assert.deepEqual(parseTextContent(result), {
    id: POST_ID,
    message: 'hello',
    edit_at: new Date(EDIT_AT).toISOString(),
    file_ids: [EXISTING_FILE_ID, UPLOADED_FILE_ID_1],
    files: [existingFile, addedFile],
  });
  assert.deepEqual(
    http.records.map(({ method, url }) => ({ method, url })),
    [
      { method: 'GET', url: POST_URL },
      { method: 'POST', url: FILES_UPLOAD_URL },
      { method: 'PUT', url: PATCH_URL },
    ],
  );
  assert.equal(http.records[2].body, JSON.stringify({ file_ids: [EXISTING_FILE_ID, UPLOADED_FILE_ID_1] }));

  /* Если у поста уже 5 вложений, загрузка нового файла не начинается */
  const fullPostHttp = new FakeHttp(() => ({
    status: 200,
    body: createPost({
      channel_id: CHANNEL_ID,
      file_ids: [
        'file0000000000000000000001',
        'file0000000000000000000002',
        'file0000000000000000000003',
        'file0000000000000000000004',
        'file0000000000000000000005',
      ],
    }),
  }));
  const fullPostResult: ToolResult = await handleEditPost(
    createClient(fullPostHttp),
    { post_id: POST_ID, file_paths: ['added.txt'] },
    environment,
  );
  assert.equal(fullPostResult.isError, true);
  assert.equal(parseTextContent(fullPostResult).error, TOO_MANY_ATTACHMENTS_MESSAGE);
  assert.equal(fullPostHttp.records.length, 1);
  assert.equal(fullPostHttp.records[0].url, POST_URL);

  /* Если пост не найден (404), загрузка файла не выполняется */
  const notFoundHttp = new FakeHttp(() => ({ status: 404 }));
  const notFoundResult: ToolResult = await handleEditPost(
    createClient(notFoundHttp),
    { post_id: POST_ID, file_paths: ['added.txt'] },
    environment,
  );
  assert.equal(notFoundResult.isError, true);
  assert.equal(parseTextContent(notFoundResult).error, createPostNotFoundMessage(POST_ID));
  assert.equal(notFoundHttp.records.length, 1);
});

test('E13: edit_post with file_ids clears or replaces attachments according to the base list', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const environment = await createUploadEnvironment();
  await writeFile(join(environment.cwd, 'fresh.txt'), 'fresh');

  /* Очистка всех вложений через file_ids: [] не делает лишний GET поста */
  const clearHttp = new FakeHttp(() => ({ status: 200, body: createPost({ edit_at: EDIT_AT, file_ids: [] }) }));
  const clearResult: ToolResult = await handleEditPost(createClient(clearHttp), { post_id: POST_ID, file_ids: [] }, environment);
  assert.equal(clearResult.isError, undefined);
  assert.deepEqual(parseTextContent(clearResult), {
    id: POST_ID,
    message: 'hello',
    edit_at: new Date(EDIT_AT).toISOString(),
  });
  assert.deepEqual(
    clearHttp.records.map(({ method, url, body }) => ({ method, url, body })),
    [{ method: 'PUT', url: PATCH_URL, body: JSON.stringify({ file_ids: [] }) }],
  );

  /* Замена старых вложений на новые через file_ids: [] + file_paths */
  const freshFile: FileInfo = { id: UPLOADED_FILE_ID_2, name: 'fresh.txt', extension: 'txt', size: 5, mime_type: 'text/plain' };
  const replaceHttp = new FakeHttp((_token, record) => {
    if (record.method === 'GET' && record.url === POST_URL) {
      return { status: 200, body: createPost({ channel_id: CHANNEL_ID, file_ids: [EXISTING_FILE_ID] }) };
    }
    if (record.method === 'POST' && record.url === FILES_UPLOAD_URL) {
      return { status: 201, body: { file_infos: [freshFile] } };
    }
    return {
      status: 200,
      body: createPost({
        message: EDITED_MESSAGE,
        edit_at: EDIT_AT,
        file_ids: [UPLOADED_FILE_ID_2],
        metadata: { files: [freshFile] },
      }),
    };
  });
  const replaceResult: ToolResult = await handleEditPost(
    createClient(replaceHttp),
    { post_id: POST_ID, message: EDITED_MESSAGE, file_ids: [], file_paths: ['fresh.txt'] },
    environment,
  );
  assert.equal(replaceResult.isError, undefined);
  assert.deepEqual(parseTextContent(replaceResult).file_ids, [UPLOADED_FILE_ID_2]);
  assert.equal(replaceHttp.records[2].body, JSON.stringify({ message: EDITED_MESSAGE, file_ids: [UPLOADED_FILE_ID_2] }));
});

test('E14: when file upload succeeds and createPost or patchPost fails, the error preserves uploaded file_ids', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const environment = await createUploadEnvironment();
  await writeFile(join(environment.cwd, 'doc.txt'), 'content');
  const uploadedFile: FileInfo = { id: UPLOADED_FILE_ID_1, name: 'doc.txt', extension: 'txt', size: 7, mime_type: 'text/plain' };

  const postFailHttp = new FakeHttp((_token, record) =>
    record.url === FILES_UPLOAD_URL ? { status: 201, body: { file_infos: [uploadedFile] } } : { status: 500 },
  );
  const postFailResult: ToolResult = await handlePostMessage(
    createClient(postFailHttp),
    { channel_id: CHANNEL_ID, file_paths: ['doc.txt'] },
    environment,
  );
  assert.equal(postFailResult.isError, true);
  assert.equal(
    parseTextContent(postFailResult).error,
    `Failed to create post: 500 Internal Server Error (uploaded file_ids: ${UPLOADED_FILE_ID_1})`,
  );

  const editFailHttp = new FakeHttp((_token, record) => {
    if (record.method === 'GET' && record.url === POST_URL) {
      return { status: 200, body: createPost({ channel_id: CHANNEL_ID }) };
    }
    if (record.method === 'POST' && record.url === FILES_UPLOAD_URL) {
      return { status: 201, body: { file_infos: [uploadedFile] } };
    }
    return { status: 403, body: FORBIDDEN_BODY };
  });
  const editFailResult: ToolResult = await handleEditPost(
    createClient(editFailHttp),
    { post_id: POST_ID, file_paths: ['doc.txt'] },
    environment,
  );
  assert.equal(editFailResult.isError, true);
  const editError: string = parseTextContent(editFailResult).error;
  assert.ok(editError.includes(EDIT_POST_FORBIDDEN_HINT), editError);
  assert.ok(editError.endsWith(`(uploaded file_ids: ${UPLOADED_FILE_ID_1})`), editError);
});

test('E15: add_reaction sends current user_id, strips surrounding colons, preserves +1 and formats the response', async (t) => {
  t.mock.method(console, 'error', () => undefined);
  const meUrl = `${MATTERMOST_URL}/users/me`;
  const reactionsUrl = `${MATTERMOST_URL}/reactions`;
  const http = new FakeHttp((_token, record) => {
    if (record.url === meUrl) {
      return { status: 200, body: { id: 'user-1' } };
    }
    const payload = JSON.parse(record.body ?? '{}') as Record<string, unknown>;
    return { status: 200, body: { ...payload, create_at: CREATE_AT } };
  });
  const client = createClient(http);

  const firstResult: ToolResult = await handleAddReaction(client, {
    channel_id: CHANNEL_ID,
    post_id: POST_ID,
    emoji_name: ':thumbsup:',
  });
  assert.equal(firstResult.isError, undefined);
  assert.deepEqual(parseTextContent(firstResult), {
    post_id: POST_ID,
    user_id: 'user-1',
    emoji_name: 'thumbsup',
    create_at: new Date(CREATE_AT).toISOString(),
  });

  const secondResult: ToolResult = await handleAddReaction(client, {
    channel_id: CHANNEL_ID,
    post_id: POST_ID,
    emoji_name: '+1',
  });
  assert.equal(secondResult.isError, undefined);
  assert.deepEqual(parseTextContent(secondResult), {
    post_id: POST_ID,
    user_id: 'user-1',
    emoji_name: '+1',
    create_at: new Date(CREATE_AT).toISOString(),
  });

  assert.deepEqual(
    http.records.map(({ method, url, body }) => ({ method, url, body })),
    [
      { method: 'GET', url: meUrl, body: undefined },
      {
        method: 'POST',
        url: reactionsUrl,
        body: JSON.stringify({ user_id: 'user-1', post_id: POST_ID, emoji_name: 'thumbsup' }),
      },
      {
        method: 'POST',
        url: reactionsUrl,
        body: JSON.stringify({ user_id: 'user-1', post_id: POST_ID, emoji_name: '+1' }),
      },
    ],
  );
});
