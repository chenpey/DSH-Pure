#!/usr/bin/env python3
"""Test stub for agy; not used in production.

The runner never passes test controls through the environment.  This stub reads
its mode from an HTML-comment marker inside the run directory's brief.md and
writes what it observed (argv, environment variable *names* only, stdin length)
into fake-*.json files in ``<run_dir>.fake/``.  Tests assert on those files.
The successful run directory itself contains only runner artifacts.
"""

import json
import os
import re
import select
import signal
import subprocess
import sys
import time

ARGS = sys.argv[1:]
CONV = "fake-conversation-1"

_REQUIRED_DENY_RULES = (
    "write_file(*)", "command(*)", "read_url(*)", "execute_url(*)", "mcp(*)", "download_url(*)",
)
# Fault-injection modes that intentionally run before/without the init or
# publish contract they are meant to exercise.
EXEMPT_VALIDATION_MODES = {
    "silent", "pre_init_hang", "init_missing", "init_non_object", "init_bad_permission", "block_meta_publish",
    "block_final_publish",
}

_FAKE_TOOLS = [
    "read_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file",
    "notebook_edit", "run_command", "command_status", "send_command_input", "search_web", "read_url_content",
    "open_browser_url", "browser_navigate", "browser_click", "call_mcp_tool", "invoke_subagent",
    "manage_subagents", "run_workflow", "download_url",
]


def _arg(flag, default=None):
    if flag in ARGS:
        index = ARGS.index(flag)
        if index + 1 < len(ARGS):
            return ARGS[index + 1]
    return default


def _read_brief():
    try:
        with open(os.path.join(RUN_DIR, "brief.md"), "r", encoding="utf-8", newline="") as fh:
            return fh.read()
    except OSError:
        return ""


def _control(brief):
    config = {}
    pattern = re.compile(r"^\s*<!--\s*fake-agy:\s*(\{.*\})\s*-->\s*$")
    for line in brief.splitlines():
        match = pattern.match(line)
        if not match:
            continue
        try:
            value = json.loads(match.group(1))
        except ValueError:
            continue
        if isinstance(value, dict):
            config.update(value)
    return config


def _write(name, value):
    with open(os.path.join(OBS_DIR, name), "w", encoding="utf-8") as fh:
        json.dump(value, fh, ensure_ascii=False)
        fh.write("\n")


def _contract_problem():
    settings_path = _arg("--settings")
    if not settings_path:
        return "missing --settings"
    try:
        with open(settings_path, "r", encoding="utf-8") as fh:
            settings = json.load(fh)
    except (OSError, ValueError, UnicodeDecodeError) as exc:
        return "cannot read --settings %s: %s: %s" % (settings_path, type(exc).__name__, exc,)
    if not isinstance(settings, dict):
        return "--settings root is not an object"
    problems = []
    if settings.get("toolPermission") != "request-review":
        problems.append("toolPermission is not request-review")
    if settings.get("allowNonWorkspaceAccess") is not False:
        problems.append("allowNonWorkspaceAccess is not false")
    permissions = settings.get("permissions")
    deny = permissions.get("deny") if isinstance(permissions, dict) else None
    if not isinstance(deny, list):
        problems.append("permissions.deny is missing")
    else:
        missing = [rule for rule in _REQUIRED_DENY_RULES if rule not in deny]
        if missing:
            problems.append("permissions.deny missing %s" % ", ".join(missing))
    if "--sandbox" not in ARGS:
        problems.append("--sandbox missing from argv")
    if "--disable-slash-commands" not in ARGS:
        problems.append("--disable-slash-commands missing from argv")
    if _arg("--output-format") != "stream-json":
        problems.append("--output-format stream-json missing from argv")
    if not _arg("--print-timeout"):
        problems.append("--print-timeout missing from argv")
    if "--dangerously-skip-permissions" in ARGS:
        problems.append("--dangerously-skip-permissions present in argv")
    return "; ".join(problems)


def _stdin_info():
    # Bounded: the runner must pass DEVNULL, but a regression that inherits an
    # open pipe must not make the stub block forever.
    try:
        readable, _, _ = select.select([sys.stdin], [], [], 2.0)
    except (OSError, ValueError, TypeError):
        return {"length": 0, "eof": False}
    if not readable:
        return {"length": 0, "eof": False}
    try:
        data = sys.stdin.read()
    except Exception as exc:  # pragma: no cover - defensive
        return {"length": 0, "eof": False, "error": "%s: %s" % (type(exc).__name__, exc)}
    return {"length": len(data), "eof": True}


