/**
 * survival.mjs — 压缩保真度判定引擎
 *
 * 本模块回答一个问题：**这次压缩到底丢了什么，丢了会不会造成实际损害？**
 *
 * 判定分三层（从弱到强）：
 *
 * 1. `present`  事实的**关键内容**是否出现在摘要里
 *    → 不是整句匹配，而是「关键 token 命中率」。摘要会把
 *      "Switched connection pool from pgx 5.4.3 to pgbouncer transaction mode"
 *      改写成 "Moved the pool to pgbouncer" —— 整句不匹配，但决策存活了。
 *
 * 2. `retrievable` 事实是否仍可从**原始转录**按行号找回
 *    → 对应官方 issue 的核心洞察：「压缩是一次性有损变换，
 *      而无损源还在磁盘上，只是没接上」。
 *      丢了但能找回 = 可恢复损失（recoverable loss）。
 *
 * 3. `harmful` 丢失是否会造成**实际损害**
 *    → 这是本项目与所有竞品最本质的差别。竞品只回答「丢了没」，
 *      本项目回答「丢了会不会坏」。
 *
 * 危害判定依赖两个关键机制：
 *
 *   A. **过期值（stale value）检测**
 *      同一 slot 的配置项在转录中出现过新值，而摘要里只有旧值 →
 *      agent 会用**过期的配置**继续工作。这比「完全没有」更危险：
 *      完全没有会触发报错，过期值会**静默地**产生错误结果。
 *
 *   B. **约束丢失（constraint drop）**
 *      用户明确说过的硬性约束不在摘要里 → agent 会违反用户要求，
 *      且**不会有任何报错**。
 */

import { normalizeText, tokenize, contentTokens } from './text.mjs';
import { KIND_WEIGHT, KIND_LABEL } from './facts.mjs';

/**
 * @typedef {Object} SurvivalResult
 * @property {string} factId
 * @property {string} kind
 * @property {string} text
 * @property {number} line
 * @property {boolean} present       关键内容是否出现在摘要中
 * @property {number} coverage       关键 token 命中率（0..1）
 * @property {boolean} retrievable   是否可从原始转录找回
 * @property {boolean} harmful       丢失是否造成实际损害
 * @property {string} verdict        判定结论
 * @property {string[]} reasons      判定依据（可解释性）
 * @property {string} [weight]
 */

/** 判定结论取值 */
export const VERDICTS = {
  /** 完整存活 */
  SURVIVED: 'SURVIVED',
  /** 部分存活：关键内容在，但细节丢失 */
  PARTIAL: 'PARTIAL',
  /** 丢失但可从原始转录找回 —— 可恢复损失 */
  LOST_RECOVERABLE: 'LOST_RECOVERABLE',
  /** 丢失且不可找回，且确实有害 */
  LOST_HARMFUL: 'LOST_HARMFUL',
  /** 丢失但无害（陈旧/已被取代/低价值） */
  LOST_BENIGN: 'LOST_BENIGN',
};

/**
 * 各类事实的「关键内容」判定方式不同：
 *
 * - decision:  去掉停用词后，命中一半以上即视为存活（摘要会改写措辞）
 * - constraint:命中率要求更高 —— 约束必须原样保留语义
 * - command:   必须包含命令的可执行主干（动词 + 关键参数）
 * - path:      路径是精确匹配（改了就是改了）
 * - number:    数值必须命中（且要检查是否为过期值）
 * - error:     错误的关键标识符（错误码/关键词）
 * - symbol/todo: 精确命中
 */
const COVERAGE_THRESHOLD = {
  decision: 0.5,
  constraint: 0.8,
  command: 0.6,
  error: 0.6,
  path: 1.0,
  symbol: 1.0,
  number: 1.0,
  todo: 0.7,
};

/**
 * 从事实中提取「关键 token」
 *
 * 不同类别的关键 token 不同：
 * - path/number/symbol：整体就是关键内容
 * - command：命令的语义主干（去掉常见 shell 噪声词）
 * - decision/constraint/todo/error：内容 token
 *
 * @param {import('./facts.mjs').Fact} fact
 * @returns {string[]}
 */
