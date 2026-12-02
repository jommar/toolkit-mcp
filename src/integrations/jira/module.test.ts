import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { AxiosError, AxiosHeaders } from 'axios';
import { axiosError, contentText, inputJsonSchema } from '../../__fixtures__/mcp.js';

// Mock the service constructors and use an identity toSlimIssue unless a test selects the real projection.
vi.mock('../../services/index.js', async () => {
  const actualSlim = await vi.importActual<Record<string, unknown>>('../../services/slim.js');
  return {
    JiraClient: class MockJiraClient {},
    toSlimIssue: vi.fn((issue: unknown) => issue),
    GitHubClient: class MockGitHubClient {},
    SlackClient: class MockSlackClient {},
    toSlimChangelog: actualSlim.toSlimChangelog,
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
    describeError: (
      await vi.importActual<typeof import('../../services/jira/jira-client.js')>('../../services/jira/jira-client.js')
    ).describeError,
    describeGitHubError: (
      await vi.importActual<typeof import('../../services/github/github-client.js')>(
        '../../services/github/github-client.js',
      )
    ).describeGitHubError,
  };
});

import {
  jiraWhoamiHandler,
  jiraGetIssuesHandler,
  jiraGetIssuesSchema,
  jiraCreateIssueHandler,
  jiraUpdateIssueHandler,
  jiraTransitionIssueHandler,
  jiraAssignIssueHandler,
  jiraAddCommentHandler,
  jiraUpdateCommentHandler,
  jiraLinkIssuesHandler,
  jiraGetAttachmentHandler,
  jiraAddAttachmentHandler,
  jiraAddAttachmentSchema,
  jiraGetCommentsHandler,
  jiraGetCommentsSchema,
  jiraGetChangelogsHandler,
  jiraGetChangelogsSchema,
  jiraListTransitionsHandler,
  jiraListIssueLinkTypesHandler,
  jiraSearchUsersHandler,
  jiraListFieldsHandler,
  jiraListComponentsHandler,
  jiraDeleteCommentHandler,
  jiraAddCommentSchema,
  jiraUpdateCommentSchema,
  jiraCreateIssueSchema,
  jiraUpdateIssueSchema,
  jiraListComponentsSchema,
  jiraToolDescriptors,
} from './module.js';
import { JiraClient, GitHubClient, SlackClient, toSlimIssue, DEV_FIELDS } from '../../services/index.js';
import type { PullRequestLink } from './issue-links.js';
import type { IssueThread } from '../../services/slack/issue-threads.js';
import type { JiraToolClients } from './module.js';
import { MAX_INLINE_ATTACHMENT_BYTES } from '../../services/jira/jira-client.js';
import { PNG_BYTES } from '../../services/jira/__fixtures__/images.js';
import {
  MESSAGE_TEXT_MARKER,
  OTHER_CHANNEL_ID,
  searchMatch,
  searchResponse,
  tsAt,
} from '../../services/slack/__fixtures__/issue-threads.js';
import { CHANNEL_ID, DM_ID, EXAMPLE_TEAM, TOKEN_SENTINEL } from '../../services/slack/__fixtures__/synthetic.js';

function makeMockJira() {
  // The constructor is mocked above; only methods exercised by these tests are supplied.
  const methods = {
    whoami: vi.fn(),
    getIssue: vi.fn(),
    getIssueSlim: vi.fn(),
    search: vi.fn(),
    searchUsers: vi.fn(),
    getFields: vi.fn(),
    listProjectComponents: vi.fn(),
    createIssue: vi.fn(),
    updateIssue: vi.fn(),
    listTransitions: vi.fn(),
    transitionIssue: vi.fn(),
    assignIssue: vi.fn(),
    assignToMe: vi.fn(),
    addComment: vi.fn(),
    updateComment: vi.fn(),
    deleteComment: vi.fn(),
    getComments: vi.fn(),
    getChangelogs: vi.fn(),
    listIssueLinkTypes: vi.fn(),
    linkIssues: vi.fn(),
    getAttachmentContent: vi.fn(),
    addAttachments: vi.fn(),
  } satisfies Partial<JiraClient>;
  return Object.assign(new JiraClient(), methods);
}

type MockJira = ReturnType<typeof makeMockJira>;

type PublishedSchema = {
  properties: Record<
    string,
    { type?: string; description?: string; items?: unknown; maximum?: number; default?: unknown }
  >;
  required?: string[];
};

describe('jiraWhoamiHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('returns the authenticated user', async () => {
    const user = { accountId: 'abc', displayName: 'Test User', emailAddress: 'test@example.com' };
    mockJira.whoami.mockResolvedValue(user);

    const handler = jiraWhoamiHandler({ jira: mockJira });
    const result = await handler({});

    expect(mockJira.whoami).toHaveBeenCalledTimes(1);
    expect(JSON.parse(contentText(result))).toEqual(user);
  });
});

describe('jiraGetIssuesHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('fetches a single issue by key, always slimmed', async () => {
    const rawIssue = { id: '1', key: 'TAP-1', fields: { summary: 'Test' } };
    mockJira.getIssue.mockResolvedValue(rawIssue);

    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1' }));

    // Now calls getIssue + toSlimIssue rather than getIssueSlim
    expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', expect.any(Array));
    expect(mockJira.getIssueSlim).not.toHaveBeenCalled();
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toEqual([rawIssue]);
    expect(parsed.hasMore).toBe(false);
  });

  it('searches issues by JQL', async () => {
    const rawIssues = [
      { id: '1', key: 'TAP-1', fields: { summary: 'Issue 1' } },
      { id: '2', key: 'TAP-2', fields: { summary: 'Issue 2' } },
    ];
    mockJira.search.mockResolvedValue({
      issues: rawIssues,
      nextPageToken: undefined,
    });

    // Note: limit is passed explicitly because handler receives raw args (Zod defaults not applied)
    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler({ jql: 'project = TAP', limit: 20 });

    // Handler does not pass fields by default in JQL path (Jira default fields suffice)
    expect(mockJira.search).toHaveBeenCalledWith('project = TAP', {
      maxResults: 20,
      nextPageToken: undefined,
    });
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(2);
    expect(parsed.hasMore).toBe(false);
  });

  it('passes limit and cursor in JQL mode', async () => {
    mockJira.search.mockResolvedValue({ issues: [], nextPageToken: 'page2' });

    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler({
      jql: 'project = TAP',
      limit: 5,
      cursor: 'abc123',
    });

    expect(mockJira.search).toHaveBeenCalledWith('project = TAP', {
      maxResults: 5,
      nextPageToken: 'abc123',
    });
    const parsed = JSON.parse(contentText(result));
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextPageToken).toBe('page2');
  });

  it('gives key priority over jql when both provided', async () => {
    const rawIssue = { id: '1', key: 'TAP-1', fields: { summary: 'Priority' } };
    mockJira.getIssue.mockResolvedValue(rawIssue);

    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', jql: 'project = OTHER' }));

    expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', expect.any(Array));
    expect(mockJira.search).not.toHaveBeenCalled();
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(1);
  });

  it('requests and passes through custom fields (key mode), excluding DEV_FIELDS', async () => {
    const rawIssue = { id: '1', key: 'TAP-1', fields: { summary: 'Test', customfield_10058: 5 } };
    mockJira.getIssue.mockResolvedValue(rawIssue);

    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', fields: ['summary', 'customfield_10058'] }));

    expect(mockJira.getIssue).toHaveBeenCalledWith(
      'TAP-1',
      expect.arrayContaining([...DEV_FIELDS, 'customfield_10058']),
    );
    expect(toSlimIssue).toHaveBeenCalledWith(rawIssue, ['customfield_10058']);
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items[0].fields.customfield_10058).toBe(5);
  });

  it('requests and passes through custom fields (JQL mode)', async () => {
    const rawIssues = [{ id: '1', key: 'TAP-1', fields: { summary: 'A', customfield_10058: 5 } }];
    mockJira.search.mockResolvedValue({ issues: rawIssues, nextPageToken: undefined });

    const handler = jiraGetIssuesHandler({ jira: mockJira });
    const result = await handler({ jql: 'project = TAP', limit: 20, fields: ['customfield_10058'] });

    expect(mockJira.search).toHaveBeenCalledWith('project = TAP', {
      maxResults: 20,
      nextPageToken: undefined,
      fields: expect.arrayContaining([...DEV_FIELDS, 'customfield_10058']),
    });
    expect(toSlimIssue).toHaveBeenCalledWith(rawIssues[0], ['customfield_10058']);
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items[0].fields.customfield_10058).toBe(5);
  });

  describe('fieldsOnly', () => {
    const rawIssue = {
      id: '1',
      key: 'TAP-1',
      fields: {
        summary: 'A',
        status: { name: 'Open' },
        issuetype: { name: 'Story' },
        assignee: { displayName: 'Dev' },
        description: { type: 'doc', version: 1, content: [] },
        comment: { comments: [{ id: '9', body: 'long proof' }] },
        customfield_10058: 5,
      },
    };

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('../../services/slim.js')>('../../services/slim.js');
      vi.mocked(toSlimIssue).mockImplementation(actual.toSlimIssue);
    });

    afterEach(() => {
      // Reset restores the identity implementation supplied to vi.fn in the module mock.
      vi.mocked(toSlimIssue).mockReset();
    });

    it('requests only the named Jira fields in JQL mode and returns key plus those fields', async () => {
      mockJira.search.mockResolvedValue({ issues: [rawIssue], isLast: true });

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(
        jiraGetIssuesSchema.parse({
          jql: 'project = TAP',
          fields: ['key', 'summary', 'status', 'type'],
          fieldsOnly: true,
        }),
      );

      expect(mockJira.search).toHaveBeenCalledWith('project = TAP', {
        maxResults: 20,
        nextPageToken: undefined,
        fields: ['summary', 'status', 'issuetype'],
      });
      expect(JSON.parse(contentText(result)).items).toEqual([
        { key: 'TAP-1', summary: 'A', status: 'Open', type: 'Story' },
      ]);
    });

    it('accepts Jira ids as aliases and returns custom fields under custom (key mode)', async () => {
      mockJira.getIssue.mockResolvedValue(rawIssue);

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(
        jiraGetIssuesSchema.parse({ key: 'TAP-1', fields: ['comment', 'customfield_10058'], fieldsOnly: true }),
      );

      expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', ['comment', 'customfield_10058']);
      const [issue] = JSON.parse(contentText(result)).items;
      expect(Object.keys(issue).sort()).toEqual(['comments', 'custom', 'key']);
      expect(issue.custom).toEqual({ customfield_10058: 5 });
    });

    it('still fetches a minimal field when only key is asked for', async () => {
      mockJira.getIssue.mockResolvedValue(rawIssue);

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', fields: ['key'], fieldsOnly: true }));

      expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', ['summary']);
      expect(JSON.parse(contentText(result)).items).toEqual([{ key: 'TAP-1' }]);
    });

    it('also fetches the description when adf is set and returns it only as descriptionAdf', async () => {
      mockJira.getIssue.mockResolvedValue(rawIssue);

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(
        jiraGetIssuesSchema.parse({ key: 'TAP-1', fields: ['summary'], fieldsOnly: true, adf: true }),
      );

      expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', ['summary', 'description']);
      expect(JSON.parse(contentText(result)).items).toEqual([
        { key: 'TAP-1', summary: 'A', descriptionAdf: rawIssue.fields.description },
      ]);
    });

    it('does not request the description twice when it is named and adf is set', async () => {
      mockJira.getIssue.mockResolvedValue(rawIssue);

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', fields: ['description'], fieldsOnly: true, adf: true }));

      expect(mockJira.getIssue).toHaveBeenCalledWith('TAP-1', ['description']);
    });

    it('rejects fieldsOnly without fields', async () => {
      const handler = jiraGetIssuesHandler({ jira: mockJira });

      await expect(handler(jiraGetIssuesSchema.parse({ jql: 'project = TAP', fieldsOnly: true }))).rejects.toThrow(
        'fieldsOnly needs fields',
      );
      expect(mockJira.search).not.toHaveBeenCalled();
    });
  });

  it('throws when neither key nor jql provided', async () => {
    const handler = jiraGetIssuesHandler({ jira: mockJira });

    await expect(handler(jiraGetIssuesSchema.parse({}))).rejects.toThrow(ProtocolError);
    await expect(handler(jiraGetIssuesSchema.parse({}))).rejects.toThrow('Provide either key or jql');
  });

  describe('raw ADF description', () => {
    const adfDescription = {
      version: 1,
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Problem' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Details', marks: [{ type: 'em' }] }] },
      ],
    };
    const expectedAdf = {
      version: 1,
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Problem' }] },
        { type: 'paragraph', content: [{ type: 'text', text: 'Details', marks: [{ type: 'em' }] }] },
      ],
    };

    beforeEach(async () => {
      const { toSlimIssue: realToSlimIssue } =
        await vi.importActual<typeof import('../../services/slim.js')>('../../services/slim.js');
      vi.mocked(toSlimIssue).mockImplementation(realToSlimIssue);
    });

    afterEach(() => {
      vi.mocked(toSlimIssue).mockReset();
    });

    it('returns descriptionAdf for a single issue by key when adf is true', async () => {
      mockJira.getIssue.mockResolvedValue({
        id: '1',
        key: 'TAP-1',
        fields: { summary: 'Test', description: adfDescription },
      });

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', adf: true }));

      const parsed = JSON.parse(contentText(result));
      expect(parsed.items[0].descriptionAdf).toEqual(expectedAdf);
      expect(parsed.items[0].description).toBe('Problem\nDetails');
    });

    it('returns descriptionAdf on every issue of a JQL search when adf is true', async () => {
      mockJira.search.mockResolvedValue({
        issues: [
          { id: '1', key: 'TAP-1', fields: { summary: 'One', description: adfDescription } },
          { id: '2', key: 'TAP-2', fields: { summary: 'Two', description: null } },
        ],
        isLast: true,
      });

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler({ jql: 'project = TAP', limit: 20, adf: true });

      const parsed = JSON.parse(contentText(result));
      expect(parsed.items[0].descriptionAdf).toEqual(expectedAdf);
      expect('descriptionAdf' in parsed.items[1]).toBe(false);
    });

    it('omits descriptionAdf when adf is not set', async () => {
      mockJira.getIssue.mockResolvedValue({
        id: '1',
        key: 'TAP-1',
        fields: { summary: 'Test', description: adfDescription },
      });

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1' }));

      const parsed = JSON.parse(contentText(result));
      expect('descriptionAdf' in parsed.items[0]).toBe(false);
      expect(parsed.items[0].description).toBe('Problem\nDetails');
    });

    it('omits descriptionAdf when adf is false', async () => {
      mockJira.getIssue.mockResolvedValue({
        id: '1',
        key: 'TAP-1',
        fields: { summary: 'Test', description: adfDescription },
      });

      const handler = jiraGetIssuesHandler({ jira: mockJira });
      const result = await handler(jiraGetIssuesSchema.parse({ key: 'TAP-1', adf: false }));

      const parsed = JSON.parse(contentText(result));
      expect('descriptionAdf' in parsed.items[0]).toBe(false);
    });
  });
});

