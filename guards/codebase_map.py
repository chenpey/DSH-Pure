#!/usr/bin/env python3
"""代码库地图：列出目录与已有顶层导出，让「复用已有实现」不靠猜命名。

只读、零依赖：优先 `git ls-files`（1 秒超时），否则限深目录遍历；跳过依赖、构建产物、
测试与生成文件，预算内优先共享目录（util / lib / service 等）。正则提取而非语法解析，
漏掉嵌套或动态定义是已知上限：需要精确索引时再升级。

用法：python3 <dsh-pure>/guards/codebase_map.py [根目录] [--budget 2000] </dev/null
"""

from __future__ import annotations

import argparse
import heapq
import io
import os
import re
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path

MAX_FILES = 2000
# shortcut: 候选堆上限 10000（5×MAX_FILES），更大仓库需提高上限或改为流式索引
MAX_CANDIDATES = MAX_FILES * 5
TOTAL_BUDGET = 0.95
GIT_TIMEOUT = 1.0
MAX_DEPTH = 4

SKIP_DIR = re.compile(
    r"(^|/)(node_modules|\.git|dist|build|out|vendor|venv|\.venv|__pycache__|coverage|\.next|target|"
    r"migrations|fixtures|tests?|__tests__|spec)(/|$)"
)
SKIP_FILE = re.compile(r"(^|/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.gen|\.min|\.d)\.[a-z]+)$", re.I)
SHARED = re.compile(r"util|helper|lib|common|shared|service|component|hook|core|model|schema|api", re.I)
SAFE_PATH = re.compile(r"[\x00-\x1f\x7f]")
NAME = re.compile(r"^(?:type\s+)?(?:[\w$]+\s+as\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)$")

PATTERNS = {
    "py": (r"^(?:async\s+)?def\s+([A-Za-z]\w*)", r"^class\s+([A-Za-z]\w*)"),
    "js": (
        r"^export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)",
        r"^export\s*\{([^}]*)\}",
    ),
    "go": (r"^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)", r"^type\s+([A-Z]\w*)"),
    "rs": (r"^pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\s+(\w+)",),
    "rb": (r"^\s*(?:def|class|module)\s+([A-Za-z][\w.]*)",),
    "jvm": (r"^\s*(?:(?:public|protected|private|static|final|abstract|sealed|non-sealed|strictfp)\s+)*(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)",),
    "kt": (
        r"^\s*(?:[a-z]+\s+)*fun\s+(?!interface\b)(?:<[^>]+>\s*)?(?:[A-Za-z_][\w.]*\.)?([A-Za-z_]\w*)",
        r"^\s*(?:[a-z]+\s+)*(?:class|interface|object)\s+([A-Za-z_]\w*)",
        r"^\s*(?:[a-z]+\s+)*typealias\s+([A-Za-z_]\w*)",
    ),
    "swift": (
        r"^\s*(?:[a-z]+\s+)*func\s+([A-Za-z_]\w*)",
        r"^\s*(?:[a-z]+\s+)*(?:class|struct|enum|protocol|actor)\s+(?!func\b)([A-Za-z_]\w*)",
        r"^\s*(?:[a-z]+\s+)*typealias\s+([A-Za-z_]\w*)",
    ),
    "cs": (r"^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|unsafe|new)\s+)*(?:record\s+struct|record\s+class|class|interface|enum|record|struct)\s+([A-Za-z_]\w*)",),
    "php": (r"^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*(?:function|class|interface|trait|enum)\s+&?([A-Za-z_]\w*)",),
}
LANG = {"py": "py", "js": "js", "jsx": "js", "mjs": "js", "cjs": "js", "ts": "js", "tsx": "js",
        "go": "go", "rs": "rs", "rb": "rb", "java": "jvm", "cs": "cs", "kt": "kt",
        "swift": "swift", "php": "php"}


def git(root: str, timeout: float, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-c", "core.quotepath=false", *args], cwd=root, stdin=subprocess.DEVNULL,
        capture_output=True, text=True, timeout=timeout, errors="replace",
    )


def is_candidate(path: str) -> bool:
    return (
        os.path.splitext(path)[1].lstrip(".").lower() in LANG
        and path.count("/") <= MAX_DEPTH
        and not any(part.startswith(".") for part in path.split("/")[:-1])
        and not SAFE_PATH.search(path)
        and not SKIP_DIR.search(path)
        and not SKIP_FILE.search(path)
    )


def priority_key(path: str) -> tuple[bool, str]:
    return (not SHARED.search(path), path)


