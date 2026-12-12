/**
 * transcript.mjs 单元测试
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseTranscript, beforeSummary, findSummary, estimateTokens, eventSegments,
} from '../src/transcript.mjs';

const JSONL = [
  JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hello world' } }),
  JSON.stringify({
    type: 'assistant',
    timestamp: '2026-01-01T00:00:01Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'thinking' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls -la' } },
      ],
    },
  }),
  JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file1\nfile2', is_error: false }] },
  }),
  JSON.stringify({ type: 'summary', summary: 'the summary text' }),
].join('\n');

test('parseTranscript: JSONL 解析出 4 条事件', () => {
  const { events, errors } = parseTranscript(JSONL);
  assert.equal(errors.length, 0);
  assert.equal(events.length, 4);
});

test('parseTranscript: 行号从 1 开始且连续', () => {
  const { events } = parseTranscript(JSONL);
  assert.deepEqual(events.map((e) => e.line), [1, 2, 3, 4]);
});

test('parseTranscript: 角色识别', () => {
  const { events } = parseTranscript(JSONL);
  assert.equal(events[0].role, 'user');
  assert.equal(events[1].role, 'assistant');
  assert.equal(events[3].role, 'summary');
});

test('parseTranscript: 工具调用被抽出', () => {
  const { events } = parseTranscript(JSONL);
  assert.equal(events[1].toolUses.length, 1);
  assert.equal(events[1].toolUses[0].name, 'Bash');
  assert.equal(events[1].toolUses[0].input.command, 'ls -la');
});

test('parseTranscript: 工具结果被抽出', () => {
  const { events } = parseTranscript(JSONL);
  assert.equal(events[2].toolResults.length, 1);
  assert.equal(events[2].toolResults[0].content, 'file1\nfile2');
  assert.equal(events[2].toolResults[0].isError, false);
});

test('parseTranscript: 错误工具结果标记 isError', () => {
  const line = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'boom', is_error: true }] },
  });
  const { events } = parseTranscript(line);
  assert.equal(events[0].isError, true);
});

test('parseTranscript: JSON 数组也能解析', () => {
  const arr = JSON.stringify([
    { type: 'user', message: { role: 'user', content: 'a' } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'b' }] } },
  ]);
  const { events, errors } = parseTranscript(arr);
  assert.equal(errors.length, 0);
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.line), [1, 2]);
});

test('parseTranscript: 损坏行被跳过并记录，不中断整体解析', () => {
  const broken = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'good line' } }),
    '{ this is not valid json',
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'another good line' } }),
  ].join('\n');
  const { events, errors } = parseTranscript(broken);
  assert.equal(events.length, 2, '两条有效行应被解析');
  assert.equal(errors.length, 1, '一条损坏行应被记录');
  assert.equal(errors[0].line, 2);
});

test('parseTranscript: 空输入返回空结果而不抛异常', () => {
  const { events, errors } = parseTranscript('');
  assert.equal(events.length, 0);
  assert.equal(errors.length, 0);
});

test('parseTranscript: 非对象行被忽略', () => {
  const { events, errors } = parseTranscript('123\n"a string"\n{"type":"user","message":{"role":"user","content":"ok"}}');
  assert.equal(events.length, 1);
  assert.equal(errors.length, 0);
});

test('findSummary: 找到 summary 事件', () => {
  const { events } = parseTranscript(JSONL);
  const s = findSummary(events);
  assert.ok(s);
  assert.equal(s.text, 'the summary text');
  assert.equal(s.line, 4);
});

test('findSummary: 无 summary 时返回 null', () => {
  const { events } = parseTranscript('{"type":"user","message":{"role":"user","content":"x"}}');
  assert.equal(findSummary(events), null);
});

test('beforeSummary: 切掉 summary 及其后的事件', () => {
  const { events } = parseTranscript(JSONL);
  const before = beforeSummary(events);
  assert.equal(before.length, 3);
  assert.ok(!before.some((e) => e.role === 'summary'));
});

test('beforeSummary: 无 summary 时返回全部', () => {
  const { events } = parseTranscript('{"type":"user","message":{"role":"user","content":"x"}}');
  assert.equal(beforeSummary(events).length, 1);
});

test('estimateTokens: 单调递增且非零', () => {
  const a = estimateTokens('hello world');
  const b = estimateTokens('hello world this is much longer text');
  assert.ok(a > 0);
  assert.ok(b > a);
});

test('estimateTokens: 空串返回 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens(null), 0);
});

test('eventSegments: 文本与工具结果分开', () => {
  const { events } = parseTranscript(JSONL);
  const segs = eventSegments(events[2]);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'toolResult');
  assert.equal(segs[0].isError, false);
});

test('eventSegments: assistant 文本与工具调用同时存在', () => {
  const { events } = parseTranscript(JSONL);
  const segs = eventSegments(events[1]);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].kind, 'text');
  assert.ok(segs[0].text.includes('thinking'));
});
