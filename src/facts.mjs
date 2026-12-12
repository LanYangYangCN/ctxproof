/**
 * facts.mjs — 原子事实抽取：从 Agent 转录里提取「压缩后不可丢失」的信息单元
 *
 * 设计理念
 * --------
 * 压缩保真度问题的本质不是「摘要写得好不好」，而是：
 * **哪些信息一旦丢了，就会导致后续工作出错或返工？**
 *
 * 因此本模块把转录拆解为 8 类原子事实，每类带不同的「丢失代价」：
 *
 * | 类别        | 含义                          | 丢失代价 | 典型来源         |
 * |-------------|-------------------------------|----------|------------------|
 * | `decision`  | 技术决策 / 选型理由            | critical | assistant 文本   |
 * | `constraint`| 用户明确下达的硬性约束          | critical | user 文本        |
 * | `command`   | 实际执行过的命令（含参数）       | high     | tool_use        |
 * | `error`     | 遇到的错误及其根因              | high     | tool_result     |
 * | `path`      | 涉及的文件路径                  | medium   | 文本/tool_use    |
 * | `symbol`    | 代码符号（函数/类/变量）          | medium   | 文本            |
 * | `number`    | 带单位的度量值（连接数、超时…）   | medium   | 文本            |
 * | `todo`      | 待办与计划                     | medium   | TodoWrite 工具    |
 *
 * 每条事实都带 `locator`（行号 + 字符区间），这样「丢了」之后能精确找回原文。
 *
 * 本模块是纯叶子模块（只依赖 text.mjs / transcript.mjs），零循环依赖。
 */

import {
  contentTokens, isCodeLike, splitSentences, tokenize,
  CONSTRAINT_CUES, NEGATION_CUES, NUMBER_KEY_STOPLIST,
} from './text.mjs';
import { eventSegments } from './transcript.mjs';

/**
 * @typedef {Object} Fact
 * @property {string} id          事实唯一 ID（F001…）
 * @property {string} kind        事实类别
 * @property {string} text        事实的规范化文本（用于匹配与展示）
 * @property {string} raw         原始文本片段
 * @property {number} line        所在转录行号
 * @property {{start:number,end:number}} span  在该行内的字符区间
 * @property {string[]} tokens    内容 token（去停用词）
 * @property {number} tokensCost  估算 token 数
 * @property {string} weight      丢失代价权重
 * @property {string[]} reason    为什么被判定为该类别（可解释性）
 * @property {Object} [meta]      类别专属元数据
 */

/** 各类别的丢失代价权重（critical > high > medium > low） */
export const KIND_WEIGHT = {
  decision: 'critical',
  constraint: 'critical',
  command: 'high',
  error: 'high',
  path: 'medium',
  symbol: 'medium',
  number: 'medium',
  todo: 'medium',
};

/** 事实类别说明，用于报告展示 */
export const KIND_LABEL = {
  decision: '技术决策',
  constraint: '硬性约束',
  command: '已执行命令',
  error: '错误与根因',
  path: '文件路径',
  symbol: '代码符号',
  number: '度量数值',
  todo: '待办计划',
};

/** 决策动词：出现即高概率是「决策句」 */
const DECISION_MARKERS = [
  'decided', 'decision', 'chose', 'chosen', 'switch', 'switched', 'switching',
  'migrate', 'migrated', 'migrating', 'replace', 'replaced', 'replacing',
  'use', 'using', 'used', 'adopt', 'adopted', 'adopting', 'prefer', 'preferred',
  'will use', 'going with', 'settled on', 'opted', 'reverted', 'rolled back',
  'upgrade', 'upgraded', 'downgrade', 'downgraded', 'keep', 'kept',
];

/** 中文决策标记 */
const DECISION_MARKERS_ZH = [
  '决定', '选择', '改用', '换成', '换成', '换成', '采用', '切换到', '迁移到',
  '升级到', '降级到', '替换为', '回滚到', '倾向于', '最终用', '决定用',
];

/** 决策理由连接词：出现说明这句包含「为什么」 */
const REASON_MARKERS = [
  'because', 'since', 'so that', 'to avoid', 'to prevent', 'in order to',
  'due to', 'reason', 'otherwise', 'otherwise', 'which caused', 'caused',
  '因为', '所以', '为了', '避免', '导致', '原因是',
];

/** 错误特征 */
const ERROR_PATTERNS = [
  /\b(?:error|exception|failed|failure|fatal|panic|traceback)\b/i,
  /\b(?:ENOENT|EACCES|EADDRINUSE|ECONNREFUSED|ETIMEDOUT|SIGSEGV|undefined|null pointer)\b/,
  /\berror[:\s]/i,
  /错误|失败|异常|报错/,
];

