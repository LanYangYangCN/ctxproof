/**
 * report.mjs — 报告渲染：把审计结果转成终端可读文本 / Markdown / JSON
 *
 * 渲染原则（沿用 Day 3/5 的经验）：
 *  - 结论在最前，不要让读者先读一堆统计再自己找结论
 *  - 数字要诚实：分母、样本量、置信度来源都要标出来
 *  - 「无害的丢失」也要列出来，但要折叠在末尾 —— 读者需要知道裁剪掉了什么
 */

import { VERDICTS } from './survival.mjs';
import { KIND_LABEL } from './facts.mjs';

const VERDICT_LABEL = {
  SURVIVED: '完整存活',
  PARTIAL: '部分存活',
  LOST_RECOVERABLE: '丢失·可找回',
  LOST_HARMFUL: '丢失·有害',
  LOST_BENIGN: '丢失·无害',
};

const BAR = '─'.repeat(72);

/**
 * 渲染纯文本报告
 * @param {Object} result analyze() 的返回值
 * @returns {string}
 */
export function renderText(result) {
  const { summary, proof, meta, facts } = result;
  const out = [];

  // --- 结论先行 ---
  out.push(BAR);
  out.push('  上下文压缩保真度审计报告  (ctxproof)');
  out.push(BAR);
  out.push('');

  const headline = buildHeadline(result);
  out.push(`  ${headline.title}`);
  out.push(`  ${headline.detail}`);
  out.push('');

  // --- 关键指标 ---
  out.push('  【总体指标】');
  out.push(`    原子事实总数        ${summary.total}`);
  out.push(`    完整存活            ${summary.survived}`);
  out.push(`    部分存活            ${summary.partial}`);
  out.push(`    完全丢失            ${summary.lost}`);
  out.push(`    其中造成实际损害    ${summary.harmful}   ← 需要处理`);
  out.push(`    其中静默错误        ${summary.staleValue}   ← 最危险（无报错）`);
  out.push(`    丢失但可按行号找回  ${summary.recoverable}`);
  out.push(`    存活率              ${(summary.survivalRate * 100).toFixed(1)}%`);
  out.push('');

  out.push('  【压缩概况】');
  out.push(`    转录行数            ${meta.transcriptLines}`);
  out.push(`    转录估算 token      ${meta.transcriptTokens}`);
  out.push(`    摘要估算 token      ${meta.summaryTokens}`);
  out.push(`    压缩比              ${(meta.compressionRatio * 100).toFixed(1)}%`);
  if (meta.parseErrors > 0) {
    out.push(`    ⚠ 解析失败行        ${meta.parseErrors}（已跳过，未中断审计）`);
  }
  out.push('');

  // --- 必须处理的（有害丢失）---
  const harmful = facts.filter((f) => f.harmful);
  if (harmful.length > 0) {
    out.push('  【需要处理：造成实际损害的丢失】');
    for (const f of harmful) {
      const tag = f.harmCode === 'STALE_VALUE' ? '⚠ 静默错误' : '● 有害';
      out.push('');
      out.push(`    ${tag}  ${f.factId}  ${f.kindLabel}  [权重 ${f.weight}]`);
      out.push(`      事实：${truncate(f.text, 100)}`);
      if (f.present) {
        out.push(`      原始位置：第 ${f.line} 行（内容仍在摘要中，细节有缺失）`);
      } else if (f.retrievable) {
        out.push(`      原始位置：第 ${f.line} 行（可回捞）`);
      } else {
        out.push(`      原始位置：第 ${f.line} 行（已清理，不可回捞）`);
      }
      for (const r of f.reasons) {
        if (r.startsWith('内容') || r.startsWith('主体')) continue;
        out.push(`      → ${r}`);
      }
    }
    out.push('');
  }

  // --- 影响证明 ---
  if (proof.mustRecover.length > 0 || proof.mustCarry.length > 0) {
    out.push('  【影响证明：可执行的修复动作】');
    if (proof.mustRecover.length > 0) {
      out.push('');
      out.push(`    ▸ 需回捞原文（${proof.mustRecover.length} 项，涉及 ${proof.recoverLines.length} 行）`);
      for (const m of proof.mustRecover.slice(0, 10)) {
        out.push(`      行 ${String(m.line).padStart(4)}  [${m.kindLabel}] ${truncate(m.fact, 70)}`);
      }
      if (proof.mustRecover.length > 10) {
        out.push(`      …… 另有 ${proof.mustRecover.length - 10} 项`);
      }
    }
    if (proof.mustCarry.length > 0) {
      out.push('');
      out.push(`    ▸ 需写入 compact 指令（${proof.mustCarry.length} 项，已不可回捞）`);
      for (const m of proof.mustCarry.slice(0, 10)) {
        out.push(`      行 ${String(m.line).padStart(4)}  [${m.kindLabel}] ${truncate(m.fact, 70)}`);
      }
      if (proof.mustCarry.length > 10) {
        out.push(`      …… 另有 ${proof.mustCarry.length - 10} 项`);
      }
    }
    out.push('');
  }

  // --- 分类统计 ---
  out.push('  【按事实类别统计】');
  const kinds = Object.keys(KIND_LABEL);
  for (const k of kinds) {
    const total = summary.byKind[`${k}:${VERDICTS.SURVIVED}`] || 0;
    const partial = summary.byKind[`${k}:${VERDICTS.PARTIAL}`] || 0;
    const recov = summary.byKind[`${k}:${VERDICTS.LOST_RECOVERABLE}`] || 0;
    const harm = summary.byKind[`${k}:${VERDICTS.LOST_HARMFUL}`] || 0;
    const benign = summary.byKind[`${k}:${VERDICTS.LOST_BENIGN}`] || 0;
    const tot = total + partial + recov + harm + benign;
    if (tot === 0) continue;
    out.push(`    ${KIND_LABEL[k].padEnd(6)} 共 ${String(tot).padStart(3)}  ` +
      `存活 ${total}  部分 ${partial}  可找回 ${recov}  有害 ${harm}  无害 ${benign}`);
  }
  out.push('');

  // --- 被裁剪的无害丢失 ---
  const benign = facts.filter((f) => f.verdict === VERDICTS.LOST_BENIGN);
  if (benign.length > 0) {
    out.push(`  【已裁剪：无害丢失 ${benign.length} 项（陈旧值 / 低价值信息，不影响后续工作）】`);
    for (const f of benign.slice(0, 5)) {
      out.push(`      ${f.factId}  [${f.kindLabel}] ${truncate(f.text, 60)}`);
    }
    if (benign.length > 5) out.push(`      …… 另有 ${benign.length - 5} 项`);
    out.push('');
  }

  out.push(BAR);
  return out.join('\n');
}