describe('jiraGetIssuesSchema adf', () => {
  it('accepts a boolean adf', () => {
    const parsed = jiraGetIssuesSchema.safeParse({ key: 'TAP-1', adf: true });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.adf).toBe(true);
  });

  it('leaves adf undefined when omitted', () => {
    const parsed = jiraGetIssuesSchema.safeParse({ key: 'TAP-1' });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.adf).toBeUndefined();
  });

  it('rejects a non-boolean adf', () => {
    expect(jiraGetIssuesSchema.safeParse({ key: 'TAP-1', adf: 'yes' }).success).toBe(false);
  });

  it('documents adf in the published tool input schema', () => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === 'jira_get_issues')!;
    expect((inputJsonSchema(descriptor) as PublishedSchema).properties.adf.type).toBe('boolean');
  });
});

describe('jiraGetIssuesHandler linked GitHub pull requests and Slack threads', () => {
  const GITHUB_INACTIVE = 'GitHub integration is not active (GH_TOKEN not set)';
  const SLACK_INACTIVE = 'Slack integration is not active (SLACK_ENABLED not true or no session; run slack_login)';

  let mockJira: MockJira;
  let mockGitHub: GitHubClient & { findPrsForIssueKeys: ReturnType<typeof vi.fn> };
  let mockSlack: SlackClient & { teamUrl: ReturnType<typeof vi.fn>; searchMessages: ReturnType<typeof vi.fn> };

  const rawIssues = (...keys: string[]) =>
    keys.map((key, index) => ({ id: String(index + 1), key, fields: { summary: `Summary of ${key}` } }));
  const keysFrom = (count: number) => Array.from({ length: count }, (_, index) => `TAP-${index + 1}`);

  const pullRequest = (number: number, repo = 'example-org/example-repo') => ({
    number,
    title: `TAP-${number} change`,
    state: 'open' as const,
    repo,
    author: 'example-author',
    createdAt: '2026-10-01T00:00:00Z',
    htmlUrl: `https://github.com/${repo}/pull/${number}`,
    reviewStatus: 'APPROVED' as const,
  });
  const linkedPullRequest = (number: number, repo = 'example-org/example-repo') => ({
    number,
    title: `TAP-${number} change`,
    state: 'open',
    repo,
    htmlUrl: `https://github.com/${repo}/pull/${number}`,
    reviewStatus: 'APPROVED',
  });

  const githubFinds = (found: Record<string, ReturnType<typeof pullRequest>[]>) =>
    mockGitHub.findPrsForIssueKeys.mockResolvedValue(new Map(Object.entries(found)));
  // The search is for the quoted key plus operators of its own, so a mock tells the issues apart by the key.
  const quotedKeyOf = (query: string) => /"([^"]+)"/.exec(query)?.[1] ?? '';
  const slackFinds = (found: Record<string, Array<Record<string, unknown>>>) =>
    mockSlack.searchMessages.mockImplementation(async ({ query }: { query: string }) =>
      searchResponse(found[quotedKeyOf(query)] ?? []),
    );

  const lookUp = async (
    args: Omit<Parameters<ReturnType<typeof jiraGetIssuesHandler>>[0], 'limit'> & { limit?: number },
    clients: Partial<Pick<JiraToolClients, 'github' | 'slack'>> = {},
  ) => {
    const handler = jiraGetIssuesHandler({ jira: mockJira, ...clients });
    const result = await handler({ limit: 20, ...args });
    const body: {
      items: Array<{ key: string; pullRequests?: PullRequestLink[]; slackThreads?: IssueThread[] }>;
      hasMore: boolean;
      warnings?: Array<{ source: string; message: string }>;
    } = JSON.parse(contentText(result));
    return { text: contentText(result), body };
  };
  const withBoth = () => ({ github: mockGitHub, slack: mockSlack });

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
    const githubMethods = { findPrsForIssueKeys: vi.fn().mockResolvedValue(new Map()) } satisfies Partial<GitHubClient>;
    const slackMethods = {
      teamUrl: vi.fn().mockResolvedValue(EXAMPLE_TEAM.team_url),
      searchMessages: vi.fn().mockResolvedValue(searchResponse([])),
    } satisfies Partial<SlackClient>;
    mockGitHub = Object.assign(new GitHubClient(), githubMethods);
    mockSlack = Object.assign(new SlackClient(), slackMethods);
    mockJira.getIssue.mockImplementation(async (key: string) => rawIssues(key)[0]);
  });

  describe('flags off', () => {
    it.each([
      ['unset', {}],
      ['false', { includeGithubPrs: false, includeSlackThreads: false }],
    ])(
      'leaves the response byte-for-byte unchanged and calls neither integration when both are %s',
      async (_label, flags) => {
        mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2'), isLast: true });

        const { text } = await lookUp({ jql: 'project = TAP', ...flags }, withBoth());

        expect(text).toBe(JSON.stringify({ items: rawIssues('TAP-1', 'TAP-2'), hasMore: false }));
        expect(mockGitHub.findPrsForIssueKeys).not.toHaveBeenCalled();
        expect(mockSlack.teamUrl).not.toHaveBeenCalled();
        expect(mockSlack.searchMessages).not.toHaveBeenCalled();
      },
    );

    it('keeps a next page token and adds nothing to it', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1'), isLast: false, nextPageToken: 'page2' });

      const { text } = await lookUp({ jql: 'project = TAP' }, withBoth());

      expect(text).toBe(JSON.stringify({ items: rawIssues('TAP-1'), nextPageToken: 'page2', hasMore: true }));
    });
  });

  describe('includeGithubPrs', () => {
    it('attaches the pull requests of a single issue by key, as compact links, in every state', async () => {
      githubFinds({ 'TAP-1': [pullRequest(11), pullRequest(12, 'example-org/other-repo')] });

      const { body } = await lookUp({ key: 'TAP-1', includeGithubPrs: true }, withBoth());

      expect(mockGitHub.findPrsForIssueKeys).toHaveBeenCalledWith(['TAP-1'], 'all');
      expect(body.items[0].pullRequests).toEqual([
        linkedPullRequest(11),
        linkedPullRequest(12, 'example-org/other-repo'),
      ]);
      expect(body.items[0]).not.toHaveProperty('slackThreads');
      expect(body).not.toHaveProperty('warnings');
      expect(mockSlack.searchMessages).not.toHaveBeenCalled();
    });

    it('groups pull requests per issue of a JQL search and gives an issue with none an empty array', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2', 'TAP-3'), isLast: true });
      githubFinds({ 'TAP-1': [pullRequest(11)], 'TAP-3': [pullRequest(31), pullRequest(32)] });

      const { body } = await lookUp({ jql: 'project = TAP', includeGithubPrs: true }, withBoth());

      expect(mockGitHub.findPrsForIssueKeys).toHaveBeenCalledWith(['TAP-1', 'TAP-2', 'TAP-3'], 'all');
      expect(body.items.map((item) => item.pullRequests)).toEqual([
        [linkedPullRequest(11)],
        [],
        [linkedPullRequest(31), linkedPullRequest(32)],
      ]);
    });

    it('looks up only the first 20 issues, warns, and still returns every issue', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues(...keysFrom(25)), isLast: true });
      githubFinds({ 'TAP-1': [pullRequest(1)] });

      const { body } = await lookUp({ jql: 'project = TAP', limit: 25, includeGithubPrs: true }, withBoth());

      expect(mockGitHub.findPrsForIssueKeys).toHaveBeenCalledWith(keysFrom(20), 'all');
      expect(body.items).toHaveLength(25);
      expect(body.items[19].pullRequests).toEqual([]);
      expect(body.items[20]).not.toHaveProperty('pullRequests');
      expect(body.warnings).toEqual([
        { source: 'github', message: 'GitHub lookup was limited to the first 20 of 25 issues.' },
      ]);
    });
  });

  describe('includeSlackThreads', () => {
    it('attaches the Slack threads of a single issue by key, as links to the thread root', async () => {
      slackFinds({ 'TAP-1': [searchMatch({ ts: tsAt(50), threadTs: tsAt(10), channelId: CHANNEL_ID })] });

      const { body } = await lookUp({ key: 'TAP-1', includeSlackThreads: true }, withBoth());

      expect(mockSlack.searchMessages).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.stringContaining('"TAP-1"') }),
      );
      expect(body.items[0].slackThreads).toEqual([
        {
          permalink: `https://example-team.slack.com/archives/${CHANNEL_ID}/p${tsAt(10).replace('.', '')}`,
          channel: 'example-room',
          channelId: CHANNEL_ID,
          threadTs: tsAt(10),
          at: '2023-11-14T22:14:10.000Z',
        },
      ]);
      expect(body.items[0]).not.toHaveProperty('pullRequests');
      expect(body).not.toHaveProperty('warnings');
      expect(mockGitHub.findPrsForIssueKeys).not.toHaveBeenCalled();
    });

    it('searches each issue of a JQL search and gives an issue with no thread an empty array', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2'), isLast: true });
      slackFinds({ 'TAP-2': [searchMatch({ ts: tsAt(30) })] });

      const { body } = await lookUp({ jql: 'project = TAP', includeSlackThreads: true }, withBoth());

      expect(mockSlack.searchMessages).toHaveBeenCalledTimes(2);
      expect(body.items[0].slackThreads).toEqual([]);
      expect(body.items[1].slackThreads).toHaveLength(1);
    });

    it('collapses a thread, leaves out direct messages, keeps five threads and never returns message text', async () => {
      const matches = [
        searchMatch({ ts: tsAt(90), threadTs: tsAt(60) }),
        searchMatch({ ts: tsAt(80), threadTs: tsAt(60) }),
        searchMatch({ ts: tsAt(75), channelId: DM_ID, isIm: true }),
        ...[70, 60, 50, 40, 30, 20].map((seconds) => searchMatch({ ts: tsAt(seconds), channelId: OTHER_CHANNEL_ID })),
      ];
      slackFinds({ 'TAP-1': matches });

      const { text, body } = await lookUp({ key: 'TAP-1', includeSlackThreads: true }, withBoth());

      const threads = body.items[0].slackThreads!;
      expect(threads).toHaveLength(5);
      expect(threads[0].threadTs).toBe(tsAt(60));
      expect(threads.map((thread) => thread.channelId)).not.toContain(DM_ID);
      expect(text).not.toContain(MESSAGE_TEXT_MARKER);
    });

    it('searches only the first 10 issues, warns, and still returns every issue', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues(...keysFrom(12)), isLast: true });

      const { body } = await lookUp({ jql: 'project = TAP', limit: 12, includeSlackThreads: true }, withBoth());

      expect(mockSlack.searchMessages).toHaveBeenCalledTimes(10);
      expect(body.items).toHaveLength(12);
      expect(body.items[9].slackThreads).toEqual([]);
      expect(body.items[10]).not.toHaveProperty('slackThreads');
      expect(body.warnings).toEqual([
        { source: 'slack', message: 'Slack lookup was limited to the first 10 of 12 issues.' },
      ]);
    });
  });

  describe('both flags', () => {
    it('attaches pull requests and Slack threads to each issue without a warning', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2'), isLast: true });
      githubFinds({ 'TAP-1': [pullRequest(11)] });
      slackFinds({ 'TAP-2': [searchMatch({ ts: tsAt(30) })] });

      const { body } = await lookUp(
        { jql: 'project = TAP', includeGithubPrs: true, includeSlackThreads: true },
        withBoth(),
      );

      expect(body.items[0].pullRequests).toEqual([linkedPullRequest(11)]);
      expect(body.items[0].slackThreads).toEqual([]);
      expect(body.items[1].pullRequests).toEqual([]);
      expect(body.items[1].slackThreads).toHaveLength(1);
      expect(body).not.toHaveProperty('warnings');
    });
  });

  describe('an integration that is not active', () => {
    it('warns for GitHub and returns the issue and its Slack threads', async () => {
      slackFinds({ 'TAP-1': [searchMatch({ ts: tsAt(30) })] });

      const { body } = await lookUp(
        { key: 'TAP-1', includeGithubPrs: true, includeSlackThreads: true },
        { slack: mockSlack },
      );

      expect(body.items[0].key).toBe('TAP-1');
      expect(body.items[0]).not.toHaveProperty('pullRequests');
      expect(body.items[0].slackThreads).toHaveLength(1);
      expect(body.warnings).toEqual([{ source: 'github', message: GITHUB_INACTIVE }]);
    });

    it('warns for Slack and returns the issue and its pull requests', async () => {
      githubFinds({ 'TAP-1': [pullRequest(11)] });

      const { body } = await lookUp(
        { key: 'TAP-1', includeGithubPrs: true, includeSlackThreads: true },
        { github: mockGitHub },
      );

      expect(body.items[0].pullRequests).toEqual([linkedPullRequest(11)]);
      expect(body.items[0]).not.toHaveProperty('slackThreads');
      expect(body.warnings).toEqual([{ source: 'slack', message: SLACK_INACTIVE }]);
    });

    it('warns once per integration and returns the issues untouched when neither is active', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2'), isLast: true });

      const { body } = await lookUp({ jql: 'project = TAP', includeGithubPrs: true, includeSlackThreads: true });

      expect(body.items).toEqual(rawIssues('TAP-1', 'TAP-2'));
      expect(body.hasMore).toBe(false);
      expect(body.warnings).toEqual([
        { source: 'github', message: GITHUB_INACTIVE },
        { source: 'slack', message: SLACK_INACTIVE },
      ]);
    });

    it('reports a Slack client with no login as inactive and makes no search', async () => {
      mockSlack.teamUrl.mockRejectedValue(
        Object.assign(new Error('No Slack token is stored for this module.'), { code: 'not_connected' }),
      );

      const { body } = await lookUp({ key: 'TAP-1', includeSlackThreads: true }, withBoth());

      expect(body.items[0]).not.toHaveProperty('slackThreads');
      expect(body.warnings).toEqual([{ source: 'slack', message: SLACK_INACTIVE }]);
      expect(mockSlack.searchMessages).not.toHaveBeenCalled();
    });
  });

  describe('a lookup that fails', () => {
    const slackFailure = (code: string, message: string, extra: Record<string, unknown> = {}) =>
      Object.assign(new Error(message), { code, ...extra });

    it('warns about a GitHub API error without leaking the request and keeps the Slack threads', async () => {
      const apiError = new AxiosError('Request failed with status code 502', 'ERR_BAD_RESPONSE', undefined, undefined, {
        status: 502,
        data: { message: 'Bad Gateway' },
        statusText: 'Bad Gateway',
        headers: {},
        config: { headers: new AxiosHeaders({ Authorization: `Bearer ${TOKEN_SENTINEL}` }) },
      });
      mockGitHub.findPrsForIssueKeys.mockRejectedValue(apiError);
      slackFinds({ 'TAP-1': [searchMatch({ ts: tsAt(30) })] });

      const { text, body } = await lookUp(
        { key: 'TAP-1', includeGithubPrs: true, includeSlackThreads: true },
        withBoth(),
      );

      expect(body.items[0].key).toBe('TAP-1');
      expect(body.items[0]).not.toHaveProperty('pullRequests');
      expect(body.items[0].slackThreads).toHaveLength(1);
      expect(body.warnings).toEqual([
        { source: 'github', message: 'GitHub lookup failed: GitHub API error (502): Bad Gateway' },
      ]);
      expect(text).not.toContain(TOKEN_SENTINEL);
    });

    it('warns about a Slack search that failed for one issue and keeps the others and the pull requests', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2', 'TAP-3'), isLast: true });
      githubFinds({ 'TAP-1': [pullRequest(11)] });
      mockSlack.searchMessages.mockImplementation(async ({ query }: { query: string }) => {
        if (quotedKeyOf(query) === 'TAP-2') throw slackFailure('unreachable', 'Slack could not be reached.');
        return searchResponse([searchMatch({ ts: tsAt(30) })]);
      });

      const { body } = await lookUp(
        { jql: 'project = TAP', includeGithubPrs: true, includeSlackThreads: true },
        withBoth(),
      );

      expect(body.items.map((item) => item.key)).toEqual(['TAP-1', 'TAP-2', 'TAP-3']);
      expect(body.items[0].slackThreads).toHaveLength(1);
      expect(body.items[1]).not.toHaveProperty('slackThreads');
      expect(body.items[2].slackThreads).toHaveLength(1);
      expect(body.items[0].pullRequests).toEqual([linkedPullRequest(11)]);
      expect(body.warnings).toEqual([
        { source: 'slack', message: 'Slack lookup failed for TAP-2: Slack could not be reached.' },
      ]);
    });

    it('groups Slack failures that share a message into one warning without leaking the request', async () => {
      mockJira.search.mockResolvedValue({ issues: rawIssues('TAP-1', 'TAP-2'), isLast: true });
      mockSlack.searchMessages.mockRejectedValue(
        slackFailure('session_rejected', 'Slack no longer accepts the stored token (invalid_auth).', {
          config: { headers: { Authorization: `Bearer ${TOKEN_SENTINEL}` } },
        }),
      );

      const { text, body } = await lookUp({ jql: 'project = TAP', includeSlackThreads: true }, withBoth());

      expect(body.items).toEqual(rawIssues('TAP-1', 'TAP-2'));
      expect(body.warnings).toEqual([
        {
          source: 'slack',
          message: 'Slack lookup failed for TAP-1, TAP-2: Slack no longer accepts the stored token (invalid_auth).',
        },
      ]);
      expect(text).not.toContain(TOKEN_SENTINEL);
    });

    it('warns once when the workspace address cannot be read', async () => {
      mockSlack.teamUrl.mockRejectedValue(slackFailure('token_unreadable', 'The Slack token file is not valid JSON'));

      const { body } = await lookUp({ key: 'TAP-1', includeSlackThreads: true }, withBoth());

      expect(body.items[0].key).toBe('TAP-1');
      expect(body.warnings).toEqual([
        { source: 'slack', message: 'Slack lookup failed: The Slack token file is not valid JSON' },
      ]);
    });
  });
});

