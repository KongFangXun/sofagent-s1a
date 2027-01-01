'use strict';

/**
 * 历史单元切分：消息 / 工具调用 / 工具返回 / 任务事件 / 心跳，逐条一个单元。
 * Split session history into units: message, tool call, tool result, task event, heartbeat.
 * 单元是压缩的最小处置对象，各自独立定态。
 * A unit is the smallest compression target and is disposed of independently.
 */

const KINDS = new Set(['message', 'tool_call', 'tool_result', 'task_event', 'heartbeat']);

/** 把历史数组切成单元；未知 kind 直接报错，不猜 / split history, unknown kinds fail loudly */
function toUnits(history) {
  if (!Array.isArray(history)) throw new Error('history must be an array');
  return history.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw new Error(`history[${index}]: not an object`);
    const kind = String(raw.kind || '');
    if (!KINDS.has(kind)) throw new Error(`history[${index}]: unknown kind ${kind}`);
    return { index, kind, text: String(raw.text == null ? '' : raw.text) };
  });
}

/** 码点长度（不按 UTF-16 计）/ code-point length */
function length(text) {
  return [...String(text)].length;
}

module.exports = { toUnits, length, KINDS };