def walk_files(root: str, deadline: float) -> Iterator[str]:
    for base, dirs, files in os.walk(root):
        rel = os.path.relpath(base, root)
        depth = 0 if rel == "." else rel.count(os.sep) + 1
        # depth == MAX_DEPTH clears dirs[:] below, so os.walk never yields deeper bases.
        if time.monotonic() > deadline:
            break
        dirs[:] = (
            sorted(d for d in dirs if not d.startswith(".") and not SKIP_DIR.search(d + "/"))
            if depth < MAX_DEPTH else []
        )
        for name in sorted(files):
            if time.monotonic() > deadline:
                return
            path = os.path.relpath(os.path.join(base, name), root).replace(os.sep, "/")
            if is_candidate(path):
                yield path


def list_files(root: str, deadline: float) -> list[str]:
    def call(*args: str) -> subprocess.CompletedProcess[str]:
        timeout = max(0.05, min(GIT_TIMEOUT, deadline - time.monotonic()))
        return git(root, timeout, *args)

    def git_paths(stdout: str) -> Iterator[str]:
        for line in io.StringIO(stdout):
            if time.monotonic() > deadline:
                break
            path = line.rstrip("\r\n")
            if path and is_candidate(path):
                yield path

    try:
        # 根在仓库内即可用 git：git ls-files 在子目录里只列当前目录下、路径相对 cwd 的文件。
        top = call("rev-parse", "--show-toplevel")
        if top.returncode == 0 and Path(root).resolve().is_relative_to(Path(top.stdout.strip()).resolve()):
            listed = call("ls-files", "--cached", "--others", "--exclude-standard")
            # 返回 0 但为空说明子树内容全被忽略：仍按 git 结果返回，不能再退到 os.walk。
            if listed.returncode == 0:
                # 先过滤与按优先级选前 MAX_CANDIDATES，避免原始截断漏掉后出现的共享目录。
                return heapq.nsmallest(MAX_CANDIDATES, git_paths(listed.stdout), key=priority_key)
    except (OSError, subprocess.SubprocessError):
        pass
    # 非 git 仓库，或含未跟踪文件的独立目录：限深遍历，到总体时限即收手。
    return heapq.nsmallest(MAX_CANDIDATES, walk_files(root, deadline), key=priority_key)


def names_in(path: str, text: str) -> list[str]:
    patterns = PATTERNS.get(LANG[os.path.splitext(path)[1].lstrip(".").lower()], ())
    names: list[str] = []
    for pattern in patterns:
        for match in re.finditer(pattern, text, re.M):
            for name in match.group(1).split(","):
                parsed = NAME.match(name.strip())
                if parsed and not parsed.group(1).startswith("_") and parsed.group(1) not in names:
                    names.append(parsed.group(1))
    return names


def build_map(root: str, budget: int, deadline: float) -> str:
    files = [
        path for path in list_files(root, deadline)
        if not os.path.islink(os.path.join(root, path))
    ][:MAX_FILES]
    per_dir: dict[str, list[list[str]]] = {}
    for path in files:
        if time.monotonic() > deadline:
            break
        try:
            with open(os.path.join(root, path), encoding="utf-8", errors="replace") as handle:
                names = names_in(path, handle.read(65536))
        except OSError:
            continue
        if names:
            per_dir.setdefault(os.path.dirname(path) or ".", []).append(names)

    lines: list[str] = []
    used = 0
    skipped = 0
    for directory, per_file in per_dir.items():
        # 同一文件的前几个导出最说明它是什么；目录里文件多就每个只取一个名字。
        names = list(dict.fromkeys(
            name for file_names in per_file for name in file_names[: 1 if len(per_file) > 8 else 3]
        ))
        line = f"{directory}/: {', '.join(names[:30])}{', ...' if len(names) > 30 else ''}"
        if used + len(line.encode()) > budget:
            skipped += 1
            continue
        lines.append(line)
        used += len(line.encode()) + 1
    if not lines:
        return ""
    tail = f"\n(另有 {skipped} 个目录未列出)" if skipped else ""
    return "代码库地图（已有实现优先复用，细节再读文件）：\n" + "\n".join(lines) + tail


def main() -> None:
    parser = argparse.ArgumentParser(description="输出精简代码库地图（目录 → 已有顶层导出）。")
    parser.add_argument("root", nargs="?", default=".")
    parser.add_argument("--budget", type=int, default=2000, help="目录行字节预算，默认 2000")
    args = parser.parse_args()
    text = build_map(os.path.abspath(args.root), max(args.budget, 16), time.monotonic() + TOTAL_BUDGET)
    if text:
        print(text)
    else:
        print("代码库地图：未识别到源文件导出（空仓库、语言未覆盖，或 --budget 过小）。", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