describe('jiraGetIssuesSchema includeGithubPrs and includeSlackThreads', () => {
  it.each(['includeGithubPrs', 'includeSlackThreads'] as const)(
    'accepts a boolean %s and leaves it undefined when omitted',
    (flag) => {
      const given = jiraGetIssuesSchema.safeParse({ key: 'TAP-1', [flag]: true });
      const omitted = jiraGetIssuesSchema.safeParse({ key: 'TAP-1' });

      expect(given.success && given.data[flag]).toBe(true);
      expect(omitted.success && omitted.data[flag]).toBeUndefined();
    },
  );

  it.each(['includeGithubPrs', 'includeSlackThreads'])('rejects a non-boolean %s', (flag) => {
    expect(jiraGetIssuesSchema.safeParse({ key: 'TAP-1', [flag]: 'yes' }).success).toBe(false);
  });

  it.each(['includeGithubPrs', 'includeSlackThreads'])('publishes %s as a described boolean', (flag) => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === 'jira_get_issues')!;
    const property = (inputJsonSchema(descriptor) as PublishedSchema).properties[flag];

    expect(property.type).toBe('boolean');
    expect(property.description).toMatch(/^[^.]+\.$/);
  });
});

describe('jiraCreateIssueHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('creates an issue with minimal fields', async () => {
    const created = { id: '100', key: 'TAP-42' };
    mockJira.createIssue.mockResolvedValue(created);

    const handler = jiraCreateIssueHandler({ jira: mockJira });
    const result = await handler({
      projectKey: 'TAP',
      issueType: 'Task',
      summary: 'My task',
    });

    expect(mockJira.createIssue).toHaveBeenCalledWith({
      projectKey: 'TAP',
      issueType: 'Task',
      summary: 'My task',
      description: undefined,
      fields: undefined,
    });
    expect(JSON.parse(contentText(result))).toEqual(created);
  });

  it('creates an issue with description', async () => {
    mockJira.createIssue.mockResolvedValue({ key: 'TAP-43' });

    const handler = jiraCreateIssueHandler({ jira: mockJira });
    await handler({
      projectKey: 'TAP',
      issueType: 'Bug',
      summary: 'A bug',
      description: 'Something broke',
    });

    expect(mockJira.createIssue).toHaveBeenCalledWith(expect.objectContaining({ description: 'Something broke' }));
  });

  it('creates an issue with extra fields', async () => {
    mockJira.createIssue.mockResolvedValue({ key: 'TAP-44' });

    const handler = jiraCreateIssueHandler({ jira: mockJira });
    await handler({
      projectKey: 'TAP',
      issueType: 'Story',
      summary: 'A story',
      fields: { customfield_123: 'value', priority: { name: 'High' } },
    });

    expect(mockJira.createIssue).toHaveBeenCalledWith(
      expect.objectContaining({
        fields: { customfield_123: 'value', priority: { name: 'High' } },
      }),
    );
  });

  describe('components', () => {
    const projectComponents = [
      { id: '10040', name: 'EZAT Automation' },
      { id: '10041', name: 'Billing' },
    ];
    const base = { projectKey: 'TAP', issueType: 'Task', summary: 'My task' };

    beforeEach(() => {
      mockJira.listProjectComponents.mockResolvedValue(projectComponents);
      mockJira.createIssue.mockResolvedValue({ key: 'TAP-45' });
    });

    it('resolves names case-insensitively against the project and sends ids', async () => {
      const handler = jiraCreateIssueHandler({ jira: mockJira });
      await handler({ ...base, components: ['ezat automation', 'BILLING'] });

      expect(mockJira.listProjectComponents).toHaveBeenCalledWith('TAP');
      expect(mockJira.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({ fields: { components: [{ id: '10040' }, { id: '10041' }] } }),
      );
    });

    it('keeps other fields and lets components win over fields.components', async () => {
      const handler = jiraCreateIssueHandler({ jira: mockJira });
      await handler({
        ...base,
        fields: { priority: { name: 'High' }, components: [{ name: 'Billing' }] },
        components: ['EZAT Automation'],
      });

      expect(mockJira.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({
          fields: { priority: { name: 'High' }, components: [{ id: '10040' }] },
        }),
      );
    });

    it('throws a ProtocolError listing the valid names when a name is unknown, without creating', async () => {
      const handler = jiraCreateIssueHandler({ jira: mockJira });
      const call = handler({ ...base, components: ['Billing', 'Nope'] });

      await expect(call).rejects.toThrow(ProtocolError);
      await expect(call).rejects.toThrow('"Nope"');
      await expect(call).rejects.toThrow('Available: EZAT Automation, Billing');
      expect(mockJira.createIssue).not.toHaveBeenCalled();
    });

    it('leaves fields untouched and skips the lookup when components is omitted', async () => {
      const handler = jiraCreateIssueHandler({ jira: mockJira });
      await handler({ ...base, fields: { components: [{ name: 'Billing' }] } });

      expect(mockJira.listProjectComponents).not.toHaveBeenCalled();
      expect(mockJira.createIssue).toHaveBeenCalledWith(
        expect.objectContaining({ fields: { components: [{ name: 'Billing' }] } }),
      );
    });

    it('does not add a components key to fields when components is omitted', async () => {
      const handler = jiraCreateIssueHandler({ jira: mockJira });
      await handler({ ...base, fields: { priority: { name: 'High' } } });

      expect(mockJira.createIssue.mock.calls[0][0].fields).toEqual({ priority: { name: 'High' } });
      expect(mockJira.createIssue.mock.calls[0][0].fields).not.toHaveProperty('components');
    });
  });
});

