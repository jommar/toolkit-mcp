import { stat } from 'node:fs/promises';
import os from 'node:os';
import { ProtocolErrorCode, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  conversationSummary,
  readFeedPages,
  type FeedEntry,
  type FeedPage,
} from '../../services/slack/activity-feed.js';
import { describeFailure } from '../../services/slack/batch-runner.js';
import { readToken, slackPaths, type TokenRecord } from '../../services/slack/credential-store.js';
import { matchesWorkspace, resolveLink, type ResolvedLink } from '../../services/slack/link-resolver.js';
import { buildPermalink, cleanText, isSlackTs, type RawMessage } from '../../services/slack/slack-model.js';
import type { SlackClient, SlackResponse, SlackUser } from '../../services/slack/slack-client.js';
import { inspectUploadFile, openHashedStream } from '../../services/slack/upload-source.js';
import type { WriteGate } from './write-gate.js';

const MAX_WRITE_ITEMS = 10;
const WORKSPACE_CHANGED_MESSAGE =
  'The connected workspace changed after this was previewed, so nothing was sent. ' +
  'Preview the items again with slack_prepare_write.';
const CONVERSATION_ID = /^[CDG][A-Z0-9]+$/;
const USER_MENTION = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const USERGROUP_MENTION = /<!subteam\^([A-Z0-9]+)(?:\|([^>]+))?>/g;
const BROADCAST_MENTION = /<!(here|channel|everyone)(?:\|[^>]*)?>/g;
const MAX_ACTIVITY_IDS = 10;
const ACTIVITY_ID = /^[A-Za-z0-9_.-]+$/;
const FEED_PAGES_READ = 3;
const FIRST_LINE_CHARS = 300;
// conversations.replies does not count the root toward the limit, so 2 leaves room for the reply asked for.
const SINGLE_MESSAGE_READ_LIMIT = 2;
// The feed types activity.markRead was verified or kept for; threads and reactions have no captured mark method.
const MARKABLE_TYPES: ReadonlySet<string> = new Set(['at_user', 'at_channel', 'keyword']);
export const APP_LOGIN_NEXT_STEP = 'Connect Slack in dev-dashboard, then run slack_logout and slack_login.';

const refField = z.string().max(64).optional().describe('Caller reference, echoed in the preview and the result.');
const destinationField = z
  .string()
  .min(1)
  .describe('A conversation id (C, G or D prefix) or a Slack link to a conversation or message.');
const expectedDestinationField = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Required with an id: the channel name, the DM partner's user id or handle, or the other members' handles for a group DM.",
  );
const threadField = z.string().min(1).optional().describe('Thread to reply in: a Slack ts or a message link.');

const actionField = <A extends 'post' | 'react' | 'upload' | 'mark_read'>(action: A) =>
  z.literal(action).describe('The write to make.');

const postItemSchema = z.object({
  action: actionField('post'),
  ref: refField,
  destination: destinationField,
  expected_destination: expectedDestinationField,
  text: z
    .string()
    .min(1)
    .max(40_000)
    .describe(
      'Message text in Slack mrkdwn (*bold*, _italic_, `code`, <url|label>, "•" bullets; not **bold**, # headings or [x](url)), sent with link_names off.',
    ),
  thread: threadField,
  reply_broadcast: z.boolean().optional().describe('Also show a thread reply in the channel.'),
});

const reactItemSchema = z.object({
  action: actionField('react'),
  ref: refField,
  message: z
    .union([
      z.string().min(1).describe('A message link.'),
      z.object({ channel: z.string().min(1), ts: z.string().refine(isSlackTs, 'Expected a Slack ts.') }),
    ])
    .describe('react: a message link, or {channel, ts}.'),
  expected_destination: expectedDestinationField,
  emoji: z.string().min(1).max(100).describe('Emoji name, with or without colons.'),
});

const uploadItemSchema = z.object({
  action: actionField('upload'),
  ref: refField,
  destination: destinationField,
  expected_destination: expectedDestinationField,
  thread: threadField,
  path: z.string().min(1).describe('Absolute path of the file; a symlink is followed and shown.'),
  filename: z.string().min(1).optional().describe('File name in Slack; defaults to the file name.'),
  title: z.string().min(1).optional().describe('File title; defaults to the file name.'),
  comment: z.string().max(40_000).optional().describe('Initial comment posted with the file.'),
});

