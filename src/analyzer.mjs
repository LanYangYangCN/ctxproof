/**
 * analyzer.mjs — 编排层：把各叶子模块串成完整的压缩保真度审计
 *
 * 流水线：
 *   transcript ──parse──▶ events
 *   events ──extract──▶ facts（原子事实）
 *   facts ──slotstate──▶ 每个 slot 的最新值（用于过期值检测）
 *   facts + summary ──survival──▶ 存活判定 + 危害判定
 *   判定结果 ──prove──▶ 影响证明：哪些行必须回捞，哪些必须写进 compact 指令
 *
 * 「影响证明」是本项目的落点：不只说「丢了 X」，而是说
 * 「Agent 在第 N 行之后如果需要 X，必须回捞第 M 行；否则就会出错」。
 */

import { parseTranscript, beforeSummary, findSummary, estimateTokens } from './transcript.mjs';
import { extractFacts, KIND_WEIGHT, KIND_LABEL } from './facts.mjs';
import { analyzeSurvival, VERDICTS } from './survival.mjs';

/**
 * 计算每个 slot 的「最新事实」
 *
 * 同一 slot 的多个 number 事实按行号排序，最后一个为最新值。
 * 例：`max_connections=100`（第 12 行）→ `max_connections=50`（第 88 行）
 *
 * @param {import('./facts.mjs').Fact[]} facts
 * @returns {Map<string, {value: string, line: number, factId: string}>}
 */
export function computeSlotState(facts) {
  const slots = new Map();
  for (const f of facts) {
    if (f.kind !== 'number') continue;
    const slot = f.meta && f.meta.slot;
    if (!slot) continue;
    const prev = slots.get(slot);
    if (!prev || f.line > prev.line) {
      // raw 保留完整赋值形式（`max_connections = 50`），
      // value 保留纯数值（`50`）—— 两者用途不同，别混用。
      slots.set(slot, {
        value: f.meta.numeric || f.raw,
        raw: f.raw,
        line: f.line,
        factId: f.id,
      });
    }
  }
  return slots;
}

/**
 * 找出「已经被后续事实取代」的旧事实（这些丢失无害）
 *
 * @param {import('./facts.mjs').Fact[]} facts
 * @returns {Set<string>} 被取代的事实 ID
 */
export function findSuperseded(facts) {
  const superseded = new Set();
  const slotLatest = computeSlotState(facts);
  for (const f of facts) {
    if (f.kind !== 'number') continue;
    const slot = f.meta && f.meta.slot;
    if (!slot) continue;
    const latest = slotLatest.get(slot);
    if (latest && latest.factId !== f.id) superseded.add(f.id);
  }
  return superseded;
}

/**
 * 主分析入口
 *
 * @param {Object} input
 * @param {string} input.transcript  转录内容（JSONL 或 JSON 数组）
 * @param {string} [input.summary]   摘要正文；不提供则从转录里的 summary 事件取
 * @param {number} [input.retainFrom] 磁盘上从该行起仍保留；更早的行视为已被清理
 * @param {boolean} [input.includeToolOutput=true]
 * @returns {Object} 完整审计结果
 */
export function analyze(input) {
  const { transcript, summary: summaryInput, retainFrom = null, includeToolOutput = true } = input;

  if (typeof transcript !== 'string' || transcript.length === 0) {
    throw new Error('transcript 不能为空');
  }

  // --- 1. 解析 ---
  const { events, errors: parseErrors } = parseTranscript(transcript);
  if (events.length === 0) {
    throw new Error('转录中没有解析出任何事件（请检查是否为 JSONL 或 JSON 数组）');
  }

  // --- 2. 定位摘要 ---
  let summaryText = summaryInput;
  let summaryLine = null;
  if (typeof summaryText !== 'string' || summaryText.length === 0) {
    const found = findSummary(events);
    if (!found) {
      throw new Error('未提供 summary，且转录中未找到 summary 事件');
    }
    summaryText = found.text;
    summaryLine = found.line;
  }

  // --- 3. 事实抽取（只对压缩前的部分抽取）---
  const before = beforeSummary(events);
  const { facts, stats } = extractFacts(before, { includeToolOutput });
  const slotLatest = computeSlotState(facts);
  const superseded = findSuperseded(facts);

  // --- 4. 存活判定 ---
  const { results, summary: survivalSummary } = analyzeSurvival(facts, summaryText, {
    retainFrom,
    slotLatest,
    totalLines: events.length,
  });

  // 被取代的事实：丢失一律判为无害（覆盖 survival 层的判断）
  for (const r of results) {
    if (superseded.has(r.factId) && !r.present) {
      r.harmful = false;
      r.verdict = VERDICTS.LOST_BENIGN;
      r.reasons.push('该事实已被后续同 slot 的新值取代，丢失无害');
    }
  }

  // 重算汇总（因为上面改了 verdict）
  const finalSummary = recount(results, survivalSummary);

  // --- 5. 影响证明 ---
  const proof = buildProof(results, facts, events);

  return {
    meta: {
      transcriptLines: events.length,
      eventsBeforeSummary: before.length,
      summaryLine,
      parseErrors: parseErrors.length,
      transcriptTokens: estimateTokens(transcript),
      summaryTokens: estimateTokens(summaryText),
      compressionRatio: estimateTokens(transcript) > 0
        ? estimateTokens(summaryText) / estimateTokens(transcript)
        : 0,
    },
    parseErrors,
    facts: results,
    factStats: stats,
    summary: finalSummary,
    proof,
    summaryText,
  };
}

/**
 * 在原判定结果上重算汇总统计
 * @param {import('./survival.mjs').SurvivalResult[]} results
 * @param {Object} base
 * @returns {Object}
 */
