#!/usr/bin/env python3
"""EasyDev 任务账本：原子递增 d/r/尝试计数并校验上限（Python 3.9+）。

账本 `ledger.json` 落在任务目录，由本脚本独占写入；主代理只调命令推进阶段，
不再靠提示词记忆预算。默认软预算为 d/2、r/2 与同根因尝试 3 次（可通过
`init --d-max/--r-max` 或经用户授权用 `extend --d-max/--r-max/--attempt-max` 调整）。
"""

from __future__ import annotations

import argparse
import contextlib
import errno
import json
import os
import re
import stat
import sys
import tempfile
import time
from datetime import datetime, timezone
from typing import Dict

if os.name == "nt":
    import msvcrt
    fcntl = None
else:
    import fcntl
    msvcrt = None

CAPS: Dict[str, int] = {"d": 2, "r": 2, "attempt": 3}
MAX_EXTEND_CAP = 100
LEDGER = "ledger.json"
LOCK_TIMEOUT_SEC = 30.0
LOCK_POLL_SEC = 0.05


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_nonneg_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _clean_issue(raw: str) -> str:
    return re.sub(r"\s+", " ", raw.strip())


def _canon_issue(raw: str) -> str:
    return _clean_issue(raw).casefold()


def _reject_duplicate_keys(pairs: list) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"重复键 {key!r}")
        result[key] = value
    return result


def _acquire_lock(lock_file, lock_path: str) -> None:
    if fcntl is not None:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        return
    deadline = time.monotonic() + LOCK_TIMEOUT_SEC
    while True:
        try:
            lock_file.seek(0)
            msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            return
        except OSError as exc:
            if exc.errno not in (errno.EACCES, errno.EDEADLK):
                sys.exit(f"Error: 无法锁定 {lock_path}：{exc}")
            if time.monotonic() >= deadline:
                sys.exit(f"Error: 等待锁文件 {lock_path} 超时（{LOCK_TIMEOUT_SEC:.0f}s）")
            time.sleep(LOCK_POLL_SEC)


def _release_lock(lock_file) -> None:
    if fcntl is not None:
        fcntl.flock(lock_file, fcntl.LOCK_UN)
        return
    try:
        lock_file.seek(0)
        msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


@contextlib.contextmanager
def _locked(directory: str):
    lock_path = os.path.join(directory, ".ledger.lock")
    if not hasattr(os, "O_NOFOLLOW") and os.path.islink(lock_path):
        sys.exit(f"Error: {lock_path} 不能是符号链接")
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(lock_path, flags, 0o600)
    except OSError as exc:
        if exc.errno == getattr(errno, "ELOOP", -1):
            sys.exit(f"Error: {lock_path} 不能是符号链接")
        sys.exit(f"Error: 无法打开锁文件 {lock_path}：{exc}")
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            sys.exit(f"Error: {lock_path} 必须是普通文件")
    except Exception:
        os.close(fd)
        raise
    with os.fdopen(fd, "r+b") as lock:
        _acquire_lock(lock, lock_path)
        try:
            yield
        finally:
            _release_lock(lock)


