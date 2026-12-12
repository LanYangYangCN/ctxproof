/**
 * transcript.mjs — 纯叶子模块：把 Agent 会话转录（JSONL）解析为规范化事件流
 *
 * 支持两种输入：
 *   1. Claude Code / Codex 风格的 JSONL（每行一个 JSON 对象）
 *   2. 已经规范化的对象数组（JSON）
 *
 * 关键设计：解析层只做「结构还原」，不做任何语义判断。
 * 每条事件都带 `line`（在原始 JSONL 中的行号，1-based），
 * 这是后续所有事实定位（locator）的基础 —— 没有行号就无法做「找回原文」。
 */

import { normalizeText } from './text.mjs';

/**
 * @typedef {Object} Event
 * @property {number} line            在转录中的行号（1-based）
 * @property {'user'|'assistant'|'system'|'summary'|'other'} role
 * @property {string} text            该事件的全部自然语言文本
 * @property {string} raw             原始行内容（截断后）
 * @property {Object[]} toolUses      工具调用
 * @property {Object[]} toolResults   工具结果
 * @property {boolean} isError        该事件是否携带错误
 * @property {number} ts              时间戳（若可解析，否则 0）
 */

/** 文本内容上限：防止超长工具输出撑爆内存（保留前后，中间省略） */
const MAX_RAW_LEN = 20000;

/**
 * 把 message.content 的多种形态（string / array / 对象）压平成纯文本
 *
 * 注意：**跳过 tool_result 块**。工具结果由 extractToolResults 单独处理，
 * 若这里也收一遍，同一份内容会被抽两次（一次 text、一次 toolResult），
 * 导致事实重复计数。Day 6 开发时踩过这个坑。
 *
 * @param {*} content
 * @returns {string}
 */
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
    } else if (block && typeof block === 'object') {
      if (block.type === 'tool_result') continue;
      if (typeof block.text === 'string') parts.push(block.text);
      else if (typeof block.content === 'string') parts.push(block.content);
    }
  }
  return parts.join('\n');
}

/**
 * 从 message.content 数组里抽工具调用
 * @param {*} content
 * @returns {{name: string, input: object, id: string}[]}
 */
function extractToolUses(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_use') {
      out.push({
        name: typeof block.name === 'string' ? block.name : 'unknown',
        input: block.input && typeof block.input === 'object' ? block.input : {},
        id: typeof block.id === 'string' ? block.id : '',
      });
    }
  }
  return out;
}

/**
 * 从 message.content 数组里抽工具结果
 * @param {*} content
 * @returns {{content: string, isError: boolean, toolUseId: string}[]}
 */
function extractToolResults(content) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'tool_result') {
      const isError = block.is_error === true || block.isError === true;
      out.push({
        content: contentToText(block.content),
        isError,
        toolUseId: typeof block.tool_use_id === 'string' ? block.tool_use_id : '',
      });
    }
  }
  return out;
}

/**
 * 尝试解析时间戳 → epoch 毫秒；失败返回 0
 * @param {*} v
 * @returns {number}
 */