describe('jiraUpdateIssueHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('updates an issue and returns success', async () => {
    mockJira.updateIssue.mockResolvedValue(undefined);

    const handler = jiraUpdateIssueHandler({ jira: mockJira });
    const result = await handler({
      key: 'TAP-1',
      fields: { summary: 'Updated title' },
    });

    expect(mockJira.updateIssue).toHaveBeenCalledWith('TAP-1', {
      summary: 'Updated title',
    });
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
    });
  });

  describe('components', () => {
    const projectComponents = [
      { id: '10040', name: 'EZAT Automation' },
      { id: '10041', name: 'Billing' },
    ];

    beforeEach(() => {
      mockJira.listProjectComponents.mockResolvedValue(projectComponents);
      mockJira.updateIssue.mockResolvedValue(undefined);
    });

    it('resolves names case-insensitively against the key prefix project and sends ids', async () => {
      const handler = jiraUpdateIssueHandler({ jira: mockJira });
      const result = await handler({
        key: 'TAP-1',
        fields: { summary: 'Updated title' },
        components: ['billing'],
      });

      expect(mockJira.listProjectComponents).toHaveBeenCalledWith('TAP');
      expect(mockJira.updateIssue).toHaveBeenCalledWith('TAP-1', {
        summary: 'Updated title',
        components: [{ id: '10041' }],
      });
      expect(JSON.parse(contentText(result))).toEqual({ success: true, key: 'TAP-1' });
    });

    it('lets components win over fields.components', async () => {
      const handler = jiraUpdateIssueHandler({ jira: mockJira });
      await handler({
        key: 'TAP-1',
        fields: { components: [{ name: 'Billing' }] },
        components: ['EZAT Automation'],
      });

      expect(mockJira.updateIssue).toHaveBeenCalledWith('TAP-1', { components: [{ id: '10040' }] });
    });

    it('throws a ProtocolError listing the valid names when a name is unknown, without updating', async () => {
      const handler = jiraUpdateIssueHandler({ jira: mockJira });
      const call = handler({ key: 'TAP-1', fields: {}, components: ['Nope'] });

      await expect(call).rejects.toThrow(ProtocolError);
      await expect(call).rejects.toThrow('"Nope"');
      await expect(call).rejects.toThrow('Available: EZAT Automation, Billing');
      expect(mockJira.updateIssue).not.toHaveBeenCalled();
    });

    it('never sends a components key and skips the lookup when components is omitted', async () => {
      const handler = jiraUpdateIssueHandler({ jira: mockJira });
      await handler({ key: 'TAP-1', fields: { summary: 'Updated title' } });

      expect(mockJira.listProjectComponents).not.toHaveBeenCalled();
      expect(mockJira.updateIssue.mock.calls[0][1]).toEqual({ summary: 'Updated title' });
      expect(mockJira.updateIssue.mock.calls[0][1]).not.toHaveProperty('components');
    });

    it('sends only the resolved components when fields is omitted', async () => {
      const handler = jiraUpdateIssueHandler({ jira: mockJira });
      const result = await handler({ key: 'TAP-1', components: ['billing'] });

      expect(mockJira.updateIssue).toHaveBeenCalledWith('TAP-1', { components: [{ id: '10041' }] });
      expect(JSON.parse(contentText(result))).toEqual({ success: true, key: 'TAP-1' });
    });
  });
});

describe('jiraListComponentsHandler', () => {
  it('lists the project components in the paginated envelope', async () => {
    const mockJira = makeMockJira();
    const components = [
      { id: '10040', name: 'EZAT Automation' },
      { id: '10041', name: 'Billing' },
    ];
    mockJira.listProjectComponents.mockResolvedValue(components);

    const handler = jiraListComponentsHandler({ jira: mockJira });
    const result = await handler({ projectKey: 'TAP' });

    expect(mockJira.listProjectComponents).toHaveBeenCalledWith('TAP');
    expect(JSON.parse(contentText(result))).toEqual({ items: components, hasMore: false });
  });
});

describe('components schemas and descriptors', () => {
  const descriptor = (name: string) => jiraToolDescriptors.find((d) => d.name === name)!;
  const props = (name: string) => inputJsonSchema(descriptor(name)) as PublishedSchema;

  it.each([
    ['jiraCreateIssueSchema', jiraCreateIssueSchema, { projectKey: 'TAP', issueType: 'Task', summary: 's' }],
    ['jiraUpdateIssueSchema', jiraUpdateIssueSchema, { key: 'TAP-1', fields: {} }],
  ])('%s accepts an optional, non-empty list of component names', (_name, schema, base) => {
    expect(schema.safeParse(base).success).toBe(true);
    expect(schema.safeParse({ ...base, components: ['Billing'] }).success).toBe(true);
    expect(schema.safeParse({ ...base, components: [] }).success).toBe(false);
    expect(schema.safeParse({ ...base, components: [1] }).success).toBe(false);
    expect(schema.safeParse({ ...base, components: 'Billing' }).success).toBe(false);
  });

  it.each(['jira_create_issue', 'jira_update_issue'])(
    '%s advertises components as an optional array of strings of at most 255 characters',
    (name) => {
      const schema = props(name);
      expect(schema.properties.components.type).toBe('array');
      // The item bound is published in the schema, not hidden in a refine.
      expect(schema.properties.components.items).toEqual({ type: 'string', maxLength: 255 });
      expect(schema.required).not.toContain('components');
    },
  );

  // String bounds count code points (zod's max), so an astral character counts once.
  it.each([
    ['jiraCreateIssueSchema', jiraCreateIssueSchema, { projectKey: 'TAP', issueType: 'Task', summary: 's' }],
    ['jiraUpdateIssueSchema', jiraUpdateIssueSchema, { key: 'TAP-1', fields: {} }],
  ])('%s bounds a component name at 255 characters with one message, counting code points', (_name, schema, base) => {
    expect(schema.safeParse({ ...base, components: ['\u{1F600}'.repeat(255)] }).success).toBe(true);

    const tooLong = schema.safeParse({ ...base, components: ['x'.repeat(256)] });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error!.issues.map((issue) => issue.message)).toEqual([
      'Component name must be 255 characters or fewer.',
    ]);
  });

  it('documents that jira_update_issue components replace the existing ones', () => {
    expect(props('jira_update_issue').properties.components.description).toContain('REPLACES');
  });

  it.each(['jira_create_issue', 'jira_update_issue'])(
    '%s components description points at jira_list_components and the TAP requirement',
    (name) => {
      const description = props(name).properties.components.description as string;
      expect(description).toContain('jira_list_components');
      expect(description).toContain('required by the TAP project');
    },
  );

  it.each(['jira_create_issue', 'jira_update_issue'])(
    '%s fields description drops the old Product | Feature Group | Feature wording',
    (name) => {
      const description = props(name).properties.fields.description as string;
      expect(description).not.toMatch(/Product|Feature Group|No Value Set/);
      expect(description).toContain('`components`');
      expect(description).toContain('SECURITY');
    },
  );

  it('does not call the jira_create_issue fields description optional', () => {
    expect(props('jira_create_issue').properties.fields.description).not.toMatch(/optional/);
  });

  it('keeps the leave-untouched guidance on jira_update_issue fields', () => {
    expect(props('jira_update_issue').properties.fields.description).toContain('leave existing values untouched');
  });

  describe('jira_update_issue fields is optional when components is given', () => {
    it('advertises only key as required', () => {
      expect(props('jira_update_issue').required).toEqual(['key']);
      expect(props('jira_update_issue').properties.fields.type).toBe('object');
    });

    it('says fields is optional when components is given, with no "pass {}" workaround', () => {
      const description = props('jira_update_issue').properties.fields.description as string;
      expect(description).toContain('optional when `components` is given');
      expect(description).not.toContain('pass {}');
    });

    it('accepts components without fields, and fields without components', () => {
      expect(jiraUpdateIssueSchema.safeParse({ key: 'TAP-1', components: ['Billing'] }).success).toBe(true);
      expect(jiraUpdateIssueSchema.safeParse({ key: 'TAP-1', fields: { summary: 's' } }).success).toBe(true);
      expect(
        jiraUpdateIssueSchema.safeParse({ key: 'TAP-1', fields: { summary: 's' }, components: ['Billing'] }).success,
      ).toBe(true);
    });

    it('still accepts an explicit empty fields object', () => {
      expect(jiraUpdateIssueSchema.safeParse({ key: 'TAP-1', fields: {} }).success).toBe(true);
    });

    it('rejects neither fields nor components and says what to provide', () => {
      const result = jiraUpdateIssueSchema.safeParse({ key: 'TAP-1' });
      expect(result.success).toBe(false);
      expect(result.success ? '' : result.error.message).toContain('Provide fields and/or components');
    });
  });

  it('jiraListComponentsSchema requires a projectKey', () => {
    expect(jiraListComponentsSchema.safeParse({}).success).toBe(false);
    expect(jiraListComponentsSchema.safeParse({ projectKey: 'TAP' }).success).toBe(true);
  });

  it('publishes jira_list_components with a one-sentence description and a required projectKey', () => {
    expect(descriptor('jira_list_components').description).toBe(
      "List a Jira project's components (id, name) — use to find valid names for the Components field.",
    );
    expect(props('jira_list_components').required).toEqual(['projectKey']);
  });
});

