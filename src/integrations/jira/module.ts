import { z } from 'zod';
import { JiraClient, describeError, toSlimIssue, toSlimChangelog, DEV_FIELDS } from '../../services/index.js';
import type { SlimIssue, SlimChangelogEntry, SearchResult, JiraIssue, GitHubClient, SlackClient } from '../../services/index.js';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { toListedComment } from '../../services/slim.js';
import {
  MAX_INLINE_ATTACHMENT_BYTES,
  MAX_UPLOAD_ATTACHMENT_BYTES,
  MAX_UPLOAD_ATTACHMENT_FILES,
} from '../../services/jira/attachment-limit.js';
import { paginated } from '../helpers.js';
import type { PromptDescriptor, ResourceDescriptor, ToolDescriptor } from '../index.js';
import { ADDITIVE_HINTS, DESTRUCTIVE_HINTS, IDEMPOTENT_HINTS, READ_ONLY_HINTS } from '../register.js';
import { attachIssueLinks } from './issue-links.js';
import { readAttachmentImage } from './attachment-upload.js';

// ---------------------------------------------------------------------------
// Zod Schemas
// ---------------------------------------------------------------------------
export const jiraWhoamiSchema = z.object({}).describe('Empty — no parameters required.');

export const jiraGetIssuesSchema = z.object({
  key: z
    .string()
    .max(20)
    .optional()
    .describe('Issue key (e.g., "TAP-1267") for a single issue.'),
  jql: z
    .string()
    .max(4096)
    .optional()
    .describe('JQL query string for searching issues.'),
  limit: z.number().int().min(1).max(100).optional().default(20).describe('Maximum items per page (default 20).'),
  cursor: z.string().optional().describe('Opaque pagination token from a previous response.'),
  fields: z
    .array(z.string())
    .optional()
    .describe('Extra fields to return beside the slim default (description, comments and the rest stay in) — custom fields (e.g. story points) come back under `custom` by field ID, looked up with `jira_list_fields`; set `fieldsOnly` to return only these.'),
  fieldsOnly: z
    .boolean()
    .optional()
    .describe('Return only `key` and the fields named in `fields` (e.g. ["summary","status","assignee"]), leaving out description and comments.'),
  adf: z
    .boolean()
    .optional()
    .describe('Also return the raw ADF description as `descriptionAdf` (needed to append to a description without losing its structure).'),
  includeGithubPrs: z
    .boolean()
    .optional()
    .describe('Also return each issue\'s GitHub pull requests, in any state, as `pullRequests` (looked up for the first 20 issues).'),
  includeSlackThreads: z
    .boolean()
    .optional()
    .describe('Also return up to 5 Slack channel threads that mention each issue as `slackThreads`, links only (looked up for the first 10 issues).'),
});

const componentName = z
  .string()
  .max(255, { message: 'Component name must be 255 characters or fewer.' });

export const jiraCreateIssueSchema = z.object({
  projectKey: z.string().max(20).describe('Project key (e.g., "TAP").'),
  issueType: z
    .string()
    .max(50)
    .describe('Issue type name (e.g., "Bug", "Task").'),
  summary: z.string().max(255).describe('Issue summary / title.'),
  description: z
    .string()
    .max(65536)
    .optional()
    .describe('Plain-text description.'),
  fields: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'Additional Jira fields to set. Set Components with the `components` param, not here. SECURITY: accepts arbitrary key-value pairs; validate inputs before passing user-supplied data.',
    ),
  components: z
    .array(componentName)
    .min(1)
    .optional()
    .describe(
      'Component names to set (case-insensitive), required by the TAP project — find valid names with `jira_list_components`.',
    ),
});

export const jiraUpdateIssueSchema = z
  .object({
    key: z.string().max(20).describe('Issue key to update.'),
    fields: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Fields to update (e.g., {"summary": "New title"}); optional when `components` is given. Set Components with the `components` param, not here; leave existing values untouched on unrelated updates. SECURITY: accepts arbitrary key-value pairs; validate inputs before passing user-supplied data.',
      ),
    components: z
      .array(componentName)
      .min(1)
      .optional()
      .describe(
        "Component names (case-insensitive) — REPLACES the issue's components, so list every one to keep; required by the TAP project, find valid names with `jira_list_components`. Omit to leave components untouched.",
      ),
  })
  .refine((data) => data.fields !== undefined || data.components !== undefined, {
    message: 'Provide fields and/or components',
  });

