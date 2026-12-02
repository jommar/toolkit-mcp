import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';
import { JiraClient, MAX_INLINE_ATTACHMENT_BYTES } from './jira-client.js';
import type { JiraIssue } from './jira-client.js';
import { toSlimIssue } from '../slim.js';

// Mock axios.create — keep real AxiosError and isAxiosError
const { createMock } = vi.hoisted(() => ({ createMock: vi.fn() }));
vi.mock('axios', async () => {
  const real = await vi.importActual<typeof import('axios')>('axios');
  return {
    default: {
      create: createMock,
      AxiosError: real.AxiosError,
      isAxiosError: real.isAxiosError,
    },
    isAxiosError: real.isAxiosError,
  };
});

// Mock config to return known values without env vars
vi.mock('../config.js', () => ({
  loadConfig: () => ({
    baseUrl: 'https://test.atlassian.net',
    email: 'test@example.com',
    token: 'test-token',
  }),
  loadConfluenceConfig: () => ({
    baseUrl: 'https://test.atlassian.net/wiki',
    email: 'test@example.com',
    token: 'test-token',
  }),
  DEV_FIELDS: [
    'summary',
    'status',
    'issuetype',
    'assignee',
    'reporter',
    'priority',
    'labels',
    'created',
    'updated',
    'parent',
    'subtasks',
    'description',
    'comment',
    'attachment',
  ],
}));

interface MockAxiosInstance {
  get: Mock;
  post: Mock;
  put: Mock;
  patch: Mock;
  delete: Mock;
  interceptors: {
    response: {
      use: Mock;
    };
  };
  defaults: { headers: { common: Record<string, string> } };
}

function mockAxiosInstance(): MockAxiosInstance {
  const interceptors = { response: { use: vi.fn() } };
  const instance: MockAxiosInstance = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    interceptors,
    defaults: { headers: { common: {} } },
  };
  createMock.mockReturnValue(instance);
  return instance;
}

const RAW_USER = {
  self: 'https://test.atlassian.net/rest/api/3/user?accountId=acc-1',
  accountId: 'acc-1',
  emailAddress: 'test.user@example.com',
  avatarUrls: { '48x48': 'https://avatar.example.com/48', '24x24': 'https://avatar.example.com/24' },
  displayName: 'Test User',
  active: true,
  timeZone: 'UTC',
  locale: 'en_US',
  accountType: 'atlassian',
};

/** The slim shapes must not carry avatar or `self` URLs. */
function expectNoBoilerplate(value: unknown) {
  const text = JSON.stringify(value);
  expect(text).not.toContain('avatar');
  expect(text).not.toContain('"self"');
}

it('preserves arbitrary public JiraIssue field values when projecting an issue', () => {
  const summary = { text: 'not a string' };
  const issue: JiraIssue = { id: '1', key: 'TEST-1', fields: { summary } };

  expect(toSlimIssue(issue).summary).toBe(summary);
});

