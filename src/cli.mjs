#!/usr/bin/env node
/**
 * cli.mjs — ctxproof 命令行入口
 *
 * 子命令：
 *   audit      审计一次压缩的保真度（转录 + 摘要 → 报告）
 *   plan       仅从转录生成「必须存活清单」（压缩前预演）
 *   rules      列出判定规则与结论定义
 *
 * 退出码语义（CI 门禁用）：
 *   0  未发现造成损害的丢失
 *   1  发现造成损害的丢失（含静默错误）
 *   2  用法错误 / 输入解析失败
 */

import { readFileSync, existsSync } from 'node:fs';
import { analyze, computeSlotState } from './analyzer.mjs';
import { renderText, renderMarkdown, renderJson } from './report.mjs';
import { VERDICTS } from './survival.mjs';
import { KIND_LABEL, KIND_WEIGHT } from './facts.mjs';
import { estimateTokens } from './transcript.mjs';

const USAGE = `ctxproof — 上下文压缩保真度审计器

用法：
  ctxproof audit  --transcript <file> [--summary <file>] [选项]
  ctxproof plan   --transcript <file> [选项]
  ctxproof rules

audit 选项：
  --transcript <file>   会话转录（JSONL 或 JSON 数组）        [必填]
  --summary <file>      压缩摘要；缺省时取转录中的 summary 事件
  --retain-from <n>     磁盘上仍保留第 n 行及之后（更早的视为已清理）
  --format <fmt>        text | markdown | json              [默认 text]
  --no-tool-output      不从工具输出中抽取错误事实
  --out <file>          结果写入文件（仍会打印到 stdout）

plan 选项：
  --transcript <file>   会话转录                              [必填]
  --format <fmt>        text | json                           [默认 text]
  --top <n>             输出前 n 条高价值事实                 [默认 20]

退出码：0=无损害  1=发现损害  2=用法错误
`;

/**
 * 解析命令行参数
 * @param {string[]} argv
 * @returns {{cmd: string, opts: Object}}
 */
function parseArgs(argv) {
  const opts = {};
  const cmd = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'audit';
  const rest = cmd === argv[0] ? argv.slice(1) : argv;

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) continue;
    const name = a.slice(2);
    const next = rest[i + 1];
    if (name === 'no-tool-output') {
      opts.includeToolOutput = false;
      continue;
    }
    if (name === 'help' || name === 'h') {
      opts.help = true;
      continue;
    }
    if (next === undefined || next.startsWith('--')) {
      opts[name] = true;
      continue;
    }
    opts[name] = next;
    i++;
  }
  return { cmd, opts };
}

/**
 * 读取文件
 * @param {string} p
 * @returns {string}
 */
function readFile(p) {
  if (!existsSync(p)) {
    throw new UsageError(`文件不存在: ${p}`);
  }
  try {
    return readFileSync(p, 'utf8');
  } catch (e) {
    throw new UsageError(`读取失败: ${p} (${e.message})`);
  }
}

/** 用法错误 */
class UsageError extends Error {}

/**
 * 执行 plan 子命令：只从转录生成高价值事实清单
 * @param {Object} opts
 * @returns {number}
 */