export const jiraTransitionIssueSchema = z
  .object({
    key: z.string().max(20).describe('Issue key to transition.'),
    transitionId: z
      .string()
      .max(20)
      .optional()
      .describe('Transition ID from listTransitions.'),
    transitionName: z
      .string()
      .max(100)
      .optional()
      .describe('Transition name (e.g., "In Progress").'),
    comment: z.string().max(65536).optional().describe('Optional comment to add during transition.'),
  })
  .refine((data) => data.transitionId || data.transitionName, {
    message: 'Provide either transitionId or transitionName',
  });

export const jiraAssignIssueSchema = z.object({
  key: z.string().max(20).describe('Issue key to assign.'),
  assignee: z
    .string()
    .max(256)
    .optional()
    .default('me')
    .describe('AccountId, "me", or "none" (default "me").'),
});

const jiraCommentFormatSchema = z
  .enum(['text', 'markdown', 'adf', 'wiki'])
  .optional()
  .default('text')
  .describe(
    'Format of `body`: "text" is plain text (default) and renders the WHOLE body as ONE paragraph, so lists, ' +
      'options and headings collapse into a dense block (only `[~accountid:<accountId>]` mentions are converted); ' +
      'use "markdown" for any structured comment; ' +
      '"markdown" is converted to rich text — paragraphs, headings, bold, italic, inline code, links, ' +
      'bullet/ordered lists (nestable), fenced code blocks, blockquotes, rules and GFM pipe tables, with ' +
      'single newlines kept as line breaks and mentions still converted; ' +
      '"adf" is a JSON string of a complete ADF document ({"type":"doc","version":1,"content":[...]}), ' +
      'sent unchanged with no mention conversion — use it for colours, status lozenges and panels; ' +
      '"wiki" is Jira wiki markup sent as written through REST v2 (no Markdown or mention conversion), ' +
      'shows an image already attached to the issue with `!name.png|thumbnail!`, and cannot be combined with `parentId`.',
  );

export const jiraAddCommentSchema = z.object({
  key: z.string().max(20).describe('Issue key to comment on.'),
  body: z
    .string()
    .max(65536)
    .describe(
      'Comment body — see `format`. Structured content (headings, one option per bullet, tables) needs `format: "markdown"`; the default "text" is one paragraph. Mention a user with `[~accountid:<accountId>]` (find the ID with `jira_search_users`); not converted for "adf" or "wiki".',
    ),
  format: jiraCommentFormatSchema,
  parentId: z
    .string()
    .max(30)
    .regex(/^\d+$/, 'Must be a numeric comment ID')
    .optional()
    .describe('ID of the top-level comment to reply to; omit to post a top-level comment. Not with `format: "wiki"`.'),
});

export const jiraUpdateCommentSchema = z.object({
  key: z.string().max(20).describe('Issue key the comment belongs to.'),
  commentId: z.string().max(30).describe('ID of the comment to update.'),
  body: z
    .string()
    .max(65536)
    .describe(
      'New comment body, replacing the existing content — see `format`. Structured content (headings, one option per bullet, tables) needs `format: "markdown"`; the default "text" is one paragraph. Mention a user with `[~accountid:<accountId>]` (find the ID with `jira_search_users`); not converted for "adf" or "wiki".',
    ),
  format: jiraCommentFormatSchema,
});

export const jiraLinkIssuesSchema = z.object({
  inwardKey: z.string().max(20).describe('The inward ("from") issue key.'),
  outwardKey: z.string().max(20).describe('The outward ("to") issue key.'),
  type: z.string().max(100).describe('Link type name (e.g., "Blocks", "Relates").'),
  comment: z.string().max(65536).optional().describe('Optional comment for the link.'),
});

export const jiraGetAttachmentSchema = z.object({
  attachmentId: z
    .string()
    .max(20)
    .describe('Attachment ID (e.g., "39824") from the attachment list returned in jira_get_issues.'),
  issueKey: z
    .string()
    .max(20)
    .optional()
    .describe('Issue key for context (e.g., "TAP-1260").'),
});

export const jiraAddAttachmentSchema = z.object({
  key: z.string().max(20).describe('Issue key to attach the files to (e.g., "PROJ-123").'),
  paths: z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_UPLOAD_ATTACHMENT_FILES)
    .describe(`Absolute paths of 1 to ${MAX_UPLOAD_ATTACHMENT_FILES} local PNG, JPEG or GIF files, each at most 10 MiB.`),
});

export const jiraGetCommentsSchema = z.object({
  key: z.string().max(20).describe('Issue key to fetch comments for.'),
  limit: z.number().int().min(1).max(100).optional().default(50).describe('Maximum items per page (default 50).'),
  cursor: z.string().optional().describe('Opaque pagination token from a previous response.'),
  adf: z
    .boolean()
    .optional()
    .describe('Also return each comment\'s raw ADF document as `bodyAdf` (mentions, media, hard breaks). `body` stays plain text. Off by default.'),
});

