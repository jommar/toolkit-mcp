// Port of dev-dashboard's activity feed parser; the two copies may drift.

export const FEED_TYPES = 'at_user,at_channel,keyword,thread_v2,message_reaction';
export const FEED_MODE = 'chrono_reads_and_unreads';
const READER_PAGE_SIZE = 30;

const MENTION_TYPES: ReadonlySet<string> = new Set(['at_user', 'at_channel', 'keyword']);

export type FeedKind = 'mention' | 'thread' | 'reaction';

export interface FeedEntry {
  key: string;
  type: string;
  unread: boolean;
  feedTs: string;
  version: string;
  kind: FeedKind;
  channel: string;
  ts: string;
  threadTs?: string;
  latestTs?: string;
  authorId?: string;
  reaction?: { name: string; user?: string };
}

export interface FeedRow extends FeedEntry {
  activityIds: string[];
}

export interface FeedSplit {
  mentions: FeedRow[];
  threads: FeedRow[];
  reactions: FeedRow[];
}

export interface FeedPage {
  items?: unknown;
  response_metadata?: { next_cursor?: string };
}

type FeedReader = { activityFeed(params: Record<string, unknown>): Promise<FeedPage> };

type RawFeedItem = {
  key?: unknown;
  feed_ts?: unknown;
  is_unread?: unknown;
  version?: unknown;
  item?: {
    type?: unknown;
    message?: { ts?: unknown; channel?: unknown; thread_ts?: unknown; author_user_id?: unknown };
    reaction?: { name?: unknown; user?: unknown };
    bundle_info?: { payload?: { thread_entry?: Record<string, unknown> } };
  };
};

/** One feed item as an entry, or undefined when its type is unknown or it lacks its ids. */
export function parseFeedItem(raw: unknown): FeedEntry | undefined {
  const item = (raw ?? {}) as RawFeedItem;
  const key = text(item.key);
  const type = text(item.item?.type);
  if (!key || !type) return undefined;
  const base = {
    key,
    type,
    unread: item.is_unread === true,
    feedTs: text(item.feed_ts) ?? '',
    version: text(item.version) ?? '',
  };
  if (MENTION_TYPES.has(type) || type === 'message_reaction') {
    const message = item.item?.message ?? {};
    const channel = text(message.channel);
    const ts = text(message.ts);
    if (!channel || !ts) return undefined;
    if (type === 'message_reaction') {
      const user = text(item.item?.reaction?.user);
      return {
        ...base,
        kind: 'reaction',
        channel,
        ts,
        reaction: { name: text(item.item?.reaction?.name) ?? '', ...(user ? { user } : {}) },
      };
    }
    const threadTs = text(message.thread_ts);
    const authorId = text(message.author_user_id);
    return {
      ...base,
      kind: 'mention',
      channel,
      ts,
      ...(threadTs ? { threadTs } : {}),
      ...(authorId ? { authorId } : {}),
    };
  }
  if (type === 'thread_v2') {
    const thread = item.item?.bundle_info?.payload?.thread_entry ?? {};
    const channel = text(thread.channel_id);
    const threadTs = text(thread.thread_ts);
    const latestTs = text(thread.latest_ts);
    if (!channel || !threadTs || !latestTs) return undefined;
    return { ...base, kind: 'thread', channel, ts: latestTs, threadTs, latestTs };
  }
  return undefined;
}

/**
 * Splits entries into mentions, threads and reactions in feed order. Mention kinds of one message collapse to one row
 * that keeps every key and is unread if any is; a thread whose newest reply is already a mention row is dropped and its
 * key appended to that row.
 */
export function splitFeed(entries: FeedEntry[]): FeedSplit {
  const mentions = new Map<string, FeedRow>();
  const threads: FeedRow[] = [];
  const reactions: FeedRow[] = [];
  for (const entry of entries) {
    if (entry.kind === 'thread') threads.push(rowOf(entry));
    else if (entry.kind === 'reaction') reactions.push(rowOf(entry));
    else {
      const earlier = mentions.get(messageKey(entry));
      if (earlier) {
        earlier.activityIds.push(entry.key);
        earlier.unread ||= entry.unread;
      } else {
        mentions.set(messageKey(entry), rowOf(entry));
      }
    }
  }
  const keptThreads = threads.filter((thread) => {
    const mention = mentions.get(messageKey(thread));
    if (mention) {
      mention.activityIds.push(thread.key);
      mention.unread ||= thread.unread;
    }
    return !mention;
  });
  return { mentions: [...mentions.values()], threads: keptThreads, reactions };
}

export type ConversationType = 'public_channel' | 'private_channel' | 'im' | 'mpim';

export interface ConversationFlags {
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_group?: boolean;
  is_private?: boolean;
}

// Slack's mpdm- names embed member handles, so a group DM is only ever called "group DM".
export function conversationSummary(raw: ConversationFlags): { type: ConversationType; name?: string } {
  if (raw.is_im) return { type: 'im', name: 'direct message' };
  if (raw.is_mpim) return { type: 'mpim', name: 'group DM' };
  const type = raw.is_private || raw.is_group ? 'private_channel' : 'public_channel';
  return raw.name ? { type, name: raw.name } : { type };
}

/** Reads at most `maxPages` feed pages, read and unread items, keyed by their activity key. */
export async function readFeedPages(
  client: FeedReader,
  options: { maxPages: number },
): Promise<Map<string, FeedEntry>> {
  const entries = new Map<string, FeedEntry>();
  let cursor: string | undefined;
  for (let page = 0; page < options.maxPages; page += 1) {
    const response = await client.activityFeed({
      types: FEED_TYPES,
      mode: FEED_MODE,
      limit: READER_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    });
    for (const raw of Array.isArray(response.items) ? response.items : []) {
      const entry = parseFeedItem(raw);
      if (entry) entries.set(entry.key, entry);
    }
    cursor = response.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  return entries;
}

function rowOf(entry: FeedEntry): FeedRow {
  return { ...entry, activityIds: [entry.key] };
}

function messageKey(entry: { channel: string; ts: string }): string {
  return `${entry.channel}:${entry.ts}`;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
