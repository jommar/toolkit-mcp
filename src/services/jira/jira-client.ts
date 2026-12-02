import axios, { AxiosInstance, isAxiosError } from 'axios';
import { JiraConfig, loadConfig } from '../config.js';
import { MAX_INLINE_ATTACHMENT_BYTES } from './attachment-limit.js';
import {
  DEV_FIELDS,
  SlimIssue,
  toSlimIssue,
  toSlimComment,
  toCommentAck,
  CommentAck,
  toSlimUser,
  toSlimTransition,
  toSlimLinkType,
} from '../slim.js';
import { installRetry } from '../http-retry.js';
import { markdownToAdf, splitMentions } from './markdown-to-adf.js';
import type { AdfDocument } from './markdown-to-adf.js';
import type { RawJiraLinkType, RawJiraTransition, RawJiraUser } from '../slim.js';

export type CommentFormat = 'text' | 'markdown' | 'adf' | 'wiki';

/** One local file to upload with `addAttachments`. */
export interface AttachmentUpload {
  filename: string;
  mimeType: string;
  content: Buffer<ArrayBuffer>;
}

/** A created attachment, as `addAttachments` returns it. */
export interface AddedAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
}

export interface JiraUser {
  accountId: string;
  displayName: string;
  emailAddress?: string;
  active?: boolean;
}

export interface JiraField {
  id: string;
  name: string;
  custom: boolean;
}

export interface JiraComponent {
  id: string;
  name: string;
}

export interface JiraIssue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
}

export interface SearchResult {
  issues: JiraIssue[];
  /** Cursor for the next page; absent/undefined when there are no more results. */
  nextPageToken?: string;
  /** True when this is the last page. */
  isLast?: boolean;
}

export interface JiraTransition {
  id: string;
  name: string;
  /** Name of the status the transition leads to. */
  to: string | null;
}

export interface JiraComment {
  id: string;
  author?: { displayName?: string };
  body?: unknown;
  created?: string;
  updated?: string;
}

export interface IssueLinkType {
  id: string;
  name: string;
  inward: string;
  outward: string;
}

export interface JiraChangelogItem {
  field: string;
  fieldtype?: string;
  fieldId?: string;
  from?: string | null;
  fromString?: string | null;
  to?: string | null;
  toString?: string | null;
  tmpFromAccountId?: string | null;
  tmpToAccountId?: string | null;
}

export interface JiraChangelogEntry {
  id: string;
  author?: { displayName?: string } | null;
  created?: string;
  items: JiraChangelogItem[];
  historyMetadata?: unknown;
}

export interface JiraChangelogPage {
  startAt: number;
  maxResults: number;
  total: number;
  isLast: boolean;
  values: JiraChangelogEntry[];
}

export interface GetChangelogsOptions {
  limit?: number;
  startOffset?: number;
  fields?: string[];
  maxPages?: number;
}

export interface GetChangelogsResult {
  entries: JiraChangelogEntry[];
  total: number;
  hasMore: boolean;
  nextOffset?: number;
  scanCapped?: boolean;
}

const CHANGELOG_PAGE_SIZE = 100;
const DEFAULT_CHANGELOG_LIMIT = 20;
const MAX_CHANGELOG_SCAN_PAGES = 10;

export { MAX_INLINE_ATTACHMENT_BYTES };

/**
 * Minimal typed client over the Jira Cloud REST API (v3).
 * Auth is HTTP Basic with <email>:<api-token>, per Atlassian Cloud.
 */
export class JiraClient {
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;

  constructor(config: JiraConfig = loadConfig()) {
    this.baseUrl = config.baseUrl;
    this.http = axios.create({
      baseURL: `${config.baseUrl}/rest/api/3`,
      auth: { username: config.email, password: config.token },
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      timeout: 30_000,
    });
    installRetry(this.http, { skipOnCondition: isAttachmentUpload });
  }

  /** Current authenticated user (`accountId` and `displayName` only) — the simplest way to verify credentials. */
  async whoami(): Promise<JiraUser> {
    const { data } = await this.http.get('/myself');
    return toSlimUser(data);
  }

  /** All fields on the instance — use to find custom field IDs (e.g. Story Points). */
  async getFields(): Promise<JiraField[]> {
    const { data } = await this.http.get<JiraField[]>('/field');
    return data.map((f) => ({ id: f.id, name: f.name, custom: f.custom ?? false }));
  }

  /** Fetch a single issue by key (e.g. "TAP-1267"). */
  async getIssue(key: string, fields?: string[]): Promise<JiraIssue> {
    const { data } = await this.http.get<JiraIssue>(`/issue/${encodeURIComponent(key)}`, {
      params: fields?.length ? { fields: fields.join(',') } : undefined,
    });
    return data;
  }

