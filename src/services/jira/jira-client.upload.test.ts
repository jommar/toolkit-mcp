// A real JiraClient (real axios, real retry) against a node:http server on 127.0.0.1. The mocked-axios
// suite cannot see how the body is serialized on the wire or how often a request is re-sent.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JiraClient } from './jira-client.js';
import { GIF_BYTES, JPEG_BYTES, PNG_BYTES } from './__fixtures__/images.js';

interface SeenRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

type Reply = (req: SeenRequest, res: http.ServerResponse, nth: number) => void;

let server: http.Server;
let seen: SeenRequest[];
let reply: Reply;

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** Reads the whole request, then drops the socket without answering the first request to each URL; later ones get `then`. */
const dropFirstThen =
  (then: Reply): Reply =>
  (req, res, nth) => {
    if (nth === 1) {
      res.socket?.destroy();
      return;
    }
    then(req, res, nth);
  };

const created = (id: string, filename: string, mimeType: string, size: number) => ({
  self: `http://127.0.0.1/rest/api/3/attachment/${id}`,
  id,
  filename,
  author: { accountId: 'acc-1', displayName: 'Example User' },
  created: '2026-11-30T10:00:00.000+0000',
  size,
  mimeType,
  content: `http://127.0.0.1/rest/api/3/attachment/content/${id}`,
});

