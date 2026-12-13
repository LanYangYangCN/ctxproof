# ctxproof

**上下文压缩保真度审计器** —— 回答「这次压缩丢了什么、丢了会不会坏、怎么用最小代价补回来」。

Agent 上下文被压缩后，摘要会丢掉原始转录里的约束、决策、命令、错误根因。
丢掉一条「你必须改用 X」和丢掉一句闲聊，后果完全不同。ctxproof 把转录拆成**原子事实**，
逐条判定它在摘要里是否存活、丢失是否有害，并给出**可执行的回捞清单**。

- 零运行时依赖（只用 Node 内置 `node:test` / `node:assert` / `node:fs` / `node:crypto`）
- MIT 协议，离线可跑，`npm test` 无需联网

---

## 安装

```bash
git clone https://github.com/LanYangYangCN/ctxproof.git
cd ctxproof
npm test          # 62 个用例
```

Node ≥ 20.6.0。

## 质量门

```bash
npm test          # 62 个用例
npm run check:readme   # 把本文档里的命令真跑一遍，并核对用例数
```

`check:readme` 的判据是**未捕获异常**，不是退出码——这个工具的契约就是「发现问题 → 退出码 1」，
拿退出码当判据会把「审计成功且发现问题」误判成「命令跑挂了」。
它同时核对本文档写的用例数与运行器实测的 `# tests N` 是否一致，防止文档随代码漂移。

## 快速开始

```bash
# 审计：转录 + 摘要 → 损害报告
node src/cli.mjs audit --transcript examples/fixtures/session-compacted.jsonl

# 只看压缩前「必须存活」的事实清单
node src/cli.mjs plan --transcript examples/fixtures/session-compacted.jsonl

# 查看全部判定规则与危害代码
node src/cli.mjs rules
```

### 真实输出（`audit`）

```
────────────────────────────────────────────────────────────────────────
  上下文压缩保真度审计报告  (ctxproof)
────────────────────────────────────────────────────────────────────────

  ⛔ 7 项事实丢失造成损害，其中 4 项为关键级
  需回捞 9 行；关键约束/决策丢失会让 Agent 违反用户要求或重走弯路。

  【总体指标】
    原子事实总数        22
    完整存活            4
    部分存活            2
    完全丢失            16
    其中造成实际损害    7   ← 需要处理
    其中静默错误        0   ← 最危险（无报错）
    丢失但可按行号找回  9
    存活率              27.3%
```

```
  【影响证明：可执行的修复动作】

    ▸ 需回捞原文（7 项，涉及 5 行）
      行    1  [硬性约束] You must not change the public props interface.
      行    1  [硬性约束] Also never use eval in this codebase.
      行    4  [技术决策] We switched from the inline handler to a dedicated hook because it ma…
      行    5  [已执行命令] pnpm test src/checkout --run
      行    6  [错误与根因] FAIL src/checkout/Form.test.tsx Error: Unable to find an accessible e…
```

```
  【按事实类别统计】
    技术决策   共   5  存活 1  部分 2  可找回 0  有害 2  无害 0
    硬性约束   共   2  存活 0  部分 0  可找回 0  有害 2  无害 0
    已执行命令  共   2  存活 0  部分 0  可找回 0  有害 2  无害 0
    错误与根因  共   1  存活 0  部分 0  可找回 0  有害 1  无害 0
```

### `plan` 输出

```
  识别原子事实：22 条    展示前 5 条

  【硬性约束】2 条
    ● F002  行    1  You must not change the public props interface.
    ● F003  行    1  Also never use eval in this codebase.

  【技术决策】3 条
    ● F009  行    4  I decided to extract a useCheckoutSubmit hook because it isolates the error state.
    ● F011  行    4  We switched from the inline handler to a dedicated hook because it makes the retry logi…
```

`plan` 的用途：把 critical / high 项写进项目的 compact 指令，压缩时优先保留。

## 命令行

```
ctxproof audit  --transcript <file> [--summary <file>] [选项]
ctxproof plan   --transcript <file> [选项]
ctxproof rules
```

