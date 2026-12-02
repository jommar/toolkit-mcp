import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi, describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { z } from 'zod';

vi.mock('axios', async () => {
  const actual = await vi.importActual<typeof import('axios')>('axios');
  const { createAxiosModule, fakeSlackApi } = await import('./__fixtures__/wiring/fake-slack-api.js');
  return createAxiosModule(actual, fakeSlackApi);
});

// Every importer of the callback port and redirect address follows this override, so no run binds the production port.
vi.mock('../../services/slack/slack-app.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/slack/slack-app.js')>(
    '../../services/slack/slack-app.js',
  );
  const { pickFreePort } = await import('./__fixtures__/wiring/fix1-ports.js');
  const port = await pickFreePort();
  return {
    ...actual,
    OAUTH_CALLBACK_PORT: port,
    OAUTH_REDIRECT_URL: `http://localhost:${port}${actual.OAUTH_CALLBACK_PATH}`,
  };
});

import {
  removeSandbox,
  resetSandbox,
  tokenFileExists,
  uploadDirectory,
  writeAppConfig,
  writeCapturedSession,
  readCapturedSessionText,
  writeToken,
  writeUploadFile,
} from './__fixtures__/wiring/sandbox.js';
import {
  fakeSlackApi,
  hostedFileObject,
  streamFailingAfter,
  streamOf,
  type RecordedRequest,
  type Reply,
} from './__fixtures__/wiring/fake-slack-api.js';
import {
  callTool,
  captureConsole,
  collectKeys,
  eventually,
  loopbackRequest,
  observedText,
  renderRequest,
  resultJson,
  type ConsoleCapture,
  type ToolHandlers,
  type ToolOutcome,
} from './__fixtures__/wiring/harness.js';
import { READ_CALLS, postItem, reactItem, uploadItem } from './__fixtures__/wiring/calls.js';
import { rawMessage } from './__fixtures__/tools/fake-slack.js';
import { PRODUCTION_CALLBACK_PORT, holdProductionPort } from './__fixtures__/wiring/fix1-ports.js';
import {
  AUTH_CODE_SENTINEL,
  CAPTURED_COOKIE_SENTINEL,
  CAPTURED_TOKEN_SENTINEL,
  CLIENT_SECRET_SENTINEL,
  EXAMPLE,
  FILE_BYTES_SENTINEL,
  TOKEN_SENTINEL,
} from './__fixtures__/wiring/sentinels.js';
import { SlackModule } from './index.js';
import { rawToolHandlers } from '../../__fixtures__/mcp.js';
import { SlackClient } from '../../services/slack/slack-client.js';

const SECRETS: Array<[string, string]> = [
  ['access token', TOKEN_SENTINEL],
  ['captured token', CAPTURED_TOKEN_SENTINEL],
  ['captured cookie', CAPTURED_COOKIE_SENTINEL],
  ['client secret', CLIENT_SECRET_SENTINEL],
  ['authorization code', AUTH_CODE_SENTINEL],
  ['file bytes', FILE_BYTES_SENTINEL],
];

const PRIVATE_FILE_PATH = new URL(EXAMPLE.fileUrl).pathname;
const VERIFICATION_CACHE_MS = 60 * 1000;
const TOKEN_LITERAL = /xox[a-z]-[0-9A-Za-z]{8}/;
const SOURCE_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const stateResultSchema = z.looseObject({ state: z.string() });
const statusResultSchema = stateResultSchema.extend({
  app_configured: z.boolean().optional(),
  scopes_missing: z.array(z.string()).optional(),
});
const pendingLoginSchema = z.looseObject({ state: z.string(), authorize_url: z.string(), completion: z.string() });
const loginResultSchema = z.looseObject({ team_id: z.string() });
const logoutResultSchema = z.looseObject({ revoked: z.boolean() });
const prepareResultSchema = z.looseObject({ confirmation_token: z.string() });
const messageReadResultSchema = z.looseObject({
  results: z.array(
    z.looseObject({
      items: z.array(
        z.looseObject({
          ts: z.string(),
          hasAttachments: z.boolean(),
          attachments: z.unknown().optional(),
          text: z.string().optional(),
        }),
      ),
    }),
  ),
});

let handlers: ToolHandlers;
let logs: ConsoleCapture;
let observations: string[];

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> {
  const outcome = await callTool(handlers, name, args);
  observations.push(observedText(outcome));
  return outcome;
}

