import './__fixtures__/tools/home-sandbox.js';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import { slackConfirmWriteHandler, slackPrepareWriteHandler } from './write-tools.js';
import { WriteGate } from './write-gate.js';
import { createClock } from './__fixtures__/tools/clock.js';
import { createToolContext } from './__fixtures__/tools/context.js';
import {
  expectSlackError,
  parseResult,
  type WriteConfirmation,
  type WritePreview,
} from './__fixtures__/tools/assertions.js';
import { removeSandbox, resetSandbox, seedToken } from './__fixtures__/tools/home-sandbox.js';
import { slackFailure } from './__fixtures__/tools/fake-slack.js';
import { CHANNEL_ONE, CHANNEL_THREE, OTHER_TEAM, tsFor } from './__fixtures__/tools/ids.js';
import { ROOM_NAME, postItem } from './__fixtures__/tools/write-fixtures.js';
import {
  createMarkReadFakeSlack,
  mentionItem,
  reactionItem,
  seedSessionToken,
  threadItem,
  type RawFeedItem,
} from './__fixtures__/mark-read/feed-fixtures.js';

const MENTION_TS = tsFor(100);
const MENTION_FEED_TS = '1700000100.000200';
const SECOND_MENTION_TS = tsFor(200);
const THREAD_ROOT_TS = tsFor(50);
const MENTION_TEXT = 'first line of the mention\nsecond line of the mention';

const mention = mentionItem({ ts: MENTION_TS, feedTs: MENTION_FEED_TS });
const secondMention = mentionItem({ ts: SECOND_MENTION_TS });

function setUp(feed: RawFeedItem[]) {
  const slack = createMarkReadFakeSlack(feed);
  slack.addMessage(CHANNEL_ONE, MENTION_TS, MENTION_TEXT);
  slack.addMessage(CHANNEL_ONE, SECOND_MENTION_TS, 'the second mention');
  slack.addMessage(CHANNEL_ONE, THREAD_ROOT_TS, 'the thread root');
  const clock = createClock();
  const gate = new WriteGate({ now: clock.now });
  const context = createToolContext({ slack, clock, gate });
  return {
    slack,
    prepare: slackPrepareWriteHandler(context),
    confirm: slackConfirmWriteHandler(context),
  };
}

function markItem(...activityIds: string[]) {
  return { action: 'mark_read', activity_ids: activityIds };
}

function markedKeys(slack: ReturnType<typeof setUp>['slack']): string[] {
  return slack.client.markActivity.mock.calls.map(([params]) => (params as { key: string }).key);
}