  /**
   * Fetch one issue requesting only the dev fields, flattened to the compact shape.
   * The embedded comment field paginates, so if it was truncated we fetch the full
   * comment thread separately — the team relies on comments, so none are dropped.
   */
  async getIssueSlim(key: string): Promise<SlimIssue> {
    const issue = await this.getIssue(key, [...DEV_FIELDS]);
    const slim = toSlimIssue(issue);
    // Jira's requested comment field has this pagination shape; keep arbitrary issue fields public.
    const cf = issue.fields.comment as { total?: number; comments?: unknown[] } | undefined;
    if (cf && (cf.total ?? 0) > (cf.comments?.length ?? 0)) {
      const all = await this.getComments(key);
      slim.comments = all.map(toSlimComment);
    }
    return slim;
  }

  /** Fetch every comment on an issue, following pagination (startAt/total). */
  async getComments(key: string): Promise<JiraComment[]> {
    const out: JiraComment[] = [];
    let startAt = 0;
    for (;;) {
      const { data } = await this.http.get<{ comments: JiraComment[]; total: number }>(
        `/issue/${encodeURIComponent(key)}/comment`,
        { params: { startAt, maxResults: 100 } },
      );
      out.push(...data.comments);
      startAt += data.comments.length;
      if (data.comments.length === 0 || startAt >= data.total) break;
    }
    return out;
  }

  /** Fetch a single oldest-first page of an issue's changelog. */
  async getChangelogPage(
    key: string,
    opts: { startAt?: number; maxResults?: number } = {},
  ): Promise<JiraChangelogPage> {
    const { data } = await this.http.get<JiraChangelogPage>(`/issue/${encodeURIComponent(key)}/changelog`, {
      params: { startAt: opts.startAt ?? 0, maxResults: opts.maxResults ?? CHANGELOG_PAGE_SIZE },
    });
    return data;
  }

  /**
   * Fetch an issue's changelog newest-first without draining its full history.
   * Uses a tail-jump when unfiltered and a bounded backward scan when `fields` is set.
   */
  async getChangelogs(key: string, opts: GetChangelogsOptions = {}): Promise<GetChangelogsResult> {
    const limit = opts.limit ?? DEFAULT_CHANGELOG_LIMIT;
    const startOffset = opts.startOffset ?? 0;
    const fields = opts.fields;
    const maxPages = opts.maxPages ?? MAX_CHANGELOG_SCAN_PAGES;

    const page0 = await this.getChangelogPage(key, { startAt: 0, maxResults: CHANGELOG_PAGE_SIZE });
    const total = page0.total ?? page0.values.length;
    if (total === 0 || startOffset >= total) {
      return { entries: [], total, hasMore: false };
    }

    if (!fields || fields.length === 0) {
      const windowEnd = Math.max(0, total - startOffset);
      const windowStart = Math.max(0, windowEnd - limit);
      let entries: JiraChangelogEntry[];
      if (windowEnd <= page0.values.length) {
        entries = page0.values.slice(windowStart, windowEnd).reverse();
      } else {
        const tailPage = await this.getChangelogPage(key, {
          startAt: windowStart,
          maxResults: windowEnd - windowStart,
        });
        entries = [...tailPage.values].reverse();
      }
      const hasMore = windowStart > 0;
      return {
        entries,
        total,
        hasMore,
        ...(hasMore ? { nextOffset: total - windowStart } : {}),
      };
    }

    const wanted = new Set(fields.map((f) => f.toLowerCase()));
    const collected: JiraChangelogEntry[] = [];
    let chunkEnd = total - startOffset;
    let scannedTo = chunkEnd;
    let pagesScanned = 0;

    while (chunkEnd > 0 && collected.length < limit && pagesScanned < maxPages) {
      const chunkStart = Math.max(0, chunkEnd - CHANGELOG_PAGE_SIZE);
      const chunk =
        chunkEnd <= page0.values.length
          ? page0.values.slice(chunkStart, chunkEnd)
          : (await this.getChangelogPage(key, { startAt: chunkStart, maxResults: chunkEnd - chunkStart })).values;
      pagesScanned += 1;

      for (let i = chunk.length - 1; i >= 0; i--) {
        scannedTo = chunkStart + i;
        const matched = filterChangelogEntry(chunk[i], wanted);
        if (matched) {
          collected.push(matched);
          if (collected.length >= limit) break;
        }
      }
      if (collected.length >= limit) break;
      scannedTo = chunkStart;
      chunkEnd = chunkStart;
    }

    const hasMore = scannedTo > 0;
    const scanCapped = hasMore && collected.length < limit && pagesScanned >= maxPages;
    return {
      entries: collected,
      total,
      hasMore,
      ...(hasMore ? { nextOffset: total - scannedTo } : {}),
      ...(scanCapped ? { scanCapped: true } : {}),
    };
  }

