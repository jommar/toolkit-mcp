import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('../../services/index.js', () => ({
  JenkinsClient: class MockJenkinsClient {},
}));

import { JenkinsModule } from './index.js';
import { JenkinsClient } from '../../services/index.js';
import { jenkinsGetConsoleSchema, jenkinsGetJobsSchema } from './module.js';
import { contentText, inputJsonSchema, rawToolHandlers } from '../../__fixtures__/mcp.js';

function makeMockJenkins() {
  const methods = {
    getJobs: vi.fn<JenkinsClient['getJobs']>(),
    getBuilds: vi.fn<JenkinsClient['getBuilds']>(),
    getBuild: vi.fn<JenkinsClient['getBuild']>(),
    getConsole: vi.fn<JenkinsClient['getConsole']>(),
  } satisfies Partial<JenkinsClient>;
  return Object.assign(new JenkinsClient(), methods);
}

type MockJenkins = ReturnType<typeof makeMockJenkins>;

describe('JenkinsModule', () => {
  let mod: JenkinsModule;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mod = new JenkinsModule();
  });

  describe('id', () => {
    it('returns "jenkins"', () => {
      expect(mod.id).toBe('jenkins');
    });
  });

  describe('needsEnv', () => {
    beforeEach(() => {
      delete process.env.JENKINS_URL;
      delete process.env.JENKINS_USER;
      delete process.env.JENKINS_TOKEN;
    });

    it('returns true when all three env vars are set', () => {
      vi.stubEnv('JENKINS_URL', 'http://jenkins');
      vi.stubEnv('JENKINS_USER', 'jommar');
      vi.stubEnv('JENKINS_TOKEN', 'tok');
      expect(mod.needsEnv()).toBe(true);
    });

    it('returns false when any is missing', () => {
      vi.stubEnv('JENKINS_URL', 'http://jenkins');
      vi.stubEnv('JENKINS_USER', 'jommar');
      expect(mod.needsEnv()).toBe(false);
    });
  });

  describe('createToolHandlers', () => {
    let mockJenkins: MockJenkins;

    beforeEach(() => {
      mockJenkins = makeMockJenkins();
    });

    it('returns 5 handlers', () => {
      const handlers = rawToolHandlers(mod, { jenkins: mockJenkins });
      expect(Object.keys(handlers)).toHaveLength(5);
      expect(handlers).toHaveProperty('jenkins_get_jobs');
      expect(handlers).toHaveProperty('jenkins_get_builds');
      expect(handlers).toHaveProperty('jenkins_get_build');
      expect(handlers).toHaveProperty('jenkins_get_console');
      expect(handlers).toHaveProperty('jenkins_healthcheck');
    });

    it('jenkins_get_jobs delegates and returns a paginated envelope', async () => {
      mockJenkins.getJobs.mockResolvedValue({
        items: [
          {
            name: 'a',
            status: 'success',
            url: 'http://jenkins/job/a/',
            color: 'blue',
            lastBuildNumber: 1,
            lastResult: 'SUCCESS',
          },
        ],
        total: 1,
        hasMore: false,
      });
      const handlers = rawToolHandlers(mod, { jenkins: mockJenkins });
      const result = await handlers.jenkins_get_jobs({});
      const parsed = JSON.parse(contentText(result));
      expect(parsed.items).toHaveLength(1);
      expect(parsed.hasMore).toBe(false);
      expect(parsed.total).toBe(1);
    });

    it('rejects an invalid job name through Zod validation', async () => {
      const handlers = rawToolHandlers(mod, { jenkins: mockJenkins });
      await expect(handlers.jenkins_get_builds({ job: 'bad;job' })).rejects.toThrow();
    });
  });

  describe('getToolDescriptors', () => {
    it('returns 5 descriptors with name, description, and inputSchema', () => {
      const descriptors = mod.getToolDescriptors();
      expect(descriptors).toHaveLength(5);
      const names = descriptors.map((d) => d.name);
      expect(names).toEqual([
        'jenkins_get_jobs',
        'jenkins_get_builds',
        'jenkins_get_build',
        'jenkins_get_console',
        'jenkins_healthcheck',
      ]);
      for (const d of descriptors) {
        expect(d.description).toBeTruthy();
        expect(d.inputSchema).toBeDefined();
        expect(d.title).toBeTruthy();
        expect(inputJsonSchema(d).type).toBe('object');
        for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
          expect(typeof d.annotations[hint]).toBe('boolean');
        }
      }
    });

    it('each descriptor carries its zod schema, not a converted JSON Schema', () => {
      const byName = Object.fromEntries(mod.getToolDescriptors().map((d) => [d.name, d]));
      expect(byName.jenkins_get_jobs.inputSchema).toBe(jenkinsGetJobsSchema);
      expect(byName.jenkins_get_console.inputSchema).toBe(jenkinsGetConsoleSchema);
    });

    it('publishes the jenkins_get_jobs limit bounds and default in its input schema', () => {
      const d = mod.getToolDescriptors().find((x) => x.name === 'jenkins_get_jobs')!;
      const schema = inputJsonSchema(d) as { properties: Record<string, unknown>; required?: string[] };
      expect(schema.properties.limit).toMatchObject({ minimum: 1, maximum: 100, default: 20 });
      expect(schema.required ?? []).not.toContain('limit');
    });
  });
});