/**
 * 强错误特征 —— 出现即判定为「错误事实」。
 *
 * 与 ERROR_PATTERNS 的区别：后者用于 `looksLikeError()` 的宽松询问，
 * 前者用于事实抽取这种「会进报告、会进 CI 门禁」的严格场景。
 * 宽松版会把 `const [error, setError] = useState(...)` 这类代码行误判为错误。
 */
const STRONG_ERROR_RE = /\b(?:FAIL(?:ED)?|Error:|Exception|panic:|fatal:|Traceback \(|AssertionError|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|SIGSEGV)\b/;

/** 待办特征 */
const TODO_MARKERS = [
  /\b(?:todo|to-do|next step|remaining|pending|follow[- ]?up|will need to|need to)\b/i,
  /待办|下一步|接下来要|还没|尚未/,
];

/**
 * 判断文本是否包含错误特征
 * @param {string} s
 * @returns {boolean}
 */
export function looksLikeError(s) {
  if (!s) return false;
  return ERROR_PATTERNS.some((re) => re.test(s));
}

/**
 * 判断文本是否包含待办特征
 * @param {string} s
 * @returns {boolean}
 */
export function looksLikeTodo(s) {
  if (!s) return false;
  return TODO_MARKERS.some((re) => re.test(s));
}

/**
 * 抽取约束（用户下达的硬性要求）
 * 约束的判定要保守：宁可漏掉也不能误报，否则报告会被噪声淹没。
 *
 * @param {string} sentence
 * @returns {{isConstraint: boolean, negated: boolean, cues: string[]}}
 */
export function detectConstraint(sentence) {
  const low = sentence.toLowerCase();
  const cues = [];
  for (const cue of CONSTRAINT_CUES) {
    if (low.includes(cue)) cues.push(cue);
  }
  if (cues.length === 0) return { isConstraint: false, negated: false, cues };

  // 约束句至少要有一点实质内容（不能只有 "don't"）
  const content = contentTokens(tokenize(sentence));
  if (content.length < 2) return { isConstraint: false, negated: false, cues };

  const negated = NEGATION_CUES.has(cues[0]) || /\b(don't|never|must not|no longer|avoid|forbidden|prohibited)\b/.test(low);
  return { isConstraint: true, negated, cues };
}

/**
 * 判断句子是否是决策句
 * @param {string} sentence
 * @returns {{isDecision: boolean, hasReason: boolean, markers: string[]}}
 */
export function detectDecision(sentence) {
  const low = sentence.toLowerCase();
  const markers = [];
  for (const m of DECISION_MARKERS) {
    if (low.includes(m)) markers.push(m);
  }
  for (const m of DECISION_MARKERS_ZH) {
    if (low.includes(m)) markers.push(m);
  }
  if (markers.length === 0) return { isDecision: false, hasReason: false, markers };
  const hasReason = REASON_MARKERS.some((r) => low.includes(r));
  return { isDecision: true, hasReason, markers };
}

/** 路径正则：相对/绝对路径、含扩展名的文件名 */
const PATH_RE = /(?:^|[\s"'`(\[])((?:\.{1,2}\/|\/)?(?:[\w.-]+\/)+[\w.-]+(?:\.[A-Za-z0-9]+)?)/g;
/** Windows 风格路径 */
const WIN_PATH_RE = /\b([A-Za-z]:\\[\w.\\ -]+)/g;
/** 代码符号：带括号或驼峰的标识符 */
const SYMBOL_RE = /\b([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*\s*\([^)]*\)|\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b)/g;
/** 带单位的数值 */
const NUMBER_RE = /\b(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|minutes?|hours?|%|MB|GB|KB|bytes?|connections?|conns?|rows?|files?|items?|users?|tokens?|req\/s|rps|qps|x)\b/gi;
/**
 * 数值前方的「槽位标识符」——把 `max_connections=100` 和 `max_connections=50`
 * 归到同一 slot，从而识别新旧值关系。
 */
const SLOT_BEFORE_RE = /([A-Za-z_][A-Za-z0-9_.\-]{1,40})\s*(?:=|:|->|→|＝|set to|is|was|at|to)\s*$/i;

/**
 * 赋值式数值：`max_connections = 100`、`MaxConns = 50`、`timeout: 30s`
 *
 * 这是配置项最常见的写法，也是「静默过期值」最常发生的地方 ——
 * 摘要里写「max_connections = 100」而代码里已经是 50，Agent 会用旧值。
 * 槽位取赋值左侧的标识符。
 */
const ASSIGNED_NUMBER_RE =
  /\b([A-Za-z_][A-Za-z0-9_]{1,40})\s*(?:=|:=|＝)\s*(\d+(?:\.\d+)?)\b/g;

/**
 * 自然语言式赋值：`lower max_connections to 50`、`set timeout to 30s`
 *
 * 配置变更在对话里最常以自然语言出现（"lower X to 50"），
 * 只认 `=` 会漏掉新值 —— 而漏掉新值正是「静默过期值」能发生的原因：
 * 引擎只看见旧值 100，看不见新值 50，就无从判断哪个过期。
 */
const VERBAL_ASSIGN_RE =
  /\b(?:set|lower|raise|increase|decrease|reduce|bump|change|switch|move|update|adjust)\s+([A-Za-z_][A-Za-z0-9_]{1,40})\s+(?:to|down to|up to|=>|->)\s+(\d+(?:\.\d+)?)\b/gi;

/**
 * 从一段文本中抽取所有路径
 * @param {string} s
 * @returns {string[]}
 */
export function extractPaths(s) {
  const out = new Set();
  let m;
  PATH_RE.lastIndex = 0;
  while ((m = PATH_RE.exec(s)) !== null) {
    const p = m[1];
    if (p && p.length > 2 && !/^https?:/i.test(p)) out.add(p);
  }
  WIN_PATH_RE.lastIndex = 0;
  while ((m = WIN_PATH_RE.exec(s)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  return [...out];
}

/**
 * 从一段文本中抽取代码符号
 * @param {string} s
 * @returns {string[]}
 */
export function extractSymbols(s) {
  const out = new Set();
  let m;
  SYMBOL_RE.lastIndex = 0;
  while ((m = SYMBOL_RE.exec(s)) !== null) {
    const sym = m[1];
    if (!sym) continue;
    const t = sym.trim();
    if (t.length < 4 || t.length > 80) continue;
    // 排除普通英文单词被误判为驼峰
    if (/^[a-z][a-z0-9]*[A-Z]/.test(t)) {
      out.add(t.replace(/\s*\(.*$/, ''));
    } else if (t.includes('.')) {
      out.add(t.replace(/\s*\(.*$/, ''));
    }
  }
  return [...out];
}

/**
 * 从一段文本中抽取带单位的度量值，并附带「槽位标识符」
 *
 * 槽位的作用：把 `max_connections=100` 与 `max_connections=50` 归到同一 slot，
 * 从而识别「同一个配置项的新旧值关系」。这是发现
 * 「摘要保留了过期的旧值、丢掉了生效的新值」这类静默错误的基础。
 *
 * @param {string} s
 * @returns {{value: string, slot: string}[]}
 */
export function extractNumbers(s) {
  const out = new Map();

  // 形态 A：赋值式 —— `max_connections = 100`
  ASSIGNED_NUMBER_RE.lastIndex = 0;
  let am;
  while ((am = ASSIGNED_NUMBER_RE.exec(s)) !== null) {
    const slot = am[1];
    const value = am[2];
    // 槽位黑名单（id/date/count 之类不算配置项）
    if (NUMBER_KEY_STOPLIST.has(slot.toLowerCase())) continue;
    const key = `${slot}=${value}`;
    if (!out.has(key)) {
      out.set(key, { value, slot, assigned: true });
    }
  }

  // 形态 B：带单位 —— `timeout 30s`、`100 connections`
  NUMBER_RE.lastIndex = 0;
  let m;
  while ((m = NUMBER_RE.exec(s)) !== null) {
    const full = m[0].trim();
    if (full.length === 0) continue;
    const before = s.slice(Math.max(0, m.index - 60), m.index);
    const sm = before.match(SLOT_BEFORE_RE);
    const slot = sm ? sm[1] : '';
    // 已被形态 A 覆盖的（同一 slot + 同一数字）不再重复
    const dupKey = slot ? `${slot}=${m[1]}` : null;
    if (dupKey && out.has(dupKey)) continue;
    if (!out.has(full)) out.set(full, { value: full, slot, assigned: false });
  }

  // 形态 C：自然语言赋值 —— `lower max_connections to 50`
  VERBAL_ASSIGN_RE.lastIndex = 0;
  let vm;
  while ((vm = VERBAL_ASSIGN_RE.exec(s)) !== null) {
    const slot = vm[1];
    const value = vm[2];
    if (NUMBER_KEY_STOPLIST.has(slot.toLowerCase())) continue;
    const key = `${slot}=${value}`;
    if (!out.has(key)) {
      out.set(key, { value, slot, assigned: true, verbal: true });
    }
  }

  return [...out.values()];
}

/**
 * 抽取命令：来自 tool_use 的 command 字段，或文本中的 shell 提示符行
 * @param {Object} ev
 * @param {Object} tu
 * @returns {{text: string, line: number, span: {start:number,end:number}}[]}
 */
function extractCommands(ev, tu) {
  const out = [];
  const cmd = typeof tu.input.command === 'string' ? tu.input.command : null;
  if (cmd && cmd.trim().length > 0) {
    out.push({
      text: cmd.trim(),
      line: ev.line,
      span: { start: 0, end: Math.min(cmd.length, 400) },
      meta: { tool: tu.name },
    });
  }
  // 文本中的 `$ cmd` 形式
  const re = /^\s*[$>]\s+(.+)$/gm;
  let m;
  while ((m = re.exec(ev.text)) !== null) {
    out.push({
      text: m[1].trim(),
      line: ev.line,
      span: { start: m.index, end: m.index + m[0].length },
      meta: { tool: 'shell' },
    });
  }
  return out;
}

/**
 * 核心：为一条事实补齐派生字段
 * @param {Partial<Fact> & {kind: string, raw: string, line: number}} base
 * @returns {Fact}
 */
function makeFact(base) {
  const tokens = contentTokens(tokenize(base.raw));
  return {
    id: '',
    kind: base.kind,
    text: base.raw.replace(/\s+/g, ' ').trim(),
    raw: base.raw,
    line: base.line,
    span: base.span || { start: 0, end: base.raw.length },
    tokens,
    tokensCost: base.tokensCost ?? Math.ceil(base.raw.length / 4),
    weight: KIND_WEIGHT[base.kind] || 'medium',
    reason: base.reason || [],
    meta: base.meta || {},
  };
}

/**
 * 从事件流抽取全部原子事实
 *
 * @param {import('./transcript.mjs').Event[]} events
 * @param {Object} [opts]
 * @param {boolean} [opts.includeToolOutput=true] 是否把工具输出纳入抽取
 * @returns {{facts: Fact[], stats: Object}}
 */
export function extractFacts(events, opts = {}) {
  const includeToolOutput = opts.includeToolOutput !== false;
  const facts = [];
  let counter = 0;
  const nextId = () => `F${String(++counter).padStart(3, '0')}`;

  // 同一 key 已在 facts 中出现过？（用于去重）
  const seen = new Set();
  const push = (fact) => {
    const key = `${fact.kind}::${fact.text.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    fact.id = nextId();
    facts.push(fact);
  };

  for (const ev of events) {
    const segs = eventSegments(ev);

    for (const seg of segs) {
      // 工具输出只在「是错误」时抽取（普通输出多半是噪声；错误里的根因才是关键）
      const isToolOut = seg.kind === 'toolResult';
      if (isToolOut && !includeToolOutput) continue;

      // 工具结果标记为错误时，**整段**算一条错误事实。
      // 为什么不在句子循环里逐句抽：一次工具失败是一个事件，
      // 逐句抽会把一条 stack trace 拆成几十条「错误事实」——
      // 既虚增错误计数，也让每条都失去上下文（只剩 "at Foo.java:12"）。
      // 审计的最小可判定单位是「一次工具失败」。
      if (isToolOut && seg.isError) {
        const raw = seg.text.trim();
        if (raw.length >= 8) {
          push(makeFact({
            kind: 'error',
            raw: raw.slice(0, 400),
            line: ev.line,
            span: { start: 0, end: seg.text.length },
            reason: ['工具返回错误'],
          }));
        }
      }

      const sentences = splitSentences(seg.text);

      for (const sent of sentences) {
        const raw = sent.text;
        if (raw.length < 8) continue;

        // 1) 约束（只从 user 文本抽；assistant 自述不是约束）
        //    约束句同时「可能」是决策句，但约束的判定更精确，
        //    因此一旦命中约束就不再走决策分支 —— 否则 "never use eval"
        //    会因为命中决策词 "use" 被重复计为决策事实，报告里凭空多一条。
        let isConstraint = false;
        if (ev.role === 'user') {
          const c = detectConstraint(raw);
          // 代码块里的 must/should 不是约束（用户粘贴的代码常含这些词）
          const looksLikeCode = /[;{}()=]|=>|\bfunction\b|\bconst\b|\bimport\b|\breturn\b/.test(raw);
          if (c.isConstraint && !looksLikeCode) {
            isConstraint = true;
            push(makeFact({
              kind: 'constraint',
              raw,
              line: ev.line,
              span: { start: sent.start, end: sent.end },
              reason: [`约束线索: ${c.cues.slice(0, 3).join(', ')}`],
              meta: { negated: c.negated, cues: c.cues },
            }));
          }
        }

        // 2) 决策（约束句跳过；工具输出中的代码行也跳过 ——
        //    代码里的 use/return/new 等词不是决策信号）
        const isCodeLike = ev.role !== 'assistant' && /[;{}()=]|=>|\bfunction\b|\bconst\b|\bimport\b/.test(raw);
        if (!isConstraint && !isCodeLike) {
          const d = detectDecision(raw);
          if (d.isDecision) {
            const reason = [`决策词: ${d.markers.slice(0, 2).join(', ')}`];
            if (d.hasReason) reason.push('含决策理由');
            push(makeFact({
              kind: 'decision',
              raw,
              line: ev.line,
              span: { start: sent.start, end: sent.end },
              reason,
              meta: { hasReason: d.hasReason, markers: d.markers },
            }));
          }
        }

        // 3) 错误
        //    只认「明确的失败信号」：FAIL/Error:/Exception/panic/errno 等。
        //    仅仅出现 "error" 这个标识符（如 useState<string | null>(null)
        //    里的变量名 error）不算错误 —— 否则代码行会被大量误判。
        //    工具输出的错误已在段级统一抽取（见上），这里只管非工具输出。
        if (!isToolOut && STRONG_ERROR_RE.test(raw)) {
          push(makeFact({
            kind: 'error',
            raw: raw.slice(0, 400),
            line: ev.line,
            span: { start: sent.start, end: sent.end },
            reason: ['含明确错误特征'],
          }));
        }

        // 4) 待办（代码行不算待办）
        if (!isCodeLike && looksLikeTodo(raw)) {
          push(makeFact({
            kind: 'todo',
            raw,
            line: ev.line,
            span: { start: sent.start, end: sent.end },
            reason: ['含待办特征'],
          }));
        }

        // 5) 路径
        for (const p of extractPaths(raw)) {
          push(makeFact({
            kind: 'path',
            raw: p,
            line: ev.line,
            span: { start: sent.start, end: sent.end },
            reason: ['路径模式匹配'],
          }));
        }

        // 6) 代码符号
        for (const s of extractSymbols(raw)) {
          push(makeFact({
            kind: 'symbol',
            raw: s,
            line: ev.line,
            span: { start: sent.start, end: sent.end },
            reason: ['代码符号模式匹配'],
          }));
        }

        // 7) 度量数值
        for (const n of extractNumbers(raw)) {
          // 赋值式：`max_connections = 100` 保留完整形式，
          // 这样摘要里写「max_connections = 100」时能字面命中，
          // 而写「the pool had max_connections = 100」也能命中。
          const display = n.assigned
            ? (n.verbal ? `${n.slot} to ${n.value}` : `${n.slot} = ${n.value}`)
            : n.value;
          push(makeFact({
            kind: 'number',
            raw: display,
            line: ev.line,
            span: { start: sent.start, end: sent.end },
            reason: n.assigned ? ['赋值式数值（配置项）'] : ['数值+单位模式匹配'],
            meta: { slot: n.slot, numeric: n.value, assigned: !!n.assigned },
          }));
        }
      }
    }

    // 8) 命令（来自 tool_use）
    for (const tu of ev.toolUses) {
      for (const c of extractCommands(ev, tu)) {
        push(makeFact({
          kind: 'command',
          raw: c.text.slice(0, 500),
          line: c.line,
          span: c.span,
          reason: [`来自工具调用: ${c.meta.tool}`],
          meta: { tool: c.meta.tool },
        }));
      }

      // TodoWrite 工具的待办项
      if (tu.name === 'TodoWrite' && Array.isArray(tu.input.todos)) {
        for (const t of tu.input.todos) {
          const content = typeof t === 'string' ? t : (t && t.content);
          if (typeof content !== 'string' || content.trim().length < 3) continue;
          push(makeFact({
            kind: 'todo',
            raw: content.trim(),
            line: ev.line,
            span: { start: 0, end: content.length },
            reason: ['来自 TodoWrite 工具'],
            meta: { status: t && t.status },
          }));
        }
      }
    }
  }

  const stats = {
    total: facts.length,
    byKind: {},
    byWeight: {},
    parseErrors: 0,
  };
  for (const f of facts) {
    stats.byKind[f.kind] = (stats.byKind[f.kind] || 0) + 1;
    stats.byWeight[f.weight] = (stats.byWeight[f.weight] || 0) + 1;
  }

  return { facts, stats };
}