describe('jiraTransitionIssueHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('transitions by transitionId', async () => {
    mockJira.transitionIssue.mockResolvedValue(undefined);

    const handler = jiraTransitionIssueHandler({ jira: mockJira });
    const result = await handler({
      key: 'TAP-1',
      transitionId: '41',
    });

    expect(mockJira.transitionIssue).toHaveBeenCalledWith('TAP-1', '41', {
      comment: undefined,
    });
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      transitionId: '41',
    });
  });

  it('looks up transition by name', async () => {
    mockJira.listTransitions.mockResolvedValue([
      { id: '41', name: 'In Progress', to: { id: '3' } },
      { id: '31', name: 'Done', to: { id: '4' } },
    ]);
    mockJira.transitionIssue.mockResolvedValue(undefined);

    const handler = jiraTransitionIssueHandler({ jira: mockJira });
    const result = await handler({
      key: 'TAP-1',
      transitionName: 'In Progress',
    });

    expect(mockJira.listTransitions).toHaveBeenCalledWith('TAP-1');
    expect(mockJira.transitionIssue).toHaveBeenCalledWith('TAP-1', '41', {
      comment: undefined,
    });
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      transitionId: '41',
    });
  });

  it('looks up transition case-insensitively by name', async () => {
    mockJira.listTransitions.mockResolvedValue([{ id: '31', name: 'In Progress', to: { id: '3' } }]);
    mockJira.transitionIssue.mockResolvedValue(undefined);

    const handler = jiraTransitionIssueHandler({ jira: mockJira });
    const result = await handler({
      key: 'TAP-1',
      transitionName: 'in progress',
    });

    expect(mockJira.transitionIssue).toHaveBeenCalledWith('TAP-1', '31', {
      comment: undefined,
    });
    expect(JSON.parse(contentText(result)).transitionId).toBe('31');
  });

  it('passes comment during transition', async () => {
    mockJira.transitionIssue.mockResolvedValue(undefined);

    const handler = jiraTransitionIssueHandler({ jira: mockJira });
    await handler({
      key: 'TAP-1',
      transitionId: '41',
      comment: 'Moving along',
    });

    expect(mockJira.transitionIssue).toHaveBeenCalledWith('TAP-1', '41', {
      comment: 'Moving along',
    });
  });

  it('throws when transition name not found', async () => {
    mockJira.listTransitions.mockResolvedValue([{ id: '41', name: 'In Progress', to: { id: '3' } }]);

    const handler = jiraTransitionIssueHandler({ jira: mockJira });

    await expect(handler({ key: 'TAP-1', transitionName: 'Unknown' })).rejects.toThrow(ProtocolError);
    await expect(handler({ key: 'TAP-1', transitionName: 'Unknown' })).rejects.toThrow(
      'Transition "Unknown" not found. Available: In Progress',
    );
  });

  it('throws when neither transitionId nor transitionName provided', async () => {
    const handler = jiraTransitionIssueHandler({ jira: mockJira });

    await expect(handler({ key: 'TAP-1' })).rejects.toThrow(ProtocolError);
    await expect(handler({ key: 'TAP-1' })).rejects.toThrow('Provide either transitionId or transitionName');
  });
});

describe('jiraAssignIssueHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('assigns to me', async () => {
    mockJira.assignToMe.mockResolvedValue({ displayName: 'Current User' });

    const handler = jiraAssignIssueHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', assignee: 'me' });

    expect(mockJira.assignToMe).toHaveBeenCalledWith('TAP-1');
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      assignee: 'Current User',
    });
  });

  it('uses "me" assignee when passed explicitly', async () => {
    mockJira.assignToMe.mockResolvedValue({ displayName: 'Default User' });

    // Note: handler receives raw args (Zod defaults not applied), so 'me' must be explicit
    const handler = jiraAssignIssueHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', assignee: 'me' });

    expect(mockJira.assignToMe).toHaveBeenCalledWith('TAP-1');
    expect(JSON.parse(contentText(result)).assignee).toBe('Default User');
  });

  it('unassigns (none)', async () => {
    mockJira.assignIssue.mockResolvedValue(undefined);

    const handler = jiraAssignIssueHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', assignee: 'none' });

    expect(mockJira.assignIssue).toHaveBeenCalledWith('TAP-1', null);
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      assignee: null,
    });
  });

  it('assigns to a specific user by display name', async () => {
    mockJira.searchUsers.mockResolvedValue([
      { accountId: 'abc-123', displayName: 'John Doe', emailAddress: 'john@example.com' },
    ]);
    mockJira.assignIssue.mockResolvedValue(undefined);

    const handler = jiraAssignIssueHandler({ jira: mockJira });
    const result = await handler({
      key: 'TAP-1',
      assignee: 'John Doe',
    });

    expect(mockJira.searchUsers).toHaveBeenCalledWith('John Doe');
    expect(mockJira.assignIssue).toHaveBeenCalledWith('TAP-1', 'abc-123');
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      assignee: 'John Doe',
    });
  });

  it('throws when user search returns no results', async () => {
    mockJira.searchUsers.mockResolvedValue([]);

    const handler = jiraAssignIssueHandler({ jira: mockJira });
    await expect(handler({ key: 'TAP-1', assignee: 'Unknown User' })).rejects.toThrow(
      'No user found matching "Unknown User"',
    );
  });

  it('throws when user search returns multiple results', async () => {
    mockJira.searchUsers.mockResolvedValue([
      { accountId: 'a1', displayName: 'John Doe' },
      { accountId: 'a2', displayName: 'John Doe' },
    ]);

    const handler = jiraAssignIssueHandler({ jira: mockJira });
    await expect(handler({ key: 'TAP-1', assignee: 'John Doe' })).rejects.toThrow('Multiple users match');
  });
});

describe('jiraAddCommentHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('adds a comment and returns it', async () => {
    const comment = {
      id: '12345',
      key: 'TAP-1',
      created: '2026-01-02T03:04:05.000+0000',
      updated: null,
      author: 'Dev One',
      url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=12345',
    };
    mockJira.addComment.mockResolvedValue(comment);

    const handler = jiraAddCommentHandler({ jira: mockJira });
    const result = await handler(jiraAddCommentSchema.parse({ key: 'TAP-1', body: 'Thanks!' }));

    expect(mockJira.addComment).toHaveBeenCalledWith('TAP-1', 'Thanks!', undefined, 'text');
    expect(JSON.parse(contentText(result))).toEqual(comment);
  });

  it('replies in a thread when parentId is given and returns the posted comment', async () => {
    const comment = {
      id: '48838',
      key: 'TAP-1',
      created: '2026-01-02T03:04:05.000+0000',
      updated: null,
      author: 'Dev One',
      url: 'https://test.atlassian.net/browse/TAP-1?focusedCommentId=48838',
    };
    mockJira.addComment.mockResolvedValue(comment);

    const handler = jiraAddCommentHandler({ jira: mockJira });
    const result = await handler(jiraAddCommentSchema.parse({ key: 'TAP-1', body: 'Thanks!', parentId: '48106' }));

    expect(mockJira.addComment).toHaveBeenCalledWith('TAP-1', 'Thanks!', '48106', 'text');
    expect(JSON.parse(contentText(result))).toEqual(comment);
  });
});

describe('jiraUpdateCommentHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('updates a comment and returns it', async () => {
    const comment = {
      id: '38560',
      key: 'TAP-799',
      created: '2026-01-02T03:04:05.000+0000',
      updated: null,
      author: 'Dev One',
      url: 'https://test.atlassian.net/browse/TAP-799?focusedCommentId=38560',
    };
    mockJira.updateComment.mockResolvedValue(comment);

    const handler = jiraUpdateCommentHandler({ jira: mockJira });
    const result = await handler(
      jiraUpdateCommentSchema.parse({ key: 'TAP-799', commentId: '38560', body: 'Revised.' }),
    );

    expect(mockJira.updateComment).toHaveBeenCalledWith('TAP-799', '38560', 'Revised.', 'text');
    expect(JSON.parse(contentText(result))).toEqual(comment);
  });
});

describe('jiraAddCommentSchema parentId', () => {
  const base = { key: 'TAP-1', body: 'Thanks!' };

  it('accepts a numeric parentId', () => {
    expect(jiraAddCommentSchema.safeParse({ ...base, parentId: '48106' }).success).toBe(true);
  });

  it('keeps parentId optional', () => {
    expect(jiraAddCommentSchema.safeParse(base).success).toBe(true);
  });

  it.each(['abc', '48106abc', '48 106', '-1', ''])('rejects a non-numeric parentId %j', (parentId) => {
    expect(jiraAddCommentSchema.safeParse({ ...base, parentId }).success).toBe(false);
  });

  it('is advertised as an optional property on the jira_add_comment descriptor', () => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === 'jira_add_comment')!;
    const schema = inputJsonSchema(descriptor) as { properties: Record<string, unknown>; required?: string[] };

    expect(schema.properties).toHaveProperty('parentId');
    expect(schema.required).not.toContain('parentId');
  });
});

describe('comment body schemas', () => {
  it.each([
    ['jiraAddCommentSchema', jiraAddCommentSchema],
    ['jiraUpdateCommentSchema', jiraUpdateCommentSchema],
  ])('%s documents the mention token syntax', (_name, schema) => {
    expect(schema.shape.body.description).toContain('[~accountid:<accountId>]');
  });
});