const markReadItemSchema = z.object({
  action: actionField('mark_read'),
  ref: refField,
  activity_ids: z
    .array(z.string().min(1).max(128))
    .min(1)
    .max(MAX_ACTIVITY_IDS)
    .describe("1 to 10 activity ids of one row from slack_get_activity's activity_ids."),
});

const writeItemSchema = z
  .discriminatedUnion('action', [postItemSchema, reactItemSchema, uploadItemSchema, markReadItemSchema])
  .describe('One write, sent only after its preview is confirmed. Every item may add ref and expected_destination.');

export const slackPrepareWriteSchema = z.object({
  items: z
    .array(writeItemSchema)
    .min(1)
    .max(MAX_WRITE_ITEMS)
    .describe('1 to 10 write items, all sent under one confirmation token.'),
});

export const slackConfirmWriteSchema = z.object({
  confirmation_token: z.string().min(1).describe('The token from slack_prepare_write; sends the previewed items once.'),
});

type WriteItem = z.infer<typeof writeItemSchema>;
type PostItem = z.infer<typeof postItemSchema>;
type ReactItem = z.infer<typeof reactItemSchema>;
type UploadItem = z.infer<typeof uploadItemSchema>;
type MarkReadItem = z.infer<typeof markReadItemSchema>;

export interface FrozenMark {
  key: string;
  type: string;
  feedTs: string;
  version: string;
  latestTs?: string;
}

export type FrozenWrite =
  | {
      action: 'post';
      ref: string;
      channelId: string;
      threadTs?: string;
      text: string;
      replyBroadcast?: boolean;
      teamId: string;
      teamUrl: string;
    }
  | { action: 'react'; ref: string; channelId: string; ts: string; emoji: string; teamId: string; teamUrl: string }
  | {
      action: 'upload';
      ref: string;
      channelId: string;
      threadTs?: string;
      teamId: string;
      resolvedPath: string;
      size: number;
      sha256: string;
      filename: string;
      title: string;
      comment?: string;
    }
  | {
      action: 'mark_read';
      ref: string;
      channelId: string;
      entries: FrozenMark[];
      teamId: string;
      loginKind: 'session';
    };

type MarkWrite = Extract<FrozenWrite, { action: 'mark_read' }>;
type SendableWrite = Exclude<FrozenWrite, MarkWrite>;

export interface WriteToolContext {
  slack: SlackClient;
  gate: WriteGate<FrozenWrite>;
}

interface ItemError {
  code: string;
  message: string;
  retry_after_s?: number;
  slack_code?: string;
  http_status?: number;
  step?: string;
}

interface WriteResult {
  index: number;
  ref: string;
  action: string;
  channel_id: string;
  status: 'ok' | 'error';
  ts?: string;
  file_id?: string;
  permalink?: string;
  marked_ids?: string[];
  unread_after?: boolean | null;
  error?: ItemError;
}

interface Sent {
  ts?: string;
  file_id?: string;
  permalink?: string;
}

type ConversationType = 'public_channel' | 'private_channel' | 'im' | 'mpim';

interface SlackChannel {
  name?: string;
  user?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  is_archived?: boolean;
  is_ext_shared?: boolean;
  is_member?: boolean;
  num_members?: number;
  topic?: { value?: string };
  purpose?: { value?: string };
}

interface Participant {
  user_id: string;
  display_name: string;
}

interface Destination {
  type: ConversationType;
  name?: string;
  participants?: Participant[];
  is_private?: boolean;
  is_ext_shared?: boolean;
  is_member?: boolean;
  member_count?: number;
  topic?: string;
  purpose?: string;
  thread_root?: { ts: string; author_name?: string; first_line: string };
}

interface Mention {
  kind: 'user' | 'usergroup' | 'broadcast';
  id: string;
  display_name: string;
}

interface Place {
  channelId: string;
  root?: string;
}

interface Prepared {
  preview: Record<string, unknown>;
  frozen?: FrozenWrite;
}

interface PrepareScope {
  slack: SlackClient;
  token: TokenRecord;
  lookupUser: (id: string) => Promise<SlackUser>;
  recentFeed: () => Promise<Map<string, FeedEntry>>;
}