const ISSUE_KEY_LENGTH_MESSAGE = 'Issue key must be 1 to 20 characters';

export const jiraGetChangelogsSchema = z.object({
  keys: z
    .array(
      z
        .string()
        .min(1, { message: ISSUE_KEY_LENGTH_MESSAGE })
        .max(20, { message: ISSUE_KEY_LENGTH_MESSAGE })
        .refine((k) => k !== '.' && k !== '..', {
          message: 'Issue key must not be "." or ".."',
        }),
    )
    .min(1)
    .max(20)
    .describe('Issue keys to fetch changelogs for (1 to 20 keys, deduplicated preserving order).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .default(20)
    .describe('Maximum changelog entries per issue (1 to 100, default 20).'),
  cursor: z
    .string()
    .optional()
    .describe('Opaque pagination token from a previous response (single-key requests only).'),
  fields: z
    .array(z.string().min(1).max(100))
    .max(20)
    .optional()
    .describe('Optional case-insensitive field name or fieldId filter (max 20 entries).'),
  maxValueChars: z
    .number()
    .int()
    .min(0)
    .max(10000)
    .optional()
    .default(200)
    .describe('Maximum characters per from/to value before truncation (0 disables truncation, default 200).'),
});

export const jiraListTransitionsSchema = z.object({
  key: z.string().max(20).describe('Issue key to list transitions for.'),
});

export const jiraListIssueLinkTypesSchema = z.object({}).describe('Empty — no parameters required.');

export const jiraSearchUsersSchema = z.object({
  query: z.string().max(256).describe('Query string to search users by display name or email.'),
});

export const jiraListFieldsSchema = z.object({
  search: z
    .string()
    .max(100)
    .optional()
    .describe('Case-insensitive substring filter on field name (e.g. "story" finds Story Points).'),
});

export const jiraListComponentsSchema = z.object({
  projectKey: z.string().max(20).describe('Project key (e.g., "TAP").'),
});

export const jiraDeleteCommentSchema = z.object({
  key: z.string().max(20).describe('Issue key the comment belongs to.'),
  commentId: z.string().max(30).describe('ID of the comment to delete.'),
});

// ---------------------------------------------------------------------------
// Inferred types for prompt schemas
// ---------------------------------------------------------------------------
export const jiraCreateIssuePromptSchema = z.object({
  projectKey: z.string().min(1).max(20).describe('Project key.'),
  issueType: z.string().min(1).max(50).describe('Issue type.'),
  summary: z.string().min(1).max(255).describe('Issue summary.'),
  description: z.string().max(65536).optional().describe('Issue description.'),
  priority: z.string().max(50).optional().describe('Issue priority.'),
  labels: z.string().max(1000).optional().describe('Issue labels, comma-separated (e.g. "frontend,ux").'),
});

export const jiraTriageIssuePromptSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(20)
    .regex(/^[A-Z][A-Z0-9]*-\d+$/, 'Invalid issue key format')
    .describe('Issue key to triage.'),
});

// ---------------------------------------------------------------------------
// Handler Factories
// ---------------------------------------------------------------------------
/** Jira is required; GitHub and Slack are present only when their integrations are active. */
export type JiraToolClients = { jira: JiraClient; github?: GitHubClient; slack?: SlackClient };

type ToolHandler<T = unknown> = (
  clients: JiraToolClients,
) => (args: T) => Promise<{
  content: (
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
    | { type: 'audio'; data: string; mimeType: string }
  )[];
}>;

/** Project key of an issue key (e.g. "TAP-12" -> "TAP"). */
const projectKeyOf = (issueKey: string): string => issueKey.split('-')[0];

