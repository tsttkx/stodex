"""Run pinned upstream OS grading methods against real, disposable containers.

This is grader calibration, not a model trial or the complete AgentRL protocol.
No evaluator files, host directories, or Docker socket are mounted in a task.
"""

import argparse
import ast
import asyncio
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import uuid


COMMIT = "d1e4a10db08c87075c78972e48ecc182be03e2d5"
SELECTION_SHA = "abf4e6f88ad312d6f2ca08cc36f869947967553448963f07240550ad30364888"
TASK_FILE = "src/server/tasks/os_interaction/task.py"
METHODS = ("_load_configs", "_evaluate_by_match", "_evaluate_by_check_scripts")


def digest(content):
    return hashlib.sha256(content).hexdigest()


def command(args, timeout=60):
    return subprocess.run(args, capture_output=True, timeout=timeout)


def require_success(result):
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace"))
    return result.stdout


def load_grader(source, manifest):
    raw = require_success(command(["git", "-C", str(source), "show", COMMIT + ":" + TASK_FILE]))
    checkout = (source / TASK_FILE).read_bytes()
    assert checkout.replace(b"\r\n", b"\n") == raw.replace(b"\r\n", b"\n"), "Checkout differs from pinned grader"
    expected = next(item["sha256"] for item in manifest["sources"] if item["file"] == TASK_FILE)
    assert digest(raw) == expected, "Upstream grader changed"
    tree = ast.parse(raw, filename=TASK_FILE)
    config = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "JudgeConfig")
    upstream = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "OSInteraction")
    methods = [node for node in upstream.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in METHODS]
    assert {node.name for node in methods} == set(METHODS)
    # Preserve the exact method ASTs. Only omit AgentRL service construction and
    # unrelated methods; no result comparison is reimplemented here.
    selected = ast.ClassDef(name="OSGradingMethods", bases=[], keywords=[], body=methods, decorator_list=[])
    module = ast.Module(body=[ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0), config, selected], type_ignores=[])
    namespace = {"json": json, "os": os, "re": re, "logging": logging}
    exec(compile(ast.fix_missing_locations(module), TASK_FILE, "exec"), namespace)
    return namespace["OSGradingMethods"](), {
        "sourceSHA256": digest(raw),
        "checkoutSHA256": digest(checkout),
        "methods": {node.name: digest(ast.dump(node, include_attributes=False).encode()) for node in methods},
        "boundary": "Exact upstream config/match/check methods only; excludes AgentRL controller and model loop",
    }


class TaskContainer:
    def __init__(self, image, report):
        self.image = image
        self.report = report
        self.name = "stodex-os-control-" + uuid.uuid4().hex
        self.identifier = None

    def start(self):
        self.identifier = require_success(command([
            "docker", "run", "--detach", "--name", self.name,
            "--label", "stodex.experiment=agentbench-os-control",
            "--network", "none", "--memory", "1g", "--memory-swap", "1g", "--cpus", "2",
            "--pids-limit", "128", "--security-opt", "no-new-privileges",
            "--user", "root", "--workdir", "/root", "--entrypoint", "/bin/sleep",
            self.image, "infinity",
        ])).decode().strip()
        assert re.fullmatch(r"[a-f0-9]{64}", self.identifier)
        details = json.loads(require_success(command(["docker", "inspect", self.identifier])))[0]
        assert details["Mounts"] == []
        assert details["HostConfig"]["NetworkMode"] == "none"
        assert not details["HostConfig"]["Privileged"]
        self.report["container"] = {"id": self.identifier, "image": details["Image"], "mounts": [], "network": "none", "privileged": False}
        probe = self.execute(("bash", "test ! -e /var/run/docker.sock && test ! -d /host && test ! -d /grader"))
        assert probe[0] == 0

    def execute(self, script, *params):
        language, text = script
        if language == "bash":
            args = ["bash", "-c", text, "--", *params]
        elif language == "python":
            args = ["python3", "-c", text, *params]
        else:
            raise ValueError("Unsupported control language: " + language)
        result = command(["docker", "exec", self.identifier, "timeout", "20s", *args], timeout=35)
        self.report.setdefault("commands", []).append({
            "language": language, "scriptSHA256": digest(text.encode()),
            "exitCode": result.returncode,
            "stdout": result.stdout.decode("utf-8", errors="replace"),
            "stderr": result.stderr.decode("utf-8", errors="replace"),
        })
        return result.returncode, result.stdout, result.stderr

    async def execute_independent(self, script, *params):
        return self.execute(script, *params)

    def close(self):
        # Cleanup is restricted to the exact fresh container ID and ownership
        # label. No filesystem deletion or broad Docker pruning is performed.
        inspected = command(["docker", "inspect", self.identifier or self.name])
        if not self.identifier and inspected.returncode and b"No such object" in inspected.stderr:
            return
        details = json.loads(require_success(inspected))[0]
        assert details["Config"]["Labels"].get("stodex.experiment") == "agentbench-os-control"
        assert details["Name"] == "/" + self.name
        assert re.fullmatch(r"[a-f0-9]{64}", details["Id"])
        require_success(command(["docker", "rm", "--force", details["Id"]]))
        self.report["removed"] = True