describe('JiraClient', () => {
  let http: MockAxiosInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    http = mockAxiosInstance();
  });

  describe('constructor', () => {
    it('creates axios instance with correct baseURL and auth', () => {
      new JiraClient();
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          baseURL: 'https://test.atlassian.net/rest/api/3',
          auth: { username: 'test@example.com', password: 'test-token' },
          headers: expect.objectContaining({
            Accept: 'application/json',
            'Content-Type': 'application/json',
          }),
          timeout: 30_000,
        }),
      );
    });

    it('registers a response interceptor for retry', () => {
      new JiraClient();
      expect(http.interceptors.response.use).toHaveBeenCalledWith(undefined, expect.any(Function));
    });
  });

  describe('whoami', () => {
    it('calls GET /myself and returns only accountId and displayName', async () => {
      http.get.mockResolvedValueOnce({ data: RAW_USER });

      const client = new JiraClient();
      const result = await client.whoami();

      expect(http.get).toHaveBeenCalledWith('/myself');
      expect(result).toEqual({ accountId: 'acc-1', displayName: 'Test User' });
      expectNoBoilerplate(result);
      expect(JSON.stringify(result)).not.toContain('example.com');
    });
  });

  describe('getIssue', () => {
    it('calls GET /issue/{key} with no fields', async () => {
      const issue = { id: '1', key: 'TAP-1', fields: {} };
      http.get.mockResolvedValueOnce({ data: issue });

      const client = new JiraClient();
      const result = await client.getIssue('TAP-1');

      expect(http.get).toHaveBeenCalledWith('/issue/TAP-1', { params: undefined });
      expect(result).toEqual(issue);
    });

    it('passes fields param when provided', async () => {
      http.get.mockResolvedValueOnce({ data: { id: '1', key: 'TAP-1', fields: {} } });

      const client = new JiraClient();
      await client.getIssue('TAP-1', ['summary', 'status']);

      expect(http.get).toHaveBeenCalledWith('/issue/TAP-1', {
        params: { fields: 'summary,status' },
      });
    });

    it('encodes the issue key', async () => {
      http.get.mockResolvedValueOnce({ data: { id: '1', key: 'TEST-1', fields: {} } });

      const client = new JiraClient();
      await client.getIssue('TEST-1');

      expect(http.get).toHaveBeenCalledWith('/issue/TEST-1', expect.anything());
    });
  });

  describe('getIssueSlim', () => {
    it('calls getIssue with DEV_FIELDS and maps to SlimIssue', async () => {
      const raw = {
        id: '1',
        key: 'TAP-1',
        fields: {
          summary: 'Test issue',
          status: { name: 'In Progress' },
          issuetype: { name: 'Bug' },
          assignee: { displayName: 'Alice' },
          reporter: { displayName: 'Bob' },
          priority: { name: 'High' },
          labels: ['bug'],
          created: '2025-01-01T00:00:00Z',
          updated: '2025-01-02T00:00:00Z',
          parent: { key: 'EPIC-1' },
          subtasks: [{ key: 'SUB-1' }],
          description: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'desc' }] }] },
          comment: {
            total: 1,
            comments: [
              {
                id: 'c1',
                author: { displayName: 'Alice' },
                body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nice' }] }] },
                created: '2025-01-01T00:00:00Z',
              },
            ],
          },
          attachment: [
            {
              id: 'a1',
              filename: 'file.txt',
              author: { displayName: 'Alice' },
              created: '2025-01-01T00:00:00Z',
              size: 100,
              mimeType: 'text/plain',
              content: 'http://example.com/file.txt',
              thumbnail: null,
            },
          ],
        },
      };
      http.get.mockResolvedValueOnce({ data: raw });

      const client = new JiraClient();
      const result = await client.getIssueSlim('TAP-1');

      expect(http.get).toHaveBeenCalledWith('/issue/TAP-1', {
        params: { fields: expect.stringContaining('summary') },
      });
      expect(result.key).toBe('TAP-1');
      expect(result.summary).toBe('Test issue');
      expect(result.status).toBe('In Progress');
      expect(result.type).toBe('Bug');
      expect(result.assignee).toBe('Alice');
      expect(result.reporter).toBe('Bob');
      expect(result.priority).toBe('High');
      expect(result.labels).toEqual(['bug']);
      expect(result.parent).toBe('EPIC-1');
      expect(result.subtasks).toEqual(['SUB-1']);
      expect(result.description).toBe('desc');
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].body).toBe('Nice');
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0].filename).toBe('file.txt');
    });

    it('refetches comments when comment.total > comment.comments.length', async () => {
      const raw = {
        id: '1',
        key: 'TAP-1',
        fields: {
          summary: 'Test',
          status: { name: 'Open' },
          comment: { total: 5, comments: [{ id: 'c1', body: { type: 'doc', content: [] } }] },
        },
      };
      http.get.mockResolvedValueOnce({ data: raw });
      // getComments response — total matches comments.length so pagination stops
      http.get.mockResolvedValueOnce({
        data: {
          comments: [
            {
              id: 'c1',
              author: { displayName: 'A' },
              body: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Full comment' }] }],
              },
              created: '2025-01-01T00:00:00Z',
            },
          ],
          total: 1,
        },
      });

      const client = new JiraClient();
      const result = await client.getIssueSlim('TAP-1');

      // Should have called getComments for the second request
      expect(http.get).toHaveBeenCalledTimes(2);
      expect(http.get).toHaveBeenNthCalledWith(2, '/issue/TAP-1/comment', {
        params: { startAt: 0, maxResults: 100 },
      });
      expect(result.comments).toHaveLength(1);
      expect(result.comments[0].body).toBe('Full comment');
    });

    it('does not refetch comments when total matches comments length', async () => {
      const raw = {
        id: '1',
        key: 'TAP-1',
        fields: {
          summary: 'Test',
          status: { name: 'Open' },
          comment: {
            total: 1,
            comments: [
              {
                id: 'c1',
                body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi' }] }] },
              },
            ],
          },
        },
      };
      http.get.mockResolvedValueOnce({ data: raw });

      const client = new JiraClient();
      await client.getIssueSlim('TAP-1');

      // Only one GET call (getIssue), no additional getComments
      expect(http.get).toHaveBeenCalledTimes(1);
    });
  });

  describe('getComments', () => {
    it('paginates through comments using startAt/total', async () => {
      // Page 1: 2 comments, total: 3
      http.get.mockResolvedValueOnce({
        data: {
          comments: [
            {
              id: 'c1',
              author: { displayName: 'A' },
              body: { type: 'doc', content: [] },
              created: '2025-01-01T00:00:00Z',
            },
            {
              id: 'c2',
              author: { displayName: 'B' },
              body: { type: 'doc', content: [] },
              created: '2025-01-02T00:00:00Z',
            },
          ],
          total: 3,
        },
      });
      // Page 2: 1 remaining comment
      http.get.mockResolvedValueOnce({
        data: {
          comments: [
            {
              id: 'c3',
              author: { displayName: 'C' },
              body: { type: 'doc', content: [] },
              created: '2025-01-03T00:00:00Z',
            },
          ],
          total: 3,
        },
      });

      const client = new JiraClient();
      const result = await client.getComments('TAP-1');

      expect(http.get).toHaveBeenCalledTimes(2);
      expect(http.get).toHaveBeenNthCalledWith(1, '/issue/TAP-1/comment', {
        params: { startAt: 0, maxResults: 100 },
      });
      expect(http.get).toHaveBeenNthCalledWith(2, '/issue/TAP-1/comment', {
        params: { startAt: 2, maxResults: 100 },
      });
      expect(result).toHaveLength(3);
      expect(result[0].id).toBe('c1');
      expect(result[1].id).toBe('c2');
      expect(result[2].id).toBe('c3');
    });

    it('stops when empty comments returned', async () => {
      http.get.mockResolvedValueOnce({
        data: { comments: [], total: 0 },
      });

      const client = new JiraClient();
      const result = await client.getComments('TAP-1');

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result).toEqual([]);
    });

    it('stops when startAt reaches total', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          comments: [{ id: 'c1', author: { displayName: 'A' }, body: { type: 'doc', content: [] }, created: '' }],
          total: 1,
        },
      });

      const client = new JiraClient();
      const result = await client.getComments('TAP-1');

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result).toHaveLength(1);
    });
  });

  describe('search', () => {
    it('POSTs to /search/jql with default fields', async () => {
      http.post.mockResolvedValueOnce({
        data: { issues: [{ id: '1', key: 'TAP-1', fields: {} }], nextPageToken: undefined, isLast: true },
      });

      const client = new JiraClient();
      const result = await client.search('project = TAP');

      expect(http.post).toHaveBeenCalledWith('/search/jql', {
        jql: 'project = TAP',
        fields: ['summary', 'status', 'assignee'],
        maxResults: 50,
      });
      expect(result.issues).toHaveLength(1);
      expect(result.isLast).toBe(true);
    });

    it('passes custom fields, maxResults, and nextPageToken', async () => {
      http.post.mockResolvedValueOnce({
        data: { issues: [], nextPageToken: 'token2', isLast: false },
      });

      const client = new JiraClient();
      await client.search('project = TEST', {
        fields: ['summary', 'description'],
        maxResults: 10,
        nextPageToken: 'token1',
      });

      expect(http.post).toHaveBeenCalledWith('/search/jql', {
        jql: 'project = TEST',
        fields: ['summary', 'description'],
        maxResults: 10,
        nextPageToken: 'token1',
      });
    });
  });

  describe('searchAll', () => {
    it('follows nextPageToken until isLast', async () => {
      // Page 1: returns nextPageToken, isLast: false
      http.post.mockResolvedValueOnce({
        data: {
          issues: [{ id: '1', key: 'TAP-1', fields: {} }],
          nextPageToken: 'page2',
          isLast: false,
        },
      });
      // Page 2: returns no token, isLast: true
      http.post.mockResolvedValueOnce({
        data: {
          issues: [{ id: '2', key: 'TAP-2', fields: {} }],
          nextPageToken: undefined,
          isLast: true,
        },
      });

      const client = new JiraClient();
      const result = await client.searchAll('project = TAP');

      expect(http.post).toHaveBeenCalledTimes(2);
      expect(http.post).toHaveBeenNthCalledWith(1, '/search/jql', expect.objectContaining({ jql: 'project = TAP' }));
      expect(http.post).toHaveBeenNthCalledWith(2, '/search/jql', expect.objectContaining({ nextPageToken: 'page2' }));
      expect(result).toHaveLength(2);
    });

    it('respects max cap', async () => {
      http.post.mockResolvedValueOnce({
        data: {
          issues: [
            { id: '1', key: 'TAP-1', fields: {} },
            { id: '2', key: 'TAP-2', fields: {} },
            { id: '3', key: 'TAP-3', fields: {} },
          ],
          nextPageToken: 'page2',
          isLast: false,
        },
      });

      const client = new JiraClient();
      const result = await client.searchAll('project = TAP', { max: 2 });

      expect(result).toHaveLength(2);
      expect(result[0].key).toBe('TAP-1');
      expect(result[1].key).toBe('TAP-2');
      // Only one request since max was reached immediately
      expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('stops when empty issues returned', async () => {
      http.post.mockResolvedValueOnce({
        data: { issues: [], nextPageToken: 'page2', isLast: false },
      });

      const client = new JiraClient();
      const result = await client.searchAll('project = EMPTY');

      expect(http.post).toHaveBeenCalledTimes(1);
      expect(result).toEqual([]);
    });
  });

  describe('searchSlim', () => {
    it('returns slim issues from search', async () => {
      http.post.mockResolvedValueOnce({
        data: {
          issues: [{ id: '1', key: 'TAP-1', fields: { summary: 'Slim', status: { name: 'Open' } } }],
          nextPageToken: undefined,
          isLast: true,
        },
      });

      const client = new JiraClient();
      const result = await client.searchSlim('project = TAP');

      expect(http.post).toHaveBeenCalledWith(
        '/search/jql',
        expect.objectContaining({
          fields: expect.arrayContaining(['summary']),
        }),
      );
      expect(result).toHaveLength(1);
      expect(result[0].summary).toBe('Slim');
    });
  });

  describe('searchAllSlim', () => {
    it('returns slim issues from all pages', async () => {
      http.post.mockResolvedValueOnce({
        data: {
          issues: [{ id: '1', key: 'TAP-1', fields: { summary: 'A' } }],
          nextPageToken: undefined,
          isLast: true,
        },
      });

      const client = new JiraClient();
      const result = await client.searchAllSlim('project = TAP');

      expect(result).toHaveLength(1);
      expect(result[0].summary).toBe('A');
    });
  });

  describe('createIssue', () => {
    it('POSTs to /issue with ADF-wrapped description', async () => {
      http.post.mockResolvedValueOnce({ data: { id: '100', key: 'TAP-42' } });

      const client = new JiraClient();
      const result = await client.createIssue({
        projectKey: 'TAP',
        issueType: 'Task',
        summary: 'My task',
        description: 'Do the thing',
      });

      expect(http.post).toHaveBeenCalledWith('/issue', {
        fields: {
          project: { key: 'TAP' },
          issuetype: { name: 'Task' },
          summary: 'My task',
          description: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Do the thing' }] }],
          },
        },
      });
      expect(result.key).toBe('TAP-42');
    });

    it('creates issue without description', async () => {
      http.post.mockResolvedValueOnce({ data: { key: 'TAP-43' } });

      const client = new JiraClient();
      await client.createIssue({
        projectKey: 'TAP',
        issueType: 'Bug',
        summary: 'No desc',
      });

      expect(http.post).toHaveBeenCalledWith('/issue', {
        fields: {
          project: { key: 'TAP' },
          issuetype: { name: 'Bug' },
          summary: 'No desc',
        },
      });
      // No description field
      expect(http.post.mock.calls[0][1].fields.description).toBeUndefined();
    });

    it('merges extra fields', async () => {
      http.post.mockResolvedValueOnce({ data: { key: 'TAP-44' } });

      const client = new JiraClient();
      await client.createIssue({
        projectKey: 'TAP',
        issueType: 'Story',
        summary: 'Story',
        fields: { customfield_123: 'value' },
      });

      expect(http.post.mock.calls[0][1].fields.customfield_123).toBe('value');
    });
  });

  describe('updateIssue', () => {
    it('PUTs to /issue/{key} with fields', async () => {
      http.put.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.updateIssue('TAP-1', { summary: 'Updated' });

      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1', { fields: { summary: 'Updated' } });
    });
  });

  describe('addComment', () => {
    it('POSTs to /issue/{key}/comment with ADF body', async () => {
      http.post.mockResolvedValueOnce({ data: { id: '12345' } });

      const client = new JiraClient();
      const result = await client.addComment('TAP-1', 'Nice work');

      expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', {
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nice work' }] }],
        },
      });
      expect(result.id).toBe('12345');
    });

    it('sends parentId alongside the ADF body when replying in a thread', async () => {
      http.post.mockResolvedValueOnce({ data: { id: '48838' } });

      await new JiraClient().addComment('TAP-1', 'Nice work', '48106');

      expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', {
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Nice work' }] }],
        },
        parentId: '48106',
      });
    });

    it('omits the parentId key from the request body when not replying', async () => {
      http.post.mockResolvedValueOnce({ data: { id: '12345' } });

      await new JiraClient().addComment('TAP-1', 'Nice work');

      expect(Object.keys(http.post.mock.calls[0][1])).toEqual(['body']);
    });

    it('returns only id, key, timestamps, author name and browse url', async () => {
      const raw = {
        self: 'https://test.atlassian.net/rest/api/3/issue/1/comment/12345',
        id: '12345',
        author: {
          accountId: 'acc-1',
          emailAddress: 'someone@example.com',
          displayName: 'Dev One',
          avatarUrls: { '48x48': 'https://avatar.example/48' },
        },
        updateAuthor: { accountId: 'acc-1', emailAddress: 'someone@example.com', displayName: 'Dev One' },
        body: { type: 'doc', version: 1, content: [] },
        created: '2026-01-02T03:04:05.000+0000',
        updated: '2026-01-02T03:04:06.000+0000',
      };
      http.post.mockResolvedValueOnce({ data: raw });

      const result = await new JiraClient().addComment('TAP-1', 'Nice work');

      expect(result).toEqual({
        id: '12345',
        key: 'TAP-1',
        created: '2026-01-02T03:04:05.000+0000',
        updated: '2026-01-02T03:04:06.000+0000',
        author: 'Dev One',
        url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=12345',
      });
      const text = JSON.stringify(result);
      for (const leaked of ['someone@example.com', 'acc-1', 'avatar', 'self', 'body'])
        expect(text).not.toContain(leaked);
    });
  });

  describe('updateComment', () => {
    it('PUTs to /issue/{key}/comment/{id} with ADF body', async () => {
      http.put.mockResolvedValueOnce({ data: { id: '38560' } });

      const client = new JiraClient();
      const result = await client.updateComment('TAP-1', '38560', 'Revised');

      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/comment/38560', {
        body: {
          type: 'doc',
          version: 1,
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Revised' }] }],
        },
      });
      expect(result.id).toBe('38560');
    });

    it('returns only id, key, timestamps, author name and browse url', async () => {
      const raw = {
        self: 'https://test.atlassian.net/rest/api/3/issue/1/comment/38560',
        id: '38560',
        author: {
          accountId: 'acc-1',
          emailAddress: 'someone@example.com',
          displayName: 'Dev One',
          avatarUrls: { '48x48': 'https://avatar.example/48' },
        },
        updateAuthor: { accountId: 'acc-1', emailAddress: 'someone@example.com', displayName: 'Dev One' },
        body: { type: 'doc', version: 1, content: [] },
        created: '2026-01-02T03:04:05.000+0000',
        updated: '2026-01-02T03:04:06.000+0000',
      };
      http.put.mockResolvedValueOnce({ data: raw });

      const result = await new JiraClient().updateComment('TAP-1', '38560', 'Revised');

      expect(result).toEqual({
        id: '38560',
        key: 'TAP-1',
        created: '2026-01-02T03:04:05.000+0000',
        updated: '2026-01-02T03:04:06.000+0000',
        author: 'Dev One',
        url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=38560',
      });
      const text = JSON.stringify(result);
      for (const leaked of ['someone@example.com', 'acc-1', 'avatar', 'self', 'body'])
        expect(text).not.toContain(leaked);
    });
  });

  describe('deleteComment', () => {
    it('DELETEs /issue/{key}/comment/{id}', async () => {
      http.delete.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.deleteComment('TAP-1', '12345');

      expect(http.delete).toHaveBeenCalledWith('/issue/TAP-1/comment/12345');
    });
  });

  describe('listTransitions', () => {
    it('GETs /issue/{key}/transitions and returns id, name and destination status name only', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          transitions: [
            {
              id: '41',
              name: 'Start',
              hasScreen: false,
              isGlobal: true,
              isInitial: false,
              isAvailable: true,
              isConditional: false,
              isLooped: false,
              to: {
                self: 'https://test.atlassian.net/rest/api/3/status/3',
                description: '',
                iconUrl: 'https://test.atlassian.net/icon.png',
                name: 'In Progress',
                id: '3',
                statusCategory: {
                  self: 'https://test.atlassian.net/rest/api/3/statuscategory/4',
                  id: 4,
                  key: 'indeterminate',
                  name: 'In Progress',
                },
              },
            },
          ],
        },
      });

      const client = new JiraClient();
      const result = await client.listTransitions('TAP-1');

      expect(http.get).toHaveBeenCalledWith('/issue/TAP-1/transitions');
      expect(result).toEqual([{ id: '41', name: 'Start', to: 'In Progress' }]);
      expectNoBoilerplate(result);
    });

    it('gives a null destination when Jira omits `to`', async () => {
      http.get.mockResolvedValueOnce({ data: { transitions: [{ id: '5', name: 'Reopen' }] } });

      const result = await new JiraClient().listTransitions('TAP-1');

      expect(result).toEqual([{ id: '5', name: 'Reopen', to: null }]);
    });
  });

  describe('transitionIssue', () => {
    it('POSTs to /issue/{key}/transitions with transition id', async () => {
      http.post.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.transitionIssue('TAP-1', '41');

      expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/transitions', {
        transition: { id: '41' },
      });
    });

    it('includes comment when provided', async () => {
      http.post.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.transitionIssue('TAP-1', '41', { comment: 'Moving' });

      expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/transitions', {
        transition: { id: '41' },
        update: { comment: [{ add: { body: expect.objectContaining({ type: 'doc' }) } }] },
      });
    });

    it('includes fields when provided', async () => {
      http.post.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.transitionIssue('TAP-1', '41', { fields: { resolution: { name: 'Done' } } });

      expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/transitions', {
        transition: { id: '41' },
        fields: { resolution: { name: 'Done' } },
      });
    });
  });

  describe('assignIssue', () => {
    it('PUTs to /issue/{key}/assignee with accountId', async () => {
      http.put.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.assignIssue('TAP-1', 'abc-123');

      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/assignee', { accountId: 'abc-123' });
    });

    it('passes null to unassign', async () => {
      http.put.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.assignIssue('TAP-1', null);

      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/assignee', { accountId: null });
    });
  });

  describe('assignToMe', () => {
    it('calls whoami then assignIssue with the result', async () => {
      http.get.mockResolvedValueOnce({ data: { accountId: 'me123', displayName: 'Current User' } });
      http.put.mockResolvedValueOnce({});

      const client = new JiraClient();
      const result = await client.assignToMe('TAP-1');

      expect(http.get).toHaveBeenCalledWith('/myself');
      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/assignee', { accountId: 'me123' });
      expect(result.accountId).toBe('me123');
    });
  });

  describe('searchUsers', () => {
    it('GETs /user/search with query param and returns accountId, displayName, active and email', async () => {
      http.get.mockResolvedValueOnce({
        data: [RAW_USER, { accountId: 'acc-2', displayName: 'Hidden Email', active: false }],
      });

      const client = new JiraClient();
      const result = await client.searchUsers('Test');

      expect(http.get).toHaveBeenCalledWith('/user/search', { params: { query: 'Test' } });
      expect(result).toEqual([
        { accountId: 'acc-1', displayName: 'Test User', active: true, emailAddress: 'test.user@example.com' },
        { accountId: 'acc-2', displayName: 'Hidden Email', active: false },
      ]);
      expectNoBoilerplate(result);
      expect(JSON.stringify(result)).not.toMatch(/timeZone|locale|accountType/);
    });
  });

  describe('listProjectComponents', () => {
    it('GETs /project/{key}/components and maps each component to id + name', async () => {
      http.get.mockResolvedValueOnce({
        data: [
          {
            self: 'https://test.atlassian.net/rest/api/3/component/10040',
            id: '10040',
            name: 'EZAT Automation',
            project: 'TAP',
            assigneeType: 'PROJECT_DEFAULT',
          },
          { self: 'https://test.atlassian.net/rest/api/3/component/10041', id: '10041', name: 'Billing' },
        ],
      });

      const client = new JiraClient();
      const result = await client.listProjectComponents('TAP');

      expect(http.get).toHaveBeenCalledWith('/project/TAP/components');
      expect(result).toEqual([
        { id: '10040', name: 'EZAT Automation' },
        { id: '10041', name: 'Billing' },
      ]);
    });

    it('encodes the project key', async () => {
      http.get.mockResolvedValueOnce({ data: [] });

      await new JiraClient().listProjectComponents('A/B');

      expect(http.get).toHaveBeenCalledWith('/project/A%2FB/components');
    });

    it('returns an empty list for a project with no components', async () => {
      http.get.mockResolvedValueOnce({ data: [] });

      expect(await new JiraClient().listProjectComponents('TAP')).toEqual([]);
    });
  });

  describe('listIssueLinkTypes', () => {
    it('GETs /issueLinkType and returns id, name, inward and outward only', async () => {
      const types = [{ id: '1', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }];
      http.get.mockResolvedValueOnce({
        data: {
          issueLinkTypes: types.map((t) => ({ ...t, self: 'https://test.atlassian.net/rest/api/3/issueLinkType/1' })),
        },
      });

      const client = new JiraClient();
      const result = await client.listIssueLinkTypes();

      expect(http.get).toHaveBeenCalledWith('/issueLinkType');
      expect(result).toEqual(types);
      expectNoBoilerplate(result);
    });
  });

  describe('linkIssues', () => {
    it('POSTs to /issueLink with type and issue keys', async () => {
      http.post.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.linkIssues({
        type: 'Blocks',
        inwardKey: 'TAP-1',
        outwardKey: 'TAP-2',
      });

      expect(http.post).toHaveBeenCalledWith('/issueLink', {
        type: { name: 'Blocks' },
        inwardIssue: { key: 'TAP-1' },
        outwardIssue: { key: 'TAP-2' },
      });
    });

    it('includes comment when provided', async () => {
      http.post.mockResolvedValueOnce({});

      const client = new JiraClient();
      await client.linkIssues({
        type: 'Relates',
        inwardKey: 'TAP-1',
        outwardKey: 'TAP-2',
        comment: 'Related',
      });

      expect(http.post).toHaveBeenCalledWith('/issueLink', {
        type: { name: 'Relates' },
        inwardIssue: { key: 'TAP-1' },
        outwardIssue: { key: 'TAP-2' },
        comment: { body: expect.objectContaining({ type: 'doc' }) },
      });
    });
  });

  describe('getAttachmentContent', () => {
    it('fetches metadata then downloads content', async () => {
      http.get
        // Metadata call
        .mockResolvedValueOnce({
          data: { id: '39824', filename: 'screenshot.png', mimeType: 'image/png', size: 107133 },
        })
        // Content download
        .mockResolvedValueOnce({
          data: Buffer.from('fake-image-binary'),
        });

      const client = new JiraClient();
      const result = await client.getAttachmentContent('39824');

      expect(http.get).toHaveBeenNthCalledWith(1, '/attachment/39824');
      expect(http.get).toHaveBeenNthCalledWith(2, '/attachment/content/39824', {
        responseType: 'arraybuffer',
      });
      expect(result.id).toBe('39824');
      expect(result.filename).toBe('screenshot.png');
      expect(result.mimeType).toBe('image/png');
      expect(result.size).toBe(107133);
      expect(typeof result.contentBase64).toBe('string');
      expect(result.contentBase64).toBe(Buffer.from('fake-image-binary').toString('base64'));
    });

    it('uses raw length as fallback when size is undefined', async () => {
      http.get
        .mockResolvedValueOnce({
          data: { id: '1', filename: 'test.txt', mimeType: 'text/plain' },
        })
        .mockResolvedValueOnce({
          data: Buffer.from('hello'),
        });

      const client = new JiraClient();
      const result = await client.getAttachmentContent('1');

      expect(result.size).toBe(5); // raw.length of 'hello'
    });

    it('skips the download and returns metadata only above the size cap', async () => {
      http.get.mockResolvedValueOnce({
        data: { id: '7', filename: 'video.mp4', mimeType: 'video/mp4', size: MAX_INLINE_ATTACHMENT_BYTES + 1 },
      });

      const result = await new JiraClient().getAttachmentContent('7');

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result).toEqual({
        id: '7',
        filename: 'video.mp4',
        mimeType: 'video/mp4',
        size: MAX_INLINE_ATTACHMENT_BYTES + 1,
      });
      expect(result).not.toHaveProperty('contentBase64');
    });

    it('still returns the bytes for a file exactly at the cap', async () => {
      http.get
        .mockResolvedValueOnce({
          data: { id: '8', filename: 'a.bin', mimeType: 'application/octet-stream', size: MAX_INLINE_ATTACHMENT_BYTES },
        })
        .mockResolvedValueOnce({ data: Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES) });

      const result = await new JiraClient().getAttachmentContent('8');

      expect(result.contentBase64).toHaveLength(Math.ceil(MAX_INLINE_ATTACHMENT_BYTES / 3) * 4);
    });

    it('drops the bytes when Jira omitted the size but the download is over the cap', async () => {
      http.get
        .mockResolvedValueOnce({ data: { id: '9', filename: 'b.bin', mimeType: 'application/octet-stream' } })
        .mockResolvedValueOnce({ data: Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1) });

      const result = await new JiraClient().getAttachmentContent('9');

      expect(result).toEqual({
        id: '9',
        filename: 'b.bin',
        mimeType: 'application/octet-stream',
        size: MAX_INLINE_ATTACHMENT_BYTES + 1,
      });
    });
  });

  describe('addAttachments', () => {
    const files = [
      { filename: 'shot.png', mimeType: 'image/png', content: Buffer.from('png-bytes') },
      { filename: 'photo.jpg', mimeType: 'image/jpeg', content: Buffer.from('jpeg-bytes!') },
    ];
    const created = (id: string, filename: string, mimeType: string, size: number) => ({
      self: `https://test.atlassian.net/rest/api/3/attachment/${id}`,
      id,
      filename,
      author: RAW_USER,
      created: '2026-11-30T10:00:00.000+0000',
      size,
      mimeType,
      content: `https://test.atlassian.net/rest/api/3/attachment/content/${id}`,
      thumbnail: `https://test.atlassian.net/rest/api/3/attachment/thumbnail/${id}`,
    });

    it('POSTs one FormData with a file entry per input to the encoded key, with only the two per-request headers', async () => {
      http.post.mockResolvedValueOnce({ data: [] });

      await new JiraClient().addAttachments('PROJ/1', files);

      expect(http.post).toHaveBeenCalledTimes(1);
      const [url, body, config] = http.post.mock.calls[0];
      expect(url).toBe('/issue/PROJ%2F1/attachments');
      expect(body).toBeInstanceOf(FormData);
      const entries = (body as FormData).getAll('file') as File[];
      expect(entries.map((f) => [f.name, f.type, f.size])).toEqual([
        ['shot.png', 'image/png', 9],
        ['photo.jpg', 'image/jpeg', 11],
      ]);
      expect([...(body as FormData).keys()]).toEqual(['file', 'file']);
      expect(config.headers).toEqual({ 'Content-Type': 'multipart/form-data', 'X-Atlassian-Token': 'no-check' });
    });

    it('returns only id, filename, size and mimeType for each created attachment, in response order', async () => {
      http.post.mockResolvedValueOnce({
        data: [created('10002', 'photo.jpg', 'image/jpeg', 11), created('10001', 'shot.png', 'image/png', 9)],
      });

      const result = await new JiraClient().addAttachments('PROJ-123', files);

      expect(result).toEqual([
        { id: '10002', filename: 'photo.jpg', size: 11, mimeType: 'image/jpeg' },
        { id: '10001', filename: 'shot.png', size: 9, mimeType: 'image/png' },
      ]);
      expectNoBoilerplate(result);
    });
  });

  describe('retry interceptor', () => {
    it('is installed on the axios instance', () => {
      new JiraClient();
      expect(http.interceptors.response.use).toHaveBeenCalledWith(undefined, expect.any(Function));
    });
  });

  describe('toAdf (via addComment)', () => {
    it('wraps text in Atlassian Document Format', async () => {
      http.post.mockResolvedValueOnce({ data: { id: '12345' } });

      const client = new JiraClient();
      await client.addComment('TAP-1', 'Hello world');

      const body = http.post.mock.calls[0][1].body;
      expect(body).toEqual({
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }],
      });
    });
  });

  describe('comment mentions', () => {
    const accountId = '712020:e130b750-b09b-4d24-95b9-d72d503e4911';
    const otherAccountId = '5b10ac8d82e05b22cc7d4ef5';

    async function addedParagraph(body: string) {
      http.post.mockResolvedValueOnce({ data: { id: '1' } });
      await new JiraClient().addComment('TAP-1', body);
      return http.post.mock.calls[0][1].body.content[0].content;
    }

    it('converts a mention token into a mention node', async () => {
      expect(await addedParagraph(`[~accountid:${accountId}]`)).toEqual([
        { type: 'mention', attrs: { id: accountId } },
      ]);
    });

    it('keeps the text around a mention token', async () => {
      expect(await addedParagraph(`Hi [~accountid:${accountId}], please review.`)).toEqual([
        { type: 'text', text: 'Hi ' },
        { type: 'mention', attrs: { id: accountId } },
        { type: 'text', text: ', please review.' },
      ]);
    });

    it('converts every mention token in one body', async () => {
      expect(await addedParagraph(`[~accountid:${accountId}] and [~accountid:${otherAccountId}]`)).toEqual([
        { type: 'mention', attrs: { id: accountId } },
        { type: 'text', text: ' and ' },
        { type: 'mention', attrs: { id: otherAccountId } },
      ]);
    });

    it('leaves a body without tokens as a single text node', async () => {
      const body = 'Line one\nLine two [link](https://example.com) [~notamention] [~accountid:]';
      expect(await addedParagraph(body)).toEqual([{ type: 'text', text: body }]);
    });

    it('leaves an unclosed token as plain text', async () => {
      const body = `see [~accountid:${accountId} for details`;
      expect(await addedParagraph(body)).toEqual([{ type: 'text', text: body }]);
    });

    it('converts mention tokens identically when replying in a thread', async () => {
      http.post.mockResolvedValue({ data: { id: '1' } });
      const text = `Hi [~accountid:${accountId}], done.`;

      await new JiraClient().addComment('TAP-1', text);
      await new JiraClient().addComment('TAP-1', text, '48106');

      const [topLevel, reply] = http.post.mock.calls.map((call) => call[1]);
      expect(reply.body).toEqual(topLevel.body);
      expect(reply.body.content[0].content).toContainEqual({ type: 'mention', attrs: { id: accountId } });
      expect(reply.parentId).toBe('48106');
    });

    it('converts mention tokens when updating a comment', async () => {
      http.put.mockResolvedValueOnce({ data: { id: '38560' } });

      await new JiraClient().updateComment('TAP-1', '38560', `Ping [~accountid:${accountId}]`);

      expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/comment/38560', {
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Ping ' },
                { type: 'mention', attrs: { id: accountId } },
              ],
            },
          ],
        },
      });
    });
  });

  describe('comment formats', () => {
    const accountId = '712020:e130b750-b09b-4d24-95b9-d72d503e4911';
    const plainTextDoc = (text: string) => ({
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    });
    const markdownBody = [
      '## Result',
      '',
      '| AC | Result |',
      '| -- | ------ |',
      `| **AC1** | PASS [~accountid:${accountId}] |`,
    ].join('\n');
    const markdownDoc = {
      type: 'doc',
      version: 1,
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Result' }] },
        {
          type: 'table',
          attrs: { isNumberColumnEnabled: false, layout: 'default' },
          content: [
            {
              type: 'tableRow',
              content: [
                { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'AC' }] }] },
                { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Result' }] }] },
              ],
            },
            {
              type: 'tableRow',
              content: [
                {
                  type: 'tableCell',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'AC1', marks: [{ type: 'strong' }] }] },
                  ],
                },
                {
                  type: 'tableCell',
                  content: [
                    {
                      type: 'paragraph',
                      content: [
                        { type: 'text', text: 'PASS ' },
                        { type: 'mention', attrs: { id: accountId } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const adfDoc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'panel',
          attrs: { panelType: 'info' },
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: `kept as is [~accountid:${accountId}]`,
                  marks: [{ type: 'textColor', attrs: { color: '#ff0000' } }],
                },
                { type: 'status', attrs: { text: 'PASS', color: 'green', localId: 'abc' } },
              ],
            },
          ],
        },
      ],
    };

    describe('text (default)', () => {
      const markdownLooking = '# Not a heading\n**not bold** | a | b |\n- not a list';

      it.each([
        ['omitted', undefined],
        ['text', 'text' as const],
      ])('addComment with format %s sends the plain-text ADF, ignoring markdown syntax', async (_label, format) => {
        http.post.mockResolvedValueOnce({ data: { id: '1' } });

        await new JiraClient().addComment('TAP-1', markdownLooking, undefined, format);

        expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', { body: plainTextDoc(markdownLooking) });
      });

      it.each([
        ['omitted', undefined],
        ['text', 'text' as const],
      ])('updateComment with format %s sends the plain-text ADF, ignoring markdown syntax', async (_label, format) => {
        http.put.mockResolvedValueOnce({ data: { id: '2' } });

        await new JiraClient().updateComment('TAP-1', '2', markdownLooking, format);

        expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/comment/2', { body: plainTextDoc(markdownLooking) });
      });

      it('still converts mention tokens with an explicit text format', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '1' } });

        await new JiraClient().addComment('TAP-1', `Hi [~accountid:${accountId}]`, undefined, 'text');

        expect(http.post.mock.calls[0][1].body).toEqual({
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'Hi ' },
                { type: 'mention', attrs: { id: accountId } },
              ],
            },
          ],
        });
      });

      it('produces byte-identical JSON whether format is omitted or text', async () => {
        http.post.mockResolvedValue({ data: { id: '1' } });
        const body = `Line one\nLine two [~accountid:${accountId}] **x**`;

        await new JiraClient().addComment('TAP-1', body);
        await new JiraClient().addComment('TAP-1', body, undefined, 'text');

        const [omitted, explicit] = http.post.mock.calls.map((call) => JSON.stringify(call[1]));
        expect(explicit).toBe(omitted);
      });
    });

    describe('markdown', () => {
      it('addComment sends the converted ADF', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '1' } });

        const result = await new JiraClient().addComment('TAP-1', markdownBody, undefined, 'markdown');

        expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', { body: markdownDoc });
        expect(result.id).toBe('1');
      });

      it('addComment sends the converted ADF alongside parentId when replying', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '3' } });

        await new JiraClient().addComment('TAP-1', markdownBody, '48106', 'markdown');

        expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', { body: markdownDoc, parentId: '48106' });
      });

      it('updateComment sends the converted ADF', async () => {
        http.put.mockResolvedValueOnce({ data: { id: '2' } });

        const result = await new JiraClient().updateComment('TAP-1', '2', markdownBody, 'markdown');

        expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/comment/2', { body: markdownDoc });
        expect(result.id).toBe('2');
      });
    });

    describe('adf', () => {
      it('addComment sends the passed document unchanged, without converting mention tokens', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '1' } });

        await new JiraClient().addComment('TAP-1', JSON.stringify(adfDoc), undefined, 'adf');

        expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', { body: adfDoc });
      });

      it('addComment sends parentId alongside the passed document when replying', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '3' } });

        await new JiraClient().addComment('TAP-1', JSON.stringify(adfDoc), '48106', 'adf');

        expect(http.post).toHaveBeenCalledWith('/issue/TAP-1/comment', { body: adfDoc, parentId: '48106' });
      });

      it('updateComment sends the passed document unchanged', async () => {
        http.put.mockResolvedValueOnce({ data: { id: '2' } });

        await new JiraClient().updateComment('TAP-1', '2', JSON.stringify(adfDoc), 'adf');

        expect(http.put).toHaveBeenCalledWith('/issue/TAP-1/comment/2', { body: adfDoc });
      });

      it('checks only the outer shape of the document', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '1' } });
        const unusual = { type: 'doc', version: 1, content: [{ type: 'someFutureNode', attrs: { x: 1 } }] };

        await new JiraClient().addComment('TAP-1', JSON.stringify(unusual), undefined, 'adf');

        expect(http.post.mock.calls[0][1].body).toEqual(unusual);
      });

      it.each([
        ['text that is not JSON', 'just words'],
        ['an unterminated JSON string', '{"type":"doc"'],
        ['JSON null', 'null'],
        ['a JSON array', '[]'],
        ['a JSON string', '"doc"'],
        ['a node that is not a doc', '{"type":"paragraph","version":1,"content":[]}'],
        ['a doc without a version', '{"type":"doc","content":[]}'],
        ['a doc with another version', '{"type":"doc","version":2,"content":[]}'],
        ['a doc without content', '{"type":"doc","version":1}'],
        ['a doc whose content is not an array', '{"type":"doc","version":1,"content":{}}'],
      ])('rejects %s before sending any request', async (_label, body) => {
        const client = new JiraClient();

        await expect(client.addComment('TAP-1', body, undefined, 'adf')).rejects.toThrow(/^Invalid ADF body: /);
        await expect(client.updateComment('TAP-1', '2', body, 'adf')).rejects.toThrow(/^Invalid ADF body: /);

        expect(http.post).not.toHaveBeenCalled();
        expect(http.put).not.toHaveBeenCalled();
      });

      it('names the expected document shape in the error', async () => {
        await expect(new JiraClient().addComment('TAP-1', '[]', undefined, 'adf')).rejects.toThrow(
          '{"type":"doc","version":1,"content":[...]}',
        );
      });
    });

    describe('wiki', () => {
      const v2 = { baseURL: 'https://test.atlassian.net/rest/api/2' };

      it('addComment posts the string to the v2 base', async () => {
        http.post.mockResolvedValueOnce({ data: { id: '12345' } });

        const result = await new JiraClient().addComment('TAP-1', '!AC10.png|thumbnail!', undefined, 'wiki');

        expect(http.post).toHaveBeenCalledTimes(1);
        expect(http.post).toHaveBeenCalledWith(
          '/issue/TAP-1/comment',
          { body: '!AC10.png|thumbnail!' },
          expect.objectContaining(v2),
        );
        expect(Object.keys(http.post.mock.calls[0][1])).toEqual(['body']);
        expect(result).toMatchObject({
          id: '12345',
          key: 'TAP-1',
          url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=12345',
        });
      });

      it('updateComment puts the string to the v2 base', async () => {
        http.put.mockResolvedValueOnce({ data: { id: '2' } });

        const result = await new JiraClient().updateComment('TAP-1', '2', 'h2. Result', 'wiki');

        expect(http.put).toHaveBeenCalledTimes(1);
        expect(http.put).toHaveBeenCalledWith(
          '/issue/TAP-1/comment/2',
          { body: 'h2. Result' },
          expect.objectContaining(v2),
        );
        expect(result).toMatchObject({
          id: '2',
          key: 'TAP-1',
          url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=2',
        });
      });

      describe('sends the body as written', () => {
        const bodies: Array<[string, string]> = [
          ['a mention token', `Hi [~accountid:${accountId}]`],
          ['markdown-looking text', markdownBody],
          ['an ADF document string', JSON.stringify(adfDoc)],
        ];

        it.each(bodies)('addComment with %s', async (_label, body) => {
          http.post.mockResolvedValueOnce({ data: { id: '1' } });

          await new JiraClient().addComment('TAP-1', body, undefined, 'wiki');

          expect(http.post.mock.calls[0][1].body).toBe(body);
        });

        it.each(bodies)('updateComment with %s', async (_label, body) => {
          http.put.mockResolvedValueOnce({ data: { id: '2' } });

          await new JiraClient().updateComment('TAP-1', '2', body, 'wiki');

          expect(http.put.mock.calls[0][1].body).toBe(body);
        });
      });

      it('rejects parentId before any request', async () => {
        await expect(new JiraClient().addComment('TAP-1', '!AC10.png|thumbnail!', '48106', 'wiki')).rejects.toThrow(
          /(?=.*wiki)(?=.*parentId)/s,
        );
        expect(http.post).not.toHaveBeenCalled();
      });
    });
  });

  describe('getChangelogs', () => {
    function makeChangelogEntry(
      n: number,
      items: Array<{
        field: string;
        fieldId?: string;
        from?: string | null;
        fromString?: string | null;
        to?: string | null;
        toString?: string | null;
      }> = [{ field: 'status', fieldId: 'status', fromString: 'Open', toString: 'In Progress' }],
    ) {
      return {
        id: `c${n}`,
        author: { displayName: `User ${n}` },
        created: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}.000+0000`,
        items,
      };
    }

    function makeRange(startOneBased: number, count: number) {
      return Array.from({ length: count }, (_, i) => makeChangelogEntry(startOneBased + i));
    }

    it('returns newest-first entries in a single HTTP request when total <= 100', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          startAt: 0,
          maxResults: 100,
          total: 3,
          isLast: true,
          values: [makeChangelogEntry(1), makeChangelogEntry(2), makeChangelogEntry(3)],
        },
      });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1');

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(http.get).toHaveBeenCalledWith('/issue/TAP-1/changelog', {
        params: { startAt: 0, maxResults: 100 },
      });
      expect(result.entries.map((e) => e.id)).toEqual(['c3', 'c2', 'c1']);
      expect(result.total).toBe(3);
      expect(result.hasMore).toBe(false);
      expect(result.nextOffset).toBeUndefined();
    });

    it('uses tail-jump pagination in 2 HTTP requests when total > 100', async () => {
      http.get
        .mockResolvedValueOnce({
          data: {
            startAt: 0,
            maxResults: 100,
            total: 250,
            isLast: false,
            values: makeRange(1, 100),
          },
        })
        .mockResolvedValueOnce({
          data: {
            startAt: 230,
            maxResults: 20,
            total: 250,
            isLast: true,
            values: makeRange(231, 20),
          },
        });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1', { limit: 20 });

      expect(http.get).toHaveBeenCalledTimes(2);
      expect(http.get).toHaveBeenNthCalledWith(1, '/issue/TAP-1/changelog', {
        params: { startAt: 0, maxResults: 100 },
      });
      expect(http.get).toHaveBeenNthCalledWith(2, '/issue/TAP-1/changelog', {
        params: { startAt: 230, maxResults: 20 },
      });
      expect(result.entries).toHaveLength(20);
      expect(result.entries[0].id).toBe('c250');
      expect(result.entries[19].id).toBe('c231');
      expect(result.total).toBe(250);
      expect(result.hasMore).toBe(true);
      expect(result.nextOffset).toBe(20);
    });

    it('paginates backward with startOffset using tail-jump', async () => {
      http.get
        .mockResolvedValueOnce({
          data: {
            startAt: 0,
            maxResults: 100,
            total: 250,
            isLast: false,
            values: makeRange(1, 100),
          },
        })
        .mockResolvedValueOnce({
          data: {
            startAt: 210,
            maxResults: 20,
            total: 250,
            isLast: false,
            values: makeRange(211, 20),
          },
        });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1', { limit: 20, startOffset: 20 });

      expect(http.get).toHaveBeenCalledTimes(2);
      expect(http.get).toHaveBeenNthCalledWith(2, '/issue/TAP-1/changelog', {
        params: { startAt: 210, maxResults: 20 },
      });
      expect(result.entries).toHaveLength(20);
      expect(result.entries[0].id).toBe('c230');
      expect(result.entries[19].id).toBe('c211');
      expect(result.total).toBe(250);
      expect(result.hasMore).toBe(true);
      expect(result.nextOffset).toBe(40);
    });

    it('reuses page 0 without a second HTTP request when windowEnd <= 100', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          startAt: 0,
          maxResults: 100,
          total: 150,
          isLast: false,
          values: makeRange(1, 100),
        },
      });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1', { limit: 20, startOffset: 60 });

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result.entries).toHaveLength(20);
      expect(result.entries[0].id).toBe('c90');
      expect(result.entries[19].id).toBe('c71');
      expect(result.total).toBe(150);
      expect(result.hasMore).toBe(true);
      expect(result.nextOffset).toBe(80);
    });

    it('returns empty results when total is 0', async () => {
      http.get.mockResolvedValueOnce({
        data: { startAt: 0, maxResults: 100, total: 0, isLast: true, values: [] },
      });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1');

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ entries: [], total: 0, hasMore: false });
    });

    it('returns empty results when startOffset >= total', async () => {
      http.get.mockResolvedValueOnce({
        data: {
          startAt: 0,
          maxResults: 100,
          total: 5,
          isLast: true,
          values: makeRange(1, 5),
        },
      });

      const client = new JiraClient();
      const result = await client.getChangelogs('TAP-1', { startOffset: 5 });

      expect(http.get).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ entries: [], total: 5, hasMore: false });
    });

    describe('fields filter', () => {
      it('matches field and fieldId case-insensitively and drops emptied entries', async () => {
        http.get.mockResolvedValueOnce({
          data: {
            startAt: 0,
            maxResults: 100,
            total: 3,
            isLast: true,
            values: [
              makeChangelogEntry(1, [
                { field: 'status', fieldId: 'status', fromString: 'Open', toString: 'In Progress' },
                { field: 'description', fieldId: 'description', fromString: 'old', toString: 'new' },
              ]),
              makeChangelogEntry(2, [{ field: 'description', fieldId: 'description', fromString: 'a', toString: 'b' }]),
              makeChangelogEntry(3, [
                { field: 'Story Points', fieldId: 'customfield_10016', fromString: '3', toString: '5' },
              ]),
            ],
          },
        });

        const client = new JiraClient();
        const result = await client.getChangelogs('TAP-1', {
          fields: ['STATUS', 'customfield_10016'],
        });

        expect(result.entries.map((e) => e.id)).toEqual(['c3', 'c1']);
        expect(result.entries[0].items).toEqual([
          { field: 'Story Points', fieldId: 'customfield_10016', fromString: '3', toString: '5' },
        ]);
        expect(result.entries[1].items).toEqual([
          { field: 'status', fieldId: 'status', fromString: 'Open', toString: 'In Progress' },
        ]);
        expect(result.total).toBe(3);
        expect(result.hasMore).toBe(false);
        expect(result.scanCapped).toBeUndefined();
      });

      it('stops at the 10-page backward scan cap and sets scanCapped with nextOffset', async () => {
        const nonMatchingPage = (startAt: number) => ({
          data: {
            startAt,
            maxResults: 100,
            total: 1500,
            isLast: startAt + 100 >= 1500,
            values: Array.from({ length: 100 }, (_, i) =>
              makeChangelogEntry(startAt + i + 1, [
                { field: 'description', fieldId: 'description', fromString: 'a', toString: 'b' },
              ]),
            ),
          },
        });

        http.get.mockImplementation(async (_url: string, cfg?: { params?: { startAt?: number } }) =>
          nonMatchingPage(cfg?.params?.startAt ?? 0),
        );

        const client = new JiraClient();
        const result = await client.getChangelogs('TAP-1', { limit: 20, fields: ['status'] });

        expect(http.get).toHaveBeenCalledTimes(11);
        expect(result.entries).toEqual([]);
        expect(result.total).toBe(1500);
        expect(result.hasMore).toBe(true);
        expect(result.nextOffset).toBe(1000);
        expect(result.scanCapped).toBe(true);
      });

      it('stops mid-chunk at limit and resumes via nextOffset without duplicating entries', async () => {
        const matchingIndices = new Set([180, 210, 230, 245]);
        const makeSlice = (startAt: number, maxResults: number) => ({
          data: {
            startAt,
            maxResults,
            total: 250,
            isLast: startAt + maxResults >= 250,
            values: Array.from({ length: Math.min(maxResults, 250 - startAt) }, (_, i) => {
              const idx = startAt + i;
              return makeChangelogEntry(idx + 1, [
                matchingIndices.has(idx)
                  ? { field: 'status', fieldId: 'status', fromString: 'Open', toString: 'Done' }
                  : { field: 'description', fieldId: 'description', fromString: 'a', toString: 'b' },
              ]);
            }),
          },
        });

        http.get.mockImplementation(
          async (_url: string, cfg?: { params?: { startAt?: number; maxResults?: number } }) =>
            makeSlice(cfg?.params?.startAt ?? 0, cfg?.params?.maxResults ?? 100),
        );

        const client = new JiraClient();
        const page1 = await client.getChangelogs('TAP-1', { limit: 2, fields: ['status'] });

        expect(http.get).toHaveBeenCalledTimes(2);
        expect(page1.entries.map((e) => e.id)).toEqual(['c246', 'c231']);
        expect(page1.hasMore).toBe(true);
        expect(page1.nextOffset).toBe(20);
        expect(page1.scanCapped).toBeUndefined();

        http.get.mockClear();
        const page2 = await client.getChangelogs('TAP-1', {
          limit: 2,
          fields: ['status'],
          startOffset: page1.nextOffset,
        });

        expect(http.get).toHaveBeenCalledTimes(2);
        expect(page2.entries.map((e) => e.id)).toEqual(['c211', 'c181']);
        expect(page2.hasMore).toBe(true);
        expect(page2.nextOffset).toBe(70);
        expect(page2.scanCapped).toBeUndefined();
      });

      it('reuses page 0 without an extra HTTP call when filtered backward scan crosses below index 100', async () => {
        const matchingIndices = new Set([10, 120]);
        const makeSlice = (startAt: number, maxResults: number) => ({
          data: {
            startAt,
            maxResults,
            total: 150,
            isLast: startAt + maxResults >= 150,
            values: Array.from({ length: Math.min(maxResults, 150 - startAt) }, (_, i) => {
              const idx = startAt + i;
              return makeChangelogEntry(idx + 1, [
                matchingIndices.has(idx)
                  ? { field: 'status', fieldId: 'status', fromString: 'Open', toString: 'Done' }
                  : { field: 'description', fieldId: 'description', fromString: 'a', toString: 'b' },
              ]);
            }),
          },
        });

        http.get.mockImplementation(
          async (_url: string, cfg?: { params?: { startAt?: number; maxResults?: number } }) =>
            makeSlice(cfg?.params?.startAt ?? 0, cfg?.params?.maxResults ?? 100),
        );

        const client = new JiraClient();
        const result = await client.getChangelogs('TAP-1', { limit: 5, fields: ['status'] });

        expect(http.get).toHaveBeenCalledTimes(2);
        expect(http.get).toHaveBeenNthCalledWith(1, '/issue/TAP-1/changelog', {
          params: { startAt: 0, maxResults: 100 },
        });
        expect(http.get).toHaveBeenNthCalledWith(2, '/issue/TAP-1/changelog', {
          params: { startAt: 50, maxResults: 100 },
        });
        expect(result.entries.map((e) => e.id)).toEqual(['c121', 'c11']);
        expect(result.total).toBe(150);
        expect(result.hasMore).toBe(false);
        expect(result.nextOffset).toBeUndefined();
      });

      it('skips malformed entries whose items field is not an array', async () => {
        http.get.mockResolvedValueOnce({
          data: {
            startAt: 0,
            maxResults: 100,
            total: 2,
            isLast: true,
            values: [
              { id: 'c1', created: '2026-11-01T00:00:00.000+0000' },
              makeChangelogEntry(2, [{ field: 'status', fieldId: 'status', fromString: 'Open', toString: 'Done' }]),
            ],
          },
        });

        const client = new JiraClient();
        const result = await client.getChangelogs('TAP-1', { fields: ['status'] });

        expect(result.entries.map((e) => e.id)).toEqual(['c2']);
        expect(result.hasMore).toBe(false);
      });
    });
  });
});
