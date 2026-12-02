import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  conversationSummary,
  FEED_MODE,
  FEED_TYPES,
  parseFeedItem,
  splitFeed,
  type ConversationFlags,
  type FeedPage,
  type FeedRow,
} from '../../services/slack/activity-feed.js';
import { decodeCursor, encodeCursor } from '../../services/slack/page-cursor.js';
import { buildPermalink, cleanText, slackTsToIso, type RawMessage } from '../../services/slack/slack-model.js';
import type { SlackResponse, SlackUser } from '../../services/slack/slack-client.js';
import type { TokenRecord } from '../../services/slack/credential-store.js';
import { callError, connectedTeam, jsonResult, type ReadToolContext } from './read-tools.js';
import { APP_LOGIN_NEXT_STEP } from './write-tools.js';

const TOOL = 'slack_get_activity';
const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_TEXT_CHARS = 300;
const ITEM_READ_BUDGET = 24;
const CHANNEL_READ_BUDGET = 10;
const PARENT_READ_BUDGET = 6;
const READS_IN_FLIGHT = 5;
// conversations.replies does not count the root toward the limit, so 2 leaves room for the reply asked for.
const REPLY_READ_LIMIT = 2;
const SESSION_REJECTED = 'session_rejected';
const SESSION_NEXT_STEP = 'Run slack_logout, then slack_login.';
const TAB_KINDS: Record<Exclude<ActivityTab, 'all'>, FeedRow['kind']> = {
  mentions: 'mention',
  threads: 'thread',
  reactions: 'reaction',
};

export type ActivityTab = 'all' | 'mentions' | 'threads' | 'reactions';
export type ActivityField = 'text' | 'author_name' | 'channel_name';
type PartialReason = 'budget' | 'parent_budget' | 'rate_limited' | 'unreadable' | 'unrecognized';
type Shaped = Record<string, unknown>;

export interface ActivityArgs {
  tab?: ActivityTab;
  unread_only?: boolean;
  limit?: number;
  cursor?: string;
  fields?: ActivityField[];
  max_text_chars?: number;
}

interface RepliesBody {
  messages?: RawMessage[];
}

interface ChannelSummary {
  type: string;
  name?: string;
}

interface ItemState {
  row: FeedRow;
  hydrated: boolean;
  message?: RawMessage;
  // Set once the root is known: from the feed, or for a reaction from its own read.
  parentTs?: string;
  parentKnown: boolean;
}

interface ActivityRun {
  ctx: ReadToolContext;
  partial: Set<PartialReason>;
  stopped: boolean;
  fatal?: unknown;
  itemReadsLeft: number;
  roots: Map<string, RawMessage>;
  goneRoots: Set<string>;
}

/** Reads one page of the Activity feed with each item's message, channel and thread parent, inside fixed budgets. */
export function slackGetActivityHandler(ctx: ReadToolContext) {
  return async (args: ActivityArgs): Promise<CallToolResult> => {
    const team = await connectedTeam(ctx);
    if (!team.cookie) {
      throw callError(
        'unsupported_login',
        'The Activity feed is read only through a web session; an app login cannot read it.',
        APP_LOGIN_NEXT_STEP,
      );
    }
    const tab = args.tab ?? 'all';
    const unreadOnly = args.unread_only ?? true;
    const fields = args.fields ?? [];
    const target = JSON.stringify({ tab, unread_only: unreadOnly });
    const position = args.cursor === undefined ? undefined : cursorPosition(args.cursor, target);
    const run: ActivityRun = {
      ctx,
      partial: new Set(),
      stopped: false,
      itemReadsLeft: ITEM_READ_BUDGET,
      roots: new Map(),
      goneRoots: new Set(),
    };

    const [page, unreadMentions] = await Promise.all([
      readFeedPage(ctx, args.limit ?? DEFAULT_LIMIT, position),
      readMentionCount(run),
    ]);
    const rawItems = Array.isArray(page.items) ? page.items : [];
    const entries = rawItems.flatMap((raw) => parseFeedItem(raw) ?? []);
    if (rawItems.length > 0 && entries.length === 0) run.partial.add('unrecognized');

    const feedOrder = new Map(entries.map((entry, index): [string, number] => [entry.key, index]));
    const split = splitFeed(entries.filter((entry) => tab === 'all' || entry.kind === TAB_KINDS[tab]));
    const rows = [...split.mentions, ...split.threads, ...split.reactions]
      .filter((row) => !unreadOnly || row.unread)
      .sort((a, b) => feedOrder.get(a.key)! - feedOrder.get(b.key)!);

    const states = rows.map(initialState);
    await pooled(states.map((state) => () => readItem(run, state)));
    rejectWhenSessionEnded(run);
    const channels = await readChannels(run, rows);
    rejectWhenSessionEnded(run);
    await readReactionParents(run, states);
    rejectWhenSessionEnded(run);

    const people = fields.includes('author_name') && !run.stopped ? await directory(ctx) : undefined;
    const shape = { team, fields, maxTextChars: args.max_text_chars ?? DEFAULT_MAX_TEXT_CHARS, people, channels, run };
    const next = page.response_metadata?.next_cursor || undefined;
    return jsonResult({
      fetched_at: new Date(ctx.now()).toISOString(),
      items: states.map((state) => shapeItem(state, shape)),
      hasMore: Boolean(next),
      ...(next ? { nextPageToken: encodeCursor(TOOL, { target, position: next }) } : {}),
      unreadMentions,
      partial: [...run.partial],
      dropped: rawItems.length - entries.length,
    });
  };
}

