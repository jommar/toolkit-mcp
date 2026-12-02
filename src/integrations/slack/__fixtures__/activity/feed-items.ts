import { slackFailure, type RawMessage, type Route } from '../tools/fake-slack.js';

// Payloads in the envelope Slack's web client answers `activity.feed` and `client.counts` with.

export type MentionType = 'at_user' | 'at_channel' | 'keyword';

const FIXTURE_VERSION = '0a1b2c3d';

export interface MentionItemOptions {
  channel: string;
  ts: string;
  type?: MentionType;
  threadTs?: string;
  unread?: boolean;
  author?: string;
  feedTs?: string;
  version?: string;
}

export function mentionKey(type: MentionType, channel: string, ts: string, threadTs?: string): string {
  return threadTs ? `${type}-${channel}-${ts}-${threadTs}` : `${type}-${channel}-${ts}`;
}

export function mentionItem(options: MentionItemOptions) {
  const type = options.type ?? 'at_user';
  return {
    key: mentionKey(type, options.channel, options.ts, options.threadTs),
    feed_ts: options.feedTs ?? options.ts,
    is_unread: options.unread ?? true,
    version: options.version ?? FIXTURE_VERSION,
    item: {
      type,
      message: {
        ts: options.ts,
        channel: options.channel,
        ...(options.threadTs ? { thread_ts: options.threadTs } : {}),
        ...(options.author ? { author_user_id: options.author } : {}),
      },
    },
  };
}

export interface ThreadItemOptions {
  channel: string;
  threadTs: string;
  latestTs: string;
  unread?: boolean;
  unreadCount?: number;
  version?: string;
}

export function threadKey(channel: string, threadTs: string): string {
  return `thread_v2-${channel}-${threadTs}`;
}

export function threadItem(options: ThreadItemOptions) {
  const unread = options.unread ?? true;
  return {
    key: threadKey(options.channel, options.threadTs),
    feed_ts: options.latestTs,
    is_unread: unread,
    version: options.version ?? FIXTURE_VERSION,
    item: {
      type: 'thread_v2',
      bundle_info: {
        payload: {
          thread_entry: {
            channel_id: options.channel,
            thread_ts: options.threadTs,
            latest_ts: options.latestTs,
            unread_msg_count: unread ? (options.unreadCount ?? 1) : 0,
            ...(unread ? { min_unread_ts: options.latestTs } : {}),
          },
        },
      },
    },
  };
}

export interface ReactionItemOptions {
  channel: string;
  ts: string;
  feedTs: string;
  emoji?: string;
  by?: string;
  unread?: boolean;
}

export function reactionKey(channel: string, ts: string): string {
  return `message_reaction-${channel}-${ts}`;
}

/** A reaction item never carries the reacted message's thread_ts, as Slack sends it. */
export function reactionItem(options: ReactionItemOptions) {
  return {
    key: reactionKey(options.channel, options.ts),
    feed_ts: options.feedTs,
    is_unread: options.unread ?? true,
    version: FIXTURE_VERSION,
    item: {
      type: 'message_reaction',
      message: { ts: options.ts, channel: options.channel },
      reaction: { name: options.emoji ?? 'eyes', ...(options.by ? { user: options.by } : {}) },
    },
  };
}

export function feedPage(items: unknown[], nextCursor = '') {
  return { items, response_metadata: { next_cursor: nextCursor } };
}

export function countsBody(activityV2: Record<string, number> = {}) {
  return { activity_v2: { at_user: 0, at_channel: 0, keyword: 0, ...activityV2 } };
}

export interface ActivityRepliesOptions {
  /** Answers the root after the replies, which Slack does not promise never to do. */
  rootLast?: boolean;
}

/**
 * `conversations.replies` as the activity reads use it. Threads are keyed by `<channel>:<rootTs>`, root first;
 * `oldest` / `latest` bound the replies and `limit` does not count the root. A ts that is not a known root but is a
 * message of a known thread, or one of `singles` (keyed by `<channel>:<ts>`), answers that message alone, as Slack
 * does for a reply or a top-level message; anything else is `thread_not_found`.
 */
export function activityRepliesRoute(
  threads: Record<string, RawMessage[]>,
  singles: Record<string, RawMessage> = {},
  options: ActivityRepliesOptions = {},
): Route {
  return (params) => {
    const thread = threads[`${params.channel}:${params.ts}`];
    if (thread) {
      const [root, ...replies] = thread;
      const oldest = params.oldest === undefined ? -Infinity : Number(params.oldest);
      const latest = params.latest === undefined ? Infinity : Number(params.latest);
      const inRange = replies.filter((reply) => Number(reply.ts) >= oldest && Number(reply.ts) <= latest);
      const kept = inRange.slice(0, Number(params.limit ?? 100));
      return { messages: options.rootLast ? [...kept, root] : [root, ...kept], has_more: false };
    }
    const single =
      singles[`${params.channel}:${params.ts}`] ?? replyOf(threads, params.channel as string, params.ts as string);
    if (single) return { messages: [single], has_more: false };
    throw slackFailure('slack_error', { slack_code: 'thread_not_found' });
  };
}

function replyOf(threads: Record<string, RawMessage[]>, channel: string, ts: string): RawMessage | undefined {
  return Object.entries(threads)
    .filter(([key]) => key.startsWith(`${channel}:`))
    .flatMap(([, messages]) => messages)
    .find((message) => message.ts === ts);
}