function expectAbsent(texts: string[], forbidden: Array<[string, string]>, label: string): void {
  const all = texts.join('\n');
  for (const [name, value] of forbidden) {
    expect(all.includes(value), `${label}: ${name}`).toBe(false);
  }
}

function isUploadHostRequest(request: RecordedRequest): boolean {
  return request.apiMethod === undefined;
}

// The host is compared whole: a lookalike such as a longer name that starts with a file host is not one.
const SLACK_FILE_HOSTS = ['files.slack.com', 'files-origin.slack.com'];

function isSlackFileHostRequest(request: RecordedRequest): boolean {
  return SLACK_FILE_HOSTS.includes(request.host);
}

function expectSecretsOnlyWhereTheyBelong(requests: RecordedRequest[]): void {
  for (const request of requests) {
    const where = `${request.httpMethod} ${request.host}${request.path}`;
    const rendered = renderRequest(request);

    expect(`${request.url}\n${request.body}`.includes(TOKEN_SENTINEL), `${where}: token in url or body`).toBe(false);
    expect(
      `${request.url}\n${request.body}`.includes(CAPTURED_TOKEN_SENTINEL),
      `${where}: captured token in url or body`,
    ).toBe(false);
    const headersWithToken = Object.entries(request.headers)
      .filter(([, value]) => value.includes(TOKEN_SENTINEL) || value.includes(CAPTURED_TOKEN_SENTINEL))
      .map(([name]) => name);
    if (headersWithToken.length > 0) {
      expect(headersWithToken, `${where}: token header`).toEqual(['authorization']);
      // The token goes to Slack API methods and to the two exact Slack file hosts, and to no other host.
      expect(
        !isUploadHostRequest(request) || isSlackFileHostRequest(request),
        `${where}: token sent to a host that is neither an api method nor a Slack file host`,
      ).toBe(true);
    }

    // A web session's cookie travels only beside its token, to the web client host or an exact Slack file host.
    const cookieHeaders = Object.entries(request.headers).filter(([name]) => name.toLowerCase() === 'cookie');
    if (cookieHeaders.length > 0) {
      expect(['app.slack.com', ...SLACK_FILE_HOSTS], `${where}: cookie sent to another host`).toContain(request.host);
      expect(headersWithToken, `${where}: cookie without its token`).toEqual(['authorization']);
      expect(cookieHeaders, `${where}: cookie header`).toEqual([['cookie', `d=${CAPTURED_COOKIE_SENTINEL}`]]);
    }
    expect(
      `${request.url}\n${request.body}`.includes(CAPTURED_COOKIE_SENTINEL),
      `${where}: cookie in url or body`,
    ).toBe(false);

    expect(rendered.includes(CLIENT_SECRET_SENTINEL), `${where}: client secret`).toBe(false);
    if (request.apiMethod !== 'oauth.v2.access') {
      expect(rendered.includes(AUTH_CODE_SENTINEL), `${where}: authorization code`).toBe(false);
    }
    if (!isUploadHostRequest(request)) {
      expect(rendered.includes(FILE_BYTES_SENTINEL), `${where}: file bytes`).toBe(false);
    }
  }
}

function expectCleanRun(label: string): void {
  expectAbsent([...observations, ...logs.lines()], SECRETS, label);
  expectSecretsOnlyWhereTheyBelong(fakeSlackApi.requests);
}

async function startLogin(args: Record<string, unknown> = {}) {
  const outcome = await call('slack_login', args);
  const pending = resultJson(pendingLoginSchema, outcome);
  expect(pending.state).toBe('pending');
  const authorizeUrl = new URL(pending.authorize_url);
  return {
    pending,
    state: authorizeUrl.searchParams.get('state') as string,
    redirect: new URL(authorizeUrl.searchParams.get('redirect_uri') as string),
  };
}

function redirectedAddress(redirect: URL, params: Record<string, string>): string {
  return `${redirect.origin}${redirect.pathname}?${new URLSearchParams(params)}`;
}

function exchangeVerifier(): string {
  const exchanges = fakeSlackApi.requestsFor('oauth.v2.access');
  expect(exchanges).toHaveLength(1);
  const verifier = fakeSlackApi.fieldsOf(exchanges[0]).code_verifier as string;
  expect(verifier.length).toBeGreaterThanOrEqual(43);
  return verifier;
}

