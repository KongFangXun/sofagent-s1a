'use strict';

/**
 * RP-16 M1 甲线 · 双信号只读侧：可选顶层 `energy` / `preview` 的解析、fail-closed 校验与成行。
 * RP-16 M1 line-A: parsing, fail-closed validation and line rendering for the optional
 * top-level `energy` / `preview` signals.
 * 口径（DECISIONS 0132 已签最小增量）：既有 `{dist, model}` 必填不变；`energy` 缺失=未测，
 * `preview` 缺失=未测；字段出现但形状 / 取值非法（非有限数、越界、非数组、空数组、超 3 项、
 * 重复 candidate、项内多余键、weight 非降序等）一律按坏回包拒绝（fail-closed），不得静默当作未测。
 * `normalizeDist` 仍只校 `dist`；本模块同样不扫描顶层未知多余字段——未知键静默忽略，与现行口径一致。
 * 阈值属 R2 人定，未签前 energy 只读、不参与 action；本件不含任何默认阈值，`tightenByEnergy`
 * 未接线，调用点留待 R2 签阈值后另批启用。
 */

const MAX_PREVIEW = 3;

/** 自动放行动作：仅这两类允许被 energy 加严 / auto-pass actions that energy may tighten */
const AUTO_ACTIONS = new Set(['local', 'self_answer']);

/** 动作闭集（schema.sql judgments CHECK 枚举）/ closed action set */
const ACTION_CLOSED = new Set(['self_answer', 'local', 'escalate', 'ask']);

