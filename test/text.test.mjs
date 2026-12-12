/**
 * text.mjs 单元测试 —— 纯叶子模块
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeText, tokenize, contentTokens, splitSentences,
  normalizeNumber, isCodeLike, sha256, stableStringify,
  STOPWORDS, NUMBER_KEY_STOPLIST, NEGATION_CUES,
} from '../src/text.mjs';

test('normalizeText: 小写化并折叠空白', () => {
  assert.equal(normalizeText('  Hello   WORLD  '), 'hello world');
  assert.equal(normalizeText(''), '');
  assert.equal(normalizeText(null), '');
  assert.equal(normalizeText(undefined), '');
});

test('normalizeText: 全角转半角', () => {
  assert.equal(normalizeText('ＡＢＣ１２３'), 'abc123');
  assert.equal(normalizeText('（）'), '()');
});

test('tokenize: 保留字符偏移', () => {
  const src = 'useEffect(() => {}, [])';
  const toks = tokenize(src);
  assert.ok(toks.length > 0);
  assert.equal(toks[0].t, 'useEffect');
  assert.equal(toks[0].start, 0);
  // 每个 token 的原文切片必须与 token 本身一致（偏移量正确性）
  for (const tk of toks) {
    assert.equal(src.slice(tk.start, tk.end), tk.t);
  }
});

test('tokenize: 空输入返回空数组', () => {
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize(null), []);
});

test('contentTokens: 过滤停用词与单字符', () => {
  const toks = contentTokens(tokenize('the quick brown fox a of it'));
  assert.ok(!toks.includes('the'));
  assert.ok(!toks.includes('a'));
  assert.ok(toks.includes('quick'));
  assert.ok(toks.includes('brown'));
});

test('STOPWORDS 不含有信息量的技术词', () => {
  for (const w of ['error', 'timeout', 'pool', 'database', 'test']) {
    assert.ok(!STOPWORDS.has(w), `"${w}" 不应被当作停用词`);
  }
});

test('splitSentences: 按句末标点切分并保留偏移', () => {
  const text = 'First one. Second one! Third?';
  const sents = splitSentences(text);
  assert.equal(sents.length, 3);
  assert.ok(sents[0].text.startsWith('First one'));
  assert.ok(sents[1].text.startsWith('Second one'));
  assert.ok(sents[2].text.startsWith('Third'));
});

test('splitSentences: 偏移量能正确还原原文', () => {
  const text = 'Alpha beta. Gamma delta.';
  for (const s of splitSentences(text)) {
    assert.equal(text.slice(s.start, s.end).trim(), s.text);
  }
});

test('splitSentences: 空输入', () => {
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences(null), []);
});

test('normalizeNumber: 去千分位与单位', () => {
  assert.equal(normalizeNumber('1,024'), '1024');
  assert.equal(normalizeNumber('1_024'), '1024');
  assert.equal(normalizeNumber('1024 bytes'), '1024');
  assert.equal(normalizeNumber('30s'), '30');
  assert.equal(normalizeNumber('$50'), '50');
});

test('isCodeLike: 识别技术标识符', () => {
  assert.ok(isCodeLike('src/index.mjs'));
  assert.ok(isCodeLike('useCheckoutSubmit'));
  assert.ok(isCodeLike('MAX_CONNECTIONS'));
  assert.ok(isCodeLike('v1.2.3'));
  assert.ok(!isCodeLike('hello'));
  assert.ok(!isCodeLike(''));
});

test('sha256: 稳定且可区分内容', () => {
  const a = sha256('hello');
  const b = sha256('hello');
  const c = sha256('hellp');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.length, 64);
});

test('stableStringify: 键顺序不影响结果', () => {
  const x = { b: 1, a: 2, c: { z: 1, y: 2 } };
  const y = { c: { y: 2, z: 1 }, a: 2, b: 1 };
  assert.equal(stableStringify(x), stableStringify(y));
});

test('stableStringify: 数组顺序有意义', () => {
  assert.notEqual(stableStringify([1, 2]), stableStringify([2, 1]));
});

test('NUMBER_KEY_STOPLIST 覆盖常见无信息量键', () => {
  for (const k of ['id', 'date', 'timestamp', 'count', 'index']) {
    assert.ok(NUMBER_KEY_STOPLIST.has(k));
  }
});

test('NEGATION_CUES 包含关键否定词', () => {
  for (const w of ['never', 'avoid', 'forbidden', 'without']) {
    assert.ok(NEGATION_CUES.has(w));
  }
});