function advancePastVerificationCache(): void {
  vi.setSystemTime(new Date(Date.now() + VERIFICATION_CACHE_MS + 1000));
}

function sourceFilesOutsideTests(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFilesOutsideTests(path);
    return path.endsWith('.test.ts') ? [] : [path];
  });
}

beforeEach(() => {
  resetSandbox();
  writeAppConfig();
  fakeSlackApi.reset();
  handlers = rawToolHandlers(new SlackModule(), { slack: new SlackClient() }) as ToolHandlers;
  logs = captureConsole();
  observations = [];
});

afterEach(async () => {
  vi.useRealTimers();
  await callTool(handlers, 'slack_logout', { revoke: false });
  logs.restore();
  vi.unstubAllGlobals();
});

afterAll(removeSandbox);

describe('login by link', () => {
  it('keeps secrets out of a login completed through the loopback listener', async () => {
    const { pending, state, redirect } = await startLogin();
    expect(pending.completion).toBe('callback');

    const page = await loopbackRequest(
      Number(redirect.port),
      `${redirect.pathname}?${new URLSearchParams({ code: AUTH_CODE_SENTINEL, state })}`,
    );
    observations.push(page.body);

    expect(page.status).toBe(200);
    const status = await eventually(
      () => call('slack_get_status', { verify: false }),
      (outcome) => !outcome.thrown && resultJson(stateResultSchema, outcome).state === 'connected',
    );
    expect(resultJson(stateResultSchema, status).state).toBe('connected');
    expectAbsent([...observations, ...logs.lines()], [['code verifier', exchangeVerifier()]], 'callback login');
    expectCleanRun('callback login');
  });

  it('completes a login on its own free port while another process holds the production port', async () => {
    const decoy = await holdProductionPort();
    try {
      const { pending, state, redirect } = await startLogin();
      expect(pending.completion).toBe('callback');
      expect(redirect.port).not.toBe(String(PRODUCTION_CALLBACK_PORT));

      const page = await loopbackRequest(
        Number(redirect.port),
        `${redirect.pathname}?${new URLSearchParams({ code: AUTH_CODE_SENTINEL, state })}`,
      );
      observations.push(page.body);

      expect(decoy.requests, 'requests that reached the other listener').toEqual([]);
      expect(page.status).toBe(200);
      const status = await eventually(
        () => call('slack_get_status', { verify: false }),
        (outcome) => !outcome.thrown && resultJson(stateResultSchema, outcome).state === 'connected',
      );
      expect(resultJson(stateResultSchema, status).state).toBe('connected');
      const exchanges = fakeSlackApi.requestsFor('oauth.v2.access');
      expect(exchanges).toHaveLength(1);
      expect(fakeSlackApi.fieldsOf(exchanges[0]).redirect_uri).toBe(redirect.href);
      expectCleanRun('login beside a busy production port');
    } finally {
      await decoy.release();
    }
  });

  it('keeps secrets out of what the listener answers to a wrong state and to stray requests', async () => {
    const { state, redirect } = await startLogin();
    const port = Number(redirect.port);
    const query = (stateValue: string) => `?${new URLSearchParams({ code: AUTH_CODE_SENTINEL, state: stateValue })}`;

    const otherPath = await loopbackRequest(port, `/elsewhere${query(state)}`);
    const otherMethod = await loopbackRequest(port, `${redirect.pathname}${query(state)}`, 'POST');
    const wrongState = await loopbackRequest(port, `${redirect.pathname}${query('wrong-state-value')}`);
    observations.push(otherPath.body, otherMethod.body, wrongState.body);

    expect(otherPath.status).toBe(404);
    expect(otherMethod.status).toBe(404);
    expect(wrongState.body.length).toBeGreaterThan(0);
    expect(fakeSlackApi.requestsFor('oauth.v2.access')).toHaveLength(0);
    expectCleanRun('listener refusals');
  });

  it('keeps secrets out of a login completed by pasting the redirected address', async () => {
    const { state, redirect } = await startLogin();

    const completed = await call('slack_login', {
      redirected_url: redirectedAddress(redirect, { code: AUTH_CODE_SENTINEL, state }),
    });

    expect(resultJson(loginResultSchema, completed).team_id).toBe(EXAMPLE.teamId);
    expect(tokenFileExists()).toBe(true);
    expectAbsent([...observations, ...logs.lines()], [['code verifier', exchangeVerifier()]], 'paste login');
    expectCleanRun('paste login');
  });

  it('keeps secrets out of a login completed by pasting the bare code', async () => {
    await startLogin();

    const completed = await call('slack_login', { redirected_url: AUTH_CODE_SENTINEL });

    expect(resultJson(loginResultSchema, completed).team_id).toBe(EXAMPLE.teamId);
    expectCleanRun('bare code login');
  });

  it('does not echo a pasted address or code when the state is unknown or nothing is pending', async () => {
    const { redirect } = await startLogin();
    const unknownState = await call('slack_login', {
      redirected_url: redirectedAddress(redirect, { code: AUTH_CODE_SENTINEL, state: 'unknown-state-value' }),
    });
    await call('slack_logout', { revoke: false });
    await call('slack_login', { redirected_url: AUTH_CODE_SENTINEL });

    expect(unknownState.thrown?.message).toContain('state_mismatch');
    expect(tokenFileExists()).toBe(false);
    expect(fakeSlackApi.requestsFor('oauth.v2.access')).toHaveLength(0);
    expectCleanRun('refused pastes');
  });

  it('keeps secrets out of a code that Slack refuses and out of an unreachable exchange', async () => {
    fakeSlackApi.failSlack('oauth.v2.access', 'invalid_code');
    const first = await startLogin();
    const refused = await call('slack_login', {
      redirected_url: redirectedAddress(first.redirect, { code: AUTH_CODE_SENTINEL, state: first.state }),
    });

    fakeSlackApi.failNetwork('oauth.v2.access');
    const second = await startLogin();
    const unreachable = await call('slack_login', {
      redirected_url: redirectedAddress(second.redirect, { code: AUTH_CODE_SENTINEL, state: second.state }),
    });

    expect(refused.thrown?.message).toContain('exchange_failed');
    expect(refused.thrown?.message).toContain('invalid_code');
    expect(unreachable.thrown?.message).toContain('exchange_failed');
    expect(tokenFileExists()).toBe(false);
    expectCleanRun('failed exchanges');
  });

  it('refuses an app config readable by others without echoing its content', async () => {
    writeAppConfig({ fileMode: 0o644 });

    const login = await call('slack_login');
    const status = await call('slack_get_status');

    expect(login.thrown?.message).toContain('app_not_configured');
    expect(resultJson(statusResultSchema, status).state).toBe('not_connected');
    expect(resultJson(statusResultSchema, status).app_configured).toBe(false);
    expectCleanRun('unsafe app config');
  });
});