/** 校验 0–1 有限数；非法即抛（fail-closed）/ validate a finite number in [0,1] */
function finite01(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} 须为有限数（fail-closed）`);
  }
  if (value < 0 || value > 1) throw new Error(`${label} 须 ∈[0,1]（fail-closed）`);
  return value;
}

/** 校验 preview 单项 / validate one preview entry
 *  项内只许 `{candidate, weight}` 两键（对齐 dist stray-key 口径：项内多余键 fail-closed）；
 *  注意与顶层未知键区分：顶层多余键仍按 J-2 现状静默忽略，不在本模块扫描。
 *  Only the two declared keys are allowed per entry; extra top-level keys stay silently ignored. */
function parsePreviewItem(item, index) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`preview[${index}] 须为对象（fail-closed）`);
  }
  const stray = Object.keys(item).filter((key) => key !== 'candidate' && key !== 'weight');
  if (stray.length > 0) {
    throw new Error(`preview[${index}] 未知多余键：${stray.join(',')}（fail-closed）`);
  }
  if (typeof item.candidate !== 'string' || item.candidate.trim() === '') {
    throw new Error(`preview[${index}].candidate 须为非空字符串（fail-closed）`);
  }
  const weight = finite01(item.weight, `preview[${index}].weight`);
  return { candidate: item.candidate, weight };
}

/** 校验 preview 数组（1–3 项）/ validate the preview array (1 to 3 entries)
 *  口径（DECISIONS 0132「按概率降序」）：
 *  - 显式空数组 `[]` 在场但零项 = 坏回包，fail-closed 拒绝；缺失 / 显式 null 仍归未测（null）。
 *  - candidate 不得重复（对齐 dist 重复键口径）；
 *  - weight 须非递增（`w[i] >= w[i+1]`），乱序 / 反序 fail-closed 拒绝；不悄悄排序改写模型输出。
 *  An explicit empty array is a bad reply and is rejected; missing/null means unmeasured.
 *  Duplicate candidates are rejected; weights must be non-increasing (no silent reorder). */
function parsePreview(raw) {
  if (!Array.isArray(raw)) throw new Error('preview 须为数组（fail-closed）');
  if (raw.length === 0) {
    throw new Error('preview 至少 1 项（fail-closed）');
  }
  if (raw.length > MAX_PREVIEW) {
    throw new Error(`preview 至多 ${MAX_PREVIEW} 项（fail-closed）`);
  }
  const items = raw.map((item, i) => parsePreviewItem(item, i));
  const seen = new Set();
  for (const entry of items) {
    if (seen.has(entry.candidate)) {
      throw new Error(`preview candidate 不得重复："${entry.candidate}" 两次（fail-closed）`);
    }
    seen.add(entry.candidate);
  }
  for (let i = 1; i < items.length; i += 1) {
    if (items[i - 1].weight < items[i].weight) {
      throw new Error(`preview 须按 weight 概率降序（非递增）：preview[${i - 1}] < preview[${i}]（fail-closed）`);
    }
  }
  return items;
}

/**
 * 解析回包双信号。`parsed` 为已 `JSON.parse` 的回包对象；未知多余顶层字段静默忽略。
 * Parse the two optional signals; unknown extra top-level keys are silently ignored.
 * 返回 `{ energy: number|null, preview: [{candidate, weight}]|null }`；缺失（含显式 null）= 未测（null）。
 * Missing (including an explicit null) means unmeasured and reads as null.
 */
function parseSignals(parsed) {
  const signals = { energy: null, preview: null };
  if (!parsed || typeof parsed !== 'object') return signals;
  if (parsed.energy !== undefined && parsed.energy !== null) {
    signals.energy = finite01(parsed.energy, 'energy');
  }
  if (parsed.preview !== undefined && parsed.preview !== null) {
    signals.preview = parsePreview(parsed.preview);
  }
  return signals;
}

/**
 * 成行：`signal: energy=<0.000|unmeasured> preview=<c1:0.60,c2:0.40|unmeasured>`。
 * Render the read-only signal line; both signals unmeasured returns null (line omitted).
 * 两项都未测时省略该行；行只进 stdout `lines`，不进 judgments 列 / 新表 / migration。
 */
function signalLine(signals) {
  if (!signals || (signals.energy == null && signals.preview == null)) return null;
  const energy = signals.energy == null ? 'unmeasured' : signals.energy.toFixed(3);
  const preview = signals.preview == null
    ? 'unmeasured'
    : signals.preview.map((p) => `${p.candidate}:${p.weight.toFixed(2)}`).join(',');
  return `signal: energy=${energy} preview=${preview}`;
}

/**
 * energy 只加严纯函数（**未接线**，R2 阈值签核后另批启用；本批不进 action 落判）。
 * Energy-only tightening pure function (NOT wired; enabled only after the R2 threshold is signed).
 * 语义：`threshold` 必须显式传入、无默认值；energy 未测（null/undefined）→ 原动作不变；
 * 仅自动放行动作 `local` / `self_answer` 在 `energy ≥ threshold` 时加严到 `escalate`；
 * `ask` / `escalate` 不得被放宽回 `local` / `self_answer`；不抵消 dist 档位；两信号不互相抵消。
 * Only auto-pass actions may be tightened; ask/escalate are never loosened, and the dist
 * band verdict is never overridden.
 */
function tightenByEnergy(bandAction, energy, threshold) {
  if (!ACTION_CLOSED.has(bandAction)) {
    throw new Error(`动作闭集外：${String(bandAction)}（fail-closed）`);
  }
  if (threshold === undefined || threshold === null
    || typeof threshold !== 'number' || !Number.isFinite(threshold)
    || threshold < 0 || threshold > 1) {
    throw new Error('threshold 须显式传入 ∈[0,1] 有限数（R2 签核，无默认值）');
  }
  if (energy === null || energy === undefined) return bandAction;
  finite01(energy, 'energy');
  if (!AUTO_ACTIONS.has(bandAction)) return bandAction;
  return energy >= threshold ? 'escalate' : bandAction;
}

module.exports = {
  parseSignals, signalLine, tightenByEnergy,
  MAX_PREVIEW, AUTO_ACTIONS, ACTION_CLOSED,
};