/**
 * 生成一句话结论
 * @param {Object} result
 * @returns {{title: string, detail: string}}
 */
function buildHeadline(result) {
  const { summary } = result;
  if (summary.total === 0) {
    return { title: '未提取到任何原子事实', detail: '转录内容可能不含可识别的决策/约束/命令。' };
  }
  if (summary.staleValue > 0) {
    return {
      title: `⛔ 发现 ${summary.staleValue} 处静默错误：摘要保留了过期旧值`,
      detail: 'Agent 会使用过期配置继续工作，不会触发任何报错 —— 这是比"丢失"更危险的一类问题。',
    };
  }
  if (summary.harmful === 0) {
    return {
      title: `✅ 压缩未造成实质损害（${summary.total} 项事实全部无害）`,
      detail: `存活率 ${(summary.survivalRate * 100).toFixed(1)}%，丢失部分均可按行号回捞。`,
    };
  }
  if (summary.criticalLoss > 0) {
    return {
      title: `⛔ ${summary.harmful} 项事实丢失造成损害，其中 ${summary.criticalLoss} 项为关键级`,
      detail: `需回捞 ${summary.recoverable} 行；关键约束/决策丢失会让 Agent 违反用户要求或重走弯路。`,
    };
  }
  return {
    title: `⚠ ${summary.harmful} 项事实丢失造成损害`,
    detail: `存活率 ${(summary.survivalRate * 100).toFixed(1)}%，详见下方逐条说明。`,
  };
}

/**
 * 渲染 Markdown 报告
 * @param {Object} result
 * @returns {string}
 */
