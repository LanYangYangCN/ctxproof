/**
 * ctxproof — 上下文压缩保真度审计器
 *
 * 公开 API
 * --------
 *   analyze(transcript, summary)  → 完整审计结果
 *   analyzeFromFile(...)          → 同上，从文件读取
 *   extractFacts(events)          → 原子事实
 *   analyzeSurvival(facts, s)     → 存活判定
 *   renderText / renderMarkdown / renderJson → 报告渲染
 */

export { analyze, computeSlotState, findSuperseded } from './analyzer.mjs';
export { parseTranscript, beforeSummary, findSummary, estimateTokens } from './transcript.mjs';
export {
  extractFacts, KIND_WEIGHT, KIND_LABEL,
  detectConstraint, detectDecision, looksLikeError, looksLikeTodo,
  extractPaths, extractSymbols, extractNumbers,
} from './facts.mjs';
export {
  analyzeSurvival, coverageOf, keyTokens, summarize, VERDICTS,
} from './survival.mjs';
export { renderText, renderMarkdown, renderJson } from './report.mjs';
export { main } from './cli.mjs';

import { readFileSync } from 'node:fs';

/**
 * 从文件执行审计（便捷 API）
 * @param {Object} opts
 * @param {string} opts.transcriptPath
 * @param {string} [opts.summaryPath]
 * @param {number} [opts.retainFrom]
 * @returns {Object}
 */
export function analyzeFromFile(opts) {
  const transcript = readFileSync(opts.transcriptPath, 'utf8');
  const summary = opts.summaryPath ? readFileSync(opts.summaryPath, 'utf8') : undefined;
  return analyze({ transcript, summary, retainFrom: opts.retainFrom ?? null });
}