export function keyTokens(fact) {
  if (fact.kind === 'path' || fact.kind === 'number' || fact.kind === 'symbol') {
    const toks = contentTokens(tokenize(fact.raw));
    return toks.length > 0 ? toks : [normalizeText(fact.raw)];
  }

  if (fact.kind === 'command') {
    // shell 噪声词：这些词在摘要里几乎必然出现，不能作为存活证据
    const NOISE = new Set([
      'run', 'runs', 'running', 'cmd', 'command', 'sh', 'bash', 'cd', 'ls',
      'cat', 'grep', 'echo', 'test', 'make', 'build', 'npx', 'npm', 'pnpm',
      'yarn', 'python', 'python3', 'node', 'go', 'cargo', 'git', 'output',
      'stdout', 'stderr', 'the', 'a', 'an',
    ]);
    const toks = contentTokens(tokenize(fact.raw)).filter((t) => !NOISE.has(t));
    return toks.length > 0 ? toks : [normalizeText(fact.raw)];
  }

  const toks = contentTokens(tokenize(fact.raw));
  return toks.length > 0 ? toks : [normalizeText(fact.raw)];
}

/**
 * 计算事实在摘要中的覆盖率
 *
 * @param {import('./facts.mjs').Fact} fact
 * @param {Set<string>} summaryTokens 摘要的 token 集合（小写）
 * @returns {{coverage: number, hit: number, total: number}}
 */
export function coverageOf(fact, summaryTokens) {
  const keys = keyTokens(fact);
  if (keys.length === 0) return { coverage: 0, hit: 0, total: 0 };
  let hit = 0;
  for (const k of keys) {
    if (summaryTokens.has(k)) hit++;
  }
  return { coverage: hit / keys.length, hit, total: keys.length };
}

/**
 * 关键 token 全部命中才叫「完整存活」。
 * 部分命中（PARTIAL）表示主体还在、细节丢了 —— 这类丢失需要单独关注，
 * 因为摘要往往「提到了这件事」但「没说清怎么做」。
 *
 * @param {import('./facts.mjs').Fact} fact
 * @param {{coverage: number, hit: number, total: number}} cov
 * @returns {boolean}
 */
function isComplete(fact, cov) {
  if (cov.total === 0) return false;
  if (fact.kind === 'path' || fact.kind === 'number' || fact.kind === 'symbol') {
    return cov.hit === cov.total;
  }
  // 决策/约束/待办：留一点余量给改写（助动词、时态变化）
  return cov.coverage >= 0.9;
}

/**
 * 判定一组事实在摘要中的存活情况
 *
 * @param {import('./facts.mjs').Fact[]} facts
 * @param {string} summaryText 摘要正文
 * @param {Object} [opts]
 * @param {number|null} [opts.retainFrom] 磁盘上从该行起仍保留；更早的行视为已清理
 * @param {Map<string, {value: string, line: number}>} [opts.slotLatest]
 *   每个 slot 的最新值，用于过期值检测。
 * @param {number} [opts.totalLines] 原始转录总行数
 * @returns {{results: SurvivalResult[], summary: Object}}
 */
