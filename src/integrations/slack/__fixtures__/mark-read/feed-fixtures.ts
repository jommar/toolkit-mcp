import fs from 'node:fs';
import { vi } from 'vitest';
import type { SlackArguments, SlackResponse } from '../../../../services/slack/slack-client.js';
import { CAPTURED_COOKIE, CAPTURED_TOKEN, SEEDED_SAVED_AT, assertSandboxed, sandbox } from '../tools/home-sandbox.js';
import {
  CHANNEL_ONE,
  CHANNEL_THREE,
  CHANNEL_TWO,
  DM_ONE,
  EXAMPLE_TEAM,
  USER_ME,
  USER_PARTNER,
  type FixtureTeam,
} from '../tools/ids.js';
import {
  conversationsInfoRoute,
  directChannel,
  privateChannel,
  publicChannel,
  rawMessage,
  slackFailure,
  type RawMessage,
  type RouteParams,
} from '../tools/fake-slack.js';
import { PRIVATE_ROOM_NAME, ROOM_NAME, createWriteFakeSlack } from '../tools/write-fixtures.js';

export const SHARED_ROOM_NAME = 'example-shared-room';

/** Raw `activity.feed` item, in the shape the live feed returns. */
export interface RawFeedItem {
  key: string;
  feed_ts: string;
  is_unread: boolean;
  version: string;
  item: Record<string, unknown>;
}

export interface MentionOptions {
  type?: 'at_user' | 'at_channel' | 'keyword';
  channel?: string;
  ts: string;
  threadTs?: string;
  feedTs?: string;
  unread?: boolean;
  version?: string;
}

export function mentionItem(options: MentionOptions): RawFeedItem {
  const type = options.type ?? 'at_user';
  const channel = options.channel ?? CHANNEL_ONE;
  const threadSuffix = options.threadTs ? `-${options.threadTs}` : '';
  const message: Record<string, unknown> = { ts: options.ts, channel, author_user_id: USER_PARTNER };
  if (options.threadTs) message.thread_ts = options.threadTs;
  return {
    key: `${type}-${channel}-${options.ts}${threadSuffix}`,
    feed_ts: options.feedTs ?? options.ts,
    is_unread: options.unread ?? true,
    version: options.version ?? 'a1',
    item: { type, message },
  };
}

export interface ThreadOptions {
  channel?: string;
  threadTs: string;
  latestTs: string;
  unread?: boolean;
  version?: string;
}

export function threadItem(options: ThreadOptions): RawFeedItem {
  const channel = options.channel ?? CHANNEL_ONE;
  const unread = options.unread ?? true;
  return {
    key: `thread_v2-${channel}-${options.threadTs}`,
    feed_ts: options.latestTs,
    is_unread: unread,
    version: options.version ?? 'b1',
    item: {
      type: 'thread_v2',
      bundle_info: {
        payload: {
          thread_entry: {
            channel_id: channel,
            thread_ts: options.threadTs,
            latest_ts: options.latestTs,
            unread_msg_count: unread ? 1 : 0,
          },
        },
      },
    },
  };
}

export interface ReactionOptions {
  channel?: string;
  ts: string;
  feedTs: string;
  unread?: boolean;
}

export function reactionItem(options: ReactionOptions): RawFeedItem {
  const channel = options.channel ?? CHANNEL_ONE;
  return {
    key: `message_reaction-${channel}-${options.ts}`,
    feed_ts: options.feedTs,
    is_unread: options.unread ?? true,
    version: 'c1',
    item: {
      type: 'message_reaction',
      message: { ts: options.ts, channel },
      reaction: { name: 'eyes', user: USER_PARTNER },
    },
  };
}

/** Writes a module token adopted from a web session: an xoxc token beside its `d` cookie. */
export function seedSessionToken(team: FixtureTeam = EXAMPLE_TEAM): void {
  assertSandboxed();
  fs.mkdirSync(sandbox.moduleDir, { recursive: true, mode: 0o700 });
  const record = {
    access_token: CAPTURED_TOKEN,
    cookie: CAPTURED_COOKIE,
    team_id: team.id,
    team_domain: team.domain,
    team_url: team.url,
    user_id: USER_ME,
    saved_at: SEEDED_SAVED_AT,
  };
  fs.writeFileSync(sandbox.tokenFile, JSON.stringify(record), { mode: 0o600 });
  fs.chmodSync(sandbox.tokenFile, 0o600);
}

const FEED_CURSOR_PREFIX = 'feed-page:';