export function renderMarkdown(result) {
  const { summary, proof, meta } = result;
  const out = [];
  const headline = buildHeadline(result);

  out.push('# 上下文压缩保真度审计报告');
  out.push('');
  out.push(`> **${headline.title}**  \n> ${headline.detail}`);
  out.push('');

  out.push('## 总体指标');
  out.push('');
  out.push('| 指标 | 数值 |');
  out.push('|---|---|');
  out.push(`| 原子事实总数 | ${summary.total} |`);
  out.push(`| 完整存活 | ${summary.survived} |`);
  out.push(`| 部分存活 | ${summary.partial} |`);
  out.push(`| 完全丢失 | ${summary.lost} |`);
  out.push(`| **造成实际损害** | **${summary.harmful}** |`);
  out.push(`| **静默错误（过期旧值）** | **${summary.staleValue}** |`);
  out.push(`| 丢失但可按行号找回 | ${summary.recoverable} |`);
  out.push(`| 存活率 | ${(summary.survivalRate * 100).toFixed(1)}% |`);
  out.push('');
  out.push(`压缩比：转录 ${meta.transcriptTokens} token → 摘要 ${meta.summaryTokens} token（${(meta.compressionRatio * 100).toFixed(1)}%）`);
  out.push('');

  const harmful = result.facts.filter((f) => f.harmful);
  if (harmful.length > 0) {
    out.push('## 需要处理的事实');
    out.push('');
    out.push('| ID | 类别 | 权重 | 位置 | 事实 | 问题 |');
    out.push('|---|---|---|---|---|---|');
    for (const f of harmful) {
      out.push(`| ${f.factId} | ${f.kindLabel} | ${f.weight} | 第 ${f.line} 行 | ${escapeCell(truncate(f.text, 80))} | ${f.harmCode || '-'} |`);
    }
    out.push('');
  }

  if (proof.mustRecover.length > 0) {
    out.push('## 需回捞的原文行');
    out.push('');
    out.push('| 行号 | 类别 | 内容 | 原因 |');
    out.push('|---|---|---|---|');
    for (const m of proof.mustRecover) {
      out.push(`| ${m.line} | ${m.kindLabel} | ${escapeCell(truncate(m.fact, 70))} | ${escapeCell((m.why[0] || '').replace(/^→\s*/, ''))} |`);
    }
    out.push('');
  }

  if (proof.compactInstruction) {
    out.push('## 建议的 compact 指令');
    out.push('');
    out.push('```text');
    out.push(proof.compactInstruction);
    out.push('```');
    out.push('');
  }

  out.push('## 按事实类别统计');
  out.push('');
  out.push('| 类别 | 总数 | 存活 | 部分 | 可找回 | 有害 | 无害 |');
  out.push('|---|---|---|---|---|---|---|');
  for (const k of Object.keys(KIND_LABEL)) {
    const total = summary.byKind[`${k}:${VERDICTS.SURVIVED}`] || 0;
    const partial = summary.byKind[`${k}:${VERDICTS.PARTIAL}`] || 0;
    const recov = summary.byKind[`${k}:${VERDICTS.LOST_RECOVERABLE}`] || 0;
    const harm = summary.byKind[`${k}:${VERDICTS.LOST_HARMFUL}`] || 0;
    const benign = summary.byKind[`${k}:${VERDICTS.LOST_BENIGN}`] || 0;
    const tot = total + partial + recov + harm + benign;
    if (tot === 0) continue;
    out.push(`| ${KIND_LABEL[k]} | ${tot} | ${total} | ${partial} | ${recov} | ${harm} | ${benign} |`);
  }
  out.push('');

  return out.join('\n');
}

/**
 * 转义 Markdown 表格单元格
 * @param {string} s
 * @returns {string}
 */
function escapeCell(s) {
  return String(s || '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/**
 * 截断
 * @param {string} s
 * @param {number} n
 * @returns {string}
 */
function truncate(s, n) {
  if (typeof s !== 'string') return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/**
 * 渲染 JSON（供 CI 消费）
 * @param {Object} result
 * @returns {string}
 */
export function renderJson(result) {
  return JSON.stringify({
    meta: result.meta,
    summary: result.summary,
    proof: {
      mustRecover: result.proof.mustRecover.map(stripRaw),
      mustCarry: result.proof.mustCarry.map(stripRaw),
      recoverLines: result.proof.recoverLines,
      compactInstruction: result.proof.compactInstruction,
    },
    facts: result.facts.map((f) => ({
      id: f.factId,
      kind: f.kind,
      kindLabel: f.kindLabel,
      text: f.text,
      line: f.line,
      present: f.present,
      complete: f.complete,
      coverage: Number(f.coverage.toFixed(4)),
      retrievable: f.retrievable,
      harmful: f.harmful,
      verdict: f.verdict,
      weight: f.weight,
      harmCode: f.harmCode,
      reasons: f.reasons,
    })),
  }, null, 2);
}

/**
 * 去掉 raw 字段（JSON 报告不需要原文，避免体积膨胀）
 * @param {Object} r
 * @returns {Object}
 */
function stripRaw(r) {
  const { original, ...rest } = r;
  return rest;
}
