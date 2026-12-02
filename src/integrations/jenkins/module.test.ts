import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { JenkinsClient } from '../../services/index.js';

vi.mock('../../services/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/index.js')>()),
  JenkinsClient: class MockJenkinsClient {},
}));
import {
  jenkinsGetJobsHandler,
  jenkinsGetJobsSchema,
  jenkinsGetBuildsHandler,
  jenkinsGetBuildHandler,
  jenkinsGetConsoleHandler,
  jenkinsHealthcheckHandler,
} from './module.js';

function makeMockJenkins() {
  const methods = {
    getJobs: vi.fn<JenkinsClient['getJobs']>(),
    getBuilds: vi.fn<JenkinsClient['getBuilds']>(),
    getBuild: vi.fn<JenkinsClient['getBuild']>(),
    getConsole: vi.fn<JenkinsClient['getConsole']>(),
  } satisfies Partial<JenkinsClient>;
  return Object.assign(new JenkinsClient(), methods);
}

describe('jenkins module handlers', () => {
  let jenkins: ReturnType<typeof makeMockJenkins>;

  beforeEach(() => {
    jenkins = makeMockJenkins();
  });

  describe('jenkinsGetJobsHandler', () => {
    it('emits a nextPageToken when more pages exist', async () => {
      jenkins.getJobs.mockResolvedValue({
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
        total: 5,
        hasMore: true,
        nextOffset: 1,
      });
      const result = await jenkinsGetJobsHandler({ jenkins })({ limit: 1 });
      const body = JSON.parse(result.content[0].text);
      expect(body.nextPageToken).toBe('1');
      expect(body.hasMore).toBe(true);
      expect(body.total).toBe(5);
    });

    it('passes the cursor through as an offset', async () => {
      jenkins.getJobs.mockResolvedValue({ items: [], total: 5, hasMore: false });
      await jenkinsGetJobsHandler({ jenkins })({ limit: 2, cursor: '2' });
      expect(jenkins.getJobs).toHaveBeenCalledWith({ offset: 2, limit: 2 });
    });

    it('rejects an invalid cursor with ProtocolError (M9)', async () => {
      await expect(jenkinsGetJobsHandler({ jenkins })({ limit: 2, cursor: 'abc' })).rejects.toThrow(ProtocolError);
      await expect(jenkinsGetJobsHandler({ jenkins })({ limit: 2, cursor: '-5' })).rejects.toThrow(ProtocolError);
    });
  });

  describe('jenkinsGetBuildsHandler', () => {
    it('returns builds with pagination token', async () => {
      jenkins.getBuilds.mockResolvedValue({
        items: [
          {
            number: 10,
            result: 'SUCCESS',
            building: false,
            timestamp: 0,
            durationMs: 0,
            url: 'http://jenkins/job/a/10/',
            displayName: '#10',
          },
        ],
        hasMore: true,
        nextOffset: 1,
      });
      const result = await jenkinsGetBuildsHandler({ jenkins })({ job: 'EZAT-backend-dev', limit: 1 });
      const body = JSON.parse(result.content[0].text);
      expect(body.items[0].number).toBe(10);
      expect(body.nextPageToken).toBe('1');
    });
  });

  describe('jenkinsGetBuildHandler', () => {
    it('returns a single build with no pagination envelope', async () => {
      jenkins.getBuild.mockResolvedValue({
        number: 42,
        result: 'SUCCESS',
        building: false,
        timestamp: 0,
        durationMs: 0,
        url: 'http://jenkins/job/a/42/',
        displayName: '#42',
        fullDisplayName: 'a #42',
        description: null,
      });
      const result = await jenkinsGetBuildHandler({ jenkins })({ job: 'EZAT-backend-dev' });
      const body = JSON.parse(result.content[0].text);
      expect(body.number).toBe(42);
      expect(body.items).toBeUndefined();
      expect(jenkins.getBuild).toHaveBeenCalledWith('EZAT-backend-dev', undefined);
    });
  });

  describe('jenkinsGetConsoleHandler', () => {
    it('returns log lines with totalLines and a next token', async () => {
      jenkins.getConsole.mockResolvedValue({
        lines: ['line1', 'line2'],
        totalLines: 5,
        fromLine: 0,
        hasMore: true,
        nextOffset: 2,
      });
      const result = await jenkinsGetConsoleHandler({ jenkins })({ job: 'EZAT-backend-dev', limit: 2 });
      const body = JSON.parse(result.content[0].text);
      expect(body.items).toEqual(['line1', 'line2']);
      expect(body.totalLines).toBe(5);
      expect(body.fromLine).toBe(0);
      expect(body.nextPageToken).toBe('2');
    });
  });

  describe('jenkinsGetConsoleHandler tail', () => {
    it('passes tail through to the client', async () => {
      jenkins.getConsole.mockResolvedValue({ lines: ['l4', 'l5'], totalLines: 5, fromLine: 3, hasMore: false });
      const result = await jenkinsGetConsoleHandler({ jenkins })({
        job: 'EZAT-backend-dev',
        limit: 2,
        tail: true,
      });
      expect(jenkins.getConsole).toHaveBeenCalledWith('EZAT-backend-dev', undefined, {
        offset: 0,
        limit: 2,
        tail: true,
      });
      expect(JSON.parse(result.content[0].text).fromLine).toBe(3);
    });

    it('rejects tail combined with a cursor', async () => {
      await expect(
        jenkinsGetConsoleHandler({ jenkins })({
          job: 'EZAT-backend-dev',
          limit: 2,
          tail: true,
          cursor: '2',
        }),
      ).rejects.toThrow('tail cannot be combined with cursor');
      expect(jenkins.getConsole).not.toHaveBeenCalled();
    });
  });

  describe('jenkinsHealthcheckHandler', () => {
    const job = (name: string, lastBuildNumber: number | null, lastResult: string | null) => ({
      name,
      url: `http://jenkins/job/${name}/`,
      status: lastResult === 'SUCCESS' ? 'success' : 'failed',
      color: null,
      lastBuildNumber,
      lastResult,
    });

    it('reports healthy when every visible job last built SUCCESS', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', 167, 'SUCCESS'), job('TT-dev', 1577, 'SUCCESS')],
        total: 2,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.healthy).toBe(true);
      expect(body.checked).toBe(2);
      expect(body.unhealthy).toEqual([]);
      expect(body.jobs[0].buildUrl).toBe('http://jenkins/job/EZAT-backend-dev/167/');
    });

    it('flags a failed build as unhealthy', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', 165, 'FAILURE'), job('TT-dev', 1577, 'SUCCESS')],
        total: 2,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.healthy).toBe(false);
      expect(body.unhealthy).toEqual([
        { job: 'EZAT-backend-dev', lastResult: 'FAILURE', buildUrl: 'http://jenkins/job/EZAT-backend-dev/165/' },
      ]);
    });

    it('treats an in-progress build (null result) as building, not a failure', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', 168, null)],
        total: 1,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.healthy).toBe(true);
      expect(body.building).toEqual([
        { job: 'EZAT-backend-dev', buildUrl: 'http://jenkins/job/EZAT-backend-dev/168/' },
      ]);
      expect(body.unhealthy).toEqual([]);
    });

    it('filters to the requested jobs and annotates unknown names without failing the call', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', 167, 'SUCCESS'), job('TT-dev', 1577, 'SUCCESS')],
        total: 2,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({
        jobs: ['EZAT-backend-dev', 'EZAT-nope-dev'],
      });
      const body = JSON.parse(result.content[0].text);
      expect(body.checked).toBe(1);
      expect(body.jobs.map((j: { job: string }) => j.job)).toEqual(['EZAT-backend-dev']);
      expect(body.notFound).toEqual(['EZAT-nope-dev']);
      expect(body.healthy).toBe(false);
    });

    it('treats a never-built job (no build number) as unhealthy, not building', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', null, null)],
        total: 1,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.healthy).toBe(false);
      expect(body.building).toEqual([]);
      expect(body.unhealthy).toEqual([{ job: 'EZAT-backend-dev', lastResult: null, buildUrl: null }]);
    });

    it('de-duplicates repeated job names in the request', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('EZAT-backend-dev', 167, 'SUCCESS')],
        total: 1,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({
        jobs: ['EZAT-backend-dev', 'EZAT-backend-dev'],
      });
      const body = JSON.parse(result.content[0].text);
      expect(body.checked).toBe(1);
      expect(body.jobs).toHaveLength(1);
    });

    it('reports checked:0 when no jobs are visible', async () => {
      jenkins.getJobs.mockResolvedValue({ items: [], total: 0, hasMore: false });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.checked).toBe(0);
      expect(body.jobs).toEqual([]);
    });

    it('fetches all visible jobs in one call (M10 fix)', async () => {
      jenkins.getJobs.mockResolvedValue({
        items: [job('a', 1, 'SUCCESS'), job('b', 1, 'SUCCESS')],
        total: 2,
        hasMore: false,
      });
      const result = await jenkinsHealthcheckHandler({ jenkins })({});
      const body = JSON.parse(result.content[0].text);
      expect(body.checked).toBe(2);
      expect(jenkins.getJobs).toHaveBeenCalledTimes(1);
      expect(jenkins.getJobs).toHaveBeenCalledWith({ offset: 0, limit: 100 });
    });
  });

  describe('error handling', () => {
    it('wraps a plain client error as a ProtocolError (not the raw Error)', async () => {
      jenkins.getJobs.mockRejectedValue(new Error('network down'));
      await expect(jenkinsGetJobsHandler({ jenkins })(jenkinsGetJobsSchema.parse({}))).rejects.toBeInstanceOf(
        ProtocolError,
      );
      await expect(jenkinsGetJobsHandler({ jenkins })(jenkinsGetJobsSchema.parse({}))).rejects.toThrow('network down');
    });

    it('passes an existing ProtocolError through unchanged', async () => {
      const original = new ProtocolError(ProtocolErrorCode.InvalidParams, 'bad input');
      jenkins.getBuild.mockRejectedValue(original);
      await expect(jenkinsGetBuildHandler({ jenkins })({ job: 'EZAT-backend-dev' })).rejects.toBe(original);
    });
  });
});