def load(directory: str) -> dict:
    path = os.path.join(directory, LEDGER)
    if not hasattr(os, "O_NOFOLLOW") and os.path.islink(path):
        sys.exit(f"Error: {path} 不能是符号链接")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        sys.exit(f"Error: {path} 不存在，先运行 ledger.py init --dir {directory}")
    except OSError as exc:
        if exc.errno == getattr(errno, "ELOOP", -1):
            sys.exit(f"Error: {path} 不能是符号链接")
        sys.exit(f"Error: 无法读取 {path}：{exc}")
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            sys.exit(f"Error: {path} 必须是普通文件")
        with os.fdopen(fd, "r", encoding="utf-8") as handle:
            data = json.load(handle, object_pairs_hook=_reject_duplicate_keys)
    except UnicodeDecodeError as exc:
        sys.exit(f"Error: {path} 不是合法 UTF-8 文本：{exc}")
    except json.JSONDecodeError as exc:
        sys.exit(f"Error: {path} JSON 损坏（第 {exc.lineno} 行第 {exc.colno} 列）：{exc.msg}")
    except RecursionError:
        sys.exit(f"Error: {path} JSON 嵌套过深")
    except ValueError as exc:
        sys.exit(f"Error: {path} JSON 损坏：{exc}")
    except OSError as exc:
        sys.exit(f"Error: 无法读取 {path}：{exc}")
    if not isinstance(data, dict):
        sys.exit(f"Error: {path} 根必须是 JSON 对象（实际为 {type(data).__name__}）")
    version = data.get("version")
    if type(version) is not int or version != 1:
        sys.exit(f"Error: {path} 版本不受支持（预期 1）")
    if not isinstance(data.get("task"), str):
        sys.exit(f"Error: {path} 结构损坏：task 须为字符串")
    caps = data.get("caps")
    if (
        not isinstance(caps, dict)
        or set(caps) != {"d", "r", "attempt"}
        or any(not _is_nonneg_int(caps.get(kind)) for kind in ("d", "r", "attempt"))
    ):
        sys.exit(f"Error: {path} 结构损坏：caps 须恰含 d/r/attempt 非负整数")
    counters = data.get("counters")
    if (
        not isinstance(counters, dict)
        or set(counters) != {"d", "r"}
        or any(not _is_nonneg_int(counters.get(kind)) for kind in ("d", "r"))
    ):
        sys.exit(f"Error: {path} 结构损坏：counters 须恰含 d/r 非负整数")
    attempts = data.get("attempts")
    if not isinstance(attempts, dict) or any(
        not isinstance(issue, str) or not _is_nonneg_int(used)
        for issue, used in attempts.items()
    ):
        sys.exit(f"Error: {path} 结构损坏：attempts 须为 问题号→非负整数 的对象")
    if any(counters[kind] > caps[kind] for kind in ("d", "r")):
        sys.exit(f"Error: {path} 结构损坏：counters 超过 caps")
    if any(not issue or issue != _clean_issue(issue) for issue in attempts):
        sys.exit(f"Error: {path} 结构损坏：attempts 问题号须非空且已归一（去首尾空白并折叠内部空白）")
    canon = set()
    for issue in attempts:
        key = _canon_issue(issue)
        if key in canon:
            sys.exit(f"Error: {path} 结构损坏：attempts 问题号归一后冲突（{issue!r}）")
        canon.add(key)
    if any(used > caps["attempt"] for used in attempts.values()):
        sys.exit(f"Error: {path} 结构损坏：attempts 超过 caps.attempt")
    events = data.get("events")
    if not isinstance(events, list):
        sys.exit(f"Error: {path} 结构损坏：events 须为数组")
    if any(
        not isinstance(event, dict)
        or any(not isinstance(event.get(field), str) for field in ("at", "kind", "note"))
        for event in events
    ):
        sys.exit(f"Error: {path} 结构损坏：events 每项须为含字符串 at/kind/note 的对象")
    return data


def save(directory: str, data: dict) -> None:
    """同目录临时文件 + fsync + os.replace，保证中断时账本仍是完整 JSON。"""
    path = os.path.join(directory, LEDGER)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".ledger.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if os.name != "nt" or attempt == 4:
                    raise
                time.sleep(0.03 * (attempt + 1))
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def summary(data: dict) -> dict:
    """单行摘要：只有计数、上限、余量与事件条数。"""
    caps, counters = data["caps"], data["counters"]
    return {
        "task": data.get("task", ""), "counters": counters, "caps": caps,
        "remaining": {
            "d": caps["d"] - counters["d"], "r": caps["r"] - counters["r"],
            "attempt": {issue: caps["attempt"] - used for issue, used in data["attempts"].items()},
        },
        "events": len(data["events"]),
    }


