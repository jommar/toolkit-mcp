import { beforeEach, describe, expect, it, vi } from 'vitest';
import { axiosHarness, createAxiosModuleMock } from './__fixtures__/axios-harness.js';

describe('axios harness stream bodies', () => {
  beforeEach(() => {
    axiosHarness.reset();
  });

  it('drains a pipe-bearing synchronous iterable before recording and responding', async () => {
    const consumed: string[] = [];
    const body = {
      pipe: vi.fn(),
      *[Symbol.iterator]() {
        for (const chunk of ['a', 'bc']) {
          consumed.push(chunk);
          yield Buffer.from(chunk);
        }
      },
    };
    const respond = vi.fn(() => ({ data: { ok: true } }));
    axiosHarness.respond(respond);
    const axios = await createAxiosModuleMock();

    const response = await axios.default.post('https://example.invalid/upload', body);

    expect(consumed).toEqual(['a', 'bc']);
    expect(axiosHarness.requests).toHaveLength(1);
    expect(axiosHarness.requests[0]).toMatchObject({ body, bodyParams: {}, streamedBytes: 3 });
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ body, streamedBytes: 3 }));
    expect(response.data).toEqual({ ok: true });
  });

  it.sequential('drains a string with a pipe inherited from String.prototype', async () => {
    const body = 'abc';
    const respond = vi.fn(() => ({ data: { ok: true } }));
    axiosHarness.respond(respond);
    const axios = await createAxiosModuleMock();
    const originalPipe = Object.getOwnPropertyDescriptor(String.prototype, 'pipe');
    let request: ReturnType<typeof axios.default.post>;

    try {
      Object.defineProperty(String.prototype, 'pipe', { configurable: true, value: vi.fn() });
      request = axios.default.post('https://example.invalid/upload', body);
    } finally {
      if (originalPipe) Object.defineProperty(String.prototype, 'pipe', originalPipe);
      else Reflect.deleteProperty(String.prototype, 'pipe');
    }

    const response = await request;
    expect(axiosHarness.requests).toHaveLength(1);
    expect(axiosHarness.requests[0]).toMatchObject({ body, bodyParams: { abc: '' }, streamedBytes: 3 });
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ body, streamedBytes: 3 }));
    expect(response.data).toEqual({ ok: true });
  });

  it('drains a callable async iterable with pipe before recording and responding', async () => {
    const consumed: string[] = [];
    const body = Object.assign(() => undefined, {
      pipe: vi.fn(),
      async *[Symbol.asyncIterator]() {
        for (const chunk of ['ab', 'cd']) {
          consumed.push(chunk);
          yield Buffer.from(chunk);
        }
      },
    });
    const respond = vi.fn(() => ({ data: { ok: true } }));
    axiosHarness.respond(respond);
    const axios = await createAxiosModuleMock();

    const response = await axios.default.post('https://example.invalid/upload', body);

    expect(axiosHarness.requests).toHaveLength(1);
    expect(axiosHarness.requests[0]).toMatchObject({ body, bodyParams: {}, streamedBytes: 4 });
    expect(consumed).toEqual(['ab', 'cd']);
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ body, streamedBytes: 4 }));
    expect(response.data).toEqual({ ok: true });
  });

  it('counts valid buffer and string chunks together', async () => {
    const body = {
      pipe: vi.fn(),
      *[Symbol.iterator]() {
        yield Buffer.from('ab');
        yield 'cde';
      },
    };
    const respond = vi.fn(() => ({ data: { ok: true } }));
    axiosHarness.respond(respond);
    const axios = await createAxiosModuleMock();

    await axios.default.post('https://example.invalid/upload', body);

    expect(axiosHarness.requests).toHaveLength(1);
    expect(axiosHarness.requests[0]).toMatchObject({ body, streamedBytes: 5 });
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ body, streamedBytes: 5 }));
  });

  it.each([
    { hidden: 'pipe', iterator: 'sync' },
    { hidden: Symbol.iterator, iterator: 'sync' },
    { hidden: Symbol.asyncIterator, iterator: 'async' },
  ])('drains valid proxy stream when $hidden is absent from has', async ({ hidden, iterator }) => {
    const consumed: string[] = [];
    function* chunks() {
      for (const chunk of ['a', 'bc']) {
        consumed.push(chunk);
        yield Buffer.from(chunk);
      }
    }
    const iterable =
      iterator === 'sync'
        ? { [Symbol.iterator]: chunks }
        : {
            async *[Symbol.asyncIterator]() {
              yield* chunks();
            },
          };
    const body = new Proxy(
      { pipe: vi.fn(), ...iterable },
      { has: (target, key) => (key === hidden ? false : Reflect.has(target, key)) },
    );
    const respond = vi.fn(() => ({ data: { ok: true } }));
    axiosHarness.respond(respond);
    const axios = await createAxiosModuleMock();

    expect(hidden in body).toBe(false);
    expect(typeof Reflect.get(body, hidden)).toBe('function');
    const response = await axios.default.post('https://example.invalid/upload', body);

    expect(axiosHarness.requests).toHaveLength(1);
    expect(axiosHarness.requests[0].body).toBe(body);
    expect(axiosHarness.requests[0].streamedBytes).toBe(3);
    expect(axiosHarness.requests[0].bodyParams).toEqual({});
    expect(consumed).toEqual(['a', 'bc']);
    expect(respond).toHaveBeenCalledWith(expect.objectContaining({ bodyParams: {}, streamedBytes: 3 }));
    expect(response.data).toEqual({ ok: true });
  });

  it.each([42, {}, { length: '3' }, null, undefined])(
    'rejects malformed stream chunk %s before recording or responding',
    async (chunk) => {
      const body = {
        pipe: vi.fn(),
        *[Symbol.iterator]() {
          yield Buffer.from('valid');
          yield chunk;
        },
      };
      const respond = vi.fn(() => ({ data: { ok: true } }));
      axiosHarness.respond(respond);
      const axios = await createAxiosModuleMock();

      const request = axios.default.post('https://example.invalid/upload', body);
      await expect(request).rejects.toThrow(TypeError);
      await expect(request).rejects.toThrow('stream chunk has no numeric length');
      expect(axiosHarness.requests).toHaveLength(0);
      expect(respond).not.toHaveBeenCalled();
    },
  );
});