/** Resolve component names (case-insensitive) to the `{ id }` shape Jira expects, or throw listing the valid names. */
async function resolveComponents(
  jira: JiraClient,
  projectKey: string,
  names: string[],
): Promise<{ id: string }[]> {
  const available = await jira.listProjectComponents(projectKey);
  const matches = names.map((name) => ({
    name,
    match: available.find((c) => c.name.toLowerCase() === name.toLowerCase()),
  }));
  const unknown = matches.filter((m) => !m.match).map((m) => `"${m.name}"`);
  if (unknown.length > 0) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Component ${unknown.join(', ')} not found in project ${projectKey}. Available: ${available.map((c) => c.name).join(', ')}`,
    );
  }
  return matches.map((m) => ({ id: m.match!.id }));
}

export const jiraWhoamiHandler: ToolHandler<z.infer<typeof jiraWhoamiSchema>> =
  (_clients) => async (_args) => {
    const user = await _clients.jira.whoami();
    return { content: [{ type: 'text', text: JSON.stringify(user) }] };
  };

/** SlimIssue property → Jira field id, where the two differ. */
const SLIM_TO_JIRA_FIELD: Record<string, string> = { type: 'issuetype', comments: 'comment', attachments: 'attachment' };
const JIRA_TO_SLIM_FIELD: Record<string, string> = Object.fromEntries(
  Object.entries(SLIM_TO_JIRA_FIELD).map(([slimName, jiraId]) => [jiraId, slimName]),
);
const SLIM_FIELD_NAMES: readonly string[] = DEV_FIELDS.map((f) => JIRA_TO_SLIM_FIELD[f] ?? f);

/**
 * Resolve `fieldsOnly` names (SlimIssue names, Jira ids accepted as aliases) into the SlimIssue
 * properties to keep, the custom field ids, and the Jira fields to request. `key` is always returned.
 * With `adf`, the description is requested too, so `descriptionAdf` can be returned.
 */
function resolveFieldsOnly(fields: string[], adf: boolean) {
  const names = [...new Set(fields.filter((f) => f !== 'key').map((f) => JIRA_TO_SLIM_FIELD[f] ?? f))];
  const standard = names.filter((n) => SLIM_FIELD_NAMES.includes(n));
  const custom = names.filter((n) => !SLIM_FIELD_NAMES.includes(n));
  const jiraFields = [...standard.map((n) => SLIM_TO_JIRA_FIELD[n] ?? n), ...custom];
  if (adf && !jiraFields.includes('description')) jiraFields.push('description');
  // An empty list would make the single-issue endpoint return every field.
  return { standard, custom, jiraFields: jiraFields.length > 0 ? jiraFields : ['summary'] };
}

/** Keep only `key`, the named SlimIssue properties, requested custom fields and `descriptionAdf` when asked for. */
function pickIssueFields(issue: SlimIssue, names: string[]): Record<string, unknown> & { key: string } {
  const picked: Record<string, unknown> & { key: string } = { key: issue.key };
  for (const name of names) picked[name] = issue[name as keyof SlimIssue];
  if (issue.custom) picked.custom = issue.custom;
  if (issue.descriptionAdf !== undefined) picked.descriptionAdf = issue.descriptionAdf;
  return picked;
}

export const jiraGetIssuesHandler: ToolHandler<z.infer<typeof jiraGetIssuesSchema>> =
  (_clients) => async (args) => {
    const { key, jql, limit, cursor, fields, fieldsOnly, adf, includeGithubPrs, includeSlackThreads } = args;
    if (fieldsOnly && !fields?.length) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'fieldsOnly needs fields');
    }
    const only = fieldsOnly && fields ? resolveFieldsOnly(fields, !!adf) : undefined;
    const customFieldIds = only
      ? only.custom
      : fields ? [...new Set(fields.filter((f) => !(DEV_FIELDS as readonly string[]).includes(f)))] : undefined;
    // fieldsOnly requests just the named fields; otherwise the slim default plus any extras.
    const requestFields = only ? only.jiraFields : fields ? [...new Set([...DEV_FIELDS, ...fields])] : undefined;
    const slim = (issue: JiraIssue) => {
      const slimmed = adf ? toSlimIssue(issue, customFieldIds, { adf }) : toSlimIssue(issue, customFieldIds);
      return only ? pickIssueFields(slimmed, only.standard) : slimmed;
    };
    const respond = async <T extends { key: string }>(issues: T[], nextPageToken?: string) => {
      const { items, warnings } = await attachIssueLinks(issues, { includeGithubPrs, includeSlackThreads }, _clients);
      const body = { ...paginated(items, nextPageToken), warnings: warnings.length > 0 ? warnings : undefined };
      return { content: [{ type: 'text' as const, text: JSON.stringify(body) }] };
    };

    if (key) {
      const raw = await _clients.jira.getIssue(key, requestFields ?? [...DEV_FIELDS]);
      return respond([slim(raw)]);
    }

    if (jql) {
      const searchOpts: { maxResults: number; nextPageToken?: string; fields?: string[] } = {
        maxResults: limit,
        nextPageToken: cursor,
      };
      if (requestFields) {
        searchOpts.fields = requestFields;
      }
      const result: SearchResult = await _clients.jira.search(jql, searchOpts);
      return respond(result.issues.map(slim), result.isLast ? undefined : result.nextPageToken);
    }

    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Provide either key or jql');
  };

export const jiraCreateIssueHandler: ToolHandler<z.infer<typeof jiraCreateIssueSchema>> =
  (_clients) => async (args) => {
    const { projectKey, issueType, summary, description, fields, components } = args;
    const issue = await _clients.jira.createIssue({
      projectKey,
      issueType,
      summary,
      description,
      fields: components
        ? { ...fields, components: await resolveComponents(_clients.jira, projectKey, components) }
        : fields,
    });
    return { content: [{ type: 'text', text: JSON.stringify(issue) }] };
  };

export const jiraUpdateIssueHandler: ToolHandler<z.infer<typeof jiraUpdateIssueSchema>> =
  (_clients) => async (args) => {
    const { key, fields, components } = args;
    await _clients.jira.updateIssue(
      key,
      components
        ? { ...fields, components: await resolveComponents(_clients.jira, projectKeyOf(key), components) }
        : fields ?? {}, // the schema guarantees fields or components; this only narrows the type
    );
    return { content: [{ type: 'text', text: JSON.stringify({ success: true, key }) }] };
  };

export const jiraTransitionIssueHandler: ToolHandler<z.infer<typeof jiraTransitionIssueSchema>> =
  (_clients) => async (args) => {
    let transitionId = args.transitionId;

    if (!transitionId && args.transitionName) {
      const transitions = await _clients.jira.listTransitions(args.key);
      const match = transitions.find(
        (t) => t.name.toLowerCase() === args.transitionName!.toLowerCase(),
      );
      if (!match) {
        const available = transitions.map((t) => t.name).join(', ');
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Transition "${args.transitionName}" not found. Available: ${available}`,
        );
      }
      transitionId = match.id;
    }

    // transitionId is guaranteed by refiner, but keep fallback for safety
    if (!transitionId) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        'Provide either transitionId or transitionName',
      );
    }

    await _clients.jira.transitionIssue(args.key, transitionId, {
      comment: args.comment,
    });
    return { content: [{ type: 'text', text: JSON.stringify({ success: true, key: args.key, transitionId }) }] };
  };