describe('comment format', () => {
  const commentSchemas = [
    ['jiraAddCommentSchema', jiraAddCommentSchema, { key: 'TAP-1', body: 'hi' }],
    ['jiraUpdateCommentSchema', jiraUpdateCommentSchema, { key: 'TAP-1', commentId: '38560', body: 'hi' }],
  ] as const;
  const commentTools = ['jira_add_comment', 'jira_update_comment'];
  const tableExample = '| A | B |\\n|---|---|\\n| 1 | 2 |';

  it.each(commentSchemas)('%s defaults format to text when omitted', (_name, schema, base) => {
    expect(schema.parse(base).format).toBe('text');
  });

  it.each(commentSchemas)('%s accepts text, markdown, adf and wiki', (_name, schema, base) => {
    for (const format of ['text', 'markdown', 'adf', 'wiki']) {
      expect(schema.parse({ ...base, format }).format).toBe(format);
    }
  });

  it.each(commentSchemas)('%s rejects an unknown format', (_name, schema, base) => {
    for (const format of ['html', 'Markdown', 'ADF', 'storage', '', 1, null]) {
      expect(schema.safeParse({ ...base, format }).success).toBe(false);
    }
  });

  it('shares one format schema between the add and update tools', () => {
    expect(jiraAddCommentSchema.shape.format).toBe(jiraUpdateCommentSchema.shape.format);
  });

  it.each(commentTools)('%s advertises format as an optional enum defaulting to text', (name) => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === name)!;
    const schema = inputJsonSchema(descriptor) as {
      properties: Record<string, { enum?: string[]; default?: string; description: string }>;
      required?: string[];
    };

    expect(schema.properties.format.enum).toEqual(['text', 'markdown', 'adf', 'wiki']);
    expect(schema.properties.format.default).toBe('text');
    expect(schema.required).not.toContain('format');
  });

  it.each(commentTools)(
    '%s description states the four formats, the plain text default and a table example',
    (name) => {
      const { description } = jiraToolDescriptors.find((d) => d.name === name)!;

      expect(description).toContain('"text" (default, plain text)');
      expect(description).toContain('"markdown"');
      expect(description).toContain('"adf"');
      expect(description).toContain('"wiki"');
      expect(description).toContain(tableExample);
    },
  );

  it.each(commentTools)('%s steers structured content to markdown and warns that text is one paragraph', (name) => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === name)!;
    const { description } = descriptor;
    const properties = (inputJsonSchema(descriptor) as { properties: Record<string, { description: string }> })
      .properties;

    expect(description).toContain('ONE paragraph');
    expect(description).toContain('one option per bullet');
    expect(properties.format.description).toContain('ONE paragraph');
    expect(properties.format.description).toContain('use "markdown"');
    expect(properties.body.description).toContain('format: "markdown"');
  });

  it('leaves the other Jira tools without a format parameter', () => {
    for (const descriptor of jiraToolDescriptors.filter((d) => !commentTools.includes(d.name))) {
      expect(inputJsonSchema(descriptor)).not.toHaveProperty('properties.format');
    }
  });

  it('keeps the transition and create descriptions unchanged', () => {
    const description = (name: string) => jiraToolDescriptors.find((d) => d.name === name)!.description;

    expect(description('jira_transition_issue')).toBe('Transition a Jira issue to a new status.');
    expect(description('jira_create_issue')).toBe('Create a new Jira issue in a project.');
  });

  it('jira_add_comment forwards the format to the client', async () => {
    const mockJira = makeMockJira();
    mockJira.addComment.mockResolvedValue({ id: '1' });

    await jiraAddCommentHandler({ jira: mockJira })({ key: 'TAP-1', body: '# Hi', format: 'markdown' });
    await jiraAddCommentHandler({ jira: mockJira })({
      key: 'TAP-1',
      body: '{"type":"doc","version":1,"content":[]}',
      format: 'adf',
      parentId: '48106',
    });

    expect(mockJira.addComment).toHaveBeenNthCalledWith(1, 'TAP-1', '# Hi', undefined, 'markdown');
    expect(mockJira.addComment).toHaveBeenNthCalledWith(
      2,
      'TAP-1',
      '{"type":"doc","version":1,"content":[]}',
      '48106',
      'adf',
    );
  });

  it('jira_update_comment forwards the format to the client', async () => {
    const mockJira = makeMockJira();
    mockJira.updateComment.mockResolvedValue({ id: '38560' });

    await jiraUpdateCommentHandler({ jira: mockJira })({
      key: 'TAP-1',
      commentId: '38560',
      body: '- a',
      format: 'markdown',
    });

    expect(mockJira.updateComment).toHaveBeenCalledWith('TAP-1', '38560', '- a', 'markdown');
  });

  it('jira_add_comment forwards a wiki body and any parentId to the client unchanged', async () => {
    const mockJira = makeMockJira();
    mockJira.addComment.mockResolvedValue({ id: '1' });

    await jiraAddCommentHandler({ jira: mockJira })({
      key: 'TAP-1',
      body: '!shot.png|thumbnail!',
      format: 'wiki',
    });
    await jiraAddCommentHandler({ jira: mockJira })({
      key: 'TAP-1',
      body: '!shot.png|thumbnail!',
      format: 'wiki',
      parentId: '48106',
    });

    expect(mockJira.addComment).toHaveBeenNthCalledWith(1, 'TAP-1', '!shot.png|thumbnail!', undefined, 'wiki');
    expect(mockJira.addComment).toHaveBeenNthCalledWith(2, 'TAP-1', '!shot.png|thumbnail!', '48106', 'wiki');
  });

  it('jira_update_comment forwards a wiki body to the client unchanged', async () => {
    const mockJira = makeMockJira();
    mockJira.updateComment.mockResolvedValue({ id: '38560' });

    await jiraUpdateCommentHandler({ jira: mockJira })({
      key: 'TAP-1',
      commentId: '38560',
      body: 'h2. Result',
      format: 'wiki',
    });

    expect(mockJira.updateComment).toHaveBeenCalledWith('TAP-1', '38560', 'h2. Result', 'wiki');
  });
});

describe('jiraLinkIssuesHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('links two issues with a valid type', async () => {
    mockJira.listIssueLinkTypes.mockResolvedValue([
      { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
      { name: 'Relates', inward: 'relates to', outward: 'relates to' },
    ]);
    mockJira.linkIssues.mockResolvedValue(undefined);

    const handler = jiraLinkIssuesHandler({ jira: mockJira });
    const result = await handler({
      inwardKey: 'TAP-1',
      outwardKey: 'TAP-2',
      type: 'Blocks',
    });

    expect(mockJira.listIssueLinkTypes).toHaveBeenCalled();
    expect(mockJira.linkIssues).toHaveBeenCalledWith({
      type: 'Blocks',
      inwardKey: 'TAP-1',
      outwardKey: 'TAP-2',
      comment: undefined,
    });
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      type: 'Blocks',
      inwardKey: 'TAP-1',
      outwardKey: 'TAP-2',
    });
  });

  it('matches link type case-insensitively', async () => {
    mockJira.listIssueLinkTypes.mockResolvedValue([{ name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }]);
    mockJira.linkIssues.mockResolvedValue(undefined);

    const handler = jiraLinkIssuesHandler({ jira: mockJira });
    const result = await handler({
      inwardKey: 'TAP-1',
      outwardKey: 'TAP-2',
      type: 'blocks',
    });

    expect(mockJira.linkIssues).toHaveBeenCalledWith(expect.objectContaining({ type: 'Blocks' }));
    expect(JSON.parse(contentText(result)).type).toBe('Blocks');
  });

  it('passes optional comment when linking', async () => {
    mockJira.listIssueLinkTypes.mockResolvedValue([{ name: 'Relates', inward: 'relates to', outward: 'relates to' }]);
    mockJira.linkIssues.mockResolvedValue(undefined);

    const handler = jiraLinkIssuesHandler({ jira: mockJira });
    await handler({
      inwardKey: 'TAP-1',
      outwardKey: 'TAP-2',
      type: 'Relates',
      comment: 'Related feature work',
    });

    expect(mockJira.linkIssues).toHaveBeenCalledWith(expect.objectContaining({ comment: 'Related feature work' }));
  });

  it('throws when link type not found', async () => {
    mockJira.listIssueLinkTypes.mockResolvedValue([{ name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }]);

    const handler = jiraLinkIssuesHandler({ jira: mockJira });

    await expect(
      handler({
        inwardKey: 'TAP-1',
        outwardKey: 'TAP-2',
        type: 'InvalidType',
      }),
    ).rejects.toThrow(ProtocolError);
    await expect(
      handler({
        inwardKey: 'TAP-1',
        outwardKey: 'TAP-2',
        type: 'InvalidType',
      }),
    ).rejects.toThrow('Link type "InvalidType" not found. Available: Blocks');
  });
});

describe('jiraGetCommentsHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('returns paginated comments with default limit', async () => {
    const comments = Array.from({ length: 10 }, (_, i) => ({
      id: String(i + 1),
      author: { displayName: `User ${i + 1}` },
      body: { type: 'doc', content: [] },
      created: '2025-01-01T00:00:00Z',
      updated: '2025-01-01T00:00:00Z',
    }));
    mockJira.getComments.mockResolvedValue(comments);

    const handler = jiraGetCommentsHandler({ jira: mockJira });
    const result = await handler(jiraGetCommentsSchema.parse({ key: 'TAP-1' }));

    expect(mockJira.getComments).toHaveBeenCalledWith('TAP-1');
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(10);
    expect(parsed.hasMore).toBe(false);
  });

  describe('slim shape', () => {
    const rawUser = (name: string) => ({
      self: 'https://test.atlassian.net/rest/api/3/user?accountId=acc-1',
      accountId: 'acc-1',
      emailAddress: 'someone@example.com',
      avatarUrls: { '48x48': 'https://avatar.example.com/48' },
      displayName: name,
      active: true,
      timeZone: 'UTC',
    });
    const rawComment = {
      self: 'https://test.atlassian.net/rest/api/3/issue/1/comment/10',
      id: '10',
      author: rawUser('Alice Example'),
      updateAuthor: rawUser('Bob Example'),
      body: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Hello ' },
              { type: 'mention', attrs: { id: 'acc-9', text: '@Carol Example' } },
            ],
          },
          { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph' }] },
        ],
      },
      created: '2025-01-01T00:00:00.000+0000',
      updated: '2025-01-02T00:00:00.000+0000',
      jsdPublic: true,
    };

    it('returns id, author name, created, updated and plain-text body only', async () => {
      mockJira.getComments.mockResolvedValue([rawComment]);

      const result = await jiraGetCommentsHandler({ jira: mockJira })(jiraGetCommentsSchema.parse({ key: 'TAP-1' }));

      const parsed = JSON.parse(contentText(result));
      expect(parsed.items).toEqual([
        {
          id: '10',
          author: 'Alice Example',
          created: '2025-01-01T00:00:00.000+0000',
          updated: '2025-01-02T00:00:00.000+0000',
          body: 'Hello\nSecond paragraph',
        },
      ]);
      expect(parsed.hasMore).toBe(false);
      const text = contentText(result);
      expect(text).not.toMatch(/example\.com|avatar|"self"|accountId|updateAuthor|jsdPublic/);
    });

    it('keeps parentId on thread replies', async () => {
      mockJira.getComments.mockResolvedValue([{ ...rawComment, id: '11', parentId: '10' }]);

      const result = await jiraGetCommentsHandler({ jira: mockJira })(jiraGetCommentsSchema.parse({ key: 'TAP-1' }));

      expect(JSON.parse(contentText(result)).items[0]).toMatchObject({ id: '11', parentId: '10' });
    });

    it('adds the raw ADF as bodyAdf only when adf is true', async () => {
      mockJira.getComments.mockResolvedValue([rawComment]);
      const handler = jiraGetCommentsHandler({ jira: mockJira });

      const off = JSON.parse(contentText(await handler(jiraGetCommentsSchema.parse({ key: 'TAP-1' }))));
      const on = JSON.parse(contentText(await handler(jiraGetCommentsSchema.parse({ key: 'TAP-1', adf: true }))));

      expect(off.items[0]).not.toHaveProperty('bodyAdf');
      expect(on.items[0].bodyAdf).toEqual(rawComment.body);
      expect(on.items[0].body).toBe('Hello\nSecond paragraph');
      expect(JSON.stringify(on)).not.toMatch(/example\.com|avatar|"self"/);
    });
  });

  it('respects limit parameter', async () => {
    const comments = Array.from({ length: 100 }, (_, i) => ({
      id: String(i + 1),
    }));
    mockJira.getComments.mockResolvedValue(comments);

    const handler = jiraGetCommentsHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', limit: 10 });

    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(10);
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextPageToken).toBe('10');
  });

  it('uses cursor for offset-based pagination', async () => {
    const comments = Array.from({ length: 100 }, (_, i) => ({
      id: String(i + 1),
    }));
    mockJira.getComments.mockResolvedValue(comments);

    const handler = jiraGetCommentsHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', limit: 10, cursor: '20' });

    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(10);
    expect(parsed.items[0].id).toBe('21');
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextPageToken).toBe('30');
  });

  it('hasMore is false for last page', async () => {
    const comments = Array.from({ length: 5 }, (_, i) => ({ id: String(i + 1) }));
    mockJira.getComments.mockResolvedValue(comments);

    const handler = jiraGetCommentsHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', limit: 10 });

    const parsed = JSON.parse(contentText(result));
    expect(parsed.items).toHaveLength(5);
    expect(parsed.hasMore).toBe(false);
    expect(parsed.nextPageToken).toBeUndefined();
  });
});

