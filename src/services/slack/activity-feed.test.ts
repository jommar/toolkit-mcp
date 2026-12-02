import { describe, expect, it, vi } from 'vitest';
import { parseFeedItem, readFeedPages, splitFeed } from './activity-feed.js';
import { CHANNEL_ID, REPLY_TS, ROOT_TS, USER_ID } from './__fixtures__/synthetic.js';

const LATER_TS = '1700000000.000300';
const VERSION = '0a1b2c3d';

function mention(type: string, unread: boolean, extra: Record<string, unknown> = {}) {
  return {
    key: `${type}-${CHANNEL_ID}-${REPLY_TS}-${ROOT_TS}`,
    feed_ts: REPLY_TS,
    is_unread: unread,
    version: VERSION,
    item: {
      type,
      message: { ts: REPLY_TS, channel: CHANNEL_ID, thread_ts: ROOT_TS, author_user_id: USER_ID, ...extra },
    },
  };
}

const threadEntryItem = {
  key: `thread_v2-${CHANNEL_ID}-${ROOT_TS}`,
  feed_ts: LATER_TS,
  is_unread: true,
  version: VERSION,
  item: {
    type: 'thread_v2',
    bundle_info: {
      payload: {
        thread_entry: {
          channel_id: CHANNEL_ID,
          thread_ts: ROOT_TS,
          latest_ts: LATER_TS,
          unread_msg_count: 2,
          min_unread_ts: REPLY_TS,
        },
      },
    },
  },
};

function pageItem(n: number) {
  return { ...mention('at_user', true), key: `at_user-${CHANNEL_ID}-page-${n}` };
}

describe('activity feed parsing', () => {
  it("takes a thread's fields from bundle_info.payload.thread_entry", () => {
    expect(parseFeedItem(threadEntryItem)).toMatchObject({
      key: threadEntryItem.key,
      type: 'thread_v2',
      kind: 'thread',
      unread: true,
      feedTs: LATER_TS,
      version: VERSION,
      channel: CHANNEL_ID,
      ts: LATER_TS,
      threadTs: ROOT_TS,
      latestTs: LATER_TS,
    });
  });

  it('takes a mention from its message, with its thread and author', () => {
    const item = mention('at_channel', false);

    expect(parseFeedItem(item)).toMatchObject({
      key: item.key,
      type: 'at_channel',
      kind: 'mention',
      unread: false,
      feedTs: REPLY_TS,
      version: VERSION,
      channel: CHANNEL_ID,
      ts: REPLY_TS,
      threadTs: ROOT_TS,
      authorId: USER_ID,
    });
  });

  it('parses nothing from an unknown type or a mention without its channel', () => {
    expect(parseFeedItem({ ...mention('at_user', true), item: { type: 'unknown_kind' } }) ?? undefined).toBeUndefined();
    expect(parseFeedItem(mention('at_user', true, { channel: undefined })) ?? undefined).toBeUndefined();
  });

  it('collapses the mention kinds of one message into one row that keeps every key', () => {
    const read = mention('at_user', false);
    const unread = mention('at_channel', true);

    const { mentions, threads, reactions } = splitFeed([parseFeedItem(read)!, parseFeedItem(unread)!]);

    expect(mentions).toHaveLength(1);
    expect(mentions[0]).toMatchObject({ activityIds: [read.key, unread.key], unread: true });
    expect(threads).toEqual([]);
    expect(reactions).toEqual([]);
  });
});

describe('the bounded feed reader', () => {
  it('follows next_cursor and stops at its page cap', async () => {
    const pages: Record<string, { items: unknown[]; response_metadata: { next_cursor: string } }> = {
      '': { items: [pageItem(1)], response_metadata: { next_cursor: 'EXAMPLE-CURSOR-2' } },
      'EXAMPLE-CURSOR-2': { items: [pageItem(2)], response_metadata: { next_cursor: 'EXAMPLE-CURSOR-3' } },
      'EXAMPLE-CURSOR-3': { items: [pageItem(3)], response_metadata: { next_cursor: 'EXAMPLE-CURSOR-4' } },
      'EXAMPLE-CURSOR-4': { items: [pageItem(4)], response_metadata: { next_cursor: '' } },
    };
    const activityFeed = vi.fn(async (params: Record<string, unknown>) => ({
      ok: true as const,
      ...pages[String(params.cursor ?? '')],
    }));

    const entries = await readFeedPages({ activityFeed }, { maxPages: 3 });

    expect(activityFeed.mock.calls.map(([params]) => params.cursor)).toEqual([
      undefined,
      'EXAMPLE-CURSOR-2',
      'EXAMPLE-CURSOR-3',
    ]);
    expect(activityFeed.mock.calls[0][0]).toMatchObject({ mode: 'chrono_reads_and_unreads' });
    expect([...entries.keys()].sort()).toEqual([pageItem(1).key, pageItem(2).key, pageItem(3).key].sort());
  });
});