interface ConfirmScope {
  slack: SlackClient;
  token: TokenRecord;
  recentFeed: () => Promise<Map<string, FeedEntry>>;
}

type ChannelResponse = SlackResponse & { channel: SlackChannel };
type UserResponse = SlackResponse & { user: SlackUser };
type RepliesResponse = SlackResponse & { messages: RawMessage[] };
type MembersResponse = SlackResponse & { members: string[] };
type CompletedUploadResponse = SlackResponse & { files?: Array<{ permalink?: string }> };

export const slackPrepareWriteHandler = (context: WriteToolContext) => async (args: unknown) => {
  const { items } = slackPrepareWriteSchema.parse(args);
  const marks = items.some((item) => item.action === 'mark_read');
  if (marks && items.some((item) => item.action !== 'mark_read')) {
    throw callError('mixed_actions', 'mark_read items cannot share a preview with post, react or upload items.');
  }
  for (const item of items) requireExpectedForConversationId(item);

  const token = await connectedWorkspace();
  if (marks && !token.cookie) {
    throw callError(
      'unsupported_login',
      `Activity items are marked read only through a web session. ${APP_LOGIN_NEXT_STEP}`,
    );
  }
  const scope: PrepareScope = {
    slack: context.slack,
    token,
    lookupUser: createUserLookup(context.slack),
    recentFeed: createFeedRead(context.slack),
  };
  const prepared: Prepared[] = [];
  for (const [index, item] of items.entries()) {
    prepared.push(await prepareItem(item, index, scope));
  }

  const writes = prepared.flatMap(({ frozen }) => (frozen ? [frozen] : []));
  const previews = prepared.map(({ preview }) => preview);
  if (writes.length !== prepared.length) return jsonResult({ items: previews });
  return jsonResult({ ...context.gate.issue(writes), items: previews });
};

export const slackConfirmWriteHandler = (context: WriteToolContext) => async (args: unknown) => {
  const { confirmation_token } = slackConfirmWriteSchema.parse(args);
  const token = await connectedWorkspace();
  const scope: ConfirmScope = { slack: context.slack, token, recentFeed: createFeedRead(context.slack) };
  const outcome = await context.gate.redeem(confirmation_token, (write, index) => sendWrite(write, index, scope));
  const results = outcome.already_sent
    ? withUnknownUnreadAfter(outcome.results)
    : await withUnreadAfter(context.slack, outcome.results);
  return jsonResult({ ...outcome, results });
};

function jsonResult(body: unknown): { content: Array<{ type: 'text'; text: string }> } {
  return { content: [{ type: 'text', text: JSON.stringify(body) }] };
}

function callError(code: string, sentence: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `slack.${code}: ${sentence}`);
}

function itemError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function toItemError(error: unknown): ItemError {
  const { slack_code, http_status, step } = (error ?? {}) as Record<string, unknown>;
  const item: ItemError = { ...describeFailure(error) };
  if (typeof slack_code === 'string') item.slack_code = slack_code;
  if (typeof http_status === 'number') item.http_status = http_status;
  if (typeof step === 'string') item.step = step;
  return item;
}

async function connectedWorkspace(): Promise<TokenRecord> {
  const token = await readToken(slackPaths(os.homedir()));
  if (!token) throw callError('not_connected', 'No Slack account is connected. Run slack_login first.');
  return token;
}

function requireExpectedForConversationId(item: WriteItem): void {
  if (item.action === 'mark_read') return;
  const target = item.action === 'react' ? reactChannelInput(item) : item.destination;
  if (target !== undefined && CONVERSATION_ID.test(target) && item.expected_destination === undefined) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      'expected_destination is required with a conversation id. Give the channel name, the DM partner or ' +
        "the other members' handles for a group DM, or send the Slack link instead.",
    );
  }
}

function reactChannelInput(item: ReactItem): string | undefined {
  return typeof item.message === 'string' ? undefined : item.message.channel;
}

function createUserLookup(slack: SlackClient): (id: string) => Promise<SlackUser> {
  const lookups = new Map<string, Promise<SlackUser>>();
  return (id) => {
    const cached = lookups.get(id);
    if (cached) return cached;
    const lookup = slack.usersInfo({ user: id }).then((response) => (response as UserResponse).user);
    lookups.set(id, lookup);
    return lookup;
  };
}