describe('login from the dev-dashboard session', () => {
  it('adopts the captured pair, sends it only to the web host, and keeps it out of results and logs', async () => {
    writeCapturedSession();
    const before = readCapturedSessionText();

    const login = await call('slack_login');
    const status = await call('slack_get_status');
    const read = await call('slack_get_messages', { messages: [{ channel: EXAMPLE.channelId }] });

    expect(resultJson(stateResultSchema, login).state).toBe('connected');
    expect(resultJson(statusResultSchema, status).state).toBe('connected');
    expect(resultJson(statusResultSchema, status).scopes_missing).toBeUndefined();
    expect(read.thrown).toBeUndefined();
    expect(readCapturedSessionText()).toBe(before);
    expectCleanRun('adopted session');

    const webRequests = fakeSlackApi.requests.filter((request) => request.host === 'app.slack.com');
    expect(webRequests.length).toBeGreaterThan(0);
    for (const request of webRequests) {
      expect(request.headers.authorization).toBe(`Bearer ${CAPTURED_TOKEN_SENTINEL}`);
      expect(request.headers.cookie).toBe(`d=${CAPTURED_COOKIE_SENTINEL}`);
    }

    const logout = await call('slack_logout');
    expect(resultJson(logoutResultSchema, logout).revoked).toBe(false);
    expect(tokenFileExists()).toBe(false);
    expect(readCapturedSessionText()).toBe(before);
    expectCleanRun('adopted logout');
  });
});