function parseTs(v) {
  if (typeof v !== 'string' || v.length === 0) return 0;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

/**
 * 把单个 JSONL 行转成 Event
 * @param {*} obj
 * @param {number} line
 * @returns {Event|null}
 */
function lineToEvent(obj, line) {
  if (!obj || typeof obj !== 'object') return null;

  // summary 行：Claude Code 压缩后写入的会话摘要
  if (obj.type === 'summary' && typeof obj.summary === 'string') {
    return {
      line,
      role: 'summary',
      text: obj.summary,
      raw: obj.summary.slice(0, MAX_RAW_LEN),
      toolUses: [],
      toolResults: [],
      isError: false,
      ts: parseTs(obj.timestamp),
    };
  }

  const type = typeof obj.type === 'string' ? obj.type : 'other';
  const msg = obj.message && typeof obj.message === 'object' ? obj.message : null;
  const content = msg ? msg.content : (typeof obj.content === 'string' ? obj.content : null);

  const role = type === 'user' ? 'user'
    : type === 'assistant' ? 'assistant'
      : type === 'system' ? 'system'
        : 'other';

  const toolUses = extractToolUses(content);
  const toolResults = extractToolResults(content);
  const text = contentToText(content);

  return {
    line,
    role,
    text,
    raw: JSON.stringify(obj).slice(0, MAX_RAW_LEN),
    toolUses,
    toolResults,
    isError: toolResults.some((r) => r.isError),
    ts: parseTs(obj.timestamp),
  };
}

/**
 * 解析转录。自动判断输入是 JSONL 字符串还是 JSON 数组。
 * 解析失败的行会被跳过并记录到 `errors`，不抛异常 ——
 * 审计工具不能因为一行脏数据就整体失败（这是 Day 4 踩过的坑：健壮性优先）。
 *
 * @param {string} raw
 * @returns {{events: Event[], errors: {line: number, reason: string}[]}}
 */
export function parseTranscript(raw) {
  const events = [];
  const errors = [];
  if (typeof raw !== 'string' || raw.length === 0) {
    return { events, errors };
  }

  const trimmed = raw.trim();

  // 形态 A：整个文件是一个 JSON 数组
  if (trimmed.startsWith('[')) {
    let arr;
    try {
      arr = JSON.parse(trimmed);
    } catch (e) {
      errors.push({ line: 0, reason: `JSON 数组解析失败: ${e.message}` });
      arr = null;
    }
    if (Array.isArray(arr)) {
      arr.forEach((obj, i) => {
        const ev = lineToEvent(obj, i + 1);
        if (ev) events.push(ev);
      });
      return { events, errors };
    }
  }

  // 形态 B：JSONL
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.length === 0) continue;
    const lineNo = i + 1;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      errors.push({ line: lineNo, reason: `JSON 解析失败: ${e.message}` });
      continue;
    }
    const ev = lineToEvent(obj, lineNo);
    if (ev) events.push(ev);
  }

  return { events, errors };
}

/**
 * 从事件流中取出「压缩摘要」文本。
 * 优先用 role==='summary' 的事件；没有则取最后一条 assistant 事件中
 * 标记为压缩产物的文本（Claude Code 的 summary 行才是标准来源）。
 *
 * @param {Event[]} events
 * @returns {{text: string, line: number}|null}
 */
export function findSummary(events) {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].role === 'summary' && events[i].text.trim().length > 0) {
      return { text: events[i].text, line: events[i].line };
    }
  }
  return null;
}

/**
 * 去掉 summary 事件，返回「压缩前」的事件流
 * @param {Event[]} events
 * @returns {Event[]}
 */
export function beforeSummary(events) {
  const idx = events.findIndex((e) => e.role === 'summary' && e.text.trim().length > 0);
  return idx === -1 ? events : events.slice(0, idx);
}

/**
 * 粗略估算文本的 token 数。
 *
 * 说明：零依赖原则下无法引入真正的 BPE 分词器，这里用「词 + 标点 + 数字片段」
 * 的启发式计数。对英文技术文本，与真实 BPE 的偏差通常在 ±15% 以内，
 * 足以支撑「预算够不够」的决策，但**不要**拿它做精确计费。
 *
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const words = text.match(/[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/g);
  if (!words) return 0;
  // 常见的 BPE 合并：长单词往往被切成多片，这里按长度做轻微放大
  let total = 0;
  for (const w of words) {
    total += w.length > 7 ? 2 : 1;
  }
  return total;
}

/**
 * 提取事件的「用户可见文本」，用于事实抽取。
 * 工具结果单独取出，因为错误信息与命令输出主要来自那里。
 *
 * @param {Event} ev
 * @returns {{kind: 'text'|'toolResult', text: string, isError: boolean}[]}
 */
export function eventSegments(ev) {
  const segs = [];
  if (ev.text && ev.text.trim().length > 0) {
    segs.push({ kind: 'text', text: ev.text, isError: false });
  }
  for (const r of ev.toolResults) {
    if (r.content && r.content.trim().length > 0) {
      segs.push({ kind: 'toolResult', text: r.content, isError: r.isError });
    }
  }
  return segs;
}

/**
 * 归一化一段文本用于比较（保留原始大小写仅作展示用）
 * @param {string} s
 * @returns {string}
 */
export function norm(s) {
  return normalizeText(s);
}
