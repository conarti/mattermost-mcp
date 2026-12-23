import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import {
  AUTHORIZATION_HEADER_NAME,
  BEARER_TOKEN_PREFIX,
  CONTENT_LENGTH_HEADER_NAME,
  CONTENT_TYPE_HEADER_NAME,
} from '../../src/authentication/constants.js';
import type { HttpFetch, HttpRequest, HttpResponse } from '../../src/types.js';

export interface FakeHttpRecord {
  readonly method: HttpRequest['method'];
  readonly url: string;
  readonly authorization: string | undefined;
  readonly contentType: string | undefined;
  readonly contentLength: string | undefined;
  readonly body: string | undefined;
  readonly bodyBytes: Uint8Array | undefined;
  readonly signal: AbortSignal | undefined;
  readonly redirect: HttpRequest['redirect'];
}

export interface FakeHttpReply {
  readonly status: number;
  readonly statusText?: string;
  /** Строка и Uint8Array отдаются как есть, остальное сериализуется в JSON */
  readonly body?: unknown;
  /** Поток тела вместо body, например с ошибкой посреди данных */
  readonly bodyStream?: Readable;
}

/** Ответ выбирается по токену из заголовка Authorization и по записи запроса */
export type FakeHttpScenario = (token: string | undefined, record: FakeHttpRecord) => FakeHttpReply;

const STATUS_TEXTS: Readonly<Record<number, string>> = {
  200: 'OK',
  201: 'Created',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  413: 'Payload Too Large',
  500: 'Internal Server Error',
};

function extractToken(authorization: string | undefined): string | undefined {
  if (authorization === undefined || !authorization.startsWith(BEARER_TOKEN_PREFIX)) {
    return undefined;
  }
  return authorization.slice(BEARER_TOKEN_PREFIX.length);
}

function createResponse(reply: FakeHttpReply): HttpResponse {
  const bodyBytes =
    reply.body instanceof Uint8Array
      ? reply.body
      : Buffer.from(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
  const bodyText = Buffer.from(bodyBytes).toString();
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    statusText: reply.statusText ?? STATUS_TEXTS[reply.status] ?? '',
    json: async () => JSON.parse(bodyText),
    text: async () => bodyText,
    body: reply.bodyStream ?? Readable.from([bodyBytes]),
  };
}

export class FakeHttp {
  readonly records: FakeHttpRecord[] = [];
  readonly fetch: HttpFetch;

  constructor(private scenario: FakeHttpScenario) {
    this.fetch = async (url, request) => {
      let body: string | undefined;
      let bodyBytes: Uint8Array | undefined;
      if (typeof request.body === 'string') {
        body = request.body;
        bodyBytes = new Uint8Array(Buffer.from(request.body, 'utf8'));
      } else if (request.body !== undefined) {
        const rawBuffer = await buffer(request.body);
        body = rawBuffer.toString('utf8');
        bodyBytes = new Uint8Array(rawBuffer);
      }

      const record: FakeHttpRecord = {
        method: request.method,
        url,
        authorization: request.headers[AUTHORIZATION_HEADER_NAME],
        contentType: request.headers[CONTENT_TYPE_HEADER_NAME],
        contentLength: request.headers[CONTENT_LENGTH_HEADER_NAME],
        body,
        bodyBytes,
        signal: request.signal,
        redirect: request.redirect,
      };
      this.records.push(record);
      return createResponse(this.scenario(extractToken(record.authorization), record));
    };
  }

  setScenario(scenario: FakeHttpScenario): void {
    this.scenario = scenario;
  }
}

/** Сценарий по токену: известный токен получает свой ответ, остальные получают fallbackReply */
export function createTokenScenario(
  repliesByToken: Readonly<Record<string, FakeHttpReply>>,
  fallbackReply: FakeHttpReply,
): FakeHttpScenario {
  return (token) => (token !== undefined && Object.hasOwn(repliesByToken, token) ? repliesByToken[token] : fallbackReply);
}