describe('jiraListTransitionsHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('lists transitions for an issue', async () => {
    const transitions = [
      { id: '41', name: 'In Progress' },
      { id: '31', name: 'Done' },
    ];
    mockJira.listTransitions.mockResolvedValue(transitions);

    const handler = jiraListTransitionsHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1' });

    expect(mockJira.listTransitions).toHaveBeenCalledWith('TAP-1');
    const parsed = JSON.parse(contentText(result));
    expect(parsed).toEqual(transitions);
  });
});

describe('jiraListIssueLinkTypesHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('lists issue link types', async () => {
    const linkTypes = [
      { id: '1', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
      { id: '2', name: 'Relates', inward: 'relates to', outward: 'relates to' },
    ];
    mockJira.listIssueLinkTypes.mockResolvedValue(linkTypes);

    const handler = jiraListIssueLinkTypesHandler({ jira: mockJira });
    const result = await handler({});

    expect(mockJira.listIssueLinkTypes).toHaveBeenCalled();
    const parsed = JSON.parse(contentText(result));
    expect(parsed).toEqual(linkTypes);
  });
});

describe('jiraSearchUsersHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('searches users by query', async () => {
    const users = [{ accountId: 'abc', displayName: 'John Doe', emailAddress: 'john@example.com' }];
    mockJira.searchUsers.mockResolvedValue(users);

    const handler = jiraSearchUsersHandler({ jira: mockJira });
    const result = await handler({ query: 'John' });

    expect(mockJira.searchUsers).toHaveBeenCalledWith('John');
    const parsed = JSON.parse(contentText(result));
    expect(parsed).toEqual(users);
  });
});

describe('jiraListFieldsHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('returns all fields when no search filter given', async () => {
    const fields = [
      { id: 'summary', name: 'Summary', custom: false },
      { id: 'customfield_10058', name: 'Story Points', custom: true },
    ];
    mockJira.getFields.mockResolvedValue(fields);

    const handler = jiraListFieldsHandler({ jira: mockJira });
    const result = await handler({});

    expect(mockJira.getFields).toHaveBeenCalledTimes(1);
    expect(JSON.parse(contentText(result))).toEqual(fields);
  });

  it('filters fields by case-insensitive name substring', async () => {
    const fields = [
      { id: 'summary', name: 'Summary', custom: false },
      { id: 'customfield_10058', name: 'Story Points', custom: true },
      { id: 'customfield_10016', name: 'Story point estimate', custom: true },
      { id: 'customfield_10020', name: 'Sprint', custom: true },
    ];
    mockJira.getFields.mockResolvedValue(fields);

    const handler = jiraListFieldsHandler({ jira: mockJira });
    const result = await handler({ search: 'STORY' });

    const items: Array<{ id: string }> = JSON.parse(contentText(result));
    expect(items).toHaveLength(2);
    expect(items.map((f) => f.id).sort()).toEqual(['customfield_10016', 'customfield_10058']);
  });
});

describe('jiraDeleteCommentHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('deletes a comment and returns success', async () => {
    mockJira.deleteComment.mockResolvedValue(undefined);

    const handler = jiraDeleteCommentHandler({ jira: mockJira });
    const result = await handler({ key: 'TAP-1', commentId: '12345' });

    expect(mockJira.deleteComment).toHaveBeenCalledWith('TAP-1', '12345');
    expect(JSON.parse(contentText(result))).toEqual({
      success: true,
      key: 'TAP-1',
      commentId: '12345',
    });
  });
});

describe('jiraGetAttachmentHandler', () => {
  let mockJira: MockJira;

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('returns native image content for image mime types', async () => {
    mockJira.getAttachmentContent.mockResolvedValue({
      id: '39824',
      filename: 'screenshot.png',
      mimeType: 'image/png',
      size: 107133,
      contentBase64: 'iVBORw0KGgo=',
    });

    const handler = jiraGetAttachmentHandler({ jira: mockJira });
    const result = await handler({ attachmentId: '39824', issueKey: 'TAP-1260' });

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });
    // metadata text follows
    const meta = JSON.parse((result.content[1] as { type: 'text'; text: string }).text);
    expect(meta).toMatchObject({
      id: '39824',
      filename: 'screenshot.png',
      mimeType: 'image/png',
      size: 107133,
      issueKey: 'TAP-1260',
    });
  });

  it('returns text content with base64 for non-image mime types', async () => {
    mockJira.getAttachmentContent.mockResolvedValue({
      id: '50001',
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 524288,
      contentBase64: 'JVBERi0xLjQK',
    });

    const handler = jiraGetAttachmentHandler({ jira: mockJira });
    const result = await handler({ attachmentId: '50001' });

    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const body = JSON.parse((result.content[0] as { type: 'text'; text: string }).text);
    expect(body).toMatchObject({
      id: '50001',
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      size: 524288,
      issueKey: null,
      contentBase64: 'JVBERi0xLjQK',
    });
  });

  it.each(['image/png', 'video/mp4'])(
    'returns metadata and a message, no bytes, when the client skipped a %s over the cap',
    async (mimeType) => {
      mockJira.getAttachmentContent.mockResolvedValue({
        id: '50002',
        filename: 'big.file',
        mimeType,
        size: MAX_INLINE_ATTACHMENT_BYTES + 1,
      });

      const handler = jiraGetAttachmentHandler({ jira: mockJira });
      const result = await handler({ attachmentId: '50002', issueKey: 'TAP-1' });

      expect(result.content).toHaveLength(1);
      expect(result.content[0].type).toBe('text');
      const body = JSON.parse((result.content[0] as { type: 'text'; text: string }).text);
      expect(body).toEqual({
        id: '50002',
        filename: 'big.file',
        mimeType,
        size: MAX_INLINE_ATTACHMENT_BYTES + 1,
        issueKey: 'TAP-1',
        message: expect.stringContaining(String(MAX_INLINE_ATTACHMENT_BYTES)),
      });
    },
  );
});

describe('jiraAddAttachmentHandler', () => {
  let mockJira: MockJira;
  let workDir: string;

  const writeFixture = (name: string, contents: Buffer | string): string => {
    const target = path.join(workDir, name);
    fs.writeFileSync(target, contents);
    return target;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
    workDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'jira-add-attachment-'));
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("uploads one image and returns the client's attachments unchanged", async () => {
    const file = writeFixture('shot.png', PNG_BYTES);
    // The client's documented shape: addAttachments already keeps only these four fields.
    const added = [{ id: '10001', filename: 'shot.png', size: PNG_BYTES.length, mimeType: 'image/png' }];
    mockJira.addAttachments.mockResolvedValue(added);

    const result = await jiraAddAttachmentHandler({ jira: mockJira })({ key: 'PROJ-123', paths: [file] });

    expect(mockJira.addAttachments).toHaveBeenCalledTimes(1);
    const [key, files] = mockJira.addAttachments.mock.calls[0];
    expect(key).toBe('PROJ-123');
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe('shot.png');
    expect(files[0].mimeType).toBe('image/png');
    expect(Buffer.from(files[0].content).equals(PNG_BYTES)).toBe(true);

    expect(result.content).toHaveLength(1);
    const text = contentText(result);
    expect(text).not.toContain('\n');
    expect(JSON.parse(text)).toStrictEqual({ key: 'PROJ-123', attachments: added });
  });

  it('refuses the whole call with not_an_image naming the text file, and uploads nothing, when one of three files is not an image', async () => {
    const first = writeFixture('one.png', PNG_BYTES);
    const notes = writeFixture('notes.txt', 'plain text\n');
    const last = writeFixture('two.png', PNG_BYTES);

    await expect(
      jiraAddAttachmentHandler({ jira: mockJira })({ key: 'PROJ-123', paths: [first, notes, last] }),
    ).rejects.toMatchObject({ code: 'not_an_image', message: expect.stringContaining(notes) });

    expect(mockJira.addAttachments).not.toHaveBeenCalled();
  });

  it('lets a Jira error response from the client propagate unchanged', async () => {
    const file = writeFixture('shot.png', PNG_BYTES);
    const notFound = axiosError(404, { errorMessages: ['Issue does not exist'] });
    mockJira.addAttachments.mockRejectedValue(notFound);

    await expect(jiraAddAttachmentHandler({ jira: mockJira })({ key: 'PROJ-404', paths: [file] })).rejects.toBe(
      notFound,
    );
  });
});

describe('jiraAddAttachmentSchema', () => {
  const paths = (n: number) => Array.from({ length: n }, (_, i) => `/tmp/example-${i}.png`);

  it.each([
    ['no paths', { key: 'PROJ-123' }],
    ['an empty paths array', { key: 'PROJ-123', paths: [] }],
    ['11 paths', { key: 'PROJ-123', paths: paths(11) }],
    ['an empty-string path', { key: 'PROJ-123', paths: [''] }],
    ['no key', { paths: paths(1) }],
  ])('rejects %s', (_label, input) => {
    expect(jiraAddAttachmentSchema.safeParse(input).success).toBe(false);
  });

  it.each([1, 10])('accepts a key with %i paths', (n) => {
    expect(jiraAddAttachmentSchema.safeParse({ key: 'PROJ-123', paths: paths(n) }).success).toBe(true);
  });

  it('is published as jira_add_attachment with key first and paths bounded to 1..10 items', () => {
    const descriptor = jiraToolDescriptors.find((d) => d.name === 'jira_add_attachment');
    expect(descriptor).toBeDefined();
    expect(descriptor!.title).toBe('Add Jira attachment');

    const schema = inputJsonSchema(descriptor!) as PublishedSchema;
    expect(Object.keys(schema.properties)).toEqual(['key', 'paths']);
    expect(schema.required).toEqual(['key', 'paths']);
    expect(schema.properties.paths).toMatchObject({ type: 'array', minItems: 1, maxItems: 10 });
  });
});

