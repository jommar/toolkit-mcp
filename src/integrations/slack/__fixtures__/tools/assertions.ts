import { expect } from 'vitest';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { BatchEntry } from '../../../../services/slack/batch-runner.js';

interface TextResult {
  content: Array<{ type: string; text?: string }>;
}

/** Parses a tool result: one text item holding single-line JSON. */
export function parseResult<T>(result: unknown): T {
  const content = (result as TextResult).content;
  expect(content).toHaveLength(1);
  expect(content[0].type).toBe('text');
  const text = content[0].text ?? '';
  expect(text).not.toContain('\n');
  return JSON.parse(text) as T;
}

/** Assert the status before accessing the fields belonging to that batch variant. */
export function assertBatchStatus<T, S extends BatchEntry<T>['status']>(
  entry: BatchEntry<T>,
  status: S,
): asserts entry is Extract<BatchEntry<T>, { status: S }> {
  expect(entry.status).toBe(status);
  if (entry.status !== status) throw new Error(`expected batch status ${status}, got ${entry.status}`);
}

interface WriteError {
  code: string;
  message: string;
  step?: string;
  slack_code?: string;
}

/** Preview fields vary by action, and a failed item contains only its error. */
export interface WritePreview {
  confirmation_token?: string;
  items: Array<{
    error?: WriteError;
    destination?: {
      type: string;
      participants?: Array<{ user_id: string; display_name: string }>;
      thread_root?: { ts: string };
    };
    file?: { resolved_path: string; via_symlink: boolean; name: string; size: number; type: string; sha256: string };
    mentions?: Array<{ kind: string; id: string; display_name: string }>;
    warnings?: string[];
    skipped_ids?: string[];
    first_line?: string;
  }>;
}

export interface WriteConfirmation {
  already_sent: boolean;
  results: Array<{
    status: 'ok' | 'error';
    error?: WriteError;
    channel_id?: string;
    file_id?: string;
    permalink?: string;
    unread_after?: boolean | null;
  }>;
}

async function rejectionOf(action: Promise<unknown> | (() => unknown)): Promise<unknown> {
  try {
    await (typeof action === 'function' ? action() : action);
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The action must throw a ProtocolError whose message names `slack.<code>:`. */
export async function expectSlackError(
  action: Promise<unknown> | (() => unknown),
  code: string,
): Promise<ProtocolError> {
  const error = await rejectionOf(action);
  expect(error, `expected a thrown slack.${code} error`).toBeInstanceOf(ProtocolError);
  expect((error as ProtocolError).message).toContain(`slack.${code}:`);
  return error as ProtocolError;
}

/** The action must throw a ProtocolError carrying the InvalidParams code. */
export async function expectInvalidParams(action: Promise<unknown> | (() => unknown)): Promise<ProtocolError> {
  const error = await rejectionOf(action);
  expect(error, 'expected a thrown InvalidParams error').toBeInstanceOf(ProtocolError);
  expect((error as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
  return error as ProtocolError;
}