function runPlan(opts) {
  const tPath = opts.transcript;
  if (!tPath || tPath === true) throw new UsageError('plan 需要 --transcript <file>');

  const transcript = readFile(tPath);
  const result = analyze({ transcript, summary: ' ' });

  const rank = { critical: 0, high: 1, medium: 2, low: 3 };
  const sorted = [...result.facts].sort((a, b) =>
    (rank[a.weight] - rank[b.weight]) || (a.line - b.line));

  const top = Number(opts.top) > 0 ? Number(opts.top) : 20;

  if (opts.format === 'json') {
    const payload = {
      meta: result.meta,
      totalFacts: result.facts.length,
      mustSurvive: sorted.slice(0, top).map((f) => ({
        id: f.factId,
        kind: f.kind,
        kindLabel: f.kindLabel,
        weight: f.weight,
        line: f.line,
        text: f.text,
        reasons: f.reasons,
      })),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  const lines = [];
  lines.push('═'.repeat(72));
  lines.push('  ctxproof plan — 压缩前「必须存活」清单');
  lines.push('═'.repeat(72));
  lines.push('');
  lines.push(`  转录行数：${result.meta.transcriptLines}    估算 token：${result.meta.transcriptTokens}`);
  lines.push(`  识别原子事实：${result.facts.length} 条    展示前 ${Math.min(top, sorted.length)} 条`);
  lines.push('');

  const groups = new Map();
  for (const f of sorted.slice(0, top)) {
    if (!groups.has(f.kind)) groups.set(f.kind, []);
    groups.get(f.kind).push(f);
  }

  for (const [kind, list] of groups) {
    lines.push(`  【${KIND_LABEL[kind]}】${list.length} 条`);
    for (const f of list) {
      const flag = f.weight === 'critical' ? '●' : f.weight === 'high' ? '○' : '·';
      lines.push(`    ${flag} ${f.factId}  行 ${String(f.line).padStart(4)}  ${truncate(f.text, 88)}`);
    }
    lines.push('');
  }

  lines.push('  提示：把 critical / high 项写进项目的 compact 指令，压缩时优先保留。');
  lines.push('═'.repeat(72));
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * 执行 rules 子命令
 * @returns {number}
 */
function runRules() {
  const lines = [];
  lines.push('  ctxproof 判定规则');
  lines.push('═'.repeat(72));
  lines.push('');
  lines.push('  【结论定义】');
  lines.push(`    ${VERDICTS.SURVIVED.padEnd(18)} 关键内容完整存在于摘要中`);
  lines.push(`    ${VERDICTS.PARTIAL.padEnd(18)} 主体存在但细节丢失`);
  lines.push(`    ${VERDICTS.LOST_RECOVERABLE.padEnd(18)} 丢失，但可从原始转录按行号找回`);
  lines.push(`    ${VERDICTS.LOST_HARMFUL.padEnd(18)} 丢失且造成实际损害`);
  lines.push(`    ${VERDICTS.LOST_BENIGN.padEnd(18)} 丢失但无害（陈旧值 / 低价值）`);
  lines.push('');
  lines.push('  【危害代码】');
  lines.push('    STALE_VALUE      摘要保留过期旧值，Agent 将使用过期配置（静默，最危险）');
  lines.push('    CONSTRAINT_DROP  用户硬性约束丢失，Agent 违反要求且无报错');
  lines.push('    DECISION_DROP    关键决策丢失，Agent 可能重走弯路');
  lines.push('    COMMAND_DROP     命令丢失，Agent 需重新推导（可能得到不同结果）');
  lines.push('    ERROR_DROP       错误根因丢失，Agent 可能重复踩坑');
  lines.push('    PARTIAL_LOSS     部分存活，细节缺失影响复现精度');
  lines.push('');
  lines.push('  【事实类别与丢失代价】');
  for (const k of Object.keys(KIND_LABEL)) {
    lines.push(`    ${KIND_LABEL[k].padEnd(8)} ${KIND_WEIGHT[k].padEnd(9)} ${k}`);
  }
  lines.push('═'.repeat(72));
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * 执行 audit 子命令
 * @param {Object} opts
 * @returns {number}
 */
function runAudit(opts) {
  const tPath = opts.transcript;
  if (!tPath || tPath === true) throw new UsageError('audit 需要 --transcript <file>');

  const transcript = readFile(tPath);
  const summary = opts.summary && opts.summary !== true ? readFile(opts.summary) : undefined;

  // --retain-from n：磁盘上从第 n 行开始保留，更早的行视为已被清理
  let retainFrom = null;
  if (opts['retain-from'] && opts['retain-from'] !== true) {
    const n = Number(opts['retain-from']);
    if (!Number.isFinite(n) || n < 1) throw new UsageError('--retain-from 需要一个正整数行号');
    retainFrom = n;
  }

  const result = analyze({
    transcript,
    summary,
    retainFrom,
    includeToolOutput: opts.includeToolOutput !== false,
  });

  const fmt = opts.format || 'text';
  let text;
  if (fmt === 'json') text = renderJson(result);
  else if (fmt === 'markdown') text = renderMarkdown(result);
  else text = renderText(result);

  if (opts.out && opts.out !== true) {
    try {
      require('node:fs').writeFileSync(opts.out, `${text}\n`, 'utf8');
    } catch (e) {
      throw new UsageError(`写入失败: ${opts.out} (${e.message})`);
    }
  }

  process.stdout.write(`${text}\n`);
  return result.summary.harmful > 0 ? 1 : 0;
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
 * 入口
 * @param {string[]} argv
 * @returns {number}
 */
export function main(argv) {
  const { cmd, opts } = parseArgs(argv);

  if (opts.help || cmd === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    switch (cmd) {
      case 'audit': return runAudit(opts);
      case 'plan': return runPlan(opts);
      case 'rules': return runRules();
      default:
        process.stderr.write(`未知子命令: ${cmd}\n\n${USAGE}`);
        return 2;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`用法错误: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    process.stderr.write(`运行失败: ${e.message}\n`);
    return 2;
  }
}

const isMain = (() => {
  try {
    return process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
  } catch {
    return false;
  }
})();

if (isMain) {
  // 不用 process.exit()：管道场景下可能丢 stdout，用 exitCode + 自然退出
  process.exitCode = main(process.argv.slice(2));
}