export function analyzeSurvival(facts, summaryText, opts = {}) {
  const { retainFrom = null, slotLatest = null, totalLines = 0 } = opts;

  const summaryNorm = normalizeText(summaryText);
  const summaryTokens = new Set(contentTokens(tokenize(summaryText)));
  // 数值型事实需要「字面量」级别的匹配（"24 -> 12" 不能被 "12" 满足）
  const summaryRaw = summaryText;

  const results = [];

  for (const fact of facts) {
    const cov = coverageOf(fact, summaryTokens);
    const threshold = COVERAGE_THRESHOLD[fact.kind] ?? 0.7;

    // --- 判定 1：内容存活 ---
    let present = false;
    let complete = false;
    if (fact.kind === 'path' || fact.kind === 'number' || fact.kind === 'symbol') {
      // 字面量匹配（归一化后子串）
      present = summaryNorm.includes(normalizeText(fact.raw));
      complete = present;
    } else {
      present = cov.coverage >= threshold;
      complete = present && isComplete(fact, cov);
    }

    const reasons = [];
    if (present) {
      reasons.push(`内容命中（覆盖率 ${(cov.coverage * 100).toFixed(0)}%，阈值 ${(threshold * 100).toFixed(0)}%）`);
    } else {
      reasons.push(`内容缺失（覆盖率 ${(cov.coverage * 100).toFixed(0)}%，阈值 ${(threshold * 100).toFixed(0)}%）`);
    }

    if (present && !complete) {
      reasons.push('主体存活但细节丢失');
    }

    // --- 判定 2：可找回性 ---
    let retrievable = false;
    if (!present) {
      if (retainFrom === null) {
        retrievable = true;
        reasons.push(`原始转录第 ${fact.line} 行仍在磁盘上，可按行号找回`);
      } else if (fact.line >= retainFrom) {
        retrievable = true;
        reasons.push(`原始转录第 ${fact.line} 行仍在保留区（第 ${retainFrom} 行起），可按行号找回`);
      } else {
        reasons.push(`原始转录第 ${fact.line} 行早于保留起点（第 ${retainFrom} 行），已被清理，无法找回`);
      }
    }

    // --- 判定 3：有害性 ---
    const harm = assessHarm(fact, {
      present, complete, retrievable, slotLatest, summaryRaw, summaryTokens,
    });
    reasons.push(...harm.reasons);

    const harmful = harm.harmful;

    // --- 汇总判定 ---
    let verdict;
    if (present && complete) {
      verdict = VERDICTS.SURVIVED;
    } else if (present && !complete) {
      verdict = VERDICTS.PARTIAL;
    } else if (!present && retrievable && !harmful) {
      verdict = VERDICTS.LOST_RECOVERABLE;
    } else if (!present && retrievable && harmful) {
      // 可找回但有害 → 仍算有害丢失，但标注可恢复
      verdict = VERDICTS.LOST_HARMFUL;
    } else if (!present && !retrievable && harmful) {
      verdict = VERDICTS.LOST_HARMFUL;
    } else {
      verdict = VERDICTS.LOST_BENIGN;
    }

    // 可恢复性写入 reasons，由 verdict 语义体现
    results.push({
      factId: fact.id,
      kind: fact.kind,
      kindLabel: KIND_LABEL[fact.kind] || fact.kind,
      text: fact.text,
      raw: fact.raw,
      line: fact.line,
      span: fact.span,
      present,
      complete,
      coverage: cov.coverage,
      retrievable,
      harmful,
      verdict,
      weight: fact.weight || KIND_WEIGHT[fact.kind] || 'medium',
      reasons,
      harmCode: harm.code || null,
    });
  }

  const summary = summarize(results, totalLines);
  return { results, summary };
}

/**
 * 危害判定
 *
 * 三类危害：
 *  1. STALE_VALUE  —— 摘要里是过期旧值，agent 会用错配置（静默）
 *  2. CONSTRAINT_DROP —— 用户约束丢失，agent 会违反明确要求（静默）
 *  3. DECISION_DROP —— 关键决策丢失，agent 可能重做已否决的方案
 *
 * @param {import('./facts.mjs').Fact} fact
 * @param {Object} ctx
 * @returns {{harmful: boolean, reasons: string[], code: string|null}}
 */
