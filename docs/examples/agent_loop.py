"""Teaching runtime: deterministic policy by default, optional Chat Completions adapter."""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path


QUESTION = "修复 average([])，约定返回 0，并验证非空输入的行为。"
TOOLS = {
    "read_file": ("读取练习目录中的文件", {"path": "string"}),
    "edit_exact": ("替换一次唯一匹配的文本", {"path": "string", "old": "string", "new": "string"}),
    "run_tests": ("执行练习目录中预置的两个测试", {}),
}


def definitions():
    return [{"type": "function", "function": {"name": name, "description": desc,
             "parameters": {"type": "object", "properties": {k: {"type": v} for k, v in fields.items()},
                            "required": list(fields), "additionalProperties": False}}}
            for name, (desc, fields) in TOOLS.items()]


def scripted_model(history):
    results = [json.loads(m["content"]) for m in history if m["role"] == "tool"]
    if results and results[-1].get("error"):
        return {"role": "assistant", "content": "任务未完成：" + results[-1]["error"]}
    if results and results[-1].get("exit_code") == 0:
        return {"role": "assistant", "content": "空列表和非空列表的两个断言均已通过。"}
    steps = [
        ("read_file", {"path": "stats.py"}),
        ("run_tests", {}),
        ("edit_exact", {"path": "stats.py", "old": "return sum(xs) / len(xs)",
                        "new": "return sum(xs) / len(xs) if xs else 0"}),
        ("run_tests", {}),
    ]
    if len(results) >= len(steps):
        return {"role": "assistant", "content": "最后一次测试仍然失败，需要检查输出。"}
    name, args = steps[len(results)]
    return {"role": "assistant", "content": None, "tool_calls": [
        {"id": f"c{len(results)+1}", "type": "function",
         "function": {"name": name, "arguments": json.dumps(args)}}]}


def remote_model(history):
    base = os.environ["AGENT_BASE_URL"].rstrip("/")
    body = {"model": os.environ["AGENT_MODEL"], "messages": history, "tools": definitions()}
    request = urllib.request.Request(base + "/chat/completions", data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + os.environ["AGENT_API_KEY"]})
    with urllib.request.urlopen(request, timeout=45) as response:
        return json.load(response)["choices"][0]["message"]


def execute(root, name, args, approve_edit):
    if name not in TOOLS:
        return {"error": "未知工具"}
    if not isinstance(args, dict) or set(args) != set(TOOLS[name][1]) or not all(isinstance(v, str) for v in args.values()):
        return {"error": "参数名称或类型不符合工具定义"}
    if name == "run_tests":
        test = subprocess.run([sys.executable, "-B", "checks.py"], cwd=root, capture_output=True,
                              text=True, timeout=5)
        return {"exit_code": test.returncode, "output": (test.stdout + test.stderr)[-1800:]}
    if args["path"] not in {"stats.py", "checks.py"}:
        return {"error": "超出本练习允许的文件范围"}
    path = root / args["path"]
    content = path.read_text(encoding="utf-8")
    if name == "read_file":
        return {"text": content}
    if not approve_edit or args["path"] != "stats.py":
        return {"error": "当前权限不允许这次编辑"}
    if not args["old"] or content.count(args["old"]) != 1:
        return {"error": "原文本未唯一匹配，请重新读取文件"}
    # checks.py imports stats.py. Keep the teaching process from executing arbitrary model-written Python.
    if (args["old"], args["new"]) != ("return sum(xs) / len(xs)", "return sum(xs) / len(xs) if xs else 0"):
        return {"error": "练习只授权将返回表达式改为 return sum(xs) / len(xs) if xs else 0"}
    path.write_text(content.replace(args["old"], args["new"], 1), encoding="utf-8")
    return {"changed": args["path"]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--approve-edit", action="store_true")
    parser.add_argument("--remote", action="store_true")
    options = parser.parse_args()
    model = remote_model if options.remote else scripted_model
    seen = set()
    history = [{"role": "system", "content": "先读 stats.py 并运行测试，再修复并复测。练习只允许把返回表达式改为 return sum(xs) / len(xs) if xs else 0。权限拒绝时停止，报告真实结果。"},
               {"role": "user", "content": QUESTION}]
    with tempfile.TemporaryDirectory(prefix="agent-lesson-") as folder:
        root = Path(folder)
        (root / "stats.py").write_text("def average(xs):\n    return sum(xs) / len(xs)\n", encoding="utf-8")
        (root / "checks.py").write_text("from stats import average\nassert average([]) == 0\n"
                                         "assert average([2,4]) == 3\nprint('2 checks passed')\n", encoding="utf-8")
        for turn in range(1, 9):
            message = model(history)
            history.append(message)
            calls = message.get("tool_calls") or []
            if not calls:
                print(f"[{turn}] 最终答复", message.get("content") or "")
                return
            for call in calls:
                cid, fn = call["id"], call["function"]
                if cid in seen:
                    raise RuntimeError("重复 call ID，停止本轮以免重复执行")
                seen.add(cid)
                try:
                    args = json.loads(fn["arguments"])
                    result = execute(root, fn["name"], args, options.approve_edit)
                except (ValueError, OSError, subprocess.TimeoutExpired) as error:
                    result = {"error": str(error)}
                print(f"[{turn}] {cid} {fn['name']} ->", json.dumps(result, ensure_ascii=False))
                history.append({"role": "tool", "tool_call_id": cid, "content": json.dumps(result, ensure_ascii=False)})
        raise RuntimeError("已达到 8 个模型回合的练习预算")


if __name__ == "__main__":
    main()