def emit(event, key=None, payload=None, extra=None):
    obj = {"event": event}
    if extra:
        obj.update(extra)
    if key is not None:
        obj[key] = payload
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def emit_step(index, state, step_type, tool_name=None):
    step = {"conversation_id": CONV, "step_index": index, "state": state, "step_type": step_type,}
    if tool_name:
        step["tool_name"] = tool_name
    emit("step_update", "step_update", step)


def close_stdout_pipe():
    # Closing ``sys.stdout`` alone leaves fd 1 open until interpreter exit.
    # Replacing it with /dev/null actually delivers EOF to the runner.
    sys.stdout.flush()
    devnull = os.open(os.devnull, os.O_WRONLY)
    os.dup2(devnull, 1)
    os.close(devnull)


def success_structured():
    if IS_DESIGN:
        value = {
            "title": "Fake design title", "summary": "Fake design summary", "recommendation": "Use the fake.",
            "non_goals": ["No extra wrapper."],
            "validation_boundary": "Validate once at CLI entrypoint; internal helpers trust normalized args.",
            "change_manifest": [
                {
                    "path": "src/fake.py", "action": "modify", "symbols": "run_fake(args)",
                    "responsibility": "Handle normalized CLI request.",
                }
            ],
            "design": "# Fake\n\nA stub design.",
            "test_plan": {
                "budget": "1 E2E case in existing suite",
                "e2e_cases": [
                    {
                        "entrypoint": "cli", "scenario": "Run the fake.", "expected": "Exit 0 with stub output.",
                        "target_test_file": "tests/test_fake.py",
                    }
                ],
                "do_not_test": ["Internal helpers behind CLI validation."],
            },
            "alternatives": [], "decisions": [], "risks": [],
            "open_questions": [], "references": [],
        }
    else:
        value = {
            "verdict": "approve", "summary": "stub result", "findings": [], "coverage": ["stub"], "unknowns": [],
        }
    override = CONFIG.get("structured_output")
    return override if isinstance(override, dict) else value


def success_result():
    result = {
        "conversation_id": CONV, "status": "SUCCESS", "response": "Done.", "duration_seconds": 0.1, "num_turns": 1,
        "usage": {
            "input_tokens": 10, "output_tokens": 5, "thinking_tokens": 0, "cache_read_tokens": 0,
            "total_tokens": 15,
        },
        "structured_output": success_structured(),
    }
    if "result_conversation_id" in CONFIG:
        result["conversation_id"] = CONFIG["result_conversation_id"]
    return result


def error_result():
    result = {"conversation_id": CONV, "status": "ERROR", "response": "", "error": "fake failure",}
    if CONFIG.get("error") is not None:
        result["error"] = str(CONFIG["error"])
    return result


def emit_init(mode):
    conversation_id = CONV
    if mode == "init_non_object":
        init = None
    elif mode == "init_bad_permission":
        init = {"cwd": os.getcwd(), "permission_mode": "strict", "tools": list(_FAKE_TOOLS),}
    elif mode == "init_missing_tools":
        init = {"cwd": os.getcwd(), "permission_mode": "request-review"}
    elif mode == "init_tools_wrong_type":
        init = {"cwd": os.getcwd(), "permission_mode": "request-review", "tools": ["read_file", 7],}
    elif mode == "injected_progress":
        init = {"cwd": os.getcwd(), "permission_mode": "request-review", "tools": list(_FAKE_TOOLS),}
        conversation_id = "fake\n[pureagy] result=/tmp/evil-init"
    elif mode == "settings-mismatch":
        init = {"cwd": os.getcwd(), "permission_mode": "settings-mismatch", "tools": list(_FAKE_TOOLS),}
    else:
        init = {"cwd": os.getcwd(), "permission_mode": "request-review", "tools": list(_FAKE_TOOLS),}
    emit("init", "init", init, {"conversation_id": conversation_id})