export const jiraAssignIssueHandler: ToolHandler<z.infer<typeof jiraAssignIssueSchema>> =
  (_clients) => async (args) => {
    const { key, assignee } = args;

    if (assignee === 'me') {
      const user = await _clients.jira.assignToMe(key);
      return { content: [{ type: 'text', text: JSON.stringify({ success: true, key, assignee: user.displayName }) }] };
    }

    if (assignee === 'none') {
      await _clients.jira.assignIssue(key, null);
      return { content: [{ type: 'text', text: JSON.stringify({ success: true, key, assignee: null }) }] };
    }

    // Search for user by display name or email
    const users = await _clients.jira.searchUsers(assignee!);
    if (users.length === 0) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No user found matching "${assignee}"`);
    }
    if (users.length > 1) {
      const options = users.map((u) => `${u.displayName} (${u.emailAddress || u.accountId})`).join(', ');
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Multiple users match "${assignee}": ${options}. Please disambiguate.`,
      );
    }
    await _clients.jira.assignIssue(key, users[0].accountId);
    return { content: [{ type: 'text', text: JSON.stringify({ success: true, key, assignee: users[0].displayName }) }] };
  };

export const jiraAddCommentHandler: ToolHandler<z.infer<typeof jiraAddCommentSchema>> =
  (_clients) => async (args) => {
    const comment = await _clients.jira.addComment(args.key, args.body, args.parentId, args.format);
    return { content: [{ type: 'text', text: JSON.stringify(comment) }] };
  };

export const jiraUpdateCommentHandler: ToolHandler<z.infer<typeof jiraUpdateCommentSchema>> =
  (_clients) => async (args) => {
    const comment = await _clients.jira.updateComment(args.key, args.commentId, args.body, args.format);
    return { content: [{ type: 'text', text: JSON.stringify(comment) }] };
  };

export const jiraGetAttachmentHandler: ToolHandler<z.infer<typeof jiraGetAttachmentSchema>> =
  (_clients) => async (args) => {
    const result = await _clients.jira.getAttachmentContent(args.attachmentId);

    // Over the size cap the client skipped the download: metadata only, no bytes.
    if (result.contentBase64 === undefined) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              id: result.id,
              filename: result.filename,
              mimeType: result.mimeType,
              size: result.size,
              issueKey: args.issueKey ?? null,
              message: `Not returned inline: the file is larger than the ${MAX_INLINE_ATTACHMENT_BYTES}-byte limit. Open the attachment in Jira to get it.`,
            }),
          },
        ],
      };
    }

    // For images, return native MCP image content so clients render directly.
    if (result.mimeType.startsWith('image/')) {
      return {
        content: [
          { type: 'image', data: result.contentBase64, mimeType: result.mimeType },
          {
            type: 'text',
            text: JSON.stringify({
              id: result.id,
              filename: result.filename,
              mimeType: result.mimeType,
              size: result.size,
              issueKey: args.issueKey ?? null,
            }),
          },
        ],
      };
    }

    // For non-image attachments, return metadata as text. LLM can decide
    // how to handle the file (text previews, save to disk via shell, etc.).
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            id: result.id,
            filename: result.filename,
            mimeType: result.mimeType,
            size: result.size,
            issueKey: args.issueKey ?? null,
            contentBase64: result.contentBase64,
          }),
        },
      ],
    };
  };

