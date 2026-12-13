#!/usr/bin/env node
// README 体检：把文档里的每条命令真跑一遍，并把文档里写的用例数跟运行器对账。
//
// 判据纪律（家族铁律 64）：
//   失败信号是**未捕获异常**（栈回溯 / SyntaxError / Cannot find module），
//   不是退出码 —— 这个工具的契约就是「发现问题 → 退出码 1」，
//   拿退出码当判据会把「审计成功且发现问题」误判成「命令跑挂了」。
//
// 用例数纪律（家族铁律 66）：
//   README 里写「npm test  # N 个用例」时，N 必须等于运行器自己报的 `# tests N`。
//   屏幕上的数字要么是真数字，要么不写 —— 写死了就会随代码漂移。
//
// 退出码：0 全部通过 / 1 有问题 / 2 脚本自身问题。

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const README = resolve(ROOT, 'README.md');

const problems = [];

// 这些行不是「可执行命令」：装环境的、切目录的、以及体检自己（会无限套娃）。
const SKIP = [
  /^git\s+clone\b/,
  /^cd\s+/,
  /^npm\s+install\b/,
  /check-readme-commands/,
  /^npm\s+run\s+check:readme/,
];

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

// 未捕获异常的特征。先剥掉 TAP 的 `ok N -` 前缀，避免测试名里的 "TypeError" 造成误报。
function crashOf(text) {
  const stripped = stripAnsi(text)
    .split('\n')
    .map((line) => line.replace(/^(ok|not ok)\s+\d+\s+-\s+/, '').replace(/^#\s?/, ''))
    .join('\n');
  const patterns = [
    /^\s+at .+\(?file:\/\//m,
    /\bERR_MODULE_NOT_FOUND\b/,
    /\bCannot find module\b/,
    /\bSyntaxError:/,
    /\bReferenceError:/,
    /\bTypeError:/,
    /\bRangeError:/,
    /UnhandledPromiseRejection/,
    /ERR_UNHANDLED_ERROR/,
  ];
  for (const re of patterns) {
    const m = re.exec(stripped);
    if (m) return `${m[0].trim()}（…${stripped.slice(Math.max(0, m.index - 60), m.index + 80).replace(/\n/g, ' ⏎ ')}…）`;
  }
  return null;
}

function run(cmd) {
  // NODE_TEST_CONTEXT 必须删除（不是设成 ''）：变量只要存在，
  // node 就以为自己在子测试上下文里，不打 `# tests N` 汇总行。
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync('/bin/sh', ['-c', cmd], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 300_000,
    env,
  });
}

// ---- 1. 抽出 README 里的 bash 代码块 --------------------------------------

const readme = readFileSync(README, 'utf8');
const lines = readme.split('\n');

const blocks = [];
let open = null;
for (let i = 0; i < lines.length; i += 1) {
  const line = lines[i];
  if (open === null) {
    const m = /^```(\w*)\s*$/.exec(line);
    if (m) open = { lang: m[1], start: i, body: [] };
    continue;
  }
  if (/^```\s*$/.test(line)) {
    blocks.push({ ...open, end: i });
    open = null;
    continue;
  }
  open.body.push(line);
}
if (open !== null) {
  problems.push(`README 第 ${open.start + 1} 行的代码块没有闭合`);
}

const bashBlocks = blocks.filter((b) => b.lang === 'bash');
if (bashBlocks.length === 0) {
  problems.push('README 里一个 bash 代码块都没有 —— 那这份体检什么也没检查');
}

// ---- 2. 逐条真跑 ---------------------------------------------------------

const commands = [];
for (const b of bashBlocks) {
  for (const raw of b.body) {
    const cmd = raw.trim();
    if (cmd === '' || cmd.startsWith('#')) continue;
    if (SKIP.some((re) => re.test(cmd))) continue;
    commands.push({ cmd, line: b.start + 1 });
  }
}

if (commands.length === 0) {
  problems.push('bash 代码块里没有一条可执行命令 —— 体检形同虚设');
}

for (const { cmd, line } of commands) {
  const res = run(cmd);
  const combined = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const crash = crashOf(combined);
  if (crash !== null) {
    problems.push(`第 ${line} 行命令抛未捕获异常：\`${cmd}\` → ${crash}`);
    continue;
  }
  if (res.error) {
    problems.push(`第 ${line} 行命令无法执行：\`${cmd}\` → ${res.error.message}`);
    continue;
  }
  // 退出码 2 是「用法错误」，任何文档示例都不该触发它。
  if (res.status === 2) {
    problems.push(`第 ${line} 行命令以用法错误退出（2）：\`${cmd}\` → ${stripAnsi(combined).slice(0, 200).replace(/\n/g, ' ⏎ ')}`);
  }
}

// ---- 3. 文档里写的用例数必须等于运行器报的数 ------------------------------

const claimed = [];
for (let i = 0; i < lines.length; i += 1) {
  // 形如 `npm test          # 62 个用例`
  const m = /npm\s+test[^\n#]*#\s*(\d+)\s*个用例/.exec(lines[i]);
  if (m) claimed.push({ count: Number(m[1]), line: i + 1 });
}

if (claimed.length > 0) {
  const res = run('node --test');
  const tap = stripAnsi(`${res.stdout ?? ''}${res.stderr ?? ''}`);
  const m = /^#\s*tests\s+(\d+)\s*$/m.exec(tap);
  if (!m) {
    problems.push('跑了 `node --test` 但解析不到 `# tests N` 汇总行 —— 无法核对用例数');
  } else {
    const actual = Number(m[1]);
    for (const c of claimed) {
      if (c.count !== actual) {
        problems.push(`README 第 ${c.line} 行写「${c.count} 个用例」，运行器实测 ${actual} 个`);
      }
    }
  }
}

// ---- 4. 结论 --------------------------------------------------------------

if (problems.length === 0) {
  process.stdout.write(
    `README 体检通过：${commands.length} 条命令实跑无异常` +
      (claimed.length > 0 ? `，用例数与运行器一致` : '') +
      `\n`,
  );
  process.exitCode = 0;
} else {
  process.stdout.write(`README 体检发现 ${problems.length} 个问题：\n`);
  for (const p of problems) process.stdout.write(`  - ${p}\n`);
  process.exitCode = 1;
}