describe('status', () => {
  it('keeps secrets out of every state', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    const notConnected = await call('slack_get_status');
    writeToken();
    const connected = await call('slack_get_status');
    advancePastVerificationCache();
    fakeSlackApi.failSlack('auth.test', 'invalid_auth');
    const expired = await call('slack_get_status');
    advancePastVerificationCache();
    fakeSlackApi.failNetwork('auth.test');
    const unverified = await call('slack_get_status');
    const offline = await call('slack_get_status', { verify: false });

    expect(resultJson(stateResultSchema, notConnected).state).toBe('not_connected');
    expect(resultJson(stateResultSchema, connected).state).toBe('connected');
    expect(resultJson(stateResultSchema, expired).state).toBe('expired');
    expect(resultJson(stateResultSchema, unverified).state).toBe('unverified');
    expect(resultJson(stateResultSchema, offline).state).toBe('connected');
    expectCleanRun('status states');
  });
});

describe('reads', () => {
  beforeEach(() => {
    writeToken();
  });

  it('keeps secrets out of successful results', async () => {
    for (const { label, tool, args } of READ_CALLS) {
      const outcome = await call(tool, args);
      expect(outcome.thrown, `${tool} (${label})`).toBeUndefined();
    }

    expectCleanRun('successful reads');
  });

  it('keeps file payload secrets out of wired reads', async () => {
    const signedUrl = 'https://files.slack.com/EXAMPLE-secret-file?signature=EXAMPLE-private';
    const shared = {
      ...rawMessage({ ts: EXAMPLE.rootTs, user: EXAMPLE.peerId, text: 'EXAMPLE-message', replyCount: 1 }),
      subtype: 'file_share',
      files: [
        hostedFileObject({
          id: 'F0EXAMPLE01',
          name: 'EXAMPLE-notes.txt',
          size: 0,
          preview: FILE_BYTES_SENTINEL,
          preview_plain: FILE_BYTES_SENTINEL,
          preview_highlight: FILE_BYTES_SENTINEL,
          content: FILE_BYTES_SENTINEL,
          permalink_public: signedUrl,
          thumb_64: signedUrl,
          headers: { authorization: TOKEN_SENTINEL, cookie: CAPTURED_COOKIE_SENTINEL },
          access_token: CAPTURED_TOKEN_SENTINEL,
          client_secret: CLIENT_SECRET_SENTINEL,
          authorization_code: AUTH_CODE_SENTINEL,
          nested: { token: TOKEN_SENTINEL, cookie: CAPTURED_COOKIE_SENTINEL, signed_url: signedUrl },
        }),
      ],
    };
    const ordinary = rawMessage({
      ts: EXAMPLE.replyTs,
      threadTs: EXAMPLE.rootTs,
      user: EXAMPLE.meId,
      text: 'EXAMPLE-message',
    });
    fakeSlackApi.onMethod('conversations.history', () => ({ data: { ok: true, messages: [ordinary, shared] } }));
    fakeSlackApi.onMethod('conversations.replies', () => ({ data: { ok: true, messages: [shared, ordinary] } }));
    fakeSlackApi.onMethod('search.messages', () => ({
      data: {
        ok: true,
        messages: {
          total: 2,
          matches: [ordinary, shared].map((message) => ({ ...message, channel: { id: EXAMPLE.channelId } })),
        },
      },
    }));
    const forbiddenKeys = [
      'files',
      'title',
      'preview',
      'preview_plain',
      'preview_highlight',
      'content',
      'permalink_public',
      'thumb_64',
      'url_private',
      'url_private_download',
      'headers',
      'authorization',
      'cookie',
      'access_token',
      'client_secret',
      'authorization_code',
      'nested',
      'token',
      'signed_url',
    ];
    const messageCalls = READ_CALLS.filter(({ tool }) =>
      ['slack_get_messages', 'slack_get_threads', 'slack_search_messages'].includes(tool),
    );

    for (const { tool, args } of messageCalls) {
      for (const fields of [undefined, ['text']]) {
        const outcome = await call(tool, { ...args, ...(fields === undefined ? {} : { fields }) });
        expect(outcome.thrown, tool).toBeUndefined();
        const body = resultJson(messageReadResultSchema, outcome);
        const items = body.results.flatMap((result) => result.items);
        expect(items).toHaveLength(2);
        const fileMessage = items.find((item) => item.ts === EXAMPLE.rootTs);
        expect(fileMessage?.hasAttachments, tool).toBe(true);
        expect(fileMessage?.attachments).toEqual([
          { file_id: 'F0EXAMPLE01', name: 'EXAMPLE-notes.txt', size: 0, type: 'text/plain' },
        ]);
        const noFileMessage = items.find((item) => item.ts === EXAMPLE.replyTs);
        expect(noFileMessage?.hasAttachments, tool).toBe(false);
        expect(noFileMessage).not.toHaveProperty('attachments');
        const keys = collectKeys(body);
        for (const key of forbiddenKeys) expect(keys.has(key), `${tool}: key ${key}`).toBe(false);
        if (fields === undefined) expect(keys.has('text'), tool).toBe(false);
        else expect(items.map((item) => item.text)).toEqual(['EXAMPLE-message', 'EXAMPLE-message']);
      }
    }

    expectAbsent(
      [...observations, ...logs.lines()],
      [
        ['private file address', PRIVATE_FILE_PATH],
        ['signed file address', signedUrl],
      ],
      'attachment reads',
    );
    expectCleanRun('attachment reads');
    expect(fakeSlackApi.requestsFor('files.info')).toEqual([]);
    expect(fakeSlackApi.fileHostRequests()).toEqual([]);
  });

  it('keeps secrets out of the error for a rejected session', async () => {
    fakeSlackApi.failEverySlackMethod('token_revoked');

    for (const { label, tool, args } of READ_CALLS) {
      const outcome = await call(tool, args);
      expect(outcome.thrown?.message, `${tool} (${label})`).toContain('session_rejected');
    }

    expectCleanRun('rejected session');
  });

  it('keeps secrets out of rate-limit and unreachable errors', async () => {
    fakeSlackApi.failHttp('search.messages', 429, { 'retry-after': '7' });
    fakeSlackApi.failHttp('conversations.history', 429, { 'retry-after': '7' });
    const limited = [
      await call('slack_search_messages', { queries: [{ query: 'EXAMPLE' }] }),
      await call('slack_get_messages', { messages: [{ channel: EXAMPLE.channelId }] }),
    ];
    fakeSlackApi.failNetwork('search.messages');
    fakeSlackApi.failNetwork('conversations.history');
    const unreachable = [
      await call('slack_search_messages', { queries: [{ query: 'EXAMPLE' }] }),
      await call('slack_get_messages', { messages: [{ channel: EXAMPLE.channelId }] }),
    ];

    for (const outcome of limited) expect(observedText(outcome)).toContain('rate_limited');
    for (const outcome of unreachable) expect(observedText(outcome)).toContain('unreachable');
    expectCleanRun('failing reads');
  });
});