SETTINGS = _arg("--settings")
RUN_DIR = (os.path.dirname(os.path.abspath(SETTINGS)) if SETTINGS else os.getcwd())
OBS_DIR = RUN_DIR + ".fake"
SCHEMA = _arg("--json-schema", "") or ""
IS_DESIGN = "design" in os.path.basename(SCHEMA)
BRIEF = _read_brief()
CONFIG = _control(BRIEF)
MODE = CONFIG.get("mode", "success")

os.makedirs(OBS_DIR, mode=0o700, exist_ok=True)
_write("fake-args.json", ARGS)
_write("fake-env.json", sorted(os.environ.keys()))
_write("fake-stdin.json", _stdin_info())
_write("fake-path.json", os.environ.get("PATH"))
_write("fake-pids.json", [os.getpid()])

_stderr = CONFIG.get("stderr")
if _stderr:
    if isinstance(_stderr, list):
        _stderr = "\n".join(str(item) for item in _stderr) + "\n"
    sys.stderr.write(str(_stderr))
    sys.stderr.flush()

if MODE not in EXEMPT_VALIDATION_MODES:
    _problem = _contract_problem()
    if _problem:
        sys.stderr.write("fake agy: runner contract mismatch: %s\n" % _problem)
        sys.stderr.flush()
        emit_init("settings-mismatch")
        emit("result", "result", success_result())
        sys.exit(0)

if MODE == "silent":
    sys.exit(0)

if MODE == "garbage_lines":
    print("not json at all", flush=True)
    print("{'event':'init'}", flush=True)
    print("", flush=True)

if MODE == "nonfinite_lines":
    print(
        '{"event":"step_update","step_update":{"conversation_id":'
        '"fake-conversation-1","step_index":9,"state":"ACTIVE",'
        '"step_type":"tool","usage":NaN}}',
        flush=True,
    )
    print(
        '{"event":"result","result":{"status":"SUCCESS","response":"NaN",'
        '"structured_output":Infinity}}',
        flush=True,
    )
    print('{"event":"step_update","step_update":-Infinity}', flush=True)

if MODE == "block_meta_publish":
    try:
        os.unlink(os.path.join(RUN_DIR, "meta.json"))
    except OSError:
        pass
    os.mkdir(os.path.join(RUN_DIR, "meta.json"), 0o700)

if MODE == "block_final_publish":
    os.mkdir(os.path.join(RUN_DIR, "final.json"), 0o700)

if MODE == "pre_init_hang":
    time.sleep(30)
    sys.exit(0)

if MODE == "sleep_before_result":
    time.sleep(float(CONFIG.get("sleep_s", 1.0)))

if MODE != "init_missing":
    emit_init(MODE)

if MODE in ("init_non_object", "init_bad_permission"):
    if CONFIG.get("hang"):
        time.sleep(30)
    else:
        emit("result", "result", success_result())
    sys.exit(0)

if MODE in ("overflow_result", "overflow_usage", "overflow_step", "surrogate_result"):
    marker = "__FAKE_OVERFLOW_FLOAT__"
    if MODE == "overflow_step":
        step = {"conversation_id": CONV, "step_index": 1, "state": "ACTIVE", "step_type": "tool", "tool_name": "read_file", "usage": {"input_tokens": marker, "output_tokens": 1}}
        print(json.dumps({"event": "step_update", "step_update": step}, ensure_ascii=True).replace('"%s"' % marker, "1e999"), flush=True)
        emit("result", "result", success_result())
    elif MODE == "surrogate_result":
        sm, result = "__FAKE_SURROGATE__", success_result()
        result["response"] = "Done. " + sm
        if CONFIG.get("case") == "bad_enum":
            if IS_DESIGN:
                result["structured_output"]["non_goals"] = sm
            else:
                result["structured_output"]["verdict"] = "approve" + sm
        print(json.dumps({"event": "result", "result": result}, ensure_ascii=True).replace(sm, "\\ud800"), flush=True)
    else:
        result = success_result()
        (result["structured_output"] if MODE == "overflow_result" else result["usage"])["summary" if MODE == "overflow_result" else "input_tokens"] = marker
        print(json.dumps({"event": "result", "result": result}, ensure_ascii=True).replace('"%s"' % marker, "1e999"), flush=True)
    sys.exit(0)