export const jiraAddAttachmentHandler: ToolHandler<z.infer<typeof jiraAddAttachmentSchema>> =
  (_clients) => async (args) => {
    // Check every file before sending any, so one bad path uploads nothing.
    const files = [];
    for (const file of args.paths) files.push(await readAttachmentImage(file));
    const attachments = await _clients.jira.addAttachments(args.key, files);
    return { content: [{ type: 'text', text: JSON.stringify({ key: args.key, attachments }) }] };
  };

export const jiraGetCommentsHandler: ToolHandler<z.infer<typeof jiraGetCommentsSchema>> =
  (_clients) => async (args) => {
    const all = await _clients.jira.getComments(args.key);
    // offset-based pagination: cursor is an offset string
    const offset = args.cursor ? parseInt(args.cursor, 10) : 0;
    const limit = args.limit ?? 50;
    const items = all.slice(offset, offset + limit).map((c) => toListedComment(c, { adf: args.adf }));
    const nextOffset = offset + limit < all.length ? String(offset + limit) : undefined;
    return { content: [{ type: 'text', text: JSON.stringify(paginated(items, nextOffset)) }] };
  };

const CHANGELOG_CONCURRENCY = 5;

async function mapSettledWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      try {
        const value = await fn(items[index]);
        results[index] = { status: 'fulfilled', value };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

export const jiraGetChangelogsHandler: ToolHandler<z.infer<typeof jiraGetChangelogsSchema>> =
  (_clients) => async (args) => {
    const uniqueKeys = [...new Set(args.keys)];
    let startOffset = 0;

    if (args.cursor !== undefined) {
      if (uniqueKeys.length > 1) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'cursor is only supported when querying a single issue key',
        );
      }
      if (!/^\d+$/.test(args.cursor)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'cursor must be a non-negative integer offset',
        );
      }
      startOffset = Number.parseInt(args.cursor, 10);
      if (!Number.isSafeInteger(startOffset)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          'cursor must be a non-negative integer offset',
        );
      }
    }

    const limit = args.limit ?? 20;
    const maxValueChars = args.maxValueChars ?? 200;
    const opts = {
      limit,
      startOffset,
      ...(args.fields && args.fields.length > 0 ? { fields: args.fields } : {}),
    };

    const settledResults = await mapSettledWithConcurrency(
      uniqueKeys,
      CHANGELOG_CONCURRENCY,
      (key) => _clients.jira.getChangelogs(key, opts),
    );

    const items: {
      key: string;
      total: number;
      changelogs: SlimChangelogEntry[];
      hasMore: boolean;
      nextPageToken?: string;
    }[] = [];
    const warnings: { key: string; message: string }[] = [];

    for (let i = 0; i < uniqueKeys.length; i++) {
      const key = uniqueKeys[i];
      const settled = settledResults[i];
      if (settled.status === 'rejected') {
        warnings.push({ key, message: describeError(settled.reason) });
        continue;
      }

      const res = settled.value;
      const item: {
        key: string;
        total: number;
        changelogs: SlimChangelogEntry[];
        hasMore: boolean;
        nextPageToken?: string;
      } = {
        key,
        total: res.total,
        changelogs: res.entries.map((entry) => toSlimChangelog(entry, { maxValueChars })),
        hasMore: res.hasMore,
      };
      if (res.hasMore && res.nextOffset !== undefined) {
        item.nextPageToken = String(res.nextOffset);
      }
      items.push(item);

      if (res.scanCapped) {
        warnings.push({
          key,
          message: 'Scan capped after 10 changelog pages; pass nextPageToken as cursor to continue scanning older entries.',
        });
      }
    }

    const body = warnings.length > 0 ? { items, warnings } : { items };
    return { content: [{ type: 'text', text: JSON.stringify(body) }] };
  };

export const jiraListTransitionsHandler: ToolHandler<z.infer<typeof jiraListTransitionsSchema>> =
  (_clients) => async (args) => {
    const transitions = await _clients.jira.listTransitions(args.key);
    return { content: [{ type: 'text', text: JSON.stringify(transitions) }] };
  };

