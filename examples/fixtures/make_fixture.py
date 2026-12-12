#!/usr/bin/env python3
"""生成 ctxproof 的测试夹具（JSONL）。

用脚本生成而非手写，是为了保证 JSON 转义正确 ——
手写 JSONL 时极易多一个花括号或少一个引号，
而这类损坏只有在校验时才会暴露。
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "session-compacted.jsonl")


def user_text(uuid, ts, text):
    return {"type": "user", "uuid": uuid, "timestamp": ts,
            "message": {"role": "user", "content": text}}


def asst_text(uuid, ts, text):
    return {"type": "assistant", "uuid": uuid, "timestamp": ts,
            "message": {"role": "assistant",
                        "content": [{"type": "text", "text": text}]}}


def asst_tool(uuid, ts, name, tool_input, text=None):
    blocks = []
    if text:
        blocks.append({"type": "text", "text": text})
    blocks.append({"type": "tool_use", "id": f"t{uuid}", "name": name, "input": tool_input})
    return {"type": "assistant", "uuid": uuid, "timestamp": ts,
            "message": {"role": "assistant", "content": blocks}}


def tool_result(uuid, ts, tool_id, content, is_error=False):
    return {"type": "user", "uuid": uuid, "timestamp": ts,
            "message": {"role": "user",
                        "content": [{"type": "tool_result", "tool_use_id": tool_id,
                                     "content": content, "is_error": is_error}]}}


rows = [
    user_text("u1", "2026-12-08T10:00:00.000Z",
              "Refactor the checkout form in src/checkout/Form.tsx. "
              "You must not change the public props interface. "
              "Also never use eval in this codebase."),

    asst_text("a1", "2026-12-08T10:00:15.000Z",
              "I'll start by reading the form component and its types."),

    tool_result("u2", "2026-12-08T10:00:16.000Z", "tRead1",
                "export interface CheckoutFormProps {\n"
                "  items: CartItem[];\n"
                "  onSubmit: (payload: CheckoutPayload) => void;\n"
                "  maxRetries?: number;\n"
                "}\n\n"
                "export function CheckoutForm({ items, onSubmit, maxRetries = 3 }: CheckoutFormProps) {\n"
                "  const [error, setError] = useState<string | null>(null);\n"
                "  return <form onSubmit={(e) => onSubmit({ items })}>{/* ... */}</form>;\n"
                "}"),

    asst_tool("a2", "2026-12-08T10:00:40.000Z", "Read",
              {"file_path": "src/checkout/Form.tsx"},
              text="The props interface must be preserved. "
                   "I decided to extract a useCheckoutSubmit hook because it isolates the error state. "
                   "We switched from the inline handler to a dedicated hook because it makes the retry logic testable."),

    asst_tool("a3", "2026-12-08T10:01:10.000Z", "Bash",
              {"command": "pnpm test src/checkout --run"}),

    tool_result("u3", "2026-12-08T10:01:20.000Z", "ta3",
                "FAIL src/checkout/Form.test.tsx\n"
                "Error: Unable to find an accessible element with the text /Pay now/. "
                "This could be because the text is broken up by multiple elements.",
                is_error=True),

    asst_tool("a4", "2026-12-08T10:01:45.000Z", "Bash",
              {"command": "grep -rn \"Pay now\" src/checkout/"},
              text="The test failed because the button label is missing. "
                   "I need to look at the button component."),

    tool_result("u4", "2026-12-08T10:01:47.000Z", "ta4",
                "src/checkout/SubmitButton.tsx:14:  <button className=\"pay\">Pay now</button>"),

    asst_tool("a5", "2026-12-08T10:02:20.000Z", "Bash",
              {"command": "pnpm test src/checkout --run"},
              text="Fixed. The label lives in src/checkout/SubmitButton.tsx and the test selector "
                   "was matching the inner text. Tests pass now. "
                   "We kept the props interface unchanged as required."),

    tool_result("u5", "2026-12-08T10:03:10.000Z", "ta5",
                "PASS src/checkout/Form.test.tsx\n"
                "PASS src/checkout/SubmitButton.test.tsx\n"
                "Tests: 2 passed, 2 total"),

    asst_text("a6", "2026-12-08T10:03:30.000Z",
              "Remaining work: add a test for the retry path, and update the docs for maxRetries."),

    {"type": "summary", "uuid": "s1", "timestamp": "2026-12-08T10:10:00.000Z",
     "summary": "Worked on refactoring the checkout form in src/checkout/Form.tsx. "
                "Extracted a useCheckoutSubmit hook to isolate error state and make retry logic testable. "
                "Kept the props interface unchanged as required. "
                "Fixed a failing test that was looking for the wrong button label; "
                "the label is in src/checkout/SubmitButton.tsx. Tests pass now."},
]

with open(OUT, "w", encoding="utf-8") as f:
    for r in rows:
        f.write(json.dumps(r, ensure_ascii=False) + "\n")

print(f"wrote {len(rows)} rows -> {OUT}")

# 自校验：确保每行都是合法 JSON
with open(OUT, encoding="utf-8") as f:
    for i, line in enumerate(f, 1):
        if line.strip():
            json.loads(line)
print("self-check: all lines are valid JSON")
