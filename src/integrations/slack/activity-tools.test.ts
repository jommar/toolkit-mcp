// The home sandbox must stay the first import so that nothing resolves the real home.
import { removeSandbox, resetSandbox, seedToken } from './__fixtures__/tools/home-sandbox.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createClock } from './__fixtures__/tools/clock.js';
import { createToolContext } from './__fixtures__/tools/context.js';
import { expectSlackError, parseResult } from './__fixtures__/tools/assertions.js';
import {
  createFakeSlack,
  conversationsInfoRoute,
  publicChannel,
  rawMessage,
  rawUser,
  slackFailure,
  type RawChannel,
  type RawMessage,
  type Route,
} from './__fixtures__/tools/fake-slack.js';
import { CHANNEL_ONE, CHANNEL_THREE, CHANNEL_TWO, USER_PARTNER, tsFor } from './__fixtures__/tools/ids.js';
import {
  activityRepliesRoute,
  countsBody,
  feedPage,
  mentionItem,
  mentionKey,
  reactionItem,
  reactionKey,
  threadItem,
  threadKey,
} from './__fixtures__/activity/feed-items.js';
import { seedSessionLogin } from './__fixtures__/activity/session-login.js';
import { slackGetActivityHandler } from './activity-tools.js';

const GROUP_DM = 'G0EXAMPLE01';
const GROUP_DM_SLACK_NAME = 'mpdm-example-user--example-peer-1';
const PARTNER_DISPLAY_NAME = 'EXAMPLE-partner-name';

interface ActivityItem {
  kind: string;
  activity_ids: string[];
  unread: boolean;
  hydrated: boolean;
  channel: { id: string; type: string; name?: string };
  parent?: unknown;
  parent_known?: boolean;
  author_name?: string | null;
  text?: string;
}

interface ActivityResult {
  items: ActivityItem[];
  partial: string[];
  dropped: number;
  unreadMentions: number | null;
  hasMore: boolean;
  nextPageToken?: string;
}

interface ActivitySetup {
  feed?: Route;
  counts?: Route;
  replies?: Route;
  channels?: Record<string, RawChannel>;
}

function activitySlack(setup: ActivitySetup) {
  const channels = setup.channels ?? {
    [CHANNEL_ONE]: publicChannel(CHANNEL_ONE, 'example-one'),
    [CHANNEL_TWO]: publicChannel(CHANNEL_TWO, 'example-two'),
    [CHANNEL_THREE]: publicChannel(CHANNEL_THREE, 'example-three'),
  };
  return createFakeSlack({
    routes: {
      'activity.feed': setup.feed ?? (() => feedPage([])),
      'client.counts': setup.counts ?? (() => countsBody()),
      'conversations.replies': setup.replies ?? activityRepliesRoute({}),
      'conversations.info': conversationsInfoRoute(channels),
    },
    directory: [rawUser({ id: USER_PARTNER, displayName: PARTNER_DISPLAY_NAME })],
  });
}

function activityTool(slack: ReturnType<typeof createFakeSlack>) {
  return slackGetActivityHandler(createToolContext({ slack, clock: createClock() }));
}

async function readActivity(slack: ReturnType<typeof createFakeSlack>, args: Record<string, unknown> = {}) {
  return parseResult<ActivityResult>(await activityTool(slack)(args));
}

function topLevel(ts: string, extra: Partial<RawMessage> = {}): RawMessage {
  return { ...rawMessage({ ts, user: USER_PARTNER }), ...extra };
}

function keysOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) value.forEach((element) => keysOf(element, into));
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      keysOf(child, into);
    }
  }
  return into;
}