describe('writes', () => {
  beforeEach(() => {
    writeToken();
  });

  async function prepareAndConfirm(items: Record<string, unknown>[]): Promise<ToolOutcome> {
    const prepared = await call('slack_prepare_write', { items });
    return call('slack_confirm_write', {
      confirmation_token: resultJson(prepareResultSchema, prepared).confirmation_token,
    });
  }

  it('sends file bytes only to the upload host and keeps every secret out of the results', async () => {
    const path = writeUploadFile('note.txt', `${FILE_BYTES_SENTINEL}\n`);

    const confirmed = await prepareAndConfirm([postItem('hello'), reactItem(), uploadItem(path)]);

    expect(confirmed.thrown).toBeUndefined();
    const uploads = fakeSlackApi.uploadHostRequests();
    expect(uploads).toHaveLength(1);
    expect(uploads[0].body.includes(FILE_BYTES_SENTINEL)).toBe(true);
    expectCleanRun('confirmed writes');
  });

  it('keeps file bytes out of the error when Slack rejects the upload at any step', async () => {
    const path = writeUploadFile('note.txt', `${FILE_BYTES_SENTINEL}\n`);

    fakeSlackApi.failSlack('files.getUploadURLExternal', 'not_allowed_token_type');
    const rejectedUrl = await prepareAndConfirm([uploadItem(path)]);
    fakeSlackApi.resetHandlers();
    fakeSlackApi.failUploadHost(500);
    const rejectedBytes = await prepareAndConfirm([uploadItem(path)]);
    fakeSlackApi.resetHandlers();
    fakeSlackApi.failSlack('files.completeUploadExternal', 'invalid_arguments');
    const rejectedComplete = await prepareAndConfirm([uploadItem(path)]);

    for (const outcome of [rejectedUrl, rejectedBytes, rejectedComplete]) {
      expect(observedText(outcome)).toContain('upload_rejected');
    }
    expectCleanRun('upload rejections');
  });

  it('keeps file bytes out of the error when the file changed after the preview', async () => {
    const path = writeUploadFile('note.txt', `${FILE_BYTES_SENTINEL}-A\n`);
    const prepared = await call('slack_prepare_write', { items: [uploadItem(path)] });
    writeFileSync(path, `${FILE_BYTES_SENTINEL}-B\n`);
    const sameSize = await call('slack_confirm_write', {
      confirmation_token: resultJson(prepareResultSchema, prepared).confirmation_token,
    });

    const preparedAgain = await call('slack_prepare_write', { items: [uploadItem(path)] });
    rmSync(path);
    const removed = await call('slack_confirm_write', {
      confirmation_token: resultJson(prepareResultSchema, preparedAgain).confirmation_token,
    });

    expect(observedText(sameSize)).toContain('file_changed');
    expect(observedText(removed)).toContain('file_changed');
    expectCleanRun('changed files');
  });

  it('keeps secrets out of a post or a reaction that Slack refuses', async () => {
    fakeSlackApi.failSlack('chat.postMessage', 'not_in_channel');
    fakeSlackApi.failSlack('reactions.add', 'already_reacted');

    const confirmed = await prepareAndConfirm([postItem('hello'), reactItem()]);

    expect(observedText(confirmed)).toContain('not_in_channel');
    expectCleanRun('refused writes');
  });
});

