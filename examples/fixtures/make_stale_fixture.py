#!/usr/bin/env python3
"""生成 ctxproof 的「静默错误」测试夹具。

场景来自实测数据（deja-vu，58 份真实转录 / 43 次压缩事件）：
  ~77% 决策句存活、9.8% 文件路径存活、1.9% 度量数值存活、0.2% 命令存活。

本夹具刻意构造最危险的一种情况：
  转录里 `max_connections` 从 100 改成了 50，
  但摘要里保留了 **旧值 100**，且完全不提新值 50。
  → Agent 会用过期配置继续工作，不会有任何报错。
  → 这是「丢失」比「过期」更危险的地方：完全没有会触发报错，
    过期值会静默地产生错误结果。
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "session-stale-value.jsonl")


def row(obj):
    return obj


rows = [
    row({"type": "user", "uuid": "u1", "timestamp": "2026-12-09T09:00:00.000Z",
         "message": {"role": "user", "content":
                     "Our API is timing out under load. Please fix the connection pool."}}),

    row({"type": "assistant", "uuid": "a1", "timestamp": "2026-12-09T09:00:30.000Z",
         "message": {"role": "assistant", "content": [
             {"type": "text", "text":
              "I checked the pool config. max_connections = 100 was too high for our database."},
             {"type": "tool_use", "id": "t1", "name": "Read",
              "input": {"file_path": "internal/db/pool.go"}}]}}),

    row({"type": "user", "uuid": "u2", "timestamp": "2026-12-09T09:00:31.000Z",
         "message": {"role": "user", "content": [
             {"type": "tool_result", "tool_use_id": "t1",
              "content": "package db\n\nconst MaxConns = 100\n\nfunc New() *Pool {\n\treturn &Pool{maxConns: MaxConns}\n}"}]}}),

    row({"type": "assistant", "uuid": "a2", "timestamp": "2026-12-09T09:01:10.000Z",
         "message": {"role": "assistant", "content": [
             {"type": "text", "text":
              "I decided to lower max_connections to 50 because our Postgres instance "
              "only supports 100 total connections and the pool was exhausting them. "
              "We switched from a fixed pool size to a computed limit."},
             {"type": "tool_use", "id": "t2", "name": "Edit",
              "input": {"file_path": "internal/db/pool.go",
                        "old_string": "const MaxConns = 100",
                        "new_string": "const MaxConns = 50"}}]}}),

    row({"type": "user", "uuid": "u3", "timestamp": "2026-12-09T09:01:30.000Z",
         "message": {"role": "user", "content": [
             {"type": "tool_result", "tool_use_id": "t2",
              "content": "applied edit to internal/db/pool.go"}]}}),

    row({"type": "assistant", "uuid": "a3", "timestamp": "2026-12-09T09:02:00.000Z",
         "message": {"role": "assistant", "content": [
             {"type": "tool_use", "id": "t3", "name": "Bash",
              "input": {"command": "go test -race -tags integration ./internal/db -run TestPool"}}]}}),

    row({"type": "user", "uuid": "u4", "timestamp": "2026-12-09T09:02:40.000Z",
         "message": {"role": "user", "content": [
             {"type": "tool_result", "tool_use_id": "t3",
              "content": "PASS\nok  github.com/acme/api/internal/db  4.213s"}]}}),

    # ⚠ 摘要里保留了旧值 100，完全没有提到新值 50 —— 静默错误
    row({"type": "summary", "uuid": "s1", "timestamp": "2026-12-09T09:10:00.000Z",
         "summary":
         "Fixed the connection pool timeout issue in internal/db/pool.go. "
         "The pool had max_connections = 100 which was too high for our database. "
         "Ran the integration tests and they pass. "
         "The go test -race -tags integration ./internal/db -run TestPool command was used for verification."}),
]

with open(OUT, "w", encoding="utf-8") as f:
    for r in rows:
        f.write(json.dumps(r, ensure_ascii=False) + "\n")

print(f"wrote {len(rows)} rows -> {OUT}")

with open(OUT, encoding="utf-8") as f:
    for i, line in enumerate(f, 1):
        if line.strip():
            json.loads(line)
print("self-check: all lines are valid JSON")