function createFeedRead(slack: SlackClient): () => Promise<Map<string, FeedEntry>> {
  let read: Promise<Map<string, FeedEntry>> | undefined;
  return () => (read ??= readRecentFeed(slack));
}

function readRecentFeed(slack: SlackClient): Promise<Map<string, FeedEntry>> {
  const reader = {
    activityFeed: async (params: Record<string, unknown>) => (await slack.activityFeed(params)) as FeedPage,
  };
  return readFeedPages(reader, { maxPages: FEED_PAGES_READ });
}

async function prepareItem(item: WriteItem, index: number, scope: PrepareScope): Promise<Prepared> {
  const ref = item.ref ?? String(index);
  try {
    switch (item.action) {
      case 'post':
        return await preparePost(item, index, ref, scope);
      case 'react':
        return await prepareReact(item, index, ref, scope);
      case 'upload':
        return await prepareUpload(item, index, ref, scope);
      case 'mark_read':
        return await prepareMarkRead(item, index, ref, scope);
    }
  } catch (error) {
    return { preview: { index, ref, action: item.action, error: toItemError(error) } };
  }
}

async function preparePost(item: PostItem, index: number, ref: string, scope: PrepareScope): Promise<Prepared> {
  const place = placeOf(item.destination, scope.token);
  const threadTs = reconcileRoots(place.root, threadRootOf(item.thread, scope.token));
  const { destination, warnings } = await describeDestination(
    place.channelId,
    threadTs,
    item.expected_destination,
    scope,
  );
  const mentions = await mentionsIn(item.text, scope);
  return {
    preview: {
      index,
      ref,
      action: 'post',
      destination,
      mentions,
      warnings: [...warnings, ...mentionWarnings(mentions)],
      text_preview: item.text,
      char_count: item.text.length,
    },
    frozen: {
      action: 'post',
      ref,
      channelId: place.channelId,
      threadTs,
      text: item.text,
      replyBroadcast: item.reply_broadcast,
      teamId: scope.token.team_id,
      teamUrl: scope.token.team_url,
    },
  };
}

async function prepareReact(item: ReactItem, index: number, ref: string, scope: PrepareScope): Promise<Prepared> {
  const target = messageTargetOf(item.message, scope.token);
  const { destination, warnings } = await describeDestination(
    target.channelId,
    undefined,
    item.expected_destination,
    scope,
  );
  const emoji = item.emoji.replace(/^:|:$/g, '');
  const teamId = scope.token.team_id;
  const teamUrl = scope.token.team_url;
  return {
    preview: {
      index,
      ref,
      action: 'react',
      destination,
      mentions: [],
      warnings,
      emoji,
      message: {
        channel_id: target.channelId,
        ts: target.ts,
        permalink: buildPermalink({ teamUrl, channelId: target.channelId, ts: target.ts }),
      },
    },
    frozen: { action: 'react', ref, channelId: target.channelId, ts: target.ts, emoji, teamId, teamUrl },
  };
}

async function prepareUpload(item: UploadItem, index: number, ref: string, scope: PrepareScope): Promise<Prepared> {
  const place = placeOf(item.destination, scope.token);
  const threadTs = reconcileRoots(place.root, threadRootOf(item.thread, scope.token));
  const { destination, warnings } = await describeDestination(
    place.channelId,
    threadTs,
    item.expected_destination,
    scope,
  );
  const inspection = await inspectUploadFile(item.path);
  const name = item.filename ?? inspection.name;
  const mentions = await mentionsIn(item.comment ?? '', scope);
  return {
    preview: {
      index,
      ref,
      action: 'upload',
      destination,
      mentions,
      warnings: [...warnings, ...mentionWarnings(mentions)],
      file: { ...inspection, name },
      comment_preview: item.comment,
    },
    frozen: {
      action: 'upload',
      ref,
      channelId: place.channelId,
      threadTs,
      teamId: scope.token.team_id,
      resolvedPath: inspection.resolved_path,
      size: inspection.size,
      sha256: inspection.sha256,
      filename: name,
      title: item.title ?? name,
      comment: item.comment,
    },
  };
}