  /** JQL search returning compact dev-shaped issues (narrow fields + flattened). */
  async searchSlim(jql: string, opts: { maxResults?: number; nextPageToken?: string } = {}): Promise<SlimIssue[]> {
    const res = await this.search(jql, { ...opts, fields: [...DEV_FIELDS] });
    return res.issues.map((issue) => toSlimIssue(issue));
  }

  /**
   * Search every page of a JQL query, following `nextPageToken` until `isLast`.
   * `max` caps the total returned (safety valve for huge result sets).
   */
  async searchAll(
    jql: string,
    opts: { fields?: string[]; pageSize?: number; max?: number } = {},
  ): Promise<JiraIssue[]> {
    const out: JiraIssue[] = [];
    let token: string | undefined;
    for (;;) {
      const res = await this.search(jql, {
        fields: opts.fields,
        maxResults: opts.pageSize ?? 100,
        nextPageToken: token,
      });
      out.push(...res.issues);
      if (opts.max && out.length >= opts.max) return out.slice(0, opts.max);
      token = res.nextPageToken;
      if (res.isLast || !token || res.issues.length === 0) break;
    }
    return out;
  }

  /** searchAll returning compact dev-shaped issues. */
  async searchAllSlim(jql: string, opts: { pageSize?: number; max?: number } = {}): Promise<SlimIssue[]> {
    const issues = await this.searchAll(jql, { ...opts, fields: [...DEV_FIELDS] });
    return issues.map((issue) => toSlimIssue(issue));
  }

  /**
   * Search issues with JQL via the enhanced /search/jql endpoint (the legacy /search
   * was removed — Atlassian CHANGE-2046). Pagination is cursor-based: pass the returned
   * `nextPageToken` to fetch the next page; `isLast` signals the end.
   */
  async search(
    jql: string,
    opts: { fields?: string[]; maxResults?: number; nextPageToken?: string } = {},
  ): Promise<SearchResult> {
    const { data } = await this.http.post<SearchResult>('/search/jql', {
      jql,
      fields: opts.fields ?? ['summary', 'status', 'assignee'],
      maxResults: opts.maxResults ?? 50,
      ...(opts.nextPageToken ? { nextPageToken: opts.nextPageToken } : {}),
    });
    return data;
  }

  /** Create an issue. `fields` is the raw Jira fields object (projectKey/issueType are convenience args). */
  async createIssue(input: {
    projectKey: string;
    issueType: string;
    summary: string;
    description?: string;
    fields?: Record<string, unknown>;
  }): Promise<JiraIssue> {
    const fields: Record<string, unknown> = {
      project: { key: input.projectKey },
      issuetype: { name: input.issueType },
      summary: input.summary,
      ...(input.description ? { description: toAdf(input.description) } : {}),
      ...input.fields,
    };
    const { data } = await this.http.post<JiraIssue>('/issue', { fields });
    return data;
  }

  /** Update arbitrary fields on an issue. Returns nothing on success (204). */
  async updateIssue(key: string, fields: Record<string, unknown>): Promise<void> {
    await this.http.put(`/issue/${encodeURIComponent(key)}`, { fields });
  }

  /** Add a comment, returning a CommentAck (Atlassian Document Format built from `body` per `format`, see `toCommentBody`; `wiki` sends the string as written to REST v2). Pass `parentId` to reply in that comment's thread (not with `wiki`). */
  async addComment(key: string, body: string, parentId?: string, format: CommentFormat = 'text'): Promise<CommentAck> {
    const path = `/issue/${encodeURIComponent(key)}/comment`;
    if (format === 'wiki') {
      if (parentId) {
        throw new Error('format "wiki" cannot be combined with parentId: wiki comments are top-level only.');
      }
      const { data } = await this.http.post(path, { body }, this.wikiConfig());
      return toCommentAck(data, key, this.baseUrl);
    }
    const { data } = await this.http.post(path, {
      body: toCommentBody(body, format),
      ...(parentId ? { parentId } : {}),
    });
    return toCommentAck(data, key, this.baseUrl);
  }

