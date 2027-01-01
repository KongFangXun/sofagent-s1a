'use strict';

/**
 * 会话 canary：每次执行打一个本会话标记，检出别人标记即视为串台。
 * Session canary: every execution carries one mark, and seeing somebody else's mark
 * means the two sessions leaked into each other.
 */

const crypto = require('node:crypto');

/** 会话标记：sha256(sessionId) 前 8 hex / per-session mark */
function mark(sessionId) {
  const seed = String(sessionId == null || sessionId === '' ? 'anon' : sessionId);
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 8);
}

/** 文本里出现的所有标记 / every mark found in the text */
function marks(text) {
  const found = [];
  const scanner = /\[canary:([0-9a-f]{8})\]/g;
  let hit = scanner.exec(String(text));
  while (hit !== null) {
    found.push(hit[1]);
    hit = scanner.exec(String(text));
  }
  return found;
}

/** 检出别家标记 / report a foreign mark, if any */
function guard(text, ownMark) {
  const foreign = marks(text).find((value) => value !== ownMark);
  return foreign === undefined ? { leaked: false, other: null } : { leaked: true, other: foreign };
}

module.exports = { mark, guard, marks };
