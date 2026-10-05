"""Controller-invoked Session host lifecycle inside an isolated test container."""

import base64
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import time
import urllib.request
import uuid


root = Path("/bench")
session = "ses_container_probe"
registration = root / "state/agent-hosts" / (session + ".json")
secret_file = registration.with_suffix(".secret")
data = json.load(sys.stdin)
action = sys.argv[1]

if action == "start":
    config = data["config"]
    script_input = data.get("scriptInput", False)
    assert isinstance(script_input, bool)
    directory = data.get("directory", "/bench/workspace")
    assert directory in ["/bench/workspace", "/root"]
    assert len(config["models"]) == 1
    assert config["models"][0]["apiKey"] == "benchmark-relay"
    assert config["models"][0]["baseUrl"].startswith("http://127.0.0.1:")
    for folder in ["home/config", "home/data", "home/cache", "state/agent-hosts", "workspace"]:
        (root / folder).mkdir(parents=True, exist_ok=True)
    (root / "placement.json").write_text(json.dumps({"directory": directory}))
    host = str(uuid.uuid4())
    secret_file.write_text(json.dumps({"hostID": host, "password": str(uuid.uuid4()) + str(uuid.uuid4())}))
    (root / "home/config/stodex.json").write_text(json.dumps(config))
    env = dict(os.environ, HOME="/bench/home", OPENCODE_TEST_HOME="/bench/home", STODEX_AGENT_HOST_STATE="/bench/state", STODEX_DB="/bench/home/test.db", OPENCODE_DB="/bench/home/test.db", XDG_CONFIG_HOME="/bench/home/config", XDG_DATA_HOME="/bench/home/data", XDG_STATE_HOME="/bench/state", XDG_CACHE_HOME="/bench/home/cache", STODEX_CONFIG_DIR="/bench/home/config", OPENCODE_CONFIG_DIR="/bench/home/config", OPENCODE_PURE="1", OPENCODE_DISABLE_PROJECT_CONFIG="1", OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOCOMPACT="1", OPENCODE_AUTH_CONTENT="{}", OPENCODE_CONFIG_CONTENT=json.dumps(config), STODEX_CONFIG_CONTENT=json.dumps(config))
    env["STODEX_EXPERIMENT_SCRIPT_INPUT"] = "1" if script_input else "0"
    with (root / "host.log").open("w") as output:
        child = subprocess.Popen(["/opt/stodex/session-host", "session-host", "--session", session, "--directory", directory, "--host-id", host], env=env, stdout=output, stderr=output, start_new_session=True)
    for attempt in range(600):
        if registration.exists():
            break
        if child.poll() is not None:
            raise RuntimeError("Host exited before registration")
        time.sleep(0.1)
    if not registration.exists():
        raise TimeoutError("Live host did not register within the 60-second setup budget")
    current = json.loads(registration.read_text())
    assert current["hostID"] == host and current["pid"] == child.pid
    print(json.dumps({"sessionID": session, "registered": True}))
elif action == "request":
    current = json.loads(registration.read_text())
    secret = json.loads(secret_file.read_text())
    assert current["hostID"] == secret["hostID"]
    route = data["route"]
    assert route.startswith("/api/") or route == "/question" or route.startswith("/experimental/coordinator/")
    directory = json.loads((root / "placement.json").read_text())["directory"]
    headers = {"Authorization": "Basic " + base64.b64encode(("opencode:" + secret["password"]).encode()).decode(), "Content-Type": "application/json", "x-opencode-directory": directory}
    body = json.dumps(data["body"]).encode() if "body" in data else None
    request = urllib.request.Request(current["url"] + route, data=body, headers=headers)
    with urllib.request.urlopen(request, timeout=15) as response:
        content = response.read()
        print(json.dumps({"status": response.status, "body": json.loads(content) if content else None}))
elif action == "snapshot":
    with sqlite3.connect(root / "home/test.db") as database:
        rows = database.execute("SELECT data FROM session_message WHERE type='assistant' ORDER BY seq").fetchall()
    print(json.dumps({"messages": [json.loads(row[0]) for row in rows]}))
elif action == "completion":
    execution = data["executionID"]
    assert isinstance(execution, str) and execution.startswith("exe_")
    with sqlite3.connect(root / "home/test.db") as database:
        inputs = database.execute("SELECT id, promoted_seq, prompt FROM session_input WHERE session_id=? ORDER BY admitted_seq", (session,)).fetchall()
        notifications = [row for row in inputs if "<task-id>" + execution + "</task-id>" in json.loads(row[2]).get("text", "") and "<status>completed</status>" in json.loads(row[2]).get("text", "")]
        assert len(notifications) <= 1, "Duplicate completion admission"
        promoted = notifications[0][1] if notifications else None
        rows = database.execute("SELECT id, data FROM session_message WHERE session_id=? AND type='assistant' AND seq>? ORDER BY seq", (session, promoted)).fetchall() if promoted is not None else []
        messages = [json.loads(row[1]) for row in rows]
        response = messages[-1] if messages else {}
        pending = database.execute("SELECT COUNT(*) FROM session_input WHERE session_id=? AND promoted_seq IS NULL AND cancelled_seq IS NULL", (session,)).fetchone()[0]
    print(json.dumps({"notificationPresent": bool(notifications), "notificationPromoted": promoted is not None, "responsePresent": bool(messages), "responseFinished": bool(response.get("time", {}).get("completed")) and response.get("finish") == "stop" and not response.get("error"), "responseError": response.get("error"), "pendingInputs": pending, "responseText": "\n".join(part.get("text", "") for part in response.get("content", []) if part.get("type") == "text")}))
elif action == "stop":
    removed = not registration.exists()
    if not removed:
        current = json.loads(registration.read_text())
        command = Path("/proc") / str(current["pid"]) / "cmdline"
        if command.exists():
            arguments = command.read_bytes().split(b"\x00")
            assert b"/opt/stodex/session-host" in arguments and session.encode() in arguments
            os.kill(current["pid"], signal.SIGTERM)
        for attempt in range(50):
            if not registration.exists():
                break
            time.sleep(0.1)
        removed = not registration.exists()
    assert removed, "Host registration did not disappear"
    if (root / "home/test.db").exists():
        with sqlite3.connect(root / "home/test.db") as database, sqlite3.connect(root / "export.db") as backup:
            database.backup(backup)
    print(json.dumps({"registrationRemoved": removed}))
else:
    raise ValueError("Unsupported controller operation")