describe('jiraGetChangelogsHandler', () => {
  let mockJira: MockJira;

  const rawChangelog = (id: string, created: string, displayName: string, items: Array<Record<string, unknown>>) => ({
    id,
    created,
    author: {
      accountId: `acc-${id}`,
      displayName,
      emailAddress: `${displayName.toLowerCase()}@example.com`,
      avatarUrls: { '48x48': 'https://avatar.example.com/48' },
      self: `https://test.atlassian.net/rest/api/3/user?accountId=acc-${id}`,
      active: true,
    },
    items,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockJira = makeMockJira();
  });

  it('returns newest-first slimmed changelogs for a single key without nextPageToken or warnings', async () => {
    mockJira.getChangelogs.mockResolvedValue({
      entries: [
        rawChangelog('3', '2026-11-03T10:00:00.000+0000', 'Alice', [
          { field: 'status', fieldId: 'status', fromString: 'In Progress', toString: 'Done' },
        ]),
        rawChangelog('2', '2026-11-02T10:00:00.000+0000', 'Bob', [
          { field: 'assignee', fieldId: 'assignee', fromString: null, toString: 'Alice' },
        ]),
        rawChangelog('1', '2026-11-01T10:00:00.000+0000', 'Alice', [
          { field: 'status', fieldId: 'status', fromString: 'To Do', toString: 'In Progress' },
        ]),
      ],
      total: 3,
      hasMore: false,
    });

    const handler = jiraGetChangelogsHandler({ jira: mockJira });
    const result = await handler({ keys: ['TAP-1'], limit: 20, maxValueChars: 200 });

    expect(mockJira.getChangelogs).toHaveBeenCalledTimes(1);
    expect(mockJira.getChangelogs).toHaveBeenCalledWith(
      'TAP-1',
      expect.objectContaining({ limit: 20, startOffset: 0 }),
    );
    const text = contentText(result);
    expect(text).not.toContain('\n');
    const parsed = JSON.parse(text);
    expect(parsed).toEqual({
      items: [
        {
          key: 'TAP-1',
          total: 3,
          changelogs: [
            {
              id: '3',
              author: 'Alice',
              created: '2026-11-03T10:00:00.000+0000',
              items: [{ field: 'status', from: 'In Progress', to: 'Done' }],
            },
            {
              id: '2',
              author: 'Bob',
              created: '2026-11-02T10:00:00.000+0000',
              items: [{ field: 'assignee', from: null, to: 'Alice' }],
            },
            {
              id: '1',
              author: 'Alice',
              created: '2026-11-01T10:00:00.000+0000',
              items: [{ field: 'status', from: 'To Do', to: 'In Progress' }],
            },
          ],
          hasMore: false,
        },
      ],
    });
    expect(parsed.items[0]).not.toHaveProperty('nextPageToken');
    expect(parsed).not.toHaveProperty('warnings');
  });

  it('handles multi-key batching, deduplicates keys in order, and isolates partial failures into warnings', async () => {
    const notFound = new AxiosError('Request failed with status code 404', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 404,
      data: { errorMessages: ['Issue does not exist'] },
      statusText: 'Not Found',
      headers: {},
      config: { headers: new AxiosHeaders() },
    });

    mockJira.getChangelogs.mockImplementation(async (key: string) => {
      if (key === 'TAP-1') {
        return {
          entries: [
            rawChangelog('10', '2026-11-03T10:00:00.000+0000', 'Alice', [
              { field: 'status', fieldId: 'status', fromString: 'To Do', toString: 'Done' },
            ]),
          ],
          total: 1,
          hasMore: false,
        };
      }
      if (key === 'TAP-2') {
        return {
          entries: [
            rawChangelog('20', '2026-11-02T10:00:00.000+0000', 'Bob', [
              { field: 'priority', fieldId: 'priority', fromString: 'Low', toString: 'High' },
            ]),
          ],
          total: 2,
          hasMore: true,
          nextOffset: 1,
        };
      }
      throw notFound;
    });

    const handler = jiraGetChangelogsHandler({ jira: mockJira });
    const result = await handler({
      keys: ['TAP-1', 'TAP-2', 'TAP-1', 'TAP-404'],
      limit: 20,
      maxValueChars: 200,
    });

    expect(mockJira.getChangelogs).toHaveBeenCalledTimes(3);
    expect(mockJira.getChangelogs.mock.calls.map((call) => call[0])).toEqual(['TAP-1', 'TAP-2', 'TAP-404']);
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items.map((item: { key: string }) => item.key)).toEqual(['TAP-1', 'TAP-2']);
    expect(parsed.items[0].hasMore).toBe(false);
    expect(parsed.items[1].hasMore).toBe(true);
    expect(parsed.items[1].nextPageToken).toBe('1');
    expect(parsed.warnings).toEqual([
      {
        key: 'TAP-404',
        message: 'Jira API error (404): Issue does not exist',
      },
    ]);
  });

  it('emits a scan cap warning with hasMore and nextPageToken when getChangelogs reports scanCapped', async () => {
    mockJira.getChangelogs.mockResolvedValue({
      entries: [
        rawChangelog('50', '2026-11-03T10:00:00.000+0000', 'Alice', [
          { field: 'status', fieldId: 'status', fromString: 'Open', toString: 'Closed' },
        ]),
      ],
      total: 1500,
      hasMore: true,
      nextOffset: 1000,
      scanCapped: true,
    });

    const handler = jiraGetChangelogsHandler({ jira: mockJira });
    const result = await handler({
      keys: ['TAP-1'],
      limit: 20,
      fields: ['status'],
      maxValueChars: 200,
    });

    expect(mockJira.getChangelogs).toHaveBeenCalledWith(
      'TAP-1',
      expect.objectContaining({ limit: 20, startOffset: 0, fields: ['status'] }),
    );
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items[0].hasMore).toBe(true);
    expect(parsed.items[0].nextPageToken).toBe('1000');
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatchObject({
      key: 'TAP-1',
      message: expect.stringMatching(/scan|cap|page/i),
    });
  });

  it('parses a valid single-key cursor and forwards it as startOffset to getChangelogs', async () => {
    mockJira.getChangelogs.mockResolvedValue({
      entries: [],
      total: 40,
      hasMore: false,
    });

    const handler = jiraGetChangelogsHandler({ jira: mockJira });
    await handler({
      keys: ['TAP-1'],
      cursor: '20',
      limit: 20,
      maxValueChars: 200,
    });

    expect(mockJira.getChangelogs).toHaveBeenCalledWith(
      'TAP-1',
      expect.objectContaining({ limit: 20, startOffset: 20 }),
    );
  });

  it.each([
    ['multi-key cursor', { keys: ['TAP-1', 'TAP-2'], cursor: '20', limit: 20, maxValueChars: 200 }],
    ['non-numeric cursor', { keys: ['TAP-1'], cursor: 'abc', limit: 20, maxValueChars: 200 }],
    ['negative cursor', { keys: ['TAP-1'], cursor: '-1', limit: 20, maxValueChars: 200 }],
  ])(
    'rejects invalid cursor (%s) with ProtocolError(InvalidParams) without calling getChangelogs',
    async (_label, args) => {
      const handler = jiraGetChangelogsHandler({ jira: mockJira });

      await expect(handler(args)).rejects.toThrow(ProtocolError);
      await expect(handler(args)).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
      expect(mockJira.getChangelogs).not.toHaveBeenCalled();
    },
  );

  it('enforces bounded concurrency of at most 5 in-flight getChangelogs calls', async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `TAP-${i + 1}`);
    let inFlight = 0;
    let maxInFlight = 0;

    mockJira.getChangelogs.mockImplementation(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight -= 1;
      return { entries: [], total: 0, hasMore: false };
    });

    const handler = jiraGetChangelogsHandler({ jira: mockJira });
    const result = await handler({ keys, limit: 20, maxValueChars: 200 });

    expect(mockJira.getChangelogs).toHaveBeenCalledTimes(12);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    const parsed = JSON.parse(contentText(result));
    expect(parsed.items.map((item: { key: string }) => item.key)).toEqual(keys);
  });
});

describe('jiraGetChangelogsSchema', () => {
  it('rejects empty keys, more than 20 keys, and limit outside 1..100', () => {
    expect(jiraGetChangelogsSchema.safeParse({ keys: [] }).success).toBe(false);
    expect(
      jiraGetChangelogsSchema.safeParse({
        keys: Array.from({ length: 21 }, (_, i) => `TAP-${i + 1}`),
      }).success,
    ).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'], limit: 101 }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'], limit: 0 }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'], maxValueChars: -1 }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'], maxValueChars: 10001 }).success).toBe(false);
  });

  it('applies defaults for limit and maxValueChars and accepts maxValueChars: 0', () => {
    const defaults = jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'] });
    expect(defaults.success).toBe(true);
    if (defaults.success) {
      expect(defaults.data.limit).toBe(20);
      expect(defaults.data.maxValueChars).toBe(200);
    }

    const unlimited = jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1'], maxValueChars: 0 });
    expect(unlimited.success).toBe(true);
    if (unlimited.success) {
      expect(unlimited.data.maxValueChars).toBe(0);
    }
  });

  it('rejects dot-segment keys while accepting issue keys and numeric IDs, and publishes the 1 to 20 character item bound', () => {
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['.'] }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['..'] }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1', '..'] }).success).toBe(false);
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['TAP-1', '10001'] }).success).toBe(true);

    const jsonSchema = inputJsonSchema(jiraToolDescriptors.find((d) => d.name === 'jira_get_changelogs')!) as {
      properties: { keys: { type: string; items: Record<string, unknown> } };
    };
    expect(jsonSchema.properties.keys.type).toBe('array');
    // The item bound is published in the schema, not hidden in a refine.
    expect(jsonSchema.properties.keys.items).toEqual({ type: 'string', minLength: 1, maxLength: 20 });
  });

  it('bounds an issue key at 20 characters with one message, counting code points', () => {
    expect(jiraGetChangelogsSchema.safeParse({ keys: ['\u{1F600}'.repeat(20)] }).success).toBe(true);

    const tooLong = jiraGetChangelogsSchema.safeParse({ keys: ['K'.repeat(21)] });
    expect(tooLong.success).toBe(false);
    expect(tooLong.error!.issues.map((issue) => issue.message)).toEqual(['Issue key must be 1 to 20 characters']);
  });
});

describe('limit bounds', () => {
  it.each([
    ['jira_get_issues', jiraGetIssuesSchema, { jql: 'project = TAP' }, 20],
    ['jira_get_comments', jiraGetCommentsSchema, { key: 'TAP-1' }, 50],
  ] as const)('%s accepts limit 1..100, rejects 101, and publishes maximum 100', (name, schema, base, defaultLimit) => {
    expect(schema.safeParse({ ...base, limit: 100 }).success).toBe(true);
    expect(schema.safeParse({ ...base, limit: 101 }).success).toBe(false);
    expect(schema.parse(base).limit).toBe(defaultLimit);

    const descriptor = jiraToolDescriptors.find((d) => d.name === name)!;
    const limit = (inputJsonSchema(descriptor) as PublishedSchema).properties.limit;
    expect(limit.maximum).toBe(100);
    expect(limit.default).toBe(defaultLimit);
    expect((inputJsonSchema(descriptor) as { required?: string[] }).required ?? []).not.toContain('limit');
  });

  it.each([
    ['jira_get_issues', jiraGetIssuesSchema, { jql: 'project = TAP' }],
    ['jira_get_comments', jiraGetCommentsSchema, { key: 'TAP-1' }],
  ] as const)(
    '%s takes only a whole-number limit of at least 1, and publishes it as an integer with minimum 1',
    (name, schema, base) => {
      expect(schema.safeParse({ ...base, limit: 1 }).success).toBe(true);
      for (const limit of [0, -1, 1.5])
        expect(schema.safeParse({ ...base, limit }).success, `limit ${limit}`).toBe(false);

      const descriptor = jiraToolDescriptors.find((d) => d.name === name)!;
      expect(inputJsonSchema(descriptor)).toHaveProperty(
        'properties.limit',
        expect.objectContaining({ type: 'integer', minimum: 1, maximum: 100 }),
      );
    },
  );
});

describe('jiraToolDescriptors titles and annotations', () => {
  // Hint values are owned by the 82-tool table in src/integrations/index.test.ts.
  it.each(jiraToolDescriptors.map((d) => [d.name, d] as const))('%s has a title and four boolean hints', (_name, d) => {
    expect(typeof d.title).toBe('string');
    expect(d.title.trim()).not.toBe('');
    expect(d.title).not.toBe(d.description);
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      expect(typeof d.annotations?.[hint]).toBe('boolean');
    }
  });
});