beforeEach(async () => {
  seen = [];
  reply = (_req, res) => json(res, 200, []);
  const perUrl = new Map<string, number>();
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(request);
      const nth = (perUrl.get(request.url) ?? 0) + 1;
      perUrl.set(request.url, nth);
      reply(request, res, nth);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function client(): JiraClient {
  const { port } = server.address() as AddressInfo;
  return new JiraClient({ baseUrl: `http://127.0.0.1:${port}`, email: 'user@example.com', token: 'example-token' });
}

/** Parses the multipart body the server received, using the boundary from its content type. */
async function fileParts(request: SeenRequest): Promise<File[]> {
  const form = await new Response(new Uint8Array(request.body), {
    headers: { 'content-type': String(request.headers['content-type']) },
  }).formData();
  expect([...form.keys()].every((name) => name === 'file')).toBe(true);
  return form.getAll('file') as File[];
}

const uploads = () => seen.filter((r) => r.url.endsWith('/attachments'));

describe('JiraClient.addAttachments over HTTP', () => {
  it('sends a multipart request with the file part, the no-check header and Basic auth', async () => {
    reply = (_req, res) => json(res, 200, [created('10001', 'shot.png', 'image/png', PNG_BYTES.length)]);

    await client().addAttachments('PROJ-123', [{ filename: 'shot.png', mimeType: 'image/png', content: PNG_BYTES }]);

    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('/rest/api/3/issue/PROJ-123/attachments');
    expect(request.headers['content-type']).toMatch(/^multipart\/form-data; boundary=\S+$/);
    expect(request.headers['x-atlassian-token']).toBe('no-check');
    expect(request.headers.authorization).toMatch(/^Basic /);
    // The JSON default header turns a FormData body into `{"file":{}}`; the body must not be JSON.
    expect(request.body.toString('latin1').trimStart()).not.toMatch(/^[{"]/);

    const parts = await fileParts(request);
    expect(parts).toHaveLength(1);
    expect(parts[0].name).toBe('shot.png');
    expect(parts[0].type).toBe('image/png');
    expect(Buffer.from(await parts[0].arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });

  it('sends several files in one request and returns the created attachments in the server order', async () => {
    reply = (_req, res) =>
      json(res, 200, [
        created('10003', 'c.gif', 'image/gif', GIF_BYTES.length),
        created('10001', 'a.png', 'image/png', PNG_BYTES.length),
        created('10002', 'b.jpg', 'image/jpeg', JPEG_BYTES.length),
      ]);
    const files = [
      { filename: 'a.png', mimeType: 'image/png', content: PNG_BYTES },
      { filename: 'b.jpg', mimeType: 'image/jpeg', content: JPEG_BYTES },
      { filename: 'c.gif', mimeType: 'image/gif', content: GIF_BYTES },
    ];

    const result = await client().addAttachments('PROJ-123', files);

    expect(seen).toHaveLength(1);
    const parts = await fileParts(seen[0]);
    expect(parts).toHaveLength(3);
    for (const [i, file] of files.entries()) {
      expect(parts[i].name).toBe(file.filename);
      expect(parts[i].type).toBe(file.mimeType);
      expect(Buffer.from(await parts[i].arrayBuffer()).equals(file.content)).toBe(true);
    }
    expect(result).toEqual([
      { id: '10003', filename: 'c.gif', size: GIF_BYTES.length, mimeType: 'image/gif' },
      { id: '10001', filename: 'a.png', size: PNG_BYTES.length, mimeType: 'image/png' },
      { id: '10002', filename: 'b.jpg', size: JPEG_BYTES.length, mimeType: 'image/jpeg' },
    ]);
  });

  it('reports a dropped connection after the upload arrived, without sending it again', async () => {
    reply = dropFirstThen((_req, res) => json(res, 200, [created('10001', 'shot.png', 'image/png', PNG_BYTES.length)]));

    const outcome = await client()
      .addAttachments('PROJ-123', [{ filename: 'shot.png', mimeType: 'image/png', content: PNG_BYTES }])
      .then(
        () => ({ threw: false as const }),
        (error: { code?: string; response?: unknown }) => ({ threw: true as const, error }),
      );

    expect(outcome.threw).toBe(true);
    if (outcome.threw) {
      expect(outcome.error.response).toBeUndefined();
      expect(outcome.error.code).toBeTruthy();
    }
    expect(uploads()).toHaveLength(1);
    expect(uploads()[0].body.length).toBeGreaterThan(PNG_BYTES.length);
  });

  it('rejects an error response with its status after one request', async () => {
    reply = (_req, res) => json(res, 404, { errorMessages: ['Issue does not exist'] });

    const outcome = await client()
      .addAttachments('PROJ-404', [{ filename: 'shot.png', mimeType: 'image/png', content: PNG_BYTES }])
      .then(
        () => ({ threw: false as const }),
        (error: { isAxiosError?: boolean; response?: { status?: number; data?: unknown } }) => ({
          threw: true as const,
          error,
        }),
      );

    expect(outcome.threw).toBe(true);
    if (outcome.threw) {
      expect(outcome.error.isAxiosError).toBe(true);
      expect(outcome.error.response?.status).toBe(404);
      expect(outcome.error.response?.data).toEqual({ errorMessages: ['Issue does not exist'] });
    }
    expect(seen).toHaveLength(1);
  });
});

describe('other POSTs still retry after the socket drops', () => {
  it('addComment is sent again and resolves', async () => {
    reply = dropFirstThen((_req, res) => json(res, 201, { id: '20001', created: '2026-11-30T10:00:00.000+0000' }));

    await expect(client().addComment('PROJ-123', 'hello')).resolves.toBeDefined();

    expect(seen.filter((r) => r.url === '/rest/api/3/issue/PROJ-123/comment')).toHaveLength(2);
  });
});

describe('wiki comments over HTTP', () => {
  const ack = (id: string) => ({
    id,
    created: '2026-11-30T10:00:00.000+0000',
    updated: '2026-11-30T10:00:00.000+0000',
  });

  /** The parsed JSON body: an object whose only key is `body`, holding the exact string sent. */
  const expectStringBody = (request: SeenRequest, body: string) => {
    expect(request.headers['content-type']).toMatch(/^application\/json/);
    expect(request.headers.authorization).toMatch(/^Basic /);
    const parsed = JSON.parse(request.body.toString('utf8')) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['body']);
    expect(typeof parsed.body).toBe('string');
    expect(parsed.body).toBe(body);
  };

  it('POSTs a wiki comment to the v2 path with a JSON string body', async () => {
    const body = '!shot.png|thumbnail! see [~accountid:acc-1]';
    reply = (_req, res) => json(res, 201, ack('20001'));

    const result = await client().addComment('PROJ-123', body, undefined, 'wiki');

    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/rest/api/2/issue/PROJ-123/comment');
    expectStringBody(seen[0], body);
    expect(result.id).toBe('20001');
  });

  it('PUTs a wiki comment update to the v2 path with a JSON string body', async () => {
    const body = 'h2. Result\n!shot.png|thumbnail!';
    reply = (_req, res) => json(res, 200, ack('10001'));

    const result = await client().updateComment('PROJ-123', '10001', body, 'wiki');

    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('PUT');
    expect(seen[0].url).toBe('/rest/api/2/issue/PROJ-123/comment/10001');
    expectStringBody(seen[0], body);
    expect(result.id).toBe('10001');
  });

  it('re-sends a dropped wiki POST to the v2 path', async () => {
    reply = dropFirstThen((_req, res) => json(res, 201, ack('20001')));

    await expect(client().addComment('PROJ-123', '!shot.png|thumbnail!', undefined, 'wiki')).resolves.toBeDefined();

    expect(seen.filter((r) => r.url === '/rest/api/2/issue/PROJ-123/comment')).toHaveLength(2);
    expect(seen.filter((r) => r.url.startsWith('/rest/api/3/'))).toHaveLength(0);
  });

  it('sends nothing for a wiki reply', async () => {
    await expect(client().addComment('PROJ-123', '!shot.png|thumbnail!', '48106', 'wiki')).rejects.toThrow(
      /(?=.*wiki)(?=.*parentId)/s,
    );

    expect(seen).toHaveLength(0);
  });

  it('still sends a text comment to v3 with an ADF body', async () => {
    reply = (_req, res) => json(res, 201, ack('20002'));

    await client().addComment('PROJ-123', 'hello');

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('/rest/api/3/issue/PROJ-123/comment');
    const parsed = JSON.parse(seen[0].body.toString('utf8')) as { body: { type?: string } };
    expect(parsed.body.type).toBe('doc');
  });
});
