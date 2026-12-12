/**
 * facts.mjs 单元测试 —— 重点覆盖误分类防护
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractFacts, detectConstraint, detectDecision, looksLikeError, looksLikeTodo,
  extractPaths, extractSymbols, extractNumbers, KIND_WEIGHT,
} from '../src/facts.mjs';
import { parseTranscript, beforeSummary } from '../src/transcript.mjs';

/**
 * 把若干事件对象转成事件流
 * @param {Object[]} objs
 * @returns {Object[]}
 */
function eventsOf(objs) {
  const raw = objs.map((o) => JSON.stringify(o)).join('\n');
  return beforeSummary(parseTranscript(raw).events);
}

/**
 * 构造一条 user 文本事件
 * @param {string} text
 * @returns {Object}
 */
function userMsg(text) {
  return { type: 'user', message: { role: 'user', content: text } };
}

/**
 * 构造一条 assistant 文本事件
 * @param {string} text
 * @returns {Object}
 */
function asstMsg(text) {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } };
}

// ---------- 约束检测 ----------

test('detectConstraint: 识别 must not / never', () => {
  assert.ok(detectConstraint('You must not change the public props interface.').isConstraint);
  assert.ok(detectConstraint('Also never use eval in this codebase.').isConstraint);
});

test('detectConstraint: 识别 should / require / make sure', () => {
  assert.ok(detectConstraint('You should always run the tests.').isConstraint);
  assert.ok(detectConstraint('This requires a migration first.').isConstraint);
  assert.ok(detectConstraint('Make sure the config is updated.').isConstraint);
});

test('detectConstraint: 普通陈述句不是约束', () => {
  assert.ok(!detectConstraint('The weather is nice today.').isConstraint);
  assert.ok(!detectConstraint('Refactor the checkout form please.').isConstraint);
});

test('detectConstraint: 否定标记被正确识别', () => {
  assert.ok(detectConstraint('You must not change the props.').negated);
  assert.ok(detectConstraint('Never use eval here.').negated);
});

test('约束只从 user 抽取，assistant 自述不算约束', () => {
  const evs = eventsOf([
    userMsg('You must not change the public props interface.'),
    asstMsg('I must not claim that the tests pass without running them.'),
  ]);
  const { facts } = extractFacts(evs);
  const constraints = facts.filter((f) => f.kind === 'constraint');
  assert.equal(constraints.length, 1, '只有 user 的那句应被抽为约束');
  assert.ok(constraints[0].text.includes('public props'));
});

// ---------- 决策检测 ----------

test('detectDecision: 识别决策动词', () => {
  assert.ok(detectDecision('I decided to extract a hook.').isDecision);
  assert.ok(detectDecision('We switched from pgx to pgbouncer.').isDecision);
  assert.ok(detectDecision('Chose the simpler approach.').isDecision);
});

test('detectDecision: 理由连接词被识别', () => {
  assert.ok(detectDecision('We switched to pgbouncer because it fixes timeouts.').hasReason);
});

test('决策句同时是约束时，只计为约束（不重复计为决策）', () => {
  const evs = eventsOf([userMsg('Also never use eval in this codebase.')]);
  const { facts } = extractFacts(evs);
  assert.equal(facts.filter((f) => f.kind === 'constraint').length, 1);
  assert.equal(facts.filter((f) => f.kind === 'decision').length, 0,
    '约束句不应同时被计为决策');
});

// ---------- 错误检测 ----------

test('looksLikeError: 识别错误', () => {
  assert.ok(looksLikeError('Error: Unable to find element'));
  assert.ok(looksLikeError('ECONNREFUSED 127.0.0.1:5432'));
});

test('代码中的 error 变量名不被抽为错误事实（回归）', () => {
  const evs = eventsOf([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'const [error, setError] = useState<string | null>(null);' }],
      },
    },
  ]);
  const { facts } = extractFacts(evs);
  assert.equal(facts.filter((f) => f.kind === 'error').length, 0,
    '仅含 error 标识符的代码行不应被判定为错误');
});

test('明确的失败信号仍被抽为错误事实', () => {
  const evs = eventsOf([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'FAIL src/checkout/Form.test.tsx\nError: no element found', is_error: true }],
      },
    },
  ]);
  const { facts } = extractFacts(evs);
  assert.equal(facts.filter((f) => f.kind === 'error').length, 1);
});

test('工具结果标记 is_error 时直接抽为错误', () => {
  const evs = eventsOf([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'something went wrong', is_error: true }],
      },
    },
  ]);
  const { facts } = extractFacts(evs);
  assert.equal(facts.filter((f) => f.kind === 'error').length, 1);
});

// ---------- 路径 / 符号 / 数值 ----------

test('extractPaths: 识别相对路径', () => {
  const paths = extractPaths('edit src/checkout/Form.tsx and internal/db/pool.go');
  assert.ok(paths.includes('src/checkout/Form.tsx'));
  assert.ok(paths.includes('internal/db/pool.go'));
});

test('extractPaths: 不把 URL 当路径', () => {
  const paths = extractPaths('see https://example.com/a/b for details');
  assert.ok(!paths.some((p) => p.startsWith('http')));
});

