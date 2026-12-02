import fs from 'node:fs';
import { CAPTURED_COOKIE, CAPTURED_TOKEN, sandbox, seedToken } from '../tools/home-sandbox.js';

/** Stores a web-session login: the xoxc token plus the d cookie, the only login the activity feed accepts. */
export function seedSessionLogin() {
  const record = { ...seedToken({ accessToken: CAPTURED_TOKEN }), cookie: CAPTURED_COOKIE };
  fs.writeFileSync(sandbox.tokenFile, JSON.stringify(record), { mode: 0o600 });
  return record;
}