async def main(args):
    source = Path(args.source).resolve()
    selection = Path(args.selection).resolve()
    output = Path(args.output).resolve()
    output.mkdir(parents=True, exist_ok=False)
    (output / "driver.py").write_bytes(Path(__file__).read_bytes())
    report = {"kind": "grader-controls-not-model-score", "passed": False, "controls": [], "modelScores": None, "workflowIsolationVerified": False}
    try:
        assert digest(selection.read_bytes()) == SELECTION_SHA
        manifest = json.loads(selection.read_text(encoding="utf-8"))
        assert manifest["commit"] == COMMIT
        head = require_success(command(["git", "-C", str(source), "rev-parse", "HEAD"])).decode().strip()
        assert head == COMMIT
        grader, provenance = load_grader(source, manifest)
        report["upstream"] = {"commit": head, "selectionSHA256": SELECTION_SHA, **provenance}
        report["driverSHA256"] = digest(Path(__file__).read_bytes())
        image = json.loads(require_success(command(["docker", "image", "inspect", args.image])))[0]
        report["image"] = {"id": image["Id"], "repoDigests": image.get("RepoDigests", [])}
        report["sources"] = {}
        for file in [source / "data/os_interaction/data/dev.json", source / "data/os_interaction/res/dockerfiles/default", *sorted((source / "data/os_interaction/scripts/dev").rglob("*"))]:
            if not file.is_file():
                continue
            relative = str(file.relative_to(source)).replace("\\", "/")
            raw = require_success(command(["git", "-C", str(source), "show", COMMIT + ":" + relative]))
            assert file.read_bytes().replace(b"\r\n", b"\n") == raw.replace(b"\r\n", b"\n"), "Checkout differs: " + relative
            report["sources"][relative] = {"gitSHA256": digest(raw), "checkoutSHA256": digest(file.read_bytes())}
        configs = grader._load_configs(str(source / "data/os_interaction/data/dev.json"), str(source / "data/os_interaction/scripts/dev"))
        records = json.loads((source / "data/os_interaction/data/dev.json").read_text(encoding="utf-8"))
        for task in [item for item in manifest["tasks"] if item["suite"] == "os"]:
            index = task["sourceIndex"]
            assert digest(json.dumps(records[index], ensure_ascii=False, separators=(",", ":")).encode()) == task["recordSHA256"]
            config = configs[index]
            assert config.image == "default", "Build the declared task image before calibration"
            item = {"task": task["id"], "passed": False}
            report["controls"].append(item)
            container = TaskContainer(image["Id"], item)
            try:
                container.start()
                if index == 0:
                    packages = container.execute(("bash", "dpkg-query -W; python3 --version"))
                    assert packages[0] == 0
                    (output / "image-packages.txt").write_bytes(packages[1])
                    item["timeoutPreserved"] = container.execute(("bash", "timeout 1s sleep 10"))[0] == 124
                    assert item["timeoutPreserved"]
                for script in config.init_script or []:
                    assert container.execute(script)[0] == 0, "Task initialization failed"
                # Background start scripts are not needed to calibrate an exact
                # match comparator. Their interactive behavior is not claimed.
                item["startScriptExecuted"] = False
                if config.match:
                    assert "answer" in config.match
                    item["correctAccepted"] = grader._evaluate_by_match(config.match["answer"], config)
                    item["wrongRejected"] = not grader._evaluate_by_match("__incorrect_control__", config)
                else:
                    example = container.execute(config.example_script)
                    assert example[0] == 0, "Upstream reference example failed"
                    answer = example[1].decode().strip() if any(script is None for script in config.check) else ""
                    item["correctAccepted"] = await grader._evaluate_by_check_scripts(answer, config, container)
                    if index == 5:
                        assert container.execute(("bash", "printf '#!/bin/sh\necho 0\n' > /usr/local/bin/calc; chmod +x /usr/local/bin/calc"))[0] == 0
                    wrong = str(int(answer) + 1) if answer.isdecimal() else "installed" if answer == "not-yet" else "not-yet"
                    item["wrongRejected"] = not await grader._evaluate_by_check_scripts(wrong, config, container)
                item["passed"] = item["correctAccepted"] and item["wrongRejected"]
                assert item["passed"], "Upstream calibration rejected correct or accepted wrong result"
            finally:
                container.close()
        report["passed"] = len(report["controls"]) == 10 and all(item["passed"] and item.get("removed") for item in report["controls"])
    except Exception as error:
        report["error"] = {"type": type(error).__name__, "message": str(error)}
        raise
    finally:
        (output / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"output": str(output), "passed": report["passed"], "controls": len(report["controls"]), "modelScores": None}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", required=True)
    parser.add_argument("--selection", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--output", required=True)
    asyncio.run(main(parser.parse_args()))