function repliesCallsIn(slack: ReturnType<typeof createFakeSlack>, channel: string) {
  return slack.callsTo('conversations.replies').filter((call) => call.params.channel === channel);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe('slack_get_activity', () => {
  beforeEach(() => {
    resetSandbox();
    seedSessionLogin();
  });

  afterAll(() => {
    removeSandbox();
  });

  const readMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(50), type: 'at_user', unread: false });
  const unreadChannelMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(50), type: 'at_channel', unread: true });
  const followedThread = threadItem({ channel: CHANNEL_TWO, threadTs: tsFor(10), latestTs: tsFor(40) });
  const reaction = reactionItem({ channel: CHANNEL_THREE, ts: tsFor(30), feedTs: tsFor(35), by: USER_PARTNER });
  const splitPageReplies = activityRepliesRoute(
    {
      [`${CHANNEL_TWO}:${tsFor(10)}`]: [
        topLevel(tsFor(10), { reply_count: 1 }),
        topLevel(tsFor(40), { thread_ts: tsFor(10) }),
      ],
    },
    { [`${CHANNEL_ONE}:${tsFor(50)}`]: topLevel(tsFor(50)), [`${CHANNEL_THREE}:${tsFor(30)}`]: topLevel(tsFor(30)) },
  );

  it('splits a page into mentions, threads and reactions', async () => {
    const slack = activitySlack({
      feed: () => feedPage([readMention, unreadChannelMention, followedThread, reaction]),
      replies: splitPageReplies,
    });

    const body = await readActivity(slack, { unread_only: false });

    expect(body.items.map((item: ActivityItem) => [item.kind, item.activity_ids, item.unread])).toEqual([
      [
        'mention',
        [mentionKey('at_user', CHANNEL_ONE, tsFor(50)), mentionKey('at_channel', CHANNEL_ONE, tsFor(50))],
        true,
      ],
      ['thread', [threadKey(CHANNEL_TWO, tsFor(10))], true],
      ['reaction', [reactionKey(CHANNEL_THREE, tsFor(30))], true],
    ]);
  });

  it('returns only unread items by default', async () => {
    const olderReadMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(20), unread: false });
    const page = [readMention, unreadChannelMention, followedThread, reaction, olderReadMention];
    const replies = activityRepliesRoute(
      {
        [`${CHANNEL_TWO}:${tsFor(10)}`]: [
          topLevel(tsFor(10), { reply_count: 1 }),
          topLevel(tsFor(40), { thread_ts: tsFor(10) }),
        ],
      },
      {
        [`${CHANNEL_ONE}:${tsFor(50)}`]: topLevel(tsFor(50)),
        [`${CHANNEL_ONE}:${tsFor(20)}`]: topLevel(tsFor(20)),
        [`${CHANNEL_THREE}:${tsFor(30)}`]: topLevel(tsFor(30)),
      },
    );
    const unreadOnly = activitySlack({ feed: () => feedPage(page), replies });

    const byDefault = await readActivity(unreadOnly);

    const defaultIds = byDefault.items.flatMap((item: ActivityItem) => item.activity_ids);
    expect(defaultIds).not.toContain(olderReadMention.key);
    expect(defaultIds).toContain(unreadChannelMention.key);
    const readOnOlder = unreadOnly
      .callsTo('conversations.replies')
      .filter((call) => call.params.ts === tsFor(20) || call.params.oldest === tsFor(20));
    expect(readOnOlder).toEqual([]);

    const everything = await readActivity(activitySlack({ feed: () => feedPage(page), replies }), {
      unread_only: false,
    });
    expect(everything.items.flatMap((item: ActivityItem) => item.activity_ids)).toContain(olderReadMention.key);
  });

  it('filters by tab before hydrating', async () => {
    const mention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(50) });
    const slack = activitySlack({ feed: () => feedPage([mention, followedThread]), replies: splitPageReplies });

    const body = await readActivity(slack, { tab: 'threads' });

    expect(body.items.map((item: ActivityItem) => item.kind)).toEqual(['thread']);
    const mentionReads = slack
      .callsTo('conversations.replies')
      .filter(
        (call) =>
          call.params.channel === CHANNEL_ONE && (call.params.ts === tsFor(50) || call.params.oldest === tsFor(50)),
      );
    expect(mentionReads).toEqual([]);
  });

  it('dedupes a thread into its mention only for tab all', async () => {
    const thread = threadItem({ channel: CHANNEL_ONE, threadTs: tsFor(10), latestTs: tsFor(40) });
    const mention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(40), threadTs: tsFor(10) });
    const replies = activityRepliesRoute({
      [`${CHANNEL_ONE}:${tsFor(10)}`]: [
        topLevel(tsFor(10), { reply_count: 1 }),
        topLevel(tsFor(40), { thread_ts: tsFor(10) }),
      ],
    });
    const page = () => feedPage([thread, mention]);

    const all = await readActivity(activitySlack({ feed: page, replies }), { tab: 'all' });
    expect(all.items.map((item: ActivityItem) => item.kind)).toEqual(['mention']);
    expect(all.items[0].activity_ids).toEqual([mention.key, thread.key]);

    const threads = await readActivity(activitySlack({ feed: page, replies }), { tab: 'threads' });
    expect(threads.items.map((item: ActivityItem) => [item.kind, item.activity_ids])).toEqual([
      ['thread', [thread.key]],
    ]);

    const readMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(40), threadTs: tsFor(10), unread: false });
    const unreadThreadPage = () => feedPage([thread, readMention]);
    const unreadByDefault = await readActivity(activitySlack({ feed: unreadThreadPage, replies }));
    expect(unreadByDefault.items.map((item: ActivityItem) => [item.kind, item.unread, item.activity_ids])).toEqual([
      ['mention', true, [readMention.key, thread.key]],
    ]);
  });

  it('gives a threaded mention and a thread their root as parent', async () => {
    const threadedMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(40), threadTs: tsFor(10) });
    const thread = threadItem({ channel: CHANNEL_TWO, threadTs: tsFor(20), latestTs: tsFor(45) });
    const topLevelMention = mentionItem({ channel: CHANNEL_THREE, ts: tsFor(30) });
    const replies = activityRepliesRoute(
      {
        [`${CHANNEL_ONE}:${tsFor(10)}`]: [
          topLevel(tsFor(10), { reply_count: 3 }),
          topLevel(tsFor(40), { thread_ts: tsFor(10) }),
          topLevel(tsFor(41), { thread_ts: tsFor(10) }),
        ],
        [`${CHANNEL_TWO}:${tsFor(20)}`]: [
          topLevel(tsFor(20), { reply_count: 2 }),
          topLevel(tsFor(45), { thread_ts: tsFor(20) }),
          topLevel(tsFor(46), { thread_ts: tsFor(20) }),
        ],
      },
      { [`${CHANNEL_THREE}:${tsFor(30)}`]: topLevel(tsFor(30)) },
      { rootLast: true },
    );
    const slack = activitySlack({ feed: () => feedPage([thread, threadedMention, topLevelMention]), replies });

    const body = await readActivity(slack);

    const byKey = new Map<string, ActivityItem>(body.items.map((item: ActivityItem) => [item.activity_ids[0], item]));
    expect(byKey.get(threadedMention.key)?.parent).toMatchObject({
      channel: CHANNEL_ONE,
      ts: tsFor(10),
      loaded: true,
      replies: 3,
    });
    expect(byKey.get(thread.key)?.parent).toMatchObject({
      channel: CHANNEL_TWO,
      ts: tsFor(20),
      loaded: true,
      replies: 2,
    });
    expect(byKey.get(topLevelMention.key)).not.toHaveProperty('parent');
    expect(repliesCallsIn(slack, CHANNEL_ONE).map((call) => call.params)).toEqual([
      expect.objectContaining({ ts: tsFor(10), oldest: tsFor(40), latest: tsFor(40), inclusive: true, limit: 2 }),
    ]);
    expect(repliesCallsIn(slack, CHANNEL_TWO).map((call) => call.params)).toEqual([
      expect.objectContaining({ ts: tsFor(20), oldest: tsFor(45), latest: tsFor(45), inclusive: true, limit: 2 }),
    ]);
    expect(slack.client.conversationsReplies).not.toHaveBeenCalled();
    expect(slack.client.conversationsInfo).not.toHaveBeenCalled();
  });

  it("finds a reaction's parent from its own read", async () => {
    const onReply = reactionItem({ channel: CHANNEL_ONE, ts: tsFor(40), feedTs: tsFor(60), by: USER_PARTNER });
    const thread = {
      [`${CHANNEL_ONE}:${tsFor(10)}`]: [
        topLevel(tsFor(10), { reply_count: 1 }),
        topLevel(tsFor(40), { thread_ts: tsFor(10) }),
      ],
    };
    const read = activitySlack({ feed: () => feedPage([onReply]), replies: activityRepliesRoute(thread) });

    const found = await readActivity(read);

    expect(found.items[0].parent).toMatchObject({ channel: CHANNEL_ONE, ts: tsFor(10), loaded: true });
    expect(found.items[0]).not.toHaveProperty('parent_known');
    expect(repliesCallsIn(read, CHANNEL_ONE).map((call) => call.params.ts)).toEqual([tsFor(40), tsFor(10)]);

    const newerMentions = Array.from({ length: 24 }, (_, index) =>
      mentionItem({ channel: CHANNEL_TWO, ts: tsFor(200 - index) }),
    );
    const singles = Object.fromEntries(
      newerMentions.map((item) => [`${CHANNEL_TWO}:${item.item.message.ts}`, topLevel(item.item.message.ts)]),
    );
    const skipped = activitySlack({
      feed: () => feedPage([...newerMentions, onReply]),
      replies: activityRepliesRoute(thread, singles),
    });

    const unread = await readActivity(skipped, { limit: 30 });

    const reactionRow = unread.items.find((item: ActivityItem) => item.kind === 'reaction');
    expect(reactionRow?.parent_known).toBe(false);
    expect(reactionRow).not.toHaveProperty('parent');
  });

  it('keeps the parent when the root is gone', async () => {
    const threadedMention = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(40), threadTs: tsFor(10) });
    const replies = activityRepliesRoute(
      {},
      { [`${CHANNEL_ONE}:${tsFor(40)}`]: topLevel(tsFor(40), { thread_ts: tsFor(10) }) },
    );
    const slack = activitySlack({ feed: () => feedPage([threadedMention]), replies });

    const body = await readActivity(slack);

    expect(body.items[0].hydrated).toBe(true);
    expect(body.items[0].parent).toMatchObject({ channel: CHANNEL_ONE, ts: tsFor(10), loaded: false });
    expect(repliesCallsIn(slack, CHANNEL_ONE).map((call) => call.params)).toEqual([
      expect.objectContaining({ ts: tsFor(10) }),
      expect.objectContaining({ ts: tsFor(40), inclusive: true, limit: 1 }),
    ]);
  });

  it('caps hydration reads per call', async () => {
    const channelIds = Array.from({ length: 12 }, (_, index) => `C0EXAMPLE${String(index + 11).padStart(2, '0')}`);
    const mentions = Array.from({ length: 30 }, (_, index) =>
      mentionItem({ channel: channelIds[index % 12], ts: tsFor(300 - index) }),
    );
    const singles = Object.fromEntries(
      mentions.map((item) => [`${item.item.message.channel}:${item.item.message.ts}`, topLevel(item.item.message.ts)]),
    );
    const slack = activitySlack({
      feed: () => feedPage(mentions),
      replies: activityRepliesRoute({}, singles),
      channels: Object.fromEntries(channelIds.map((id) => [id, publicChannel(id, `example-${id.toLowerCase()}`)])),
    });

    const body = await readActivity(slack, { limit: 30 });

    expect(slack.callsTo('conversations.replies')).toHaveLength(24);
    expect(slack.callsTo('conversations.info')).toHaveLength(10);
    expect(body.items).toHaveLength(30);
    expect(body.items.filter((item: ActivityItem) => item.hydrated === false)).toHaveLength(6);
    const unknownChannels = new Set(
      body.items
        .filter((item: ActivityItem) => item.channel.type === 'unknown')
        .map((item: ActivityItem) => item.channel.id),
    );
    expect(unknownChannels.size).toBe(2);
    expect(body.partial).toContain('budget');
  });

  describe('stops every read on a rate limit', () => {
    const mentions = Array.from({ length: 30 }, (_, index) =>
      mentionItem({ channel: CHANNEL_ONE, ts: tsFor(300 - index) }),
    );

    it.each([
      ['rate_limited', slackFailure('rate_limited', { retry_after_s: 30 })],
      ['slack_error ratelimited', slackFailure('slack_error', { slack_code: 'ratelimited' })],
    ])('after a hydration read fails %s', async (_label, failure) => {
      let repliesSeen = 0;
      let callsWhenLimited = -1;
      const slack = activitySlack({ feed: () => feedPage(mentions) });
      slack.setRoute('conversations.replies', async (params) => {
        repliesSeen += 1;
        if (repliesSeen === 3) {
          await delay(5);
          callsWhenLimited = slack.calls.length;
          throw failure;
        }
        await delay(25);
        return { messages: [topLevel(params.ts as string)], has_more: false };
      });

      const body = await readActivity(slack, { limit: 30 });

      expect(callsWhenLimited).toBeGreaterThan(0);
      expect(slack.calls).toHaveLength(callsWhenLimited);
      expect(body.items).toHaveLength(30);
      expect(body.partial).toContain('rate_limited');
    });

    it('fails the call when the feed read itself is rate limited', async () => {
      const slack = activitySlack({
        feed: () => {
          throw slackFailure('rate_limited', { retry_after_s: 30 });
        },
      });

      await expectSlackError(activityTool(slack)({}), 'rate_limited');
    });
  });

  it('refuses an app login before any Slack call', async () => {
    resetSandbox();
    seedToken();
    const slack = activitySlack({ feed: () => feedPage([mentionItem({ channel: CHANNEL_ONE, ts: tsFor(50) })]) });

    await expectSlackError(activityTool(slack)({}), 'unsupported_login');

    expect(slack.calls).toEqual([]);
  });

  it('keeps names opt-in and never shows a group DM name', async () => {
    const text = 'EXAMPLE-mention-text that runs well past the cut';
    const mention = mentionItem({ channel: GROUP_DM, ts: tsFor(50), author: USER_PARTNER });
    const channels = {
      [GROUP_DM]: publicChannel(GROUP_DM, GROUP_DM_SLACK_NAME, {
        is_channel: false,
        is_group: false,
        is_mpim: true,
        is_private: true,
      }),
    };
    const replies = activityRepliesRoute({}, { [`${GROUP_DM}:${tsFor(50)}`]: topLevel(tsFor(50), { text }) });

    const plain = await readActivity(activitySlack({ feed: () => feedPage([mention]), replies, channels }));

    expect(plain.items).toHaveLength(1);
    const plainKeys = keysOf(plain.items);
    for (const key of ['text', 'author_name']) expect(plainKeys.has(key), key).toBe(false);
    expect(plain.items[0].channel).not.toHaveProperty('name');
    expect(JSON.stringify(plain)).not.toContain('mpdm-');

    const named = await readActivity(activitySlack({ feed: () => feedPage([mention]), replies, channels }), {
      fields: ['text', 'author_name', 'channel_name'],
      max_text_chars: 12,
    });

    const [item] = named.items;
    expect(item.channel.name).toBe('group DM');
    expect(item.author_name).toBe(PARTNER_DISPLAY_NAME);
    if (typeof item.text !== 'string') throw new Error('expected text in named activity item');
    expect(item.text.length).toBeGreaterThan(0);
    expect(item.text.length).toBeLessThanOrEqual(12);
    expect(JSON.stringify(named)).not.toContain('mpdm-');
  });

  it('pages with a sealed cursor', async () => {
    const slackCursor = 'EXAMPLE-SLACK-CURSOR-2';
    const feed: Route = (params) =>
      params.cursor === slackCursor
        ? feedPage([])
        : feedPage([mentionItem({ channel: CHANNEL_ONE, ts: tsFor(50) })], slackCursor);
    const replies = activityRepliesRoute({}, { [`${CHANNEL_ONE}:${tsFor(50)}`]: topLevel(tsFor(50)) });
    const slack = activitySlack({ feed, replies });
    const tool = activityTool(slack);

    const first = parseResult<ActivityResult>(await tool({ tab: 'all' }));

    expect(first.hasMore).toBe(true);
    expect(typeof first.nextPageToken).toBe('string');
    expect(first.nextPageToken).not.toBe(slackCursor);
    expect(slack.callsTo('activity.feed')[0].params).toMatchObject({
      mode: 'chrono_reads_and_unreads',
      types: 'at_user,at_channel,keyword,thread_v2,message_reaction',
      limit: 20,
    });
    expect(slack.callsTo('activity.feed')[0].params.cursor).toBeUndefined();

    const second = parseResult<ActivityResult>(await tool({ tab: 'all', cursor: first.nextPageToken }));

    expect(slack.callsTo('activity.feed')[1].params.cursor).toBe(slackCursor);
    expect(second.hasMore).toBe(false);
    expect(second).not.toHaveProperty('nextPageToken');

    await expectSlackError(tool({ tab: 'mentions', cursor: first.nextPageToken }), 'invalid_cursor');
  });

  it("reports Slack's mention badge number", async () => {
    const counted = await readActivity(
      activitySlack({ counts: () => countsBody({ at_user: 8, at_channel: 3, keyword: 1, thread_v2: -4 }) }),
    );

    expect(counted.unreadMentions).toBe(12);

    const failed = await readActivity(
      activitySlack({
        counts: () => {
          throw slackFailure('slack_error', { slack_code: 'internal_error' });
        },
      }),
    );

    expect(failed.unreadMentions).toBeNull();
    expect(failed.partial).toContain('unreadable');
  });

  it('flags a page it cannot parse', async () => {
    const unknownKind = (n: number) => ({
      key: `unknown_kind-${CHANNEL_ONE}-${tsFor(n)}`,
      feed_ts: tsFor(n),
      is_unread: true,
      item: { type: 'unknown_kind' },
    });
    const withoutChannel = mentionItem({ channel: CHANNEL_ONE, ts: tsFor(30) });
    delete (withoutChannel.item.message as { channel?: string }).channel;
    const slack = activitySlack({ feed: () => feedPage([unknownKind(50), unknownKind(40), withoutChannel]) });

    const body = await readActivity(slack, { unread_only: false });

    expect(body.items).toEqual([]);
    expect(body.dropped).toBe(3);
    expect(body.partial).toContain('unrecognized');
  });
});