async function prepareMarkRead(item: MarkReadItem, index: number, ref: string, scope: PrepareScope): Promise<Prepared> {
  if (!item.activity_ids.every((id) => ACTIVITY_ID.test(id))) {
    throw itemError(
      'invalid_id',
      'An activity id holds characters no Slack activity id has. Copy it from slack_get_activity.',
    );
  }
  const activityIds = [...new Set(item.activity_ids)];
  const feed = await scope.recentFeed();
  const resolved = activityIds.map((id) => feed.get(id));
  if (!resolved.every((entry): entry is FeedEntry => entry !== undefined)) {
    throw itemError(
      'not_in_recent_feed',
      'An activity id is not among the 90 newest Activity items. Read slack_get_activity again.',
    );
  }
  const [first] = resolved;
  if (resolved.some((entry) => entry.channel !== first.channel || entry.ts !== first.ts)) {
    throw itemError('target_mismatch', 'The activity ids name different messages; give each message its own item.');
  }
  const markable = resolved.filter((entry) => MARKABLE_TYPES.has(entry.type));
  if (markable.length === 0) {
    throw itemError('kind_not_markable', 'Thread and reaction activity cannot be marked read yet.');
  }
  const skippedIds = resolved.filter((entry) => !MARKABLE_TYPES.has(entry.type)).map((entry) => entry.key);

  const channel = ((await scope.slack.conversationsInfo({ channel: first.channel })) as ChannelResponse).channel;
  const unread = markable.some((entry) => entry.unread);
  const warnings = [
    ...(unread ? [] : ['already_read']),
    ...(channel.is_ext_shared ? ['slack_connect'] : []),
    ...(skippedIds.length > 0 ? ['kind_not_markable'] : []),
  ];
  return {
    preview: {
      index,
      ref,
      action: 'mark_read',
      activity_ids: activityIds,
      count: markable.length,
      kind: markable[0].kind,
      unread,
      channel: { id: first.channel, ...conversationSummary(channel) },
      ts: first.ts,
      link: buildPermalink({ teamUrl: scope.token.team_url, channelId: first.channel, ts: first.ts }),
      first_line: await firstLineOf(markable[0], scope),
      warnings,
      ...(skippedIds.length > 0 ? { skipped_ids: skippedIds } : {}),
    },
    frozen: {
      action: 'mark_read',
      ref,
      channelId: first.channel,
      entries: markable.map(frozenMarkOf),
      teamId: scope.token.team_id,
      loginKind: 'session',
    },
  };
}

// A mention whose thread root was deleted can still be marked; its preview just has no first line.
async function firstLineOf(entry: FeedEntry, scope: PrepareScope): Promise<string> {
  const rootTs = entry.threadTs ?? entry.ts;
  let messages: RawMessage[];
  try {
    ({ messages } = (await scope.slack.conversationsReplies({
      channel: entry.channel,
      ts: rootTs,
      oldest: entry.ts,
      latest: entry.ts,
      inclusive: true,
      limit: SINGLE_MESSAGE_READ_LIMIT,
    })) as RepliesResponse);
  } catch (error) {
    if (rootTs !== entry.ts && (error as { slack_code?: unknown } | null)?.slack_code === 'thread_not_found') return '';
    throw error;
  }
  const message = messages.find((candidate) => candidate.ts === entry.ts);
  if (!message) throw itemError('thread_not_found', 'The message of that activity no longer exists.');
  return cleanText(message.text?.split('\n')[0]).slice(0, FIRST_LINE_CHARS);
}

function frozenMarkOf(entry: FeedEntry): FrozenMark {
  return {
    key: entry.key,
    type: entry.type,
    feedTs: entry.feedTs,
    version: entry.version,
    ...(entry.latestTs ? { latestTs: entry.latestTs } : {}),
  };
}

function linkOf(value: string, token: TokenRecord): ResolvedLink {
  const resolution = resolveLink(value);
  if (!resolution.ok) throw itemError(resolution.error.code, resolution.error.message);
  const check = matchesWorkspace(resolution.link, token);
  if (!check.ok) throw itemError(check.error.code, check.error.message);
  return resolution.link;
}

