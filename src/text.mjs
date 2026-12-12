/**
 * text.mjs — 纯叶子模块：文本归一化、分词、句子切分、哈希
 *
 * 本模块不 import 任何其他内部模块（零循环依赖的硬性要求）。
 * 全部函数都是纯函数：相同输入 → 相同输出，不依赖时间、不依赖随机数。
 */

import { createHash } from 'node:crypto';

/** 英文停用词 + 常见无信息词（分词后过滤） */
export const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while',
  'for', 'to', 'of', 'in', 'on', 'at', 'by', 'with', 'from', 'as', 'is', 'are',
  'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'done', 'doing',
  'have', 'has', 'had', 'having', 'it', 'its', 'this', 'that', 'these', 'those',
  'there', 'here', 'so', 'such', 'not', 'no', 'nor', 'too', 'very', 'can',
  'will', 'just', 'should', 'now', 'also', 'i', 'we', 'you', 'they', 'he', 'she',
  'them', 'us', 'me', 'my', 'our', 'your', 'their', 'about', 'into', 'over',
  'after', 'before', 'again', 'once', 'all', 'any', 'both', 'each', 'few',
  'more', 'most', 'other', 'some', 'own', 'same', 'than', 'because', 'until',
  'up', 'down', 'out', 'off', 'only', 'own',
]);

/** 数字锚点键黑名单：这些键下的数字不构成有信息量的「事实」 */
export const NUMBER_KEY_STOPLIST = new Set([
  'date', 'time', 'year', 'month', 'day', 'week', 'hour', 'minute', 'second',
  'timestamp', 'ts', 'id', 'ids', 'uuid', 'guid', 'sha', 'hash', 'checksum',
  'pid', 'ppid', 'port', 'version', 'ver', 'etag', 'expires', 'ttl', 'seq',
  'index', 'idx', 'count', 'total', 'size', 'len', 'length', 'offset', 'limit',
  'cursor', 'page', 'perpage', 'per_page', 'pagesize', 'page_size', 'status',
  'code', 'http', 'statuscode', 'status_code', 'retries', 'attempt', 'n', 'm',
]);

/** 否定词表：用于约束的极性（polarity）判定 */
export const NEGATION_CUES = new Set([
  'never', 'no', 'not', 'none', 'nor', 'neither', 'without', 'avoid',
  'forbidden', 'prohibited', 'disallow', 'disallowed', 'exclude', 'excluded',
  'off', 'skip', 'omit', 'don', 'dont', 'doesn', 'shouldn', 'mustn', 'cannot',
  'cant', 'wont', 'isn', 'wasn', 'aren', 'weren', 'hasn', 'haven', 'hadn',
]);

/** 约束性提示词表：识别「必须 / 不要 / 应该」这类硬约束 */
export const CONSTRAINT_CUES = [
  'must', 'must not', 'should', 'should not', 'do not', 'dont', "don't",
  'never', 'always', 'require', 'requires', 'required', 'need', 'needs',
  'need to', 'make sure', 'ensure', 'avoid', 'prefer', 'only use', 'instead of',
  'no longer', 'forbidden', 'prohibited', 'mandatory', 'expected to',
];

/**
 * 归一化：小写 + 折叠空白 + 全角转半角（仅 ASCII 常见全角标点/字母）
 * @param {string} s
 * @returns {string}
 */
export function normalizeText(s) {
  if (typeof s !== 'string') return '';
  let out = s.replace(/[！-～]/g, (ch) => {
    const code = ch.charCodeAt(0) - 0xfee0;
    return String.fromCharCode(code);
  });
  out = out.toLowerCase();
  out = out.replace(/\s+/g, ' ');
  return out.trim();
}

/**
 * 分词：保留原文字符偏移，供 witness（见证片段）定位使用
 * @param {string} s
 * @returns {{t: string, start: number, end: number}[]}
 */
export function tokenize(s) {
  if (typeof s !== 'string' || s.length === 0) return [];
  const out = [];
  // 注意：match 对象上没有 start/end 属性（那是 m.indices[0] 的字段），
  // 起始位置一律用 m.index，结束位置 = m.index + 匹配长度。
  const re = /[A-Za-z0-9_]+(?:[.\-/:@][A-Za-z0-9_]+)*|[^\sA-Za-z0-9_]/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    out.push({ t: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * 过滤停用词后的内容 token 列表
 * @param {{t: string}[]} tokens
 * @returns {string[]}
 */
export function contentTokens(tokens) {
  const out = [];
  for (const tk of tokens) {
    const low = tk.t.toLowerCase();
    if (low.length === 0) continue;
    if (STOPWORDS.has(low)) continue;
    if (low.length === 1 && !/[0-9]/.test(low)) continue;
    out.push(low);
  }
  return out;
}

/**
 * 句子切分：按句末标点或换行切，保留每个句子的起止偏移
 * @param {string} text
 * @returns {{text: string, start: number, end: number}[]}
 */
export function splitSentences(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const out = [];
  const re = /[^.!?\n]*(?:[.!?]+|\n|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    if (raw.trim().length === 0) {
      if (m.index >= text.length) break;
      continue;
    }
    const start = m.index;
    const end = start + raw.length;
    out.push({ text: raw.trim(), start, end });
    if (end >= text.length) break;
  }
  return out;
}

/**
 * 数字归一化：去掉千分位逗号、下划线、货币符号与尾随单位符号
 * "1,024 bytes" → "1024"
 * @param {string} raw
 * @returns {string}
 */
export function normalizeNumber(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().toLowerCase();
  s = s.replace(/^[$€£¥￥]/, '');
  s = s.replace(/[,_\s]/g, '');
  s = s.replace(/(?:bytes?|tokens?|ms|kb|mb|gb|s|m|h)$/, '');
  return s;
}

/**
 * 判断字符串是否为「代码型 token」（含路径 / 扩展名 / 驼峰 / 版本号 / 标识符）
 * 用于区分「有信息量的技术名词」与「普通散文词」
 * @param {string} s
 * @returns {boolean}
 */
export function isCodeLike(s) {
  if (typeof s !== 'string' || s.length === 0) return false;
  if (/\//.test(s)) return true;
  if (/\.[A-Za-z0-9]{1,6}$/.test(s)) return true;
  if (/\bv?\d+\.\d+/.test(s)) return true;
  // 驼峰：至少含一个大写字母，且不全大写（避免把常量名重复计入）
  // "useCheckoutSubmit" → 有大写 C、S → 命中
  // "MAX_CONNECTIONS" → 全大写且含下划线 → 命中（见下一条）
  if (/[a-z][A-Z]/.test(s)) return true;
  if (/^[A-Z][a-z0-9]*[A-Z]/.test(s)) return true;
  if (/^[a-z]+[_-][a-z0-9_-]+$/i.test(s)) return true;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(s)) return true;
  return false;
}

/**
 * SHA-256 十六进制摘要（用于 witness 指纹与报告完整性）
 * @param {string} s
 * @returns {string}
 */
export function sha256(s) {
  return createHash('sha256').update(String(s), 'utf8').digest('hex');
}

/**
 * 稳定序列化（键排序），用于确定性输出
 * @param {*} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    parts.push(JSON.stringify(k) + ':' + stableStringify(value[k]));
  }
  return '{' + parts.join(',') + '}';
}