function cursorPosition(cursor: string, target: string): string | undefined {
  const decoded = decodeCursor(TOOL, cursor, target);
  if (!decoded.ok) throw callError('invalid_cursor', decoded.error.message, 'Call again without a cursor.');
  return decoded.payload.position;
}

async function readFeedPage(ctx: ReadToolContext, limit: number, cursor: string | undefined): Promise<FeedPage> {
  try {
    return (await ctx.slack.activityFeed({
      types: FEED_TYPES,
      mode: FEED_MODE,
      limit,
      ...(cursor ? { cursor } : {}),
    })) as FeedPage;
  } catch (error) {
    throw readCallError(error);
  }
}

// Slack's own mention badge: the unread at_user, at_channel and keyword counts, positive finite numbers only.
async function readMentionCount(run: ActivityRun): Promise<number | null> {
  let body: SlackResponse;
  try {
    body = await run.ctx.slack.clientCounts({ include_all_channels: true });
  } catch (error) {
    if (isRateLimit(error) || codeOf(error) === SESSION_REJECTED) throw readCallError(error);
    run.partial.add('unreadable');
    return null;
  }
  const counts = (body.activity_v2 ?? {}) as Record<string, unknown>;
  return ['at_user', 'at_channel', 'keyword'].reduce((sum, type) => {
    const value = counts[type];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? sum + value : sum;
  }, 0);
}

function initialState(row: FeedRow): ItemState {
  const threaded = row.threadTs !== undefined && row.threadTs !== row.ts;
  return {
    row,
    hydrated: false,
    parentTs: threaded ? row.threadTs : undefined,
    // A reaction never carries its message's thread, so its parent is unknown until its own read.
    parentKnown: row.kind !== 'reaction',
  };
}

async function readItem(run: ActivityRun, state: ItemState): Promise<void> {
  const { row } = state;
  const asked = state.parentTs ?? row.ts;
  let messages = await budgetedItemRead(run, {
    channel: row.channel,
    ts: asked,
    oldest: row.ts,
    latest: row.ts,
    inclusive: true,
    limit: REPLY_READ_LIMIT,
  });
  if (messages === 'thread_not_found' && asked !== row.ts) {
    run.goneRoots.add(rootKey(row.channel, asked));
    messages = await budgetedItemRead(run, { channel: row.channel, ts: row.ts, inclusive: true, limit: 1 });
  }
  if (messages === 'thread_not_found') run.partial.add('unreadable');
  if (!Array.isArray(messages)) return;
  const message = messages.find((candidate) => candidate.ts === row.ts);
  if (!message) return;
  state.hydrated = true;
  state.message = message;
  if (row.kind === 'reaction') {
    state.parentKnown = true;
    if (message.thread_ts !== undefined && message.thread_ts !== message.ts) state.parentTs = message.thread_ts;
  }
}