function rootOf(link: ResolvedLink): string | undefined {
  return link.kind === 'message' ? (link.thread_ts ?? link.ts) : undefined;
}

function placeOf(destination: string, token: TokenRecord): Place {
  if (CONVERSATION_ID.test(destination)) return { channelId: destination };
  const link = linkOf(destination, token);
  if (!link.channel_id || (link.kind !== 'conversation' && link.kind !== 'message')) {
    throw itemError('wrong_link_kind', 'Use a conversation or message link; a user or file link cannot be written to.');
  }
  return { channelId: link.channel_id, root: rootOf(link) };
}

function messageTargetOf(
  message: string | { channel: string; ts: string },
  token: TokenRecord,
): { channelId: string; ts: string } {
  if (typeof message !== 'string') return { channelId: message.channel, ts: message.ts };
  const link = linkOf(message, token);
  if (link.kind !== 'message' || !link.channel_id || !link.ts) {
    throw itemError('wrong_link_kind', 'React to a message link, not a conversation, user or file link.');
  }
  return { channelId: link.channel_id, ts: link.ts };
}

function threadRootOf(thread: string | undefined, token: TokenRecord): string | undefined {
  if (thread === undefined || isSlackTs(thread)) return thread;
  const root = rootOf(linkOf(thread, token));
  if (!root) throw itemError('wrong_link_kind', 'thread must be a Slack ts or a message link.');
  return root;
}

function reconcileRoots(fromDestination: string | undefined, fromThread: string | undefined): string | undefined {
  if (fromDestination && fromThread && fromDestination !== fromThread) {
    throw itemError('target_mismatch', 'The thread and the destination link name different threads.');
  }
  return fromDestination ?? fromThread;
}

async function describeDestination(
  channelId: string,
  threadTs: string | undefined,
  expected: string | undefined,
  scope: PrepareScope,
): Promise<{ destination: Destination; warnings: string[] }> {
  const channel = ((await scope.slack.conversationsInfo({ channel: channelId })) as ChannelResponse).channel;
  if (channel.is_archived) {
    throw itemError('channel_archived', 'That conversation is archived, so nothing can be sent to it.');
  }

  const type = conversationTypeOf(channel);
  const participantIds = await participantIdsOf(channelId, channel, type, scope);
  if (expected !== undefined && !(await expectationHolds(expected, channel, type, participantIds, scope))) {
    throw itemError(
      'target_mismatch',
      'The destination does not match expected_destination. Check it and preview again.',
    );
  }

  const destination: Destination = {
    type,
    name: channel.name,
    participants:
      participantIds.length > 0
        ? await Promise.all(participantIds.map(async (id) => participantOf(id, scope)))
        : undefined,
    is_private: channel.is_private,
    is_ext_shared: channel.is_ext_shared,
    is_member: channel.is_member,
    member_count: channel.num_members,
    topic: channel.topic?.value,
    purpose: channel.purpose?.value,
  };
  if (threadTs !== undefined) destination.thread_root = await threadRootPreview(channelId, threadTs, scope);
  return { destination, warnings: channelWarnings(channel) };
}

function conversationTypeOf(channel: SlackChannel): ConversationType {
  if (channel.is_im) return 'im';
  if (channel.is_mpim) return 'mpim';
  return channel.is_private ? 'private_channel' : 'public_channel';
}

async function participantIdsOf(
  channelId: string,
  channel: SlackChannel,
  type: ConversationType,
  scope: PrepareScope,
): Promise<string[]> {
  if (type === 'im') return channel.user ? [channel.user] : [];
  if (type !== 'mpim') return [];
  const { members } = (await scope.slack.conversationsMembers({ channel: channelId })) as MembersResponse;
  return members.filter((member) => member !== scope.token.user_id);
}

async function participantOf(id: string, scope: PrepareScope): Promise<Participant> {
  return { user_id: id, display_name: displayNameOf(await scope.lookupUser(id), id) };
}