**audit 选项**

| 选项 | 说明 |
|---|---|
| `--transcript <file>` | 会话转录（JSONL 或 JSON 数组）**必填** |
| `--summary <file>` | 压缩摘要；缺省时取转录中的 summary 事件 |
| `--retain-from <n>` | 磁盘上仍保留第 n 行及之后（更早的视为已清理） |
| `--format <fmt>` | `text` \| `markdown` \| `json`，默认 `text` |
| `--no-tool-output` | 不从工具输出中抽取错误事实 |
| `--out <file>` | 结果写入文件（仍会打印到 stdout） |

**plan 选项**

| 选项 | 说明 |
|---|---|
| `--transcript <file>` | 会话转录 **必填** |
| `--format <fmt>` | `text` \| `json` |
| `--top <n>` | 输出前 n 条高价值事实，默认 20 |

**退出码**

| 码 | 含义 |
|---|---|
| 0 | 无损害 |
| 1 | 发现损害 |
| 2 | 用法错误 |

数据问题与代码问题分开：转录损坏会记进 `parseErrors`，不混进损害计数。

## 判定规则

```
  【结论定义】
    SURVIVED           关键内容完整存在于摘要中
    PARTIAL            主体存在但细节丢失
    LOST_RECOVERABLE   丢失，但可从原始转录按行号找回
    LOST_HARMFUL       丢失且造成实际损害
    LOST_BENIGN        丢失但无害（陈旧值 / 低价值）

  【危害代码】
    STALE_VALUE      摘要保留过期旧值，Agent 将使用过期配置（静默，最危险）
    CONSTRAINT_DROP  用户硬性约束丢失，Agent 违反要求且无报错
    DECISION_DROP    关键决策丢失，Agent 可能重走弯路
    COMMAND_DROP     命令丢失，Agent 需重新推导（可能得到不同结果）
    ERROR_DROP       错误根因丢失，Agent 可能重复踩坑
    PARTIAL_LOSS     部分存活，细节缺失影响复现精度

  【事实类别与丢失代价】
    技术决策     critical  decision
    硬性约束     critical  constraint
    已执行命令    high      command
    错误与根因    high      error
    文件路径     medium    path
    代码符号     medium    symbol
    度量数值     medium    number
    待办计划     medium    todo
```

### 三条设计纪律

1. **丢失 ≠ 有害**。事实丢了不一定是坏事——陈旧值被丢掉反而是好事。
   判定要回答的是「丢了会不会让 Agent 做错事」，不是「有没有丢」。

2. **声明型证据 ≠ 行为证据**。摘要里写着「我用了 X」不算 X 真的存在过；
   判定基于内容比对，不基于自述。

3. **静默错误最危险**。`STALE_VALUE`（摘要保留过期旧值）单独统计——
   它不报错、Agent 照常执行、结果错，是压缩最典型的失败模式。

## 转录格式

支持 JSONL（每行一个事件）或 JSON 数组。事件取 Claude Code 风格的
`{type, message: {role, content}}`，其中 `content` 数组里的
`{type: "tool_result", content, is_error}` 会被识别为工具输出：

```jsonl
{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"FAIL src/checkout/Form.test.tsx\nError: no element found","is_error":true}]}}
```

`examples/fixtures/` 下有两个可直接跑的样例：
`session-compacted.jsonl`（有摘要，含压缩丢失）与 `session-stale-value.jsonl`
（摘要保留过期值，触发 `STALE_VALUE`）。

## 已知边界

- **无金标**：ctxproof 不判定「哪一方是对的」，只判定「摘要相对转录丢了什么」。
  它是审计器，不是裁判。
- **同源文本判定**：事实存活判定基于内容 token 比对，不是语义等价。
  改写过的摘要可能判为 `PARTIAL` 而非 `SURVIVED`，这是保守设计。
- **错误事实按工具调用计**：一次工具失败记一条错误事实，
  不按输出行数拆——否则一条 stack trace 会虚增几十条错误。
- **不识别压缩策略本身**：只看结果，不看是哪个工具做的压缩。

## License

MIT