describe('slack_prepare_write and slack_confirm_write: mark_read', () => {
  beforeEach(() => {
    resetSandbox();
    seedSessionToken();
  });

  afterAll(() => {
    removeSandbox();
  });

  it('previews and freezes a mention mark', async () => {
    const { slack, prepare, confirm } = setUp([mention, secondMention]);

    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(mention.key)] }));

    expect(typeof preview.confirmation_token).toBe('string');
    const item = preview.items[0];
    expect(item).toMatchObject({
      index: 0,
      action: 'mark_read',
      activity_ids: [mention.key],
      count: 1,
      kind: 'mention',
      unread: true,
      channel: { id: CHANNEL_ONE, type: 'public_channel', name: ROOM_NAME },
      link: 'https://example-team.slack.com/archives/C0EXAMPLE01/p1700000100000100',
      first_line: 'first line of the mention',
    });
    expect(item.error).toBeUndefined();
    expect(slack.client.markActivity).not.toHaveBeenCalled();

    await confirm({ confirmation_token: preview.confirmation_token });

    expect(slack.client.markActivity).toHaveBeenCalledTimes(1);
    expect(slack.client.markActivity.mock.calls[0][0]).toEqual({
      type: 'at_user',
      feed_ts: MENTION_FEED_TS,
      key: mention.key,
    });
  });

  it('refuses mark_read with an app login', async () => {
    seedToken();
    const { slack, prepare } = setUp([mention]);

    await expectSlackError(prepare({ items: [markItem(mention.key)] }), 'unsupported_login');

    expect(slack.calls).toHaveLength(0);
    expect(slack.client.markActivity).not.toHaveBeenCalled();
  });

  it('refuses mark_read mixed with other writes', async () => {
    const { slack, prepare } = setUp([mention]);

    const error = await expectSlackError(prepare({ items: [markItem(mention.key), postItem()] }), 'mixed_actions');

    expect(error.code).toBe(ProtocolErrorCode.InvalidParams);
    expect(error.message).not.toContain('confirmation_token');
    expect(slack.calls).toHaveLength(0);
  });

  it('withholds the token for an unknown or malformed id', async () => {
    const fourPagesOfOtherMentions = Array.from({ length: 120 }, (_, index) =>
      mentionItem({ ts: tsFor(1000 + index) }),
    );
    const { slack, prepare } = setUp(fourPagesOfOtherMentions);
    const absentKey = `at_user-${CHANNEL_ONE}-${tsFor(5)}`;

    const preview = parseResult<WritePreview>(
      await prepare({ items: [markItem('at_user C0EXAMPLE01'), markItem(absentKey)] }),
    );

    expect(preview.confirmation_token).toBeUndefined();
    expect(preview.items.map((item: { error?: { code: string } }) => item.error?.code)).toEqual([
      'invalid_id',
      'not_in_recent_feed',
    ]);
    const feedReads = slack.callsTo('activity.feed').length;
    expect(feedReads).toBeGreaterThanOrEqual(1);
    expect(feedReads).toBeLessThanOrEqual(3);
    expect(slack.client.markActivity).not.toHaveBeenCalled();
  });

  it('never marks thread or reaction keys', async () => {
    const thread = threadItem({ threadTs: THREAD_ROOT_TS, latestTs: tsFor(60) });
    const reaction = reactionItem({ ts: tsFor(70), feedTs: tsFor(71) });
    const threadedMention = mentionItem({ ts: tsFor(80), threadTs: tsFor(40) });
    const dedupedThread = threadItem({ threadTs: tsFor(40), latestTs: tsFor(80) });
    const { slack, prepare, confirm } = setUp([threadedMention, dedupedThread, thread, reaction, mention]);
    slack.addMessage(CHANNEL_ONE, tsFor(80), 'a threaded mention', tsFor(40));
    slack.addMessage(CHANNEL_ONE, tsFor(40), 'its thread root');

    const onlyUnmarkable = parseResult<WritePreview>(await prepare({ items: [markItem(thread.key)] }));
    expect(onlyUnmarkable.confirmation_token).toBeUndefined();
    expect(onlyUnmarkable.items[0].error?.code).toBe('kind_not_markable');

    const onlyReaction = parseResult<WritePreview>(await prepare({ items: [markItem(reaction.key)] }));
    expect(onlyReaction.confirmation_token).toBeUndefined();
    expect(onlyReaction.items[0].error?.code).toBe('kind_not_markable');

    const mixedRow = parseResult<WritePreview>(
      await prepare({ items: [markItem(threadedMention.key, dedupedThread.key)] }),
    );
    expect(typeof mixedRow.confirmation_token).toBe('string');
    expect(mixedRow.items[0].skipped_ids).toEqual([dedupedThread.key]);
    expect(mixedRow.items[0].warnings).toContain('kind_not_markable');

    await confirm({ confirmation_token: mixedRow.confirmation_token });

    expect(markedKeys(slack)).toEqual([threadedMention.key]);
  });

  it('warns, not fails, on an already read item', async () => {
    const readMention = mentionItem({ ts: MENTION_TS, unread: false });
    const { prepare } = setUp([readMention]);

    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(readMention.key)] }));

    expect(preview.items[0].error).toBeUndefined();
    expect(preview.items[0].warnings).toContain('already_read');
    expect(typeof preview.confirmation_token).toBe('string');
  });

  it('carries the slack_connect warning', async () => {
    const sharedMention = mentionItem({ channel: CHANNEL_THREE, ts: tsFor(300) });
    const { slack, prepare } = setUp([sharedMention]);
    slack.addMessage(CHANNEL_THREE, tsFor(300), 'a mention in a shared channel');

    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(sharedMention.key)] }));

    expect(preview.items[0].warnings).toContain('slack_connect');
  });

  it('marks each frozen key once on confirm', async () => {
    const channelMention = mentionItem({ type: 'at_channel', ts: MENTION_TS, feedTs: MENTION_FEED_TS });
    const { slack, prepare, confirm } = setUp([mention, channelMention, secondMention]);
    const preview = parseResult<WritePreview>(
      await prepare({ items: [markItem(mention.key, channelMention.key), markItem(secondMention.key)] }),
    );

    const confirmed = parseResult<WriteConfirmation>(await confirm({ confirmation_token: preview.confirmation_token }));

    expect(markedKeys(slack)).toEqual([mention.key, channelMention.key, secondMention.key]);
    expect(confirmed.results).toHaveLength(2);
    expect(confirmed.results[0]).toMatchObject({
      action: 'mark_read',
      channel_id: CHANNEL_ONE,
      status: 'ok',
      marked_ids: [mention.key, channelMention.key],
      unread_after: false,
    });
    expect(confirmed.results[1]).toMatchObject({
      status: 'ok',
      marked_ids: [secondMention.key],
      unread_after: false,
    });

    const replay = parseResult<WriteConfirmation>(await confirm({ confirmation_token: preview.confirmation_token }));

    expect(replay.already_sent).toBe(true);
    expect(slack.client.markActivity).toHaveBeenCalledTimes(3);
  });

  it('refuses a mark when the item changed', async () => {
    const changes: Array<[string, Partial<RawFeedItem>]> = [
      ['version', { version: 'a2' }],
      ['feed_ts', { feed_ts: tsFor(150) }],
    ];
    for (const [label, change] of changes) {
      const { slack, prepare, confirm } = setUp([mention, secondMention]);
      const preview = parseResult<WritePreview>(
        await prepare({ items: [markItem(mention.key), markItem(secondMention.key)] }),
      );
      slack.updateFeedItem(mention.key, change);

      const confirmed = parseResult<WriteConfirmation>(
        await confirm({ confirmation_token: preview.confirmation_token }),
      );

      expect(confirmed.results[0].status, label).toBe('error');
      expect(confirmed.results[0].error?.code, label).toBe('changed');
      expect(confirmed.results[1].status, label).toBe('ok');
      expect(markedKeys(slack), label).toEqual([secondMention.key]);
    }
  });

  it('refuses a mark that left the feed', async () => {
    const { slack, prepare, confirm } = setUp([mention, secondMention]);
    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(mention.key)] }));
    slack.removeFeedItem(mention.key);

    const confirmed = parseResult<WriteConfirmation>(await confirm({ confirmation_token: preview.confirmation_token }));

    expect(confirmed.results[0].status).toBe('error');
    expect(confirmed.results[0].error?.code).toBe('not_in_recent_feed');
    expect(slack.client.markActivity).not.toHaveBeenCalled();
  });

  it('re-checks workspace and login at confirm', async () => {
    const switches: Array<[string, () => void]> = [
      ['workspace_changed', () => seedSessionToken(OTHER_TEAM)],
      ['unsupported_login', () => seedToken()],
    ];
    for (const [code, switchLogin] of switches) {
      resetSandbox();
      seedSessionToken();
      const { slack, prepare, confirm } = setUp([mention, secondMention]);
      const preview = parseResult<WritePreview>(
        await prepare({ items: [markItem(mention.key), markItem(secondMention.key)] }),
      );
      const feedReadsAtPrepare = slack.callsTo('activity.feed').length;
      switchLogin();

      const confirmed = parseResult<WriteConfirmation>(
        await confirm({ confirmation_token: preview.confirmation_token }),
      );

      expect(
        confirmed.results.map((result: { error?: { code: string } }) => result.error?.code),
        code,
      ).toEqual([code, code]);
      expect(slack.callsTo('activity.feed').length, code).toBe(feedReadsAtPrepare);
      expect(slack.client.markActivity, code).not.toHaveBeenCalled();
    }
  });

  it('reports the keys marked before a failure', async () => {
    const channelMention = mentionItem({ type: 'at_channel', ts: MENTION_TS, feedTs: MENTION_FEED_TS });
    const { slack, prepare, confirm } = setUp([mention, channelMention]);
    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(mention.key, channelMention.key)] }));
    let marks = 0;
    slack.setActivityRoute('activity.markRead', () => {
      marks += 1;
      if (marks === 2) throw slackFailure('rate_limited', { retry_after_s: 30 });
      return {};
    });

    const confirmed = parseResult<WriteConfirmation>(await confirm({ confirmation_token: preview.confirmation_token }));

    expect(confirmed.results[0]).toMatchObject({
      status: 'error',
      marked_ids: [mention.key],
      error: { code: 'rate_limited' },
    });
  });

  it('fails an item whose ids name different messages with target_mismatch', async () => {
    const { slack, prepare } = setUp([mention, secondMention]);

    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(mention.key, secondMention.key)] }));

    expect(preview.confirmation_token).toBeUndefined();
    expect(preview.items[0].error?.code).toBe('target_mismatch');
    expect(slack.client.markActivity).not.toHaveBeenCalled();
  });

  it('previews a threaded mention whose thread root is deleted with an empty first line', async () => {
    const orphanedMention = mentionItem({ ts: tsFor(90), threadTs: tsFor(30) });
    const { slack, prepare } = setUp([orphanedMention]);
    slack.addMessage(CHANNEL_ONE, tsFor(90), 'a reply whose root is gone', tsFor(30));

    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(orphanedMention.key)] }));

    expect(preview.items[0].error).toBeUndefined();
    expect(preview.items[0].first_line).toBe('');
    expect(typeof preview.confirmation_token).toBe('string');
  });

  it('reads no feed and reports unread_after null on a repeat confirm', async () => {
    const { slack, prepare, confirm } = setUp([mention]);
    const preview = parseResult<WritePreview>(await prepare({ items: [markItem(mention.key)] }));
    await confirm({ confirmation_token: preview.confirmation_token });
    const feedReadsAfterFirstConfirm = slack.callsTo('activity.feed').length;

    const replay = parseResult<WriteConfirmation>(await confirm({ confirmation_token: preview.confirmation_token }));

    expect(replay.already_sent).toBe(true);
    expect(slack.callsTo('activity.feed').length).toBe(feedReadsAfterFirstConfirm);
    expect(replay.results[0].unread_after).toBeNull();
    expect(slack.client.markActivity).toHaveBeenCalledTimes(1);
  });
});