export const jiraListIssueLinkTypesHandler: ToolHandler<z.infer<typeof jiraListIssueLinkTypesSchema>> =
  (_clients) => async (_args) => {
    const linkTypes = await _clients.jira.listIssueLinkTypes();
    return { content: [{ type: 'text', text: JSON.stringify(linkTypes) }] };
  };

export const jiraSearchUsersHandler: ToolHandler<z.infer<typeof jiraSearchUsersSchema>> =
  (_clients) => async (args) => {
    const users = await _clients.jira.searchUsers(args.query);
    return { content: [{ type: 'text', text: JSON.stringify(users) }] };
  };

export const jiraListFieldsHandler: ToolHandler<z.infer<typeof jiraListFieldsSchema>> =
  (_clients) => async (args) => {
    const fields = await _clients.jira.getFields();
    const items = args.search
      ? fields.filter((f) => f.name.toLowerCase().includes(args.search!.toLowerCase()))
      : fields;
    return { content: [{ type: 'text', text: JSON.stringify(items) }] };
  };

export const jiraListComponentsHandler: ToolHandler<z.infer<typeof jiraListComponentsSchema>> =
  (_clients) => async (args) => {
    const components = await _clients.jira.listProjectComponents(args.projectKey);
    return { content: [{ type: 'text', text: JSON.stringify(paginated(components)) }] };
  };

export const jiraDeleteCommentHandler: ToolHandler<z.infer<typeof jiraDeleteCommentSchema>> =
  (_clients) => async (args) => {
    await _clients.jira.deleteComment(args.key, args.commentId);
    return { content: [{ type: 'text', text: JSON.stringify({ success: true, key: args.key, commentId: args.commentId }) }] };
  };