function feedOffset(cursor: unknown): number {
  return typeof cursor === 'string' && cursor.startsWith(FEED_CURSOR_PREFIX)
    ? Number(cursor.slice(FEED_CURSOR_PREFIX.length))
    : 0;
}

/**
 * Answers a replies read with the messages it names: the message at `ts`, and the one at
 * `oldest` when that differs, as Slack returns a root and one reply for a bounded read.
 * A `ts` with no message (a deleted root) is `thread_not_found`, as Slack answers it.
 */
function singleMessageRepliesRoute(messages: Map<string, RawMessage>) {
  return (params: RouteParams) => {
    const root = messages.get(`${params.channel}:${params.ts}`);
    if (!root) throw slackFailure('slack_error', { slack_code: 'thread_not_found' });
    const reply =
      params.oldest && params.oldest !== params.ts ? messages.get(`${params.channel}:${params.oldest}`) : undefined;
    return { messages: reply ? [root, reply] : [root] };
  };
}

/**
 * The tools fake client plus the activity wrappers, over a feed the test can change between
 * prepare and confirm. A mark flips its key to read, as the live `activity.markRead` does.
 */
export function createMarkReadFakeSlack(initialFeed: RawFeedItem[] = []) {
  const base = createWriteFakeSlack();
  let feed = initialFeed.map((entry) => ({ ...entry }));
  const messages = new Map<string, RawMessage>();

  base.setRoute(
    'conversations.info',
    conversationsInfoRoute({
      [CHANNEL_ONE]: publicChannel(CHANNEL_ONE, ROOM_NAME),
      [CHANNEL_TWO]: privateChannel(CHANNEL_TWO, PRIVATE_ROOM_NAME),
      [CHANNEL_THREE]: publicChannel(CHANNEL_THREE, SHARED_ROOM_NAME, { is_ext_shared: true }),
      [DM_ONE]: directChannel(DM_ONE, USER_PARTNER),
    }),
  );
  base.setRoute('conversations.replies', singleMessageRepliesRoute(messages));

  const activityRoutes = new Map<string, (params: RouteParams) => unknown>();
  activityRoutes.set('activity.feed', (params) => {
    const start = feedOffset(params.cursor);
    const limit = Number(params.limit ?? 30);
    const page = feed.slice(start, start + limit);
    const next = start + limit < feed.length ? `${FEED_CURSOR_PREFIX}${start + limit}` : '';
    return { items: page.map((entry) => ({ ...entry })), response_metadata: { next_cursor: next } };
  });
  activityRoutes.set('client.counts', () => ({ activity_v2: { at_user: 0, at_channel: 0, keyword: 0 } }));
  activityRoutes.set('activity.markRead', (params) => {
    feed = feed.map((entry) => (entry.key === params.key ? { ...entry, is_unread: false } : entry));
    return {};
  });

  const activityMethod = (method: string) =>
    vi.fn(async (params: SlackArguments = {}): Promise<SlackResponse> => {
      base.calls.push({ method, params });
      const route = activityRoutes.get(method);
      if (!route) throw slackFailure('slack_error', { slack_code: `fixture_unrouted_${method}` });
      return { ok: true, ...((await route(params)) as Record<string, unknown>) };
    });

  // The single-attempt wrappers reach the same routes as the retrying ones, recorded under the Slack method.
  const sameRouteAs = (retrying: { getMockImplementation: () => unknown }) => {
    const implementation = retrying.getMockImplementation() as (params: SlackArguments) => Promise<SlackResponse>;
    return vi.fn(async (params: SlackArguments = {}) => implementation(params));
  };

  const client = {
    ...base.client,
    activityFeed: activityMethod('activity.feed'),
    clientCounts: activityMethod('client.counts'),
    markActivity: activityMethod('activity.markRead'),
    conversationsRepliesOnce: sameRouteAs(base.client.conversationsReplies),
    conversationsInfoOnce: sameRouteAs(base.client.conversationsInfo),
  };

  return {
    ...base,
    client,
    setActivityRoute(method: string, route: (params: RouteParams) => unknown) {
      activityRoutes.set(method, route);
    },
    addMessage(channel: string, ts: string, text: string, threadTs?: string) {
      messages.set(`${channel}:${ts}`, rawMessage({ ts, user: USER_PARTNER, text, threadTs }));
    },
    setFeed(next: RawFeedItem[]) {
      feed = next.map((entry) => ({ ...entry }));
    },
    updateFeedItem(key: string, change: Partial<RawFeedItem>) {
      feed = feed.map((entry) => (entry.key === key ? { ...entry, ...change } : entry));
    },
    removeFeedItem(key: string) {
      feed = feed.filter((entry) => entry.key !== key);
    },
  };
}