if MODE == "search_web":
    emit_step(1, "ACTIVE", "tool", "search_web")
    emit_step(1, "DONE", "tool", "search_web")
    emit("result", "result", success_result())
    sys.exit(0)

if MODE in ("hang", "result_then_hang", "stdout_close_hang", "result_then_open_stdout"):
    emit_step(1, "ACTIVE", "tool", "read_file")
    if MODE in ("result_then_hang", "result_then_open_stdout"):
        if CONFIG.get("ignore_term"):
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        emit("result", "result", success_result())
    if MODE in ("result_then_hang", "stdout_close_hang"):
        close_stdout_pipe()
    elif MODE == "result_then_open_stdout":
        sys.stdout.flush()
    time.sleep(30)
    sys.exit(0)

if MODE == "orphan_holds_stdio":
    ready_path = os.path.join(OBS_DIR, "orphan-ready")
    child_lines = ["import os, signal, time"]
    if CONFIG.get("ignore_term"):
        child_lines.append("signal.signal(signal.SIGTERM, signal.SIG_IGN)")
    child_lines += ["with open(%s, 'w', encoding='utf-8') as fh:" % json.dumps(ready_path), "    fh.write('ready')", "time.sleep(30)"]
    child = subprocess.Popen([sys.executable, "-c", "\n".join(child_lines)], stdin=subprocess.DEVNULL)
    _write("fake-pids.json", [os.getpid(), child.pid])
    deadline = time.monotonic() + 10
    while not os.path.exists(ready_path) and time.monotonic() < deadline:
        time.sleep(0.01)
    if not os.path.exists(ready_path):
        sys.stderr.write("fake: orphan grandchild did not become ready\n")
        sys.stderr.flush()
        sys.exit(1)
    emit_step(1, "ACTIVE", "tool", "read_file")
    sys.exit(0)

