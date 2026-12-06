#!/usr/bin/env node
/**
 * B38: a connection-drop failure notice only says "already shown text is kept"
 * when output actually reached the screen. Run after `tsc -p tsconfig.json`.
 */
import assert from 'node:assert/strict';

const { formatChatErrorMessage } = await import('../core/dist/debug-session-log.js');

const drop = new Error('TypeError: fetch failed');
const kept = '위에 이미 나온 글은 유지됩니다';

const none = formatChatErrorMessage(drop, { sawOutput: false });
assert.equal(none.includes(kept), false, none);
assert.match(none, /응답을 받기 전에 연결이 끊겼습니다/);
assert.match(none, /받은 글은 없습니다/);

const some = formatChatErrorMessage(drop, { sawOutput: true });
assert.ok(some.includes(kept), some);

const unknown = formatChatErrorMessage(drop);
assert.equal(unknown.includes(kept), false, unknown);
assert.match(unknown, /나온 글이 있다면/);

// An error that reports its own sawOutput (ResponsesFailedError shape) is honoured.
const failed = Object.assign(new Error('terminated'), { sawOutput: false });
assert.match(formatChatErrorMessage(failed), /응답을 받기 전에/);

// Non-drop errors are unchanged by the option.
assert.equal(formatChatErrorMessage(new Error('HTTP 400: bad'), { sawOutput: false }), 'HTTP 400: bad');

console.log('verify-failure-notice-output: OK');