// A deleted root's fallback read of the item alone spends the same budget as the first read.
async function budgetedItemRead(run: ActivityRun, params: Record<string, unknown>) {
  if (run.itemReadsLeft <= 0) {
    run.partial.add('budget');
    return undefined;
  }
  run.itemReadsLeft -= 1;
  return attempt(run, () => repliesOf(run, params));
}

async function readReactionParents(run: ActivityRun, states: ItemState[]): Promise<void> {
  const wanted = new Map<string, ItemState>();
  for (const state of states) {
    if (state.row.kind !== 'reaction' || state.parentTs === undefined) continue;
    const key = rootKey(state.row.channel, state.parentTs);
    if (!run.roots.has(key) && !run.goneRoots.has(key) && !wanted.has(key)) wanted.set(key, state);
  }
  const tasks = [...wanted.values()].map((state, index) => async () => {
    if (index >= PARENT_READ_BUDGET) {
      run.partial.add('parent_budget');
      return;
    }
    const { channel, ts } = state.row;
    const outcome = await attempt(run, () =>
      repliesOf(run, { channel, ts: state.parentTs, oldest: ts, latest: ts, inclusive: true, limit: REPLY_READ_LIMIT }),
    );
    if (outcome === 'thread_not_found') run.goneRoots.add(rootKey(channel, state.parentTs!));
  });
  await pooled(tasks);
}

async function readChannels(run: ActivityRun, rows: FeedRow[]): Promise<Map<string, ChannelSummary>> {
  const channels = new Map<string, ChannelSummary>();
  const toRead: string[] = [];
  for (const { channel } of rows) {
    if (channels.has(channel) || toRead.includes(channel)) continue;
    if (channel.startsWith('D')) channels.set(channel, { type: 'im', name: 'direct message' });
    else toRead.push(channel);
  }
  const tasks = toRead.map((channel, index) => async () => {
    if (index >= CHANNEL_READ_BUDGET) {
      run.partial.add('budget');
      return;
    }
    const body = await attempt(run, () => run.ctx.slack.conversationsInfoOnce({ channel }));
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      channels.set(channel, conversationSummary((body as { channel?: ConversationFlags }).channel ?? {}));
    }
  });
  await pooled(tasks);
  return channels;
}

async function repliesOf(run: ActivityRun, params: Record<string, unknown>): Promise<RawMessage[]> {
  const body = (await run.ctx.slack.conversationsRepliesOnce(params)) as SlackResponse & RepliesBody;
  const messages = body.messages ?? [];
  for (const message of messages) {
    if (message.thread_ts === undefined || message.thread_ts === message.ts) {
      run.roots.set(rootKey(String(params.channel), message.ts), message);
    }
  }
  return messages;
}

/** One hydration call; undefined when skipped or failed, 'thread_not_found' when Slack reports the thread gone. */
async function attempt<T>(run: ActivityRun, read: () => Promise<T>): Promise<T | 'thread_not_found' | undefined> {
  if (run.stopped) return undefined;
  try {
    return await read();
  } catch (error) {
    if (isRateLimit(error)) {
      run.stopped = true;
      run.partial.add('rate_limited');
    } else if (codeOf(error) === SESSION_REJECTED) {
      run.stopped = true;
      run.fatal ??= error;
    } else if ((error as { slack_code?: unknown }).slack_code === 'thread_not_found') {
      return 'thread_not_found';
    } else {
      run.partial.add('unreadable');
    }
    return undefined;
  }
}

async function pooled(tasks: Array<() => Promise<void>>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next];
      next += 1;
      await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_IN_FLIGHT, tasks.length) }, worker));
}

function rejectWhenSessionEnded(run: ActivityRun): void {
  if (run.fatal !== undefined) throw readCallError(run.fatal);
}

async function directory(ctx: ReadToolContext): Promise<SlackUser[]> {
  try {
    return await ctx.slack.getUserDirectory();
  } catch {
    return [];
  }
}

interface ShapeContext {
  team: TokenRecord;
  fields: ActivityField[];
  maxTextChars: number;
  people?: SlackUser[];
  channels: Map<string, ChannelSummary>;
  run: ActivityRun;
}

