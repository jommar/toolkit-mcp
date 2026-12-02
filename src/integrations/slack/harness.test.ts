import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resultJson, type ToolOutcome } from './__fixtures__/wiring/harness.js';

const schema = z.looseObject({ nested: z.looseObject({ state: z.string() }) });
const outcome = (text: string): ToolOutcome => ({ name: 'example', text, thrown: undefined });

describe('wiring resultJson', () => {
  it('checks the requested shape without hiding extra properties from assertions', () => {
    const data = { nested: { state: 'connected', extra: 'nested' }, extra: 'outer' };
    expect(resultJson(schema, outcome(JSON.stringify(data)))).toEqual(data);
  });

  it('rejects invalid JSON and values that do not match the requested shape', () => {
    expect(() => resultJson(schema, outcome('{'))).toThrow();
    expect(() => resultJson(schema, outcome('{"nested":{"state":1}}'))).toThrow();
    expect(() => resultJson(schema, outcome('{"nested":{}}'))).toThrow();
  });

  it('rejects schemas that would hide properties from security or equality assertions', () => {
    expect(() => resultJson(z.object({ state: z.string() }), outcome('{"state":"ok","secret":true}'))).toThrow();
    expect(() => resultJson(schema, outcome('{"nested":{"state":"ok","__proto__":{"secret":true}}}'))).toThrow();
  });

  it('preserves thrown tool errors and allows callers to inspect arbitrary JSON', () => {
    const thrown: ToolOutcome = { name: 'example', text: '', thrown: { message: 'failed', code: 1, detail: '' } };
    expect(() => resultJson(z.unknown(), thrown)).toThrow('example threw: failed');
    expect(resultJson(z.unknown(), outcome('[1,{"private":true}]'))).toEqual([1, { private: true }]);
  });
});