  /** Replace an existing comment's body, returning a CommentAck (Atlassian Document Format built from `body` per `format`, see `toCommentBody`; `wiki` sends the string as written to REST v2). */
  async updateComment(
    key: string,
    commentId: string,
    body: string,
    format: CommentFormat = 'text',
  ): Promise<CommentAck> {
    const path = `/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`;
    const { data } =
      format === 'wiki'
        ? await this.http.put(path, { body }, this.wikiConfig())
        : await this.http.put(path, { body: toCommentBody(body, format) });
    return toCommentAck(data, key, this.baseUrl);
  }

  /** Per-request config that sends a wiki-markup comment to REST v2, which takes `body` as a string; auth, headers, timeout and retry stay the instance's. */
  private wikiConfig() {
    return { baseURL: `${this.baseUrl}/rest/api/2` };
  }

  /** Delete a comment by issue key and comment id. Returns nothing on success (204). */
  async deleteComment(key: string, commentId: string): Promise<void> {
    await this.http.delete(`/issue/${encodeURIComponent(key)}/comment/${encodeURIComponent(commentId)}`);
  }

  /** List the transitions available from the issue's current status (id, name, destination status name). */
  async listTransitions(key: string): Promise<JiraTransition[]> {
    const { data } = await this.http.get<{ transitions: RawJiraTransition[] }>(
      `/issue/${encodeURIComponent(key)}/transitions`,
    );
    return data.transitions.map(toSlimTransition);
  }

  /**
   * Move an issue to a new status by transition id (see listTransitions). Optionally
   * set fields (e.g. resolution) and/or add a comment as part of the same transition.
   */
  async transitionIssue(
    key: string,
    transitionId: string,
    opts: { comment?: string; fields?: Record<string, unknown> } = {},
  ): Promise<void> {
    const body: Record<string, unknown> = { transition: { id: transitionId } };
    if (opts.fields) body.fields = opts.fields;
    if (opts.comment) body.update = { comment: [{ add: { body: toAdf(opts.comment) } }] };
    await this.http.post(`/issue/${encodeURIComponent(key)}/transitions`, body);
  }

  /** Assign an issue to an accountId, or pass null to unassign. */
  async assignIssue(key: string, accountId: string | null): Promise<void> {
    await this.http.put(`/issue/${encodeURIComponent(key)}/assignee`, { accountId });
  }

  /** Assign an issue to the authenticated user; returns that user. */
  async assignToMe(key: string): Promise<JiraUser> {
    const me = await this.whoami();
    await this.assignIssue(key, me.accountId);
    return me;
  }

  /** Search for users by display name or email (uses GET /rest/api/3/user/search); returns accountId, displayName, and active/emailAddress when Jira gives them. */
  async searchUsers(query: string): Promise<JiraUser[]> {
    const { data } = await this.http.get<RawJiraUser[]>('/user/search', {
      params: { query },
    });
    return data.map((u) => toSlimUser(u, { details: true }));
  }

  /** List a project's components (id + name) — the valid values for an issue's Components field. */
  async listProjectComponents(projectKey: string): Promise<JiraComponent[]> {
    const { data } = await this.http.get<JiraComponent[]>(`/project/${encodeURIComponent(projectKey)}/components`);
    return data.map((c) => ({ id: c.id, name: c.name }));
  }

  /** List the available issue link types (id, name + inward/outward labels). */
  async listIssueLinkTypes(): Promise<IssueLinkType[]> {
    const { data } = await this.http.get<{ issueLinkTypes: RawJiraLinkType[] }>('/issueLinkType');
    return data.issueLinkTypes.map(toSlimLinkType);
  }

  /**
   * Link two issues. `type` is a link type name (e.g. "Blocks", "Relates").
   * inwardKey is the "from" side, outwardKey the "to" side per the type's semantics
   * (e.g. type "Blocks": inward "is blocked by" outward — inwardKey blocks outwardKey).
   */
  async linkIssues(input: { type: string; inwardKey: string; outwardKey: string; comment?: string }): Promise<void> {
    await this.http.post('/issueLink', {
      type: { name: input.type },
      inwardIssue: { key: input.inwardKey },
      outwardIssue: { key: input.outwardKey },
      ...(input.comment ? { comment: { body: toAdf(input.comment) } } : {}),
    });
  }