def emit(data: dict, verbose: bool) -> None:
    """默认只回单行摘要；--verbose 输出全量账本与剩余额度（默认输出的超集）。"""
    payload = {"ledger": data, "remaining": summary(data)["remaining"]} if verbose else summary(data)
    print(json.dumps(payload, ensure_ascii=False, indent=2 if verbose else None))


def bump(directory: str, kind: str, issue: str, note: str, verbose: bool) -> int:
    """读-改-写在文件锁内完成，并发递增不会丢计数。"""
    clean = _clean_issue(issue)
    with _locked(directory):
        data = load(directory)
        key = None
        if kind == "attempt":
            canon = _canon_issue(clean)
            key = next((existing for existing in data["attempts"] if _canon_issue(existing) == canon), clean,)
            used = data["attempts"].get(key, 0)
        else:
            used = data["counters"][kind]
        if used >= data["caps"][kind]:
            print(
                json.dumps(
                    {"kind": kind, "issue": key, "used": used, "cap": data["caps"][kind], "state": "capped"},
                    ensure_ascii=False,
                )
            )
            return 3
        if kind == "attempt":
            data["attempts"][key] = used + 1
        else:
            data["counters"][kind] = used + 1
        data["updated_at"] = now()
        data["events"].append({"at": data["updated_at"], "kind": kind, "issue": key, "note": note})
        save(directory, data)
    emit(data, verbose)
    return 0


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description="EasyDev 任务账本（ledger.json）")
    sub = parser.add_subparsers(dest="cmd", required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--verbose", action="store_true", help="输出全量账本与剩余额度（{ledger, remaining}）")

    init_cmd = sub.add_parser("init", help="创建任务账本", parents=[common])
    init_cmd.add_argument("--dir", required=True, help="任务目录")
    init_cmd.add_argument("--task", default="", help="任务摘要")
    init_cmd.add_argument("--d", type=int, default=0, help="继承的已用设计审查轮次（如 normal 转 full）")
    init_cmd.add_argument("--r", type=int, default=0, help="继承的已用施工审核轮次（如 normal 转 full）")
    init_cmd.add_argument("--d-max", type=int, default=None, help="覆盖默认设计审查软预算（默认 2）")
    init_cmd.add_argument("--r-max", type=int, default=None, help="覆盖默认代码审核软预算（默认 2）")
    init_cmd.add_argument("--attempt",
        action="append", default=[], metavar="ISSUE=USED", help="继承的已用尝试次数，可重复（如 normal 转 full）",
    )

    bump_cmd = sub.add_parser(
        "bump",
        help="递增计数（用法：bump {d,r,attempt} --dir DIR），达上限时以 3 退出",
        usage="%(prog)s {d,r,attempt} --dir DIR [--issue ISSUE] [--note NOTE] [--verbose]",
        parents=[common],
    )
    bump_cmd.add_argument("kind", choices=("d", "r", "attempt"), help="位置参数：计数类别 d / r / attempt（直接跟在 bump 后，无需 --kind）")
    bump_cmd.add_argument("--dir", required=True, help="任务目录")
    bump_cmd.add_argument("--issue", help="尝试计数的问题标识（attempt 必填）")
    bump_cmd.add_argument("--note", default="", help="事件备注")

    status_cmd = sub.add_parser("status", help="输出账本摘要与剩余额度", parents=[common])
    status_cmd.add_argument("--dir", required=True, help="任务目录")

    extend_cmd = sub.add_parser("extend", help=f"经用户授权上调上限（最高 {MAX_EXTEND_CAP}，沿用原账本）", parents=[common])
    extend_cmd.add_argument("--dir", required=True, help="任务目录")
    extend_cmd.add_argument("--d-max", type=int)
    extend_cmd.add_argument("--r-max", type=int)
    extend_cmd.add_argument("--attempt-max", type=int)

    args = parser.parse_args()
    if not os.path.isdir(args.dir):
        sys.exit(f"Error: 任务目录不存在：{args.dir}")

    if args.cmd == "init":
        caps = dict(CAPS)
        for kind, override in (("d", args.d_max), ("r", args.r_max)):
            if override is not None:
                if not 1 <= override <= MAX_EXTEND_CAP:
                    sys.exit(f"Error: --{kind}-max 须在 1..{MAX_EXTEND_CAP} 之间（收到 {override}）")
                caps[kind] = override
        counters = {"d": args.d, "r": args.r}
        for kind, used in counters.items():
            if not 0 <= used <= caps[kind]:
                sys.exit(f"Error: --{kind} 须在 0..{caps[kind]} 之间（收到 {used}）")
        attempts = {}
        for item in args.attempt:
            if item.count("=") != 1:
                sys.exit(f"Error: --attempt 须为 ISSUE=USED（收到 {item!r}）")
            issue, raw = item.split("=")
            issue = _clean_issue(issue)
            if not issue:
                sys.exit(f"Error: --attempt 问题号不能为空（收到 {item!r}）")
            if not re.fullmatch(r"[0-9]+", raw):
                sys.exit(f"Error: --attempt 次数须为整数（收到 {item!r}）")
            used = int(raw)
            if not 0 <= used <= caps["attempt"]:
                sys.exit(f"Error: --attempt 次数须在 0..{caps['attempt']} 之间（收到 {item!r}）")
            if any(_canon_issue(existing) == _canon_issue(issue) for existing in attempts):
                sys.exit(f"Error: --attempt 问题号重复（忽略大小写与空白）：{issue}")
            attempts[issue] = used
        path = os.path.join(args.dir, LEDGER)
        with _locked(args.dir):
            if os.path.lexists(path):
                sys.exit(f"Error: {path} 已存在，拒绝覆盖")
            ts = now()
            data = {
                "version": 1, "task": args.task, "created_at": ts, "updated_at": ts, "caps": caps,
                "counters": counters, "attempts": attempts, "events": [],
            }
            if any(counters.values()) or attempts:
                inherited = {"d": args.d, "r": args.r, "attempt": attempts}
                data["events"].append(
                    {
                        "at": ts, "kind": "init", "issue": None,
                        "note": json.dumps(inherited, ensure_ascii=False, sort_keys=True),
                    }
                )
            save(args.dir, data)
        emit(data, args.verbose)
        return 0

    if args.cmd == "bump":
        if args.kind == "attempt" and not (args.issue or "").strip():
            sys.exit("Error: bump attempt 需要 --issue <问题号>")
        return bump(args.dir, args.kind, args.issue or "", args.note, args.verbose)

    if args.cmd == "extend":
        updates = {"d": args.d_max, "r": args.r_max, "attempt": args.attempt_max}
        updates = {kind: value for kind, value in updates.items() if value is not None}
        if not updates:
            sys.exit("Error: extend 至少指定 --d-max/--r-max/--attempt-max 之一")
        with _locked(args.dir):
            data = load(args.dir)
            used = {
                "d": data["counters"]["d"], "r": data["counters"]["r"],
                "attempt": max(data["attempts"].values(), default=0),
            }
            for kind, value in updates.items():
                if value < used[kind]:
                    sys.exit(f"Error: {kind} 新上限 {value} 小于已用 {used[kind]}")
                if value <= data["caps"][kind]:
                    sys.exit(f"Error: {kind} 新上限 {value} 未高于当前上限 {data['caps'][kind]}；extend 仅用于严格上调")
                if value > MAX_EXTEND_CAP:
                    sys.exit(f"Error: {kind} 新上限 {value} 超过允许上限 {MAX_EXTEND_CAP}")
                data["caps"][kind] = value
            data["updated_at"] = now()
            data["events"].append(
                {
                    "at": data["updated_at"], "kind": "extend", "issue": None,
                    "note": json.dumps(updates, ensure_ascii=False, sort_keys=True),
                }
            )
            save(args.dir, data)
        emit(data, args.verbose)
        return 0

    data = load(args.dir)
    emit(data, args.verbose)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
