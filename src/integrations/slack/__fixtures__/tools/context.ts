import type { FakeClock } from './clock.js';
import type { FakeOAuth } from './fake-oauth.js';
import type { FakeSlack } from './fake-slack.js';

export interface ToolContextParts {
  slack: FakeSlack;
  clock: FakeClock;
  oauth?: FakeOAuth;
  gate?: unknown;
}

/**
 * The single bag every tool factory receives: `{ slack, oauth, gate, now }`.
 * This test double combines a partial Slack client, a fake OAuth implementation,
 * and an optional gate across several factories with different nominal contexts.
 * Keep the erased return at this boundary until those factories expose structural ports;
 * asserting that the partial fake is a real SlackClient would be misleading.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the heterogeneous test-double boundary is not a nominal client
export function createToolContext(parts: ToolContextParts): any {
  return {
    slack: parts.slack.client,
    oauth: parts.oauth?.oauth,
    gate: parts.gate,
    now: parts.clock.now,
  };
}