async function expectationHolds(
  expected: string,
  channel: SlackChannel,
  type: ConversationType,
  participantIds: string[],
  scope: PrepareScope,
): Promise<boolean> {
  if (type === 'public_channel' || type === 'private_channel') return stripMarker(expected) === channel.name;

  const wanted = expected
    .split(/[\s,]+/)
    .map(stripMarker)
    .filter(Boolean);
  if (type === 'im') {
    const [partner] = participantIds;
    if (!partner) return false;
    const handle = (await scope.lookupUser(partner)).name;
    return wanted.includes(partner) || (handle !== undefined && wanted.includes(handle));
  }

  const handles = await Promise.all(participantIds.map(async (id) => (await scope.lookupUser(id)).name));
  return sameMembers(wanted, handles);
}

function stripMarker(value: string): string {
  return value.replace(/^[#@]/, '');
}

function sameMembers(wanted: string[], actual: Array<string | undefined>): boolean {
  const wantedSet = new Set(wanted);
  return wantedSet.size === actual.length && actual.every((handle) => handle !== undefined && wantedSet.has(handle));
}

async function threadRootPreview(
  channelId: string,
  ts: string,
  scope: PrepareScope,
): Promise<NonNullable<Destination['thread_root']>> {
  const replies = { channel: channelId, ts, limit: 1 };
  const { messages } = (await scope.slack.conversationsReplies(replies)) as RepliesResponse;
  const [root] = messages;
  if (!root) throw itemError('thread_not_found', 'The thread root does not exist in that conversation.');
  return {
    ts: root.ts,
    author_name: root.user ? displayNameOf(await scope.lookupUser(root.user), root.user) : undefined,
    first_line: cleanText(root.text?.split('\n')[0]),
  };
}

function channelWarnings(channel: SlackChannel): string[] {
  return [
    ...(channel.is_ext_shared ? ['slack_connect'] : []),
    ...(channel.is_member === false ? ['not_a_member'] : []),
  ];
}

function mentionWarnings(mentions: Mention[]): string[] {
  return mentions.some((mention) => mention.kind === 'broadcast') ? ['broadcast_mention'] : [];
}

async function mentionsIn(text: string, scope: PrepareScope): Promise<Mention[]> {
  const mentions: Mention[] = [];
  for (const [, id] of text.matchAll(USER_MENTION)) {
    mentions.push({ kind: 'user', id, display_name: displayNameOf(await scope.lookupUser(id), id) });
  }
  for (const [, id, label] of text.matchAll(USERGROUP_MENTION)) {
    mentions.push({ kind: 'usergroup', id, display_name: label ?? id });
  }
  for (const [, keyword] of text.matchAll(BROADCAST_MENTION)) {
    mentions.push({ kind: 'broadcast', id: keyword, display_name: `@${keyword}` });
  }
  return mentions;
}

function displayNameOf(user: SlackUser, fallback: string): string {
  return user.profile?.display_name || user.profile?.real_name || user.real_name || user.name || fallback;
}

async function sendWrite(write: FrozenWrite, index: number, scope: ConfirmScope): Promise<WriteResult> {
  const base = { index, ref: write.ref, action: write.action, channel_id: write.channelId };
  if (write.teamId !== scope.token.team_id) {
    return {
      ...base,
      status: 'error',
      ...(write.action === 'mark_read' ? { marked_ids: [] } : {}),
      error: { code: 'workspace_changed', message: WORKSPACE_CHANGED_MESSAGE },
    };
  }
  if (write.action === 'mark_read') return markRead(write, base, scope);
  try {
    return { ...base, status: 'ok', ...(await perform(scope.slack, write)) };
  } catch (error) {
    return { ...base, status: 'error', error: toItemError(error) };
  }
}

async function markRead(
  write: MarkWrite,
  base: Pick<WriteResult, 'index' | 'ref' | 'action' | 'channel_id'>,
  scope: ConfirmScope,
): Promise<WriteResult> {
  const markedIds: string[] = [];
  try {
    if (!scope.token.cookie) {
      throw itemError(
        'unsupported_login',
        `The Slack login changed to an app login after this was previewed, so nothing was marked. ${APP_LOGIN_NEXT_STEP}`,
      );
    }
    const feed = await scope.recentFeed();
    for (const mark of write.entries) assertMarkUnchanged(mark, feed.get(mark.key));
    for (const mark of write.entries) {
      await scope.slack.markActivity({ type: mark.type, feed_ts: mark.feedTs, key: mark.key });
      markedIds.push(mark.key);
    }
    return { ...base, status: 'ok', marked_ids: markedIds };
  } catch (error) {
    return { ...base, status: 'error', marked_ids: markedIds, error: toItemError(error) };
  }
}

function assertMarkUnchanged(mark: FrozenMark, current: FeedEntry | undefined): void {
  if (!current) {
    throw itemError(
      'not_in_recent_feed',
      'The activity left the 90 newest Activity items, so nothing of it was marked.',
    );
  }
  if (current.feedTs !== mark.feedTs || current.version !== mark.version || current.latestTs !== mark.latestTs) {
    throw itemError(
      'changed',
      'New activity arrived after the preview, so nothing of it was marked. Preview it again.',
    );
  }
}

function isMarked<R>(result: R): result is R & WriteResult {
  const candidate = result as Partial<WriteResult>;
  return candidate.action === 'mark_read' && candidate.status === 'ok';
}

async function withUnreadAfter<R>(slack: SlackClient, results: R[]): Promise<R[]> {
  if (!results.some(isMarked)) return results;
  const feed = await readRecentFeed(slack).catch(() => undefined);
  return results.map((result) =>
    isMarked(result) ? { ...result, unread_after: unreadAfter(result.marked_ids ?? [], feed) } : result,
  );
}

// A repeat confirm marks nothing, so it spends no feed read on an answer it did not change.
function withUnknownUnreadAfter<R>(results: R[]): R[] {
  return results.map((result) => (isMarked(result) ? { ...result, unread_after: null } : result));
}

function unreadAfter(keys: string[], feed: Map<string, FeedEntry> | undefined): boolean | null {
  const entries = keys.map((key) => feed?.get(key));
  if (!entries.every((entry): entry is FeedEntry => entry !== undefined)) return null;
  return entries.some((entry) => entry.unread);
}

async function perform(slack: SlackClient, write: SendableWrite): Promise<Sent> {
  switch (write.action) {
    case 'post': {
      const response = await slack.postMessage({
        channel: write.channelId,
        text: write.text,
        thread_ts: write.threadTs,
        reply_broadcast: write.replyBroadcast,
        link_names: false,
      });
      const ts = response.ts as string;
      return { ts, permalink: buildPermalink({ teamUrl: write.teamUrl, channelId: write.channelId, ts }) };
    }
    case 'react': {
      await slack.addReaction({ channel: write.channelId, timestamp: write.ts, name: write.emoji });
      return {
        ts: write.ts,
        permalink: buildPermalink({ teamUrl: write.teamUrl, channelId: write.channelId, ts: write.ts }),
      };
    }
    case 'upload':
      return uploadFile(slack, write);
  }
}

async function uploadFile(slack: SlackClient, write: Extract<FrozenWrite, { action: 'upload' }>): Promise<Sent> {
  await assertUnchanged(write);
  const { upload_url, file_id } = await atStep('get_upload_url', () =>
    slack.getUploadUrl({ filename: write.filename, length: write.size }),
  );

  const { stream, sha256 } = await openHashedStream(write.resolvedPath);
  await atStep('send_bytes', () => slack.sendUploadBytes(upload_url, stream, write.size));
  if ((await sha256) !== write.sha256) {
    throw itemError('file_changed', 'The file changed after the preview, so the upload was not completed.');
  }

  const completed = (await atStep('complete_upload', () =>
    slack.completeUpload({
      files: [{ id: file_id, title: write.title }],
      channel_id: write.channelId,
      thread_ts: write.threadTs,
      initial_comment: write.comment,
    }),
  )) as CompletedUploadResponse;
  return { file_id, permalink: completed.files?.[0]?.permalink };
}

async function assertUnchanged(write: Extract<FrozenWrite, { action: 'upload' }>): Promise<void> {
  const current = await stat(write.resolvedPath).catch(() => undefined);
  if (!current?.isFile() || current.size !== write.size) {
    throw itemError('file_changed', 'The file changed or went missing after the preview, so nothing was uploaded.');
  }
}

async function atStep<T>(step: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw uploadRejected(step, error);
  }
}

function uploadRejected(step: string, error: unknown): Error {
  const failure = toItemError(error);
  return Object.assign(new Error(failure.message), { ...failure, code: 'upload_rejected', step });
}