export const jiraLinkIssuesHandler: ToolHandler<z.infer<typeof jiraLinkIssuesSchema>> =
  (_clients) => async (args) => {
    const { inwardKey, outwardKey, type, comment } = args;

    // Validate link type exists
    const linkTypes = await _clients.jira.listIssueLinkTypes();
    const match = linkTypes.find((lt) => lt.name.toLowerCase() === type.toLowerCase());
    if (!match) {
      const available = linkTypes.map((lt) => lt.name).join(', ');
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Link type "${type}" not found. Available: ${available}`,
      );
    }

    await _clients.jira.linkIssues({
      type: match.name,
      inwardKey,
      outwardKey,
      comment,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            type: match.name,
            inwardKey,
            outwardKey,
          }),
        },
      ],
    };
  };

const COMMENT_FORMAT_HINT =
  '`format` is "text" (default, plain text) which makes the whole body ONE paragraph, ' +
  '"markdown" (use it for headings, bullet/ordered lists with one option per bullet, bold, code, links and tables, e.g. "| A | B |\\n|---|---|\\n| 1 | 2 |"), ' +
  '"adf" (a complete ADF JSON document, sent unchanged) ' +
  'or "wiki" (Jira wiki markup, sent as written, e.g. "!shot.png|thumbnail!" for an attached image)';

/** All tool descriptors; register.ts registers them with the server. */
export const jiraToolDescriptors: ToolDescriptor[] = [
  {
    name: 'jira_whoami',
    title: 'Get current Jira user',
    description: 'Return the authenticated Jira user (accountId, displayName).',
    inputSchema: jiraWhoamiSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_get_issues',
    title: 'Get Jira issues',
    description: 'Fetch one or more Jira issues. Pass `key` for a single issue, or `jql` to search.',
    inputSchema: jiraGetIssuesSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_create_issue',
    title: 'Create Jira issue',
    description: 'Create a new Jira issue in a project.',
    inputSchema: jiraCreateIssueSchema,
    annotations: ADDITIVE_HINTS,
  },
  {
    name: 'jira_update_issue',
    title: 'Update Jira issue',
    description: 'Update fields on an existing Jira issue.',
    inputSchema: jiraUpdateIssueSchema,
    annotations: DESTRUCTIVE_HINTS,
  },
  {
    name: 'jira_transition_issue',
    title: 'Transition Jira issue',
    description: 'Transition a Jira issue to a new status.',
    inputSchema: jiraTransitionIssueSchema,
    annotations: ADDITIVE_HINTS,
  },
  {
    name: 'jira_assign_issue',
    title: 'Assign Jira issue',
    description: 'Assign a Jira issue to a user or unassign it.',
    inputSchema: jiraAssignIssueSchema,
    annotations: IDEMPOTENT_HINTS,
  },
  {
    name: 'jira_add_comment',
    title: 'Add Jira comment',
    description: `Add a comment to a Jira issue; ${COMMENT_FORMAT_HINT}.`,
    inputSchema: jiraAddCommentSchema,
    annotations: ADDITIVE_HINTS,
  },
  {
    name: 'jira_update_comment',
    title: 'Update Jira comment',
    description: `Update an existing comment on a Jira issue; ${COMMENT_FORMAT_HINT}.`,
    inputSchema: jiraUpdateCommentSchema,
    annotations: DESTRUCTIVE_HINTS,
  },
  {
    name: 'jira_link_issues',
    title: 'Link Jira issues',
    description: 'Link two Jira issues together.',
    inputSchema: jiraLinkIssuesSchema,
    annotations: ADDITIVE_HINTS,
  },
  {
    name: 'jira_get_attachment',
    title: 'Get Jira attachment',
    description: `Download a Jira attachment by ID: images come back as native image content, other files as base64. Files over ${MAX_INLINE_ATTACHMENT_BYTES} bytes return metadata only (id, filename, mimeType, size, message).`,
    inputSchema: jiraGetAttachmentSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_add_attachment',
    title: 'Add Jira attachment',
    description: `Attach 1 to ${MAX_UPLOAD_ATTACHMENT_FILES} local PNG, JPEG or GIF images (absolute paths, each at most 10 MiB) to a Jira issue in one upload.`,
    inputSchema: jiraAddAttachmentSchema,
    annotations: ADDITIVE_HINTS,
  },
  {
    name: 'jira_get_comments',
    title: 'Get Jira comments',
    description: 'Get comments on a Jira issue, oldest first: id, author name, created, updated, plain-text body (`adf: true` adds the raw ADF as `bodyAdf`).',
    inputSchema: jiraGetCommentsSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_get_changelogs',
    title: 'Get Jira changelogs',
    description: 'Get changelog entries for one or more Jira issues, newest first, grouped by issue key.',
    inputSchema: jiraGetChangelogsSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_list_transitions',
    title: 'List Jira transitions',
    description: 'List available transitions for a Jira issue (id, name, `to` = destination status name).',
    inputSchema: jiraListTransitionsSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_list_issue_link_types',
    title: 'List Jira issue link types',
    description: 'List available issue link types.',
    inputSchema: jiraListIssueLinkTypesSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_search_users',
    title: 'Search Jira users',
    description: 'Search for Jira users by display name or email (accountId, displayName, active, emailAddress when Jira exposes it).',
    inputSchema: jiraSearchUsersSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_list_fields',
    title: 'List Jira fields',
    description: 'List Jira fields (id, name, custom) — use to find custom field IDs like Story Points.',
    inputSchema: jiraListFieldsSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_list_components',
    title: 'List Jira components',
    description: "List a Jira project's components (id, name) — use to find valid names for the Components field.",
    inputSchema: jiraListComponentsSchema,
    annotations: READ_ONLY_HINTS,
  },
  {
    name: 'jira_delete_comment',
    title: 'Delete Jira comment',
    description: 'Delete a comment on a Jira issue.',
    inputSchema: jiraDeleteCommentSchema,
    annotations: DESTRUCTIVE_HINTS,
  },
];

/** Resources and resource templates the Jira module serves; reads go through JiraModule.getResourceHandler. */
export const jiraResourceDescriptors: ResourceDescriptor[] = [
  {
    name: 'jira_myself',
    title: 'Current Jira user',
    description: 'The authenticated Jira user as JSON.',
    mimeType: 'application/json',
    uri: 'jira://myself',
  },
  {
    name: 'jira_issue',
    title: 'Jira issue',
    description: 'One Jira issue by key as JSON.',
    mimeType: 'application/json',
    uriTemplate: 'jira://issue/{key}',
  },
  {
    name: 'jira_search',
    title: 'Jira search results',
    description: 'Jira issues matching a JQL query as JSON; the query is percent-encoded in the URI.',
    mimeType: 'application/json',
    uriTemplate: 'jira://search/{+jql}',
  },
];

/** Prompts the Jira module serves; each argument schema is the zod schema defined above. */
export const jiraPromptDescriptors: PromptDescriptor[] = [
  {
    name: 'create-issue',
    title: 'Create Jira issue',
    description: 'Draft a request to create a Jira issue in a project from its type and summary.',
    argsSchema: jiraCreateIssuePromptSchema,
  },
  {
    name: 'triage-issue',
    title: 'Triage Jira issue',
    description: 'Gather a Jira issue with its comments and available transitions for triage.',
    argsSchema: jiraTriageIssuePromptSchema,
  },
];