test('extractSymbols: 识别驼峰函数名', () => {
  const syms = extractSymbols('call useCheckoutSubmit() and setError now');
  assert.ok(syms.includes('useCheckoutSubmit'));
});

test('extractNumbers: 带单位的数值', () => {
  const nums = extractNumbers('timeout 30s and 100 connections');
  assert.ok(nums.some((n) => n.value.includes('30')));
  assert.ok(nums.some((n) => n.value.includes('100')));
});

test('extractNumbers: 赋值式数值带 slot（回归：静默过期值检测的基础）', () => {
  const nums = extractNumbers('max_connections = 100');
  assert.equal(nums.length, 1);
  assert.equal(nums[0].slot, 'max_connections');
  assert.equal(nums[0].value, '100');
  assert.ok(nums[0].assigned);
});

test('extractNumbers: 自然语言赋值也被识别（回归）', () => {
  const nums = extractNumbers('I decided to lower max_connections to 50 because of the timeout');
  const hit = nums.find((n) => n.slot === 'max_connections' && n.value === '50');
  assert.ok(hit, '“lower X to 50” 应被识别为赋值');
  assert.ok(hit.verbal);
});

test('extractNumbers: 同一 slot 的新旧值都抽到（回归）', () => {
  const nums = extractNumbers('max_connections = 100 and later lower max_connections to 50');
  const slots = nums.filter((n) => n.slot === 'max_connections');
  assert.equal(slots.length, 2);
  assert.ok(slots.some((n) => n.value === '100'));
  assert.ok(slots.some((n) => n.value === '50'));
});

test('extractNumbers: 黑名单键不被当作配置项', () => {
  const nums = extractNumbers('id = 42 and timestamp = 99');
  assert.equal(nums.length, 0);
});

// ---------- 命令 ----------

test('命令从 tool_use 的 command 字段抽取', () => {
  const evs = eventsOf([
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test src/checkout --run' } }],
      },
    },
  ]);
  const { facts } = extractFacts(evs);
  const cmds = facts.filter((f) => f.kind === 'command');
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].raw, 'pnpm test src/checkout --run');
});

// ---------- 待办 ----------

test('looksLikeTodo: 识别待办', () => {
  assert.ok(looksLikeTodo('Next step: add a test for the retry path'));
  assert.ok(looksWithTodoHelper());
});

/**
 * 辅助断言：确保 TODO_MARKERS 的中文标记也生效
 * @returns {boolean}
 */
function looksWithTodoHelper() {
  return looksLikeTodo('接下来要处理文档更新');
}

test('TodoWrite 工具的条目被抽为待办', () => {
  const evs = eventsOf([
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 't1',
          name: 'TodoWrite',
          input: { todos: [{ content: 'add retry path test', status: 'pending' }] },
        }],
      },
    },
  ]);
  const { facts } = extractFacts(evs);
  const todos = facts.filter((f) => f.kind === 'todo');
  assert.equal(todos.length, 1);
  assert.equal(todos[0].raw, 'add retry path test');
});

// ---------- 整体 ----------

test('extractFacts: 每条事实都有唯一 ID 与定位信息', () => {
  const evs = eventsOf([
    userMsg('You must not change the public props interface.'),
    asstMsg('I decided to extract a useCheckoutSubmit hook because it isolates error state.'),
  ]);
  const { facts } = extractFacts(evs);
  const ids = new Set(facts.map((f) => f.id));
  assert.equal(ids.size, facts.length, 'ID 必须唯一');
  for (const f of facts) {
    assert.ok(f.id.length > 0);
    assert.ok(f.line > 0);
    assert.ok(Object.values(KIND_WEIGHT).includes(f.weight));
    assert.ok(Array.isArray(f.reason));
  }
});

test('extractFacts: 统计信息与事实一致', () => {
  const evs = eventsOf([userMsg('You must not change the public props interface.')]);
  const { facts, stats } = extractFacts(evs);
  assert.equal(stats.total, facts.length);
  const sum = Object.values(stats.byKind).reduce((a, b) => a + b, 0);
  assert.equal(sum, facts.length);
});

test('extractFacts: 空事件流不产出事实', () => {
  const { facts, stats } = extractFacts([]);
  assert.equal(facts.length, 0);
  assert.equal(stats.total, 0);
});

test('extractFacts: 重复事实被去重', () => {
  const evs = eventsOf([
    userMsg('You must not change the public props interface.'),
    userMsg('You must not change the public props interface.'),
  ]);
  const { facts } = extractFacts(evs);
  const constraints = facts.filter((f) => f.kind === 'constraint');
  assert.equal(constraints.length, 1, '相同事实应只保留一条');
});

test('extractFacts: includeToolOutput=false 时不抽工具输出', () => {
  const evs = eventsOf([
    {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Error: failed to connect', is_error: true }],
      },
    },
  ]);
  const withOut = extractFacts(evs, { includeToolOutput: true });
  const without = extractFacts(evs, { includeToolOutput: false });
  assert.ok(withOut.facts.some((f) => f.kind === 'error'));
  assert.ok(!without.facts.some((f) => f.kind === 'error'));
});