function shapeItem(state: ItemState, shape: ShapeContext): Shaped {
  const { row, message } = state;
  const summary = shape.channels.get(row.channel);
  const channel: Shaped = { id: row.channel, type: summary?.type ?? 'unknown' };
  if (shape.fields.includes('channel_name') && summary?.name !== undefined) channel.name = summary.name;
  const authorId = message?.user ?? row.authorId;
  const item: Shaped = {
    activity_ids: row.activityIds,
    kind: row.kind,
    unread: row.unread,
    hydrated: state.hydrated,
    channel,
    ts: row.ts,
    at: slackTsToIso(row.ts),
    link: buildPermalink({ teamUrl: shape.team.team_url, channelId: row.channel, ts: row.ts }),
    ref: { channel: row.channel, ts: row.ts },
  };
  if (authorId !== undefined) item.author_id = authorId;
  if (shape.fields.includes('author_name')) item.author_name = nameOf(shape.people, authorId);
  if (shape.fields.includes('text') && message) item.text = plainText(message.text, shape);
  if (row.reaction) item.reaction = shapeReaction(row.reaction, shape);
  if (!state.parentKnown) item.parent_known = false;
  else if (state.parentTs !== undefined) item.parent = shapeParent(row.channel, state.parentTs, shape);
  return item;
}

function shapeReaction(reaction: NonNullable<FeedRow['reaction']>, shape: ShapeContext): Shaped {
  const shaped: Shaped = { emoji: reaction.name };
  if (reaction.user !== undefined) shaped.by_id = reaction.user;
  if (shape.fields.includes('author_name')) shaped.by_name = nameOf(shape.people, reaction.user);
  return shaped;
}

function shapeParent(channel: string, ts: string, shape: ShapeContext): Shaped {
  const root = shape.run.roots.get(rootKey(channel, ts));
  if (!root) return { channel, ts, loaded: false };
  const parent: Shaped = { channel, ts, loaded: true, replies: root.reply_count ?? 0 };
  if (root.user !== undefined) parent.author_id = root.user;
  if (shape.fields.includes('author_name')) parent.author_name = nameOf(shape.people, root.user);
  if (shape.fields.includes('text')) parent.first_line = plainText((root.text ?? '').split('\n')[0], shape);
  return parent;
}

// A bare user mention is named only when names were asked for; otherwise cleanText leaves the id.
function plainText(text: string | undefined, shape: ShapeContext): string {
  const labelled = (text ?? '')
    .replace(/<!subteam\^[^>|]*(?:\|([^>]*))?>/g, (_, label: string | undefined) => label || '@group')
    .replace(/<@([^>|]+)>/g, (token, id: string) => {
      const name = shape.people ? nameOf(shape.people, id) : null;
      return name ? `<@${id}|${name}>` : token;
    });
  const cleaned = cleanText(labelled);
  return cleaned.length > shape.maxTextChars ? cleaned.slice(0, shape.maxTextChars) : cleaned;
}

function nameOf(people: SlackUser[] | undefined, userId: string | undefined): string | null {
  if (!userId) return null;
  const user = people?.find((candidate) => candidate.id === userId);
  return user?.profile?.display_name || user?.profile?.real_name || user?.name || null;
}

function rootKey(channel: string, ts: string): string {
  return `${channel}:${ts}`;
}

function isRateLimit(error: unknown): boolean {
  return codeOf(error) === 'rate_limited' || (error as { slack_code?: unknown } | null)?.slack_code === 'ratelimited';
}

function codeOf(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

function readCallError(error: unknown): unknown {
  const failure = (error ?? {}) as { code?: unknown; message?: unknown; retry_after_s?: unknown };
  if (isRateLimit(error)) {
    const wait = typeof failure.retry_after_s === 'number' ? failure.retry_after_s : undefined;
    return callError(
      'rate_limited',
      'Slack rate-limited the Activity feed read.',
      wait === undefined ? 'Wait a minute, then call again.' : `Wait ${wait} seconds, then call again.`,
    );
  }
  if (typeof failure.code !== 'string') return error;
  const message = typeof failure.message === 'string' ? failure.message : failure.code;
  if (failure.code === SESSION_REJECTED) return callError(SESSION_REJECTED, message, SESSION_NEXT_STEP);
  return callError(failure.code, message, 'Call again later.');
}