function recount(results, base) {
  const byVerdict = {};
  const byKind = {};
  let harmfulCount = 0;
  let recoverable = 0;
  let staleValue = 0;

  for (const r of results) {
    byVerdict[r.verdict] = (byVerdict[r.verdict] || 0) + 1;
    const k = `${r.kind}:${r.verdict}`;
    byKind[k] = (byKind[k] || 0) + 1;
    if (r.harmful) harmfulCount++;
    if (r.verdict === VERDICTS.LOST_RECOVERABLE) recoverable++;
    if (r.harmCode === 'STALE_VALUE') staleValue++;
  }

  const total = results.length;
  const survived = results.filter((r) => r.present && r.complete).length;
  const partial = results.filter((r) => r.verdict === VERDICTS.PARTIAL).length;
  const lost = results.filter((r) => !r.present).length;

  return {
    ...base,
    total,
    survived,
    partial,
    lost,
    harmful: harmfulCount,
    recoverable,
    staleValue,
    survivalRate: total > 0 ? (survived + partial) / total : 1,
    criticalLoss: results.filter((r) => r.harmful && r.weight === 'critical').length,
    byVerdict,
    byKind,
  };
}

/**
 * 构建「影响证明」
 *
 * 输出两类可执行的结论：
 *
 * 1. `mustRecover`：必须回捞的原文行号（附该行的完整内容与原因）
 *    → 修复动作：Agent 需要时按行号重读
 *
 * 2. `mustCarry`：必须写进下一次 compact 指令的内容
 *    → 修复动作：把「不可压缩的信息」固化到项目级指令里
 *
 * @param {import('./survival.mjs').SurvivalResult[]} results
 * @param {import('./facts.mjs').Fact[]} facts
 * @param {import('./transcript.mjs').Event[]} events
 * @returns {Object}
 */
function buildProof(results, facts, events) {
  const factById = new Map(facts.map((f) => [f.id, f]));
  const eventByLine = new Map(events.map((e) => [e.line, e]));

  const mustRecover = [];
  const mustCarry = [];

  for (const r of results) {
    if (!r.harmful) continue;

    const fact = factById.get(r.factId);
    const line = r.line;
    const ev = eventByLine.get(line);
    const originalText = ev ? ev.raw : '';

    // 可找回 → 给出回捞指令
    if (r.retrievable) {
      mustRecover.push({
        factId: r.factId,
        kind: r.kind,
        kindLabel: r.kindLabel,
        line,
        original: originalText,
        fact: r.text,
        harmCode: r.harmCode,
        weight: r.weight,
        why: r.reasons.filter((x) => x.startsWith('静默错误') || x.startsWith('约束丢失')
          || x.startsWith('关键决策丢失') || x.startsWith('命令丢失') || x.startsWith('错误根因丢失')),
        action: `回捞第 ${line} 行`,
      });
    }

    // 不可找回 → 必须写进 compact 指令，否则永久丢失
    if (!r.retrievable) {
      mustCarry.push({
        factId: r.factId,
        kind: r.kind,
        kindLabel: r.kindLabel,
        line,
        fact: r.text,
        harmCode: r.harmCode,
        weight: r.weight,
        why: r.reasons.filter((x) => x.startsWith('静默错误') || x.startsWith('约束丢失')
          || x.startsWith('关键决策丢失') || x.startsWith('命令丢失') || x.startsWith('错误根因丢失')),
        action: '写入 compact 指令',
      });
    }
  }

  // 严重度排序：critical > high > medium > low，同级按行号
  const W = { critical: 0, high: 1, medium: 2, low: 3 };
  mustRecover.sort((a, b) => (W[a.weight] - W[b.weight]) || (a.line - b.line));
  mustCarry.sort((a, b) => (W[a.weight] - W[b.weight]) || (a.line - b.line));

  // 去重行号（同一行可能有多条事实）
  const lines = [...new Set(mustRecover.map((m) => m.line))].sort((a, b) => a - b);

  return {
    mustRecover,
    mustCarry,
    recoverLines: lines,
    // 生成可直接粘贴的 compact 指令草案
    compactInstruction: buildCompactInstruction(mustCarry, mustRecover),
  };
}

/**
 * 生成 compact 指令草案
 *
 * 目标：让下一次压缩时这些内容一定活下来。
 * 依据官方实践，compact 指令应当「短、且只讲什么必须存活」。
 *
 * @param {Object[]} mustCarry
 * @param {Object[]} mustRecover
 * @returns {string}
 */
function buildCompactInstruction(mustCarry, mustRecover) {
  const items = [];
  const seen = new Set();

  for (const m of [...mustCarry, ...mustRecover]) {
    const key = `${m.kind}::${m.fact}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(m);
  }

  if (items.length === 0) return '';

  const W = { critical: 0, high: 1, medium: 2, low: 3 };
  items.sort((a, b) => (W[a.weight] - W[b.weight]) || (a.line - b.line));

  const byLabel = new Map();
  for (const it of items) {
    const label = it.kindLabel;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(it.fact);
  }

  const lines = [];
  for (const [label, list] of byLabel) {
    // 每类最多 5 条，避免指令过长反而挤占上下文
    const top = list.slice(0, 5);
    lines.push(`- ${label}：${top.map((s) => truncate(s, 120)).join('；')}`);
  }

  return [
    '以下内容在压缩后必须保留（由 ctxproof 生成）：',
    ...lines,
    '',
    '保留精确值（命令、路径、配置数值）与用户明确约束；',
    '仅保留「做了什么」的意图描述会丢失可复现性。',
  ].join('\n');
}

/**
 * 截断字符串
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function truncate(s, n) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

export { KIND_WEIGHT, KIND_LABEL, VERDICTS };