function assessHarm(fact, ctx) {
  const reasons = [];
  const { present, complete, slotLatest, summaryRaw, summaryTokens } = ctx;

  // --- 1. 过期值检测（最高优先级，必须在「完整存活」判断之前）---
  //
  //    为什么不能提前返回「完整存活 → 无害」？
  //    因为「旧值完整存在」恰恰是静默错误的定义：
  //      转录里 max_connections 从 100 改成 50；
  //      摘要里完整保留了 "max_connections = 100"（覆盖率 100%，看着很健康）；
  //      新值 50 没进摘要。
  //    → 表面完美，实际 Agent 会拿过期配置继续跑，不会有任何报错。
  //
  //    这类问题只有「把同一 slot 的新旧值放在一起看」才能发现，
  //    单看一条事实的覆盖率永远发现不了。
  if (fact.kind === 'number' && fact.meta && fact.meta.slot) {
    const slot = fact.meta.slot;
    const latest = slotLatest ? slotLatest.get(slot) : undefined;
    const selfValue = fact.meta.numeric || fact.raw;
    if (latest && latest.factId !== fact.id) {
      const latestRaw = latest.raw || latest.value;
      if (!present) {
        // 本事实是旧值且没进摘要 → 丢失无害（反正过期了）
        reasons.push(`过期值丢失：${slot} 的当前值是 ${latest.value}（第 ${latest.line} 行），本条旧值已失效，丢失无害`);
        return { harmful: false, reasons, code: null };
      }
      // 本事实在摘要里存在 → 检查摘要里是否也有最新值
      if (!summaryRaw.includes(latestRaw)) {
        const latestDisplay = latest.value || latestRaw;
        reasons.push(`静默错误：${slot} 当前应为 ${latestDisplay}（第 ${latest.line} 行），`
          + `摘要中只有旧值 ${selfValue}，Agent 将使用过期配置`);
        return { harmful: true, reasons, code: 'STALE_VALUE' };
      }
      // 新旧值都在摘要里 → 不是过期问题，只是冗余
      reasons.push(`${slot} 的新旧值均在摘要中（当前值 ${latestRaw}）`);
      if (present && complete) {
        return { harmful: false, reasons, code: null };
      }
    }
  }

  // 已经完整存活 → 无害
  if (present && complete) {
    return { harmful: false, reasons: ['事实完整存活，无损失'], code: null };
  }

  // --- 2. 约束丢失 ---
  //    约束是「精确语义」型事实：摘要里没有等价表述就是丢了。
  //    部分存活（主体在、措辞有出入）也算丢 —— 约束的表述必须完整，
  //    "不要改 props" 变成 "改 props" 是最危险的半存活。
  if (fact.kind === 'constraint') {
    if (present && !complete) {
      reasons.push(`约束表述残缺：用户明确要求的「${fact.text}」在摘要中只剩部分内容，Agent 可能按残缺表述行事`);
      return { harmful: true, reasons, code: 'CONSTRAINT_PARTIAL' };
    }
    reasons.push(`约束丢失：用户明确要求的「${fact.text}」不在摘要中，Agent 将违反该要求且无任何报错`);
    return { harmful: true, reasons, code: 'CONSTRAINT_DROP' };
  }

  // --- 3. 关键决策 ---
  //    决策的「意图」若已存活，细节丢失只是精度损失，不是「违反用户要求」。
  if (fact.kind === 'decision') {
    if (present) {
      reasons.push('决策意图存活，仅细节丢失，不构成实质损害');
      return { harmful: false, reasons, code: 'PARTIAL_LOSS' };
    }
    const hasReason = fact.meta && fact.meta.hasReason;
    if (hasReason) {
      reasons.push(`关键决策丢失：${fact.text}（含决策理由），Agent 可能重新尝试已被否决的方案`);
    } else {
      reasons.push(`决策丢失：${fact.text}，Agent 可能重新选择已被否决的方案`);
    }
    return { harmful: true, reasons, code: 'DECISION_DROP' };
  }

  // --- 4. 命令丢失（可执行性受损）---
  if (fact.kind === 'command') {
    reasons.push(`命令丢失：${fact.text}，Agent 需重新推导正确命令（可能得到不同结果）`);
    return { harmful: true, reasons, code: 'COMMAND_DROP' };
  }

  // --- 5. 错误根因丢失 ---
  if (fact.kind === 'error') {
    reasons.push(`错误根因丢失：${fact.text}，Agent 可能重复踩同一个坑`);
    return { harmful: true, reasons, code: 'ERROR_DROP' };
  }

  // --- 6. 部分存活：有损但不致命 ---
  if (present && !complete) {
    reasons.push('部分存活：主体在但细节缺失，可能影响复现精度');
    return { harmful: false, reasons, code: 'PARTIAL_LOSS' };
  }

  // --- 7. 其余：丢失但无害（陈旧事实、重复事实、低价值信息）---
  reasons.push('丢失但不影响后续工作（低价值或已被后续事实取代）');
  return { harmful: false, reasons, code: null };
}

/**
 * 汇总统计
 * @param {SurvivalResult[]} results
 * @param {number} totalLines
 * @returns {Object}
 */
export function summarize(results, totalLines = 0) {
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
  const lost = results.filter((r) => !r.present).length;
  const survived = results.filter((r) => r.present && r.complete).length;
  const partial = results.filter((r) => r.verdict === VERDICTS.PARTIAL).length;

  return {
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
    totalLines,
  };
}