describe('downloads', () => {
  beforeEach(() => {
    writeToken();
  });

  function downloadTo(name: string): Promise<ToolOutcome> {
    return call('slack_download_file', { file: EXAMPLE.fileId, path: join(uploadDirectory, name) });
  }

  // The file's private address is a capability: it never appears in a result, a log or an error.
  function expectCleanDownloadRun(label: string): void {
    expectAbsent([...observations, ...logs.lines()], [['private file address', PRIVATE_FILE_PATH]], label);
    expectCleanRun(label);
  }

  it('sends the token to the Slack file hosts as an authorization header only, and keeps the bytes out of results and logs', async () => {
    const plain = await downloadTo('plain.bin');
    fakeSlackApi.onFileHost((_fields, request): Reply =>
      request.host === 'files.slack.com'
        ? { data: streamOf(), status: 302, headers: { location: EXAMPLE.fileRedirectUrl } }
        : {
            data: streamOf(Buffer.from(FILE_BYTES_SENTINEL)),
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          },
    );
    const redirected = await downloadTo('redirected.bin');

    expect(plain.thrown).toBeUndefined();
    expect(redirected.thrown).toBeUndefined();
    expect(readFileSync(join(uploadDirectory, 'plain.bin'), 'utf8')).toBe(FILE_BYTES_SENTINEL);
    const fileRequests = fakeSlackApi.fileHostRequests();
    expect(fileRequests.map((request) => request.host)).toEqual([
      'files.slack.com',
      'files.slack.com',
      'files-origin.slack.com',
    ]);
    for (const request of fileRequests) {
      expect(request.headers.authorization, request.host).toBe(`Bearer ${TOKEN_SENTINEL}`);
      expect(request.headers.cookie, `${request.host}: an app login has no cookie to send`).toBeUndefined();
    }
    expectCleanDownloadRun('downloads that succeed and redirect');
  });

  it('keeps secrets and file bytes out of every download that Slack or the transfer fails, or that is refused', async () => {
    const leakyError = Object.assign(new Error(`socket closed while using ${TOKEN_SENTINEL}`), { code: 'ECONNRESET' });
    const outcomes: ToolOutcome[] = [];

    fakeSlackApi.failSlack('files.info', 'file_not_found');
    outcomes.push(await downloadTo('not-found.bin'));
    fakeSlackApi.failSlack('files.info', 'missing_scope');
    outcomes.push(await downloadTo('missing-scope.bin'));
    fakeSlackApi.failEverySlackMethod('token_revoked');
    const revoked = await downloadTo('revoked.bin');
    outcomes.push(revoked);
    fakeSlackApi.resetHandlers();

    fakeSlackApi.onFileHost(() => ({ data: streamOf(Buffer.from('gone')), status: 404, headers: {} }));
    outcomes.push(await downloadTo('http-404.bin'));
    fakeSlackApi.onFileHost(() => ({
      data: streamOf(Buffer.from('slow')),
      status: 429,
      headers: { 'retry-after': '7' },
    }));
    outcomes.push(await downloadTo('http-429.bin'));
    fakeSlackApi.onFileHost(() => ({
      data: streamFailingAfter(Buffer.from(FILE_BYTES_SENTINEL.slice(0, 8)), leakyError),
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    }));
    outcomes.push(await downloadTo('interrupted.bin'));
    fakeSlackApi.onFileHost(() => ({
      data: streamOf(Buffer.from(FILE_BYTES_SENTINEL)),
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
    outcomes.push(await downloadTo('sign-in.bin'));
    fakeSlackApi.onFileHost(() => ({
      data: streamOf(),
      status: 302,
      headers: { location: 'https://sign-in.example.invalid/' },
    }));
    outcomes.push(await downloadTo('off-list.bin'));

    for (const outcome of outcomes) expect(outcome.thrown, observedText(outcome)).toBeDefined();
    expect(revoked.thrown?.message).toContain('session_rejected');
    expectCleanDownloadRun('failed and refused downloads');
  });

  it("sends a browser session's token and cookie to the Slack file hosts only, and keeps them out of results and logs", async () => {
    resetSandbox();
    writeAppConfig();
    writeCapturedSession();
    const login = await call('slack_login');
    expect(resultJson(stateResultSchema, login).state).toBe('connected');

    fakeSlackApi.onFileHost((_fields, request): Reply =>
      request.host === 'files.slack.com'
        ? { data: streamOf(), status: 302, headers: { location: EXAMPLE.fileRedirectUrl } }
        : {
            data: streamOf(Buffer.from(FILE_BYTES_SENTINEL)),
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          },
    );
    const redirected = await downloadTo('session-redirected.bin');
    fakeSlackApi.onFileHost(() => ({
      data: streamOf(),
      status: 302,
      headers: { location: 'https://sign-in.example.invalid/' },
    }));
    const offList = await downloadTo('session-off-list.bin');
    fakeSlackApi.onFileHost(() => ({
      data: streamOf(Buffer.from('<html>sign in</html>')),
      status: 200,
      headers: { 'content-type': 'text/html' },
    }));
    const signIn = await downloadTo('session-sign-in.bin');

    expect(redirected.thrown, observedText(redirected)).toBeUndefined();
    expect(offList.thrown?.message).toContain('download_not_authorized');
    expect(signIn.thrown?.message).toContain('download_not_authorized');
    const fileRequests = fakeSlackApi.fileHostRequests();
    expect(fileRequests.map((request) => request.host)).toEqual([
      'files.slack.com',
      'files-origin.slack.com',
      'files.slack.com',
      'files.slack.com',
    ]);
    for (const request of fileRequests) {
      expect(request.headers.authorization, request.host).toBe(`Bearer ${CAPTURED_TOKEN_SENTINEL}`);
      expect(request.headers.cookie, request.host).toBe(`d=${CAPTURED_COOKIE_SENTINEL}`);
    }
    expect(fakeSlackApi.requests.filter((request) => request.host === 'sign-in.example.invalid')).toEqual([]);
    expectCleanDownloadRun('downloads with a browser session');
  });
});

describe('logout', () => {
  beforeEach(() => {
    writeToken();
  });

  it('keeps secrets out of a revoking logout, a failed revoke and a local-only logout', async () => {
    const revoked = await call('slack_logout');
    expect(resultJson(logoutResultSchema, revoked).revoked).toBe(true);
    expect(tokenFileExists()).toBe(false);

    writeToken();
    fakeSlackApi.failNetwork('auth.revoke');
    const failedRevoke = await call('slack_logout');
    expect(resultJson(logoutResultSchema, failedRevoke).revoked).toBe(false);
    expect(tokenFileExists()).toBe(false);

    writeToken();
    const requestsBefore = fakeSlackApi.requests.length;
    await call('slack_logout', { revoke: false });
    expect(fakeSlackApi.requests.length).toBe(requestsBefore);

    expectCleanRun('logout');
  });
});

describe('source', () => {
  it('holds no real-looking access token outside tests', () => {
    const files = sourceFilesOutsideTests(SOURCE_ROOT);

    expect(files.some((file) => file.endsWith(join('services', 'slack', 'slack-client.ts')))).toBe(true);
    for (const file of files) {
      expect(TOKEN_LITERAL.test(readFileSync(file, 'utf8')), relative(SOURCE_ROOT, file)).toBe(false);
    }
  });
});