  /**
   * Download an attachment's content and return it as base64.
   * Steps: (1) fetch metadata (filename, mimeType, size), (2) download raw bytes.
   * Over MAX_INLINE_ATTACHMENT_BYTES the download is skipped and `contentBase64` is absent.
   */
  async getAttachmentContent(
    attachmentId: string,
  ): Promise<{ id: string; filename: string; mimeType: string; size: number; contentBase64?: string }> {
    // First get attachment metadata
    const { data: meta } = await this.http.get<{
      id: string;
      filename: string;
      mimeType: string;
      size: number;
    }>(`/attachment/${encodeURIComponent(attachmentId)}`);

    if (meta.size > MAX_INLINE_ATTACHMENT_BYTES) {
      return { id: meta.id, filename: meta.filename, mimeType: meta.mimeType, size: meta.size };
    }

    // Download the raw file bytes (follows redirect to CDN automatically)
    const response = await this.http.get<ArrayBuffer>(`/attachment/content/${encodeURIComponent(attachmentId)}`, {
      responseType: 'arraybuffer',
    });

    const raw = Buffer.from(response.data);
    const size = meta.size ?? raw.length;
    const base = { id: meta.id, filename: meta.filename, mimeType: meta.mimeType, size };
    // Jira's reported size can be missing; the downloaded length is the final word.
    if (raw.length > MAX_INLINE_ATTACHMENT_BYTES) return base;
    return { ...base, contentBase64: raw.toString('base64') };
  }

  /**
   * Upload files to an issue in one multipart request. The multipart and `no-check` headers are set
   * per request: the instance default would make axios send the FormData as JSON.
   */
  async addAttachments(key: string, files: AttachmentUpload[]): Promise<AddedAttachment[]> {
    const form = new FormData();
    for (const file of files) {
      form.append('file', new Blob([file.content], { type: file.mimeType }), file.filename);
    }
    const { data } = await this.http.post<AddedAttachment[]>(`/issue/${encodeURIComponent(key)}/attachments`, form, {
      headers: { 'Content-Type': 'multipart/form-data', 'X-Atlassian-Token': 'no-check' },
    });
    return data.map(({ id, filename, size, mimeType }) => ({ id, filename, size, mimeType }));
  }
}

/** An attachment upload is never retried: a dropped connection may already have created it. */
function isAttachmentUpload(config: { method?: string; url?: string }): boolean {
  return config.method?.toLowerCase() === 'post' && !!config.url?.endsWith('/attachments');
}

/** Wrap a plain string as a minimal Atlassian Document Format (ADF) doc. */
function toAdf(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

/** Like toAdf, but turns `[~accountid:<id>]` tokens into ADF mention nodes. */
function toCommentAdf(text: string) {
  const content = splitMentions(text);
  if (!content.length) return toAdf(text);
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content }] };
}

const ADF_DOCUMENT_SHAPE = '{"type":"doc","version":1,"content":[...]}';

/** Parse a JSON string into an ADF document, checking only its outer shape. */
function parseAdfDocument(body: string): AdfDocument {
  let doc: Partial<AdfDocument> | null;
  try {
    doc = JSON.parse(body);
  } catch {
    throw new Error(`Invalid ADF body: not valid JSON, expected ${ADF_DOCUMENT_SHAPE}.`);
  }
  if (doc?.type !== 'doc' || doc.version !== 1 || !Array.isArray(doc.content)) {
    throw new Error(`Invalid ADF body: expected a document like ${ADF_DOCUMENT_SHAPE}.`);
  }
  return doc as AdfDocument;
}

/** Build a comment's ADF body: `text` wraps the string (mention tokens only), `markdown` converts it, `adf` passes a validated document through. */
function toCommentBody(body: string, format: Exclude<CommentFormat, 'wiki'>) {
  if (format === 'markdown') return markdownToAdf(body);
  if (format === 'adf') return parseAdfDocument(body);
  return toCommentAdf(body);
}

/** Keep only changelog items matching `wanted` (lowercased field or fieldId), or return null if none match. */
function filterChangelogEntry(entry: JiraChangelogEntry, wanted: Set<string>): JiraChangelogEntry | null {
  if (!Array.isArray(entry.items)) return null;
  const items = entry.items.filter(
    (item) => wanted.has(item.field.toLowerCase()) || (item.fieldId != null && wanted.has(item.fieldId.toLowerCase())),
  );
  return items.length > 0 ? { ...entry, items } : null;
}

/** Turn an axios error into a concise, readable message (status + Jira error body). */
export function describeError(err: unknown): string {
  if (isAxiosError(err)) {
    const status = err.response?.status;
    const data = err.response?.data as { errorMessages?: string[]; errors?: Record<string, string> } | undefined;
    const detail =
      data?.errorMessages?.join('; ') ||
      (data?.errors &&
        Object.entries(data.errors)
          .map(([k, v]) => `${k}: ${v}`)
          .join('; ')) ||
      err.message;
    return `Jira API error${status ? ` (${status})` : ''}: ${detail}`;
  }
  return err instanceof Error ? err.message : String(err);
}