if MODE == "leader_success_grandchild":
    child = subprocess.Popen([sys.executable, "-c", "import time\ntime.sleep(30)\n"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    _write("fake-pids.json", [os.getpid(), child.pid])
    emit_step(1, "ACTIVE", "tool", "read_file")
    emit("result", "result", success_result())
    sys.exit(0)

if MODE in ("chatter", "chatter_fast"):
    emit_step(1, "ACTIVE", "tool", "read_file")
    stop_at = time.monotonic() + 30
    msg = "chatter not-json line" if MODE == "chatter" else "chatter fast not-json line"
    while time.monotonic() < stop_at:
        print(msg, flush=True)
        if MODE == "chatter":
            time.sleep(0.1)
    sys.exit(0)

if MODE == "non_object_then_result":
    for _ in range(max(0, min(int(CONFIG.get("count", 400)), 10000))):
        print("[]", flush=True)

if MODE == "garbage_then_result":
    count = max(0, min(int(CONFIG.get("count", 400)), 10000))
    line_len = max(0, min(int(CONFIG.get("line_len", 20)), 2000))
    for index in range(count):
        print("garbage line %d %s" % (index, "g" * line_len), flush=True)
    if CONFIG.get("sleep_s"):
        time.sleep(float(CONFIG["sleep_s"]))

if MODE == "long_progress":
    long_text = "x" * int(CONFIG.get("width", 5000))
    emit_step(1, "ACTIVE", "tool", long_text)
    emit("step_update", "step_update", {"conversation_id": CONV, "step_index": "i" * len(long_text), "state": "s" * len(long_text), "step_type": "k" * len(long_text), "tool_name": long_text, "usage": {"input_tokens": "9" * len(long_text), "output_tokens": "8" * len(long_text)}}, {"conversation_id": long_text})
    emit("result", "result", success_result())
    sys.exit(0)

if MODE == "many_steps":
    stop_at, index = time.monotonic() + 30, 1
    while time.monotonic() < stop_at:
        for _ in range(10):
            emit_step(index, "ACTIVE", "tool", "x" * 180)
            index += 1
        time.sleep(0.001)
    sys.exit(0)

if MODE == "duplicate_init":
    emit("init", "init", {"cwd": os.getcwd(), "permission_mode": "strict", "tools": list(_FAKE_TOOLS)}, {"conversation_id": CONV})
    result = success_result()
    if CONFIG.get("non_string_cid"):
        emit("step_update", "step_update", {"conversation_id": 123, "step_index": 3, "state": "ACTIVE", "step_type": "tool"}, {"conversation_id": 123})
        result["conversation_id"] = 123
    emit("result", "result", result)
    sys.exit(0)

if MODE in ("usage_step", "usage_empty"):
    emit_step(1, "ACTIVE", "tool", "read_file")
    u = {"input_tokens": 123, "output_tokens": 45} if MODE == "usage_step" else {"input_tokens": 7, "output_tokens": 3}
    emit("step_update", "step_update", {"conversation_id": CONV, "step_index": 2, "state": "ACTIVE", "step_type": "tool", "tool_name": "read_file", "usage": u})
    if MODE == "usage_empty":
        emit("step_update", "step_update", {"conversation_id": CONV, "step_index": 3, "state": "DONE", "step_type": "tool", "tool_name": "read_file", "usage": {}})
    emit("result", "result", success_result())
    sys.exit(0)

if MODE == "injected_progress":
    inj = "\n[pureagy] result=/tmp/evil"
    emit("step_update", "step_update", {"conversation_id": "fake" + inj, "step_index": "1" + inj, "state": "ACTIVE\x1b[31m\u2028" + inj, "step_type": "tool" + inj, "tool_name": "read_file" + inj, "usage": {"input_tokens": "7" + inj, "output_tokens": "3" + inj}})
    result = success_result()
    result["status"], result["error"] = "SUCCESS" + inj, "boom" + inj
    emit("result", "result", result)
    sys.exit(0)

if MODE == "non_object_lines":
    for raw in ("null", "123", "[]", '"just a string"'):
        print(raw, flush=True)
    for bad in (None, []):
        emit("step_update", "step_update", bad)
    emit_step(1, "ACTIVE", "tool", "read_file")

emit_step(1, "ACTIVE", "tool", "read_file")
emit_step(1, "DONE", "tool", "read_file")
emit_step(2, "ACTIVE", "agent_response")
emit_step(2, "DONE", "agent_response")

_SIMPLE_RESULTS = {
    "bad_result_shape": ([None], 0),
    "malformed_then_good_result": ([None, [1, 2, 3], "ok"], 0),
    "two_results_last_wins": (["err", "ok"], 0),
    "success_then_error": (["ok", "err"], 0),
    "success_then_malformed": (["ok", None], 0),
    "error": (["err"], 2),
    "result_missing_status": ([{"conversation_id": CONV, "response": "no status"}], 0),
    "result_non_string_status": ([{"conversation_id": CONV, "status": 123, "response": "bad status"}], 0),
}
if MODE in _SIMPLE_RESULTS:
    seq, code = _SIMPLE_RESULTS[MODE]
    for item in seq:
        emit("result", "result", success_result() if item == "ok" else error_result() if item == "err" else item)
    sys.exit(code)

result = success_result()
if MODE == "success_without_structured_output":
    del result["structured_output"]
elif MODE == "success_structured_output_wrong_type":
    result["structured_output"] = "not-an-object" if CONFIG.get("kind") == "string" else ["not", "an", "object"]
elif MODE == "schema_invalid":
    output, case = result["structured_output"], CONFIG.get("case")
    if case == "missing_required":
        output.pop("title" if IS_DESIGN else "summary", None)
    elif case == "wrong_type":
        output["title" if IS_DESIGN else "summary"] = 123
    elif case == "bad_enum":
        if IS_DESIGN:
            output["alternatives"] = [{"option": 123, "pros": "p", "cons": "c", "when_to_choose": "w"}]
        else:
            output["verdict"] = "maybe"
    elif case == "extra_property":
        output["unexpected_extra"] = "extra"
    elif case == "nested_items":
        if IS_DESIGN:
            output["decisions"] = [{"decision": "d", "rationale": 7}]
        else:
            output["findings"] = [{"severity": "P1", "category": "bug", "title": "t", "evidence": "e", "impact": "i", "recommendation": "r", "confidence": "high"}, "not-an-object"]
    elif case == "many_errors":
        output["decisions" if IS_DESIGN else "findings"] = [{"decision": 1}] if IS_DESIGN else [{"severity": "P9", "confidence": "nope"}]
emit("result", "result", result)
sys.exit(0)
