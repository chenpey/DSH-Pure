#!/usr/bin/env python3
"""Standalone pre-execution guardrail for command/write payloads (Python 3.9+ compatible).

Enforces deterministic rules from AGENTS.md:
- Non-interactive stdin closure (`</dev/null`, on the pipeline head only) & blocking interactive
  command denial; commands that provably do not read stdin are exempt (file operands — including
  `~`/`$HOME` prefixes, braces and globs — for `grep`/`rg`/`sed`/`awk`/`jq`/file readers and two-file
  `cmp`, read-only `git` subcommands, `pytest`). A `</dev/null` on a later pipe
  stage that reads stdin severs the pipe there and is denied outright (`stdin.pipe_truncated`) — a
  misplaced redirect has exactly one fix, so it never asks the user. A top-level stdin hit carries
  the full repaired command in `reason` and `fixed_command` (the caller may rewrite the tool input
  and re-check it); recursive fragments never get a top-level rewrite.
- High-impact Git / destructive `rm -rf` confirmation (`force_ask`); recursive deletes are
  auto-allowed only for bounded rebuildable targets (temp dirs, cache/build outputs, empty dirs,
  clean `.gitignore`d trees, clean tracked files). A leading `~` is expanded against HOME before
  classifying unless the command reassigns HOME or runs as another user; extra user-owned delete
  prefixes live in `~/.config/agent-hooks/allow.json` (`rm_allow_prefixes`, see `_rm_allow_prefixes`)
- User-owned `confirm_exempt` list (`allow.json`, rule ids / `category` / `category.*` / `*`) turns
  matching `force_ask` rules into allow + one audit line in `~/.cache/agent-hooks/audit.jsonl`
  (see `_confirm_exempt`); the command is redacted for suspected secrets/high-entropy values and
  truncated to 300 chars. Missing/broken config never relaxes anything, `budget.ledger_extend`,
  `wrapper.env_split_unparsed`, `wrapper.recursion_limit`, `wrapper.dynamic_command` plus all
  `deny` rules are never exempted. Optional top-level stdin `exemptRules` (host static config;
  string array only, invalid types ignored) merges into the same protected-rule + deferred-audit
  pipeline (see `evaluate_payload`). Optional top-level stdin `hostCapabilities` (host static
  config object, invalid types ignored) may set `stdinDevnull: true` to skip only the literal
  `stdin.missing` closure requirement when the host executor already binds stdin to the null
  device; `stdin.pipe_truncated`, interactive, network and every other rule still apply.
- Secret / credential scanning on writes, commands, `.env` reads and `git commit` staged diffs (`deny` / `force_ask`)
- Publish / cloud destroy confirmation (`force_ask`)
- Hard timeout enforcement on network / probe commands (`deny`)
- Unwaivable destructive denials (D0, checked before stdin and never confirm-exempt): `dd`/`mkfs*`/`newfs_*`/`wipefs`/`blkdiscard`/`diskutil` disk or device writes (`destructive.disk_write`), recursive `rm` of root/`$HOME`/cwd or their ancestors (`destructive.rm_root`), and recursive `chmod`/`chown`/`chgrp` of root/`$HOME` or ancestors (`destructive.root_permissions`; statically uncertain `~`/`$HOME` targets fall back to `destructive.root_permissions_uncertain` confirmation)
- Download-to-shell pipelines (`curl`/`wget` piped/downloaded into `sh`/`bash`/`eval`/`su`/etc., including group/multi-statement stages) ask `network.pipe_to_shell`; `git push --force`/`-f`/`--force-with-lease`/`+refspec` asks `git.push_force` while plain push stays `git.push`
- Sensitive credential directory access confirmation (`credential.dir`): explicit read-only allowlist (`cat`/`head`/`tail`/`wc`/`grep`/`egrep`/`fgrep`/`cmp`/`stat`/`nl`/`cut`/`diff`, or single-statement `ls` without substitutions) only relaxes for harmless `.ssh` config/known_hosts/known_hosts.old/`*.pub`, `.aws/config` and plain `ls` directories, requires no unapproved write redirect, and rechecks realpath for symlink aliases; writes, `rm`, other commands and wrappers stay conservative
- `env`/`printenv` full environment dump asks `credential.env_dump` unless piped only into `grep`/`egrep` with strict single-variable anchored `^NAME=` filtering (safe flags only, no `-F`/`-z`/`-0`/`--null`, no wrappers/extra operands/unknown tails, no stdout redirect on any stage, no sensitive variable names)
- Inline `python -c` / `node -e` literal pre-filter for `.env` and credential paths (`force_ask`)
- `ledger.py extend` (budget cap raise) confirmation (`force_ask`)

Boundary: this is a static command guard, not a bash interpreter. Interpreter-mediated
effects (`python3 -c "import shutil; ..."`, a freshly written script) cannot be
enumerated by regex; OS-level sandboxing is the backstop for those (see README).
The inline-script rule only matches literal `.env` / credential paths in the command's
arguments — string concatenation, base64, indirect imports and `-`/heredoc-fed scripts
stay outside the guard.
Known boundary: nested escaped backticks are not unescaped one level the way bash does
when the inner script is recursively evaluated; such commands stay outside this static guard.
The git-commit staged-diff secret scan runs before execution; a concurrent index/worktree change
between the hook and the commit is outside this pre-execution guard's guarantee.
Each decision carries a machine-readable `rule_id` and `category` for routing and
false-positive statistics.
"""

from __future__ import annotations

import argparse
from bisect import bisect_right
import glob
import json
import math
import os
import posixpath
import re
import shlex
import stat
import subprocess
import sys
import time
from typing import Dict, Iterable, List, NamedTuple, Optional, Tuple


class Decision(NamedTuple):
    decision: str
    reason: str
    rule_id: str
    category: str
    # 可直接执行的修复版命令；调用方可用它改写命令并复检，否则只写进 reason 供模型照抄。
    fixed_command: str = ""
    # 本次评估中所有未被确认豁免的 force_ask 规则（去重、保持遇到顺序）；供桥接层判断整条命令是否可豁免。
    force_ask_rules: Tuple[str, ...] = ()


def _deny(reason: str, rule_id: str, category: str) -> Decision:
    return Decision("deny", reason, rule_id, category)


def _ask(reason: str, rule_id: str, category: str) -> Decision:
    return Decision("force_ask", reason, rule_id, category)


def _budget_exceeded() -> Decision:
    return _deny("命令静态检查超出时间预算（6s），已阻断（fail-closed）。", "hook.budget_exceeded", "hook",)


class _EvalContext:
    """单次请求的评估预算与只读缓存（禁止跨请求的模块级缓存）。

    预算兜底把一次 hook 内的 git 子进程与纯扫描限制在 6s；allow.json 与
    rm_allow_prefixes 在该次请求内只读取/解析一次，每次评估新建实例。
    """

    def __init__(self, budget_seconds: float = 6.0):
        self.deadline = time.monotonic() + budget_seconds
        self.git_cache: dict = {}
        self.allow_config: Optional[dict] = None
        self.rm_allow_prefixes: Optional[Tuple[str, ...]] = None
        self.extra_exempt_rules: Tuple[str, ...] = ()
        self.host_stdin_devnull: bool = False
        self.auto_profile: bool = False

    def remaining(self) -> float:
        return self.deadline - time.monotonic()

    def get_allow_config(self) -> dict:
        if self.allow_config is None:
            self.allow_config = _allow_config()
        return self.allow_config


SECRET_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    ("Private Key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY-----")),
    ("AWS Access Key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("GitHub Token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b")),
    ("GitHub Fine-grained PAT", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("Stripe Key", re.compile(r"\bsk_(?:live|test)_[A-Za-z0-9]{20,}\b")),
    ("API Secret Key", re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b")),
    ("Slack Token", re.compile(r"\bxox[bp]-[A-Za-z0-9-]{10,}\b")),
    ("Google API Key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    (
        "数据库连接串",
        re.compile(
            r"\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|amqp|mssql)"
            r"://[^\s:/@\"']+:[^\s@/\"']+@[^\s\"']+"
        ),
    ),
    ("JWT", re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")),
    ("Bearer Token", re.compile(r"\bBearer\s+[A-Za-z0-9._~+/=-]{20,}", re.IGNORECASE)),
    (
        "高熵令牌",
        re.compile(
            r"(?i)\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)"
            r"\b\s*[:=]\s*(?:[\"']([A-Za-z0-9+/=_-]{24,})[\"']|([A-Za-z0-9+/=_-]{24,}))"
        ),
    ),
)

# 高熵模式先按占位词与香农熵过滤，避免把示例值当凭据。
ENTROPY_LABELS = {"高熵令牌"}
PLACEHOLDER_VALUE_RE = re.compile(r"(?i)^(?:your[-_]?|example|changeme|placeholder|dummy|sample|xxx|\*+)")
ENV_FILE_RE = re.compile(r"(?:^|/)\.env(?:\.(?!example$|sample$|template$|dist$)[A-Za-z0-9_.-]+)?$", re.IGNORECASE)

SECRET_PLACEHOLDERS = {"AKIAIOSFODNN7EXAMPLE",}

INTERACTIVE_CMDS = {"less", "more", "vim", "vi", "nano", "emacs", "htop", "script", "telnet", "ftp"}

# 只读查询类子命令：不接受 stdin 输入（`--stdin`、裸 `-` 与 `cat-file` 批处理另按非豁免处理）。
# 它们被豁免 `stdin.missing`，否则 `git status` 这类高频只读命令会被逼着结尾贴 `</dev/null`。
# `shortlog` 不在豁免里：非 TTY 且不带修订参数时它从 stdin 读 `git log` 输出，会挂到超时。
GIT_READ_SUBCMDS = {
    "status", "diff", "log", "show", "branch", "rev-parse", "rev-list", "grep",
    "ls-files", "blame", "config", "remote", "tag", "describe", "reflog",
    "ls-tree", "cat-file", "merge-base", "for-each-ref",
}

# grep/rg/sed/awk/jq 中带值的选项：其后的 token 是值，不能当作模式或路径。
# 刻意只收无歧义的：`-E`/`-v`/`-i` 这类在 sed 与 grep 里含义不同（布尔 vs 取值），进来会把
# 模式当成选项值而漏掉真实路径，宁可少跳一步。
SEARCH_VALUE_FLAGS = (
    "-e", "-f", "-g", "-m", "-A", "-B", "-C", "-d", "-t", "-T",
    "--regexp", "--file", "--glob", "--iglob", "--type", "--type-not",
    "--encoding", "--max-depth", "--max-count", "--include", "--exclude",
    "--exclude-dir", "--context", "--after-context", "--before-context", "--delimiter",
)


# 含声明类内建（数组赋值内容由 `_array_assignment_remainder` 当数据去掉，不当命令）。
NO_STDIN_CMDS = {
    "cd", "pushd", "popd", "export", "unset", "declare", "local", "readonly", "typeset", "alias",
    "mkdir", "rmdir", "rm", "unlink", "pkill", "pgrep", "touch", "cp", "mv", "ln", "chmod", "chown",
    "ls", "pwd", "echo", "printf", ":", "true", "false", "test", "[", "[[",
    "which", "basename", "dirname", "realpath", "date", "uname", "whoami", "id", "printenv",
    "sleep", "kill", "find", "stat", "du", "df", "ps", "lsof", "tree",
    "for", "while", "until", "if", "case", "do", "then", "else", "elif", "fi", "done", "esac",
}

# 这些命令的每个位置参数都是输入文件；带模式/表达式的 grep/sed/awk/jq/rg 不在此列。
FILE_OPERAND_CMDS = {
    "cat", "head", "tail", "wc", "sort", "uniq", "cut", "diff", "comm", "paste", "nl",
    "od", "xxd", "base64", "shasum", "sha256sum", "md5sum", "iconv", "strings", "column", "fold", "file",
}

# 读取这些命令的文件参数等同于读取文件内容，`.env` 因此需要确认。
ENV_READ_CMDS = FILE_OPERAND_CMDS | {"source", "."}
# 带模式/脚本参数的工具：跳过首个位置参数后，其余路径参数同样按文件读取对待。
ENV_SEARCH_CMDS = {"grep", "egrep", "fgrep", "rg", "sed", "awk", "jq"}
# 以 stdin 为输入的命令：`cmd | grep x </dev/null` 会用 /dev/null 覆盖管道连接、读到 EOF，
# 静默产出空结果（`env | grep -i '^PI_' </dev/null` 恒为空）。
STDIN_FILTER_CMDS = FILE_OPERAND_CMDS | ENV_SEARCH_CMDS | {"tr", "tee", "xargs"}

# 只看 `</dev/null`：`< file`/`<<<`/`<<EOF`/`<&-` 是有意换输入；`N</dev/null` 是别的 FD。
STDIN_DEVNULL_RE = re.compile(r"(?<![<>&0-9])0?<\s*/dev/null(?=$|[\s;|&)<>])")

# `rtk` 是原生命令的代理：`rtk git commit` 实际执行 `git commit`，必须解包后按真实命令判定。
PREFIX_WRAPPERS = {
    "sudo", "doas", "env", "command", "exec", "nohup", "nice", "time", "xargs", "rtk", "stdbuf", "setsid",
}
XARGS_VALUE_FLAGS = ("-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a")
# `-n` 是 sudo 的布尔开关（非交互），不在带值集合里；`nice -n` 才带值。
SUDO_VALUE_FLAGS = ("-u", "-g", "-h", "-p", "-r", "-t", "-C", "-D", "-R", "-T", "-U")
DOAS_VALUE_FLAGS = ("-u", "-C", "-a")
STDBUF_VALUE_FLAGS = ("-i", "-o", "-e", "--input", "--output", "--error")
ENV_VALUE_FLAGS = ("-u", "-C", "-S", "--unset", "--chdir")
_WRAPPER_SHORT_VALUE_FLAGS = {"sudo": SUDO_VALUE_FLAGS, "doas": DOAS_VALUE_FLAGS, "xargs": XARGS_VALUE_FLAGS}
_WRAPPER_EXACT_VALUE_FLAGS = {"stdbuf": STDBUF_VALUE_FLAGS, "nice": ("-n",)}


def _short_option_consumes_next(token: str, value_flags: Tuple[str, ...]) -> bool:
    """Whether a short option token (including clusters like `-nu`) takes the next argv item."""
    if not token.startswith("-") or token.startswith("--"):
        return False
    flags = token[1:]
    for pos, ch in enumerate(flags):
        if ("-" + ch) in value_flags:
            return pos == len(flags) - 1
    return False


def _env_split_string_value(tokens: List[str], index: int) -> Optional[Tuple[str, int]]:
    """Return `(value, next_index)` when tokens[index] is env's `-S`/`--split-string`."""
    token = tokens[index]
    if token == "--split-string":
        if index + 1 < len(tokens):
            return tokens[index + 1], index + 2
        return "", index + 1
    if token.startswith("--split-string="):
        return token.split("=", 1)[1], index + 1
    if not token.startswith("-") or token.startswith("--"):
        return None
    flags = token[1:]
    for pos, ch in enumerate(flags):
        if ch == "S":
            attached = flags[pos + 1 :]
            if attached:
                return attached, index + 1
            if index + 1 < len(tokens):
                return tokens[index + 1], index + 2
            return "", index + 1
        if ("-" + ch) in ENV_VALUE_FLAGS:
            return None
    return None


_BASE_ESCAPES = {"a": "\a", "b": "\b", "e": "\x1b", "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v", "\\": "\\"}
_ENV_S_ESCAPES = {**_BASE_ESCAPES, "_": " "}
_ANSI_C_ESCAPES = {**_BASE_ESCAPES, "'": "'", '"': '"', "?": "?"}


def _decode_escape(text: str, i: int, simple: dict, *, unicode_mode: str) -> Optional[Tuple[str, int]]:
    r"""Decode `\...` escape starting at `text[i] == "\\"`. Returns `(decoded, next_i)` or None."""
    n, nxt = len(text), text[i + 1]
    if nxt == "x" and i + 3 < n and re.fullmatch(r"[0-9A-Fa-f]{2}", text[i + 2 : i + 4]):
        return chr(int(text[i + 2 : i + 4], 16)), i + 4
    if nxt in "01234567":
        end = i + 1
        while end < n and end < i + 4 and text[end] in "01234567":
            end += 1
        return chr(int(text[i + 1 : end], 8)), end
    if nxt in "uU":
        width = 4 if nxt == "u" else 8
        digits = text[i + 2 : i + 2 + width]
        if len(digits) == width and re.fullmatch(r"[0-9A-Fa-f]+", digits):
            if unicode_mode == "strict":
                return chr(int(digits, 16)), i + 2 + width
            try:
                return chr(int(digits, 16)), i + 2 + width
            except ValueError:
                return None if unicode_mode == "none" else ("\\" + nxt + digits, i + 2 + width)
    return simple.get(nxt, nxt), i + 2


def _split_env_string(value: str, env_values: dict) -> Optional[List[str]]:
    """Static GNU env `-S` tokenization; return None when expansion/quoting is uncertain."""
    out: List[str] = []
    current: List[str] = []
    in_token = False
    quote: Optional[str] = None
    i, n = 0, len(value)
    while i < n:
        ch = value[i]
        if quote is None and ch.isspace():
            if in_token:
                out.append("".join(current))
                current, in_token = [], False
            i += 1
            continue
        if quote is None and not in_token and ch == "#":
            break
        in_token = True
        if ch == "\\":
            if i + 1 >= n:
                return None
            if value[i + 1] == "c":
                if current:
                    out.append("".join(current))
                in_token, current = False, []
                break
            decoded = _decode_escape(value, i, _ENV_S_ESCAPES, unicode_mode="none")
            if decoded is None:
                return None
            current.append(decoded[0])
            i = decoded[1]
            continue
        if ch in "'\"":
            if quote == ch:
                quote = None
            elif quote is None:
                quote = ch
            else:
                current.append(ch)
            i += 1
            continue
        if value.startswith("${", i):
            close = value.find("}", i + 2)
            name = value[i + 2 : close] if close >= 0 else ""
            if close < 0 or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name) or name not in env_values:
                return None
            current.append(env_values[name])
            i = close + 1
            continue
        if ch == "$":
            return None
        current.append(ch)
        i += 1
    if quote is not None:
        return None
    if in_token:
        out.append("".join(current))
    return out
GIT_VALUE_OPTS = ("--git-dir", "--work-tree", "--namespace", "--super-prefix")
# `git commit` options whose value is not a pathspec; the value must not trigger the worktree scan.
GIT_COMMIT_LONG_OPTIONS = (
    "all", "amend", "allow-empty", "allow-empty-message", "author", "branch", "cleanup", "date", "dry-run", "edit",
    "file", "fixup", "gpg-sign", "include", "interactive", "long", "message", "no-edit", "no-gpg-sign",
    "no-post-rewrite", "no-status", "no-verify", "null", "only", "patch", "pathspec-file-nul", "pathspec-from-file",
    "porcelain", "quiet", "reedit-message", "reset-author", "reuse-message", "short", "signoff", "squash", "status",
    "template", "trailer", "untracked-files", "verbose", "verify",
)
GIT_COMMIT_VALUE_LONG_OPTIONS = (
    "author", "cleanup", "date", "file", "fixup", "message", "pathspec-from-file", "reedit-message",
    "reuse-message", "squash", "template", "trailer", "untracked-files",
)

SENSITIVE_DIR_RE = re.compile(
    r"(?<![\w.-])(?:"
    r"(?:~[^/\s\"']*|\$\{?HOME\}?|/Users/[^/\s\"']+|/home/[^/\s\"']+)/"
    r"\."
    r"(?:ssh|aws|gnupg|netrc|docker|kube|git-credentials|npmrc|pypirc|config/(?:gh|gcloud))"
    r"(?:/|\b|\s|$)"
    r"|(?:\.{1,2}/)*\."
    r"(?:ssh|aws|gnupg|netrc|docker|kube|git-credentials|npmrc|pypirc|config/(?:gh|gcloud))"
    r"/)",
    re.IGNORECASE,
)
CREDENTIAL_DIR_NAMES = {".ssh", ".aws", ".gnupg", ".netrc", ".docker", ".kube", ".git-credentials", ".npmrc", ".pypirc"}
# P3：凭据目录读取只对显式只读白名单命令 + 无害文件名 + 无写重定向放行。
CREDENTIAL_SAFE_READERS = {"cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "cmp", "stat", "nl", "cut", "diff"}
_SSH_HARMLESS_FILES = {"config", "known_hosts", "known_hosts.old"}
# env 全量转储只允许严格单变量锚定的 grep/egrep 过滤；F/z/0/null 与任意额外操作数均拒绝。
_GREP_ALLOWED_SHORT = set("iEqcnHhso")
_GREP_ALLOWED_LONG = {
    "ignore-case", "extended-regexp", "quiet", "silent", "count", "line-number",
    "with-filename", "no-filename", "no-messages", "only-matching",
}
_ENV_SAFE_TAILS = {"head", "tail", "wc", "cut", "tr", "uniq"}
_ENV_CLEAN_ENV_ASSIGN_RE = re.compile(r"^(?:LC_ALL|LANG)=")
_ENV_FILTER_NAME_RE = re.compile(r"\^([A-Za-z_][A-Za-z0-9_]*)=")
_ENV_SENSITIVE_NAME_RE = re.compile(
    r"(?i)(?:SECRET|TOKEN|PASS(?:WD|WORD)?|KEY|AUTH|CRED(?:ENTIAL)?|COOKIE|SESSION|PRIVATE|CERT"
    r"|SIG(?:NATURE|NING)?|WEBHOOK|DSN|JWT|BEARER|OAUTH|PEM|PROXY"
    r"|(?:DATABASE|DB|POSTGRES|MYSQL|REDIS|MONGO|AMQP)_?UR[IL]|(?:^|_)PAT(?:$|_))"
)
# D0：磁盘/设备节点写入与权限破坏（不可豁免 deny）。
_SAFE_DEV_SINKS = ("/dev/null", "/dev/zero", "/dev/stdout", "/dev/stderr", "/dev/tty")
_DISKUTIL_DESTRUCTIVE = {
    "erasedisk", "erasevolume", "eraseoptical", "partitiondisk", "reformat", "zerodisk",
    "randomdisk", "secureerase", "mergepartitions", "splitpartition",
}
# D2：管道把下载内容交给 shell；git push 强制覆盖远端历史。
_GIT_PUSH_VALUE_LONGS = ("repo", "receive-pack", "exec", "push-option")
CREDENTIAL_DIR_LITERAL_RE = re.compile(
    r"""(['"])(?:[^'"\n]*/)?\.(?:ssh|aws|gnupg|netrc|docker|kube|git-credentials|npmrc|pypirc|config/(?:gh|gcloud))\1""",
    re.IGNORECASE,
)
# 凭据路径复查的系统调用上界：超限即 fail-closed（返回 True，触发 credential.dir 确认）。
MAX_CRED_REALPATH_PROBES = 64
MAX_CRED_LSTAT_PROBES = 256
# 能内嵌脚本的 shell：`-c` 串、`--command`（fish/su）里的命令递归评估。
SHELL_C_CMDS = ("sh", "bash", "zsh", "dash", "ash", "ksh", "fish")
_PIPE_SHELL_TARGETS = set(SHELL_C_CMDS) | {"eval", "su", "source", "."}
MAX_EVAL_DEPTH = 12
MAX_STDIN_BYTES = 10 * 1024 * 1024
# timeout/gtimeout 的时长 token：有限数值（可带单位）与非有限值分开解析。
_TIMEOUT_DURATION_RE = re.compile(r"^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[smhdSMHD]?$")
_NONFINITE_TIMEOUT_RE = re.compile(r"^[+-]?(?:inf(?:inity)?|nan)[smhd]?$", re.IGNORECASE)

# 内联脚本（`python -c` / `node -e`）只做字面量预筛：参数里直接出现 `.env` 文件或敏感
# 凭据路径才提示确认，不做 AST 分析；不解析开关簇与紧贴写法（`-c<code>`/`-pe`/`--print=`
# 等都按普通参数扫），少一层解析就少一类绕过面。字符串拼接、base64、间接 import、
# `-`/heredoc 送进来的脚本都在静态守卫边界之外。
# python 解释器里“取值型”选项：跳过其值，否则 `-X dev ledger.py` 会认错脚本位置。
# `(?<![\w.])` 排除 `process.env` / `os.environ`；`(?![A-Za-z0-9_])` 排除 `.envrc` 这类同前缀文件；
# 模板后缀与 ENV_FILE_RE 同样豁免，避免把示例文件当凭据。
INLINE_ENV_LITERAL_RE = re.compile(r"(?<![\w.])\.env(?!\.(?:example|sample|template|dist)\b)(?![A-Za-z0-9_])", re.IGNORECASE)
# `ledger.py extend` 是预算上限的唯一扩口，须由用户授权。
LEDGER_SCRIPT_NAME = "ledger.py"

# `rm -rf` 的可重建目标：临时目录与缓存/构建产物，删掉后可由脚本或包管理器重建。
RM_DISPOSABLE_DIRS = {
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".cache",
    ".next", ".nuxt", ".svelte-kit", ".turbo", ".vite", ".parcel-cache", ".output", ".eggs",
    ".venv", "venv", "node_modules", "dist", "build", "target", "out", "htmlcov", "coverage", "scratch",
}
RM_TEMP_ROOTS = ("/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp")
RM_MACOS_TMP_RE = re.compile(r"^/(?:private/)?var/folders/[^/]+/[^/]+/T/.+")
RM_TEMP_NAME_RE = re.compile(r"^(?:\.?(?:tmp|temp))(?:[-_.].*)?$")
# `$VAR`、通配符与花括号展开的实际目标无法在 hook 侧静态确定，一律按高危处理。
# 前导 `~` 不在此列：它在 HOME 未被命令改写时是确定值，由 `_expand_rm_target` 展开后再分类。
RM_EXPANSION_RE = re.compile(r"[$`*?\[\]{}]")
# 用户声明的递归删除白名单（绝对目录前缀）；文件缺失、损坏或条目越界一律视为空，只收紧不放宽。
RM_ALLOW_CONFIG = "~/.config/agent-hooks/allow.json"
# `confirm_exempt` 放行的 force_ask 不再弹窗，改写到这里留痕（一行一条 JSONL）。
AUDIT_LOG = "~/.cache/agent-hooks/audit.jsonl"
AUDIT_COMMAND_LIMIT = 300
# 预算扩口/无法静态确认的包装器：设计上的“必须用户确认”，任何豁免写法（包括 `*`）都不能绕过。
EXEMPT_PROTECTED_RULES = (
    "budget.ledger_extend", "wrapper.env_split_unparsed", "wrapper.recursion_limit", "wrapper.dynamic_command",
)
# 自动规则档（payload `policyProfile: "auto"`）只允许自动放行/拒绝；绝不产生人工确认。
# 这些项是设计冻结后的显式分流，新增 force_ask 规则必须显式归类，否则自动档 fail-closed。
AUTO_ALLOW_RULES = frozenset({
    "git.push", "git.commit", "budget.ledger_extend",
    "wrapper.dynamic_command", "wrapper.recursion_limit", "wrapper.env_split_unparsed",
})
AUTO_DENY_RULES = frozenset({
    "credential.dir", "credential.env_dump", "credential.env_file", "credential.env_write", "credential.inline_code",
    "network.pipe_to_shell",
    "git.push_force", "git.reset_hard", "git.clean_force", "git.branch_delete", "git.update_ref_delete",
    "git.discard_worktree", "git.stash_drop", "git.rebase", "git.filter_branch", "git.worktree_remove_force",
    "destructive.rm_rf", "destructive.find_delete", "destructive.root_permissions_uncertain",
    "publish.registry", "infra.destroy", "infra.prune",
})
REDACTION_PACK_VERSION = "1"
# 命令自己能改写 HOME / 换用户执行时，`~` 展开成什么不可静态确定（如 `HOME=/x rm -rf ~/y`）。
HOME_SHADOW_RES = (
    re.compile(r"(?:^|[\s;&|(])HOME="),
    re.compile(r"\bunset\b[^;&|\n]*\bHOME\b"),
    re.compile(
        r"\benv\s+(?:-(?=\s|$)|-[A-Za-z]*i[A-Za-z]*(?=\s|$)|-S(?=\s|$)|-u(?=\s|$)"
        r"|--ignore-environment\b|--unset\b)"
    ),
    re.compile(r"\b(?:sudo|doas|su|login|newgrp)\b"), re.compile(r"\b(?:ba|z|k|da)?sh\s+-[A-Za-z]*l[A-Za-z]*\b"),
)
# 引号/转义里的 `~` 不会被 shell 展开：整段按未知处理，避免 hook 与 shell 对同一 token 理解不一致。
QUOTED_TILDE_RE = re.compile(r"""['"\\]~(?=/|[\s;|&'"]|$)""")
# 各 git 子命令的长选项全集：用于判定“合法长选项缩写”（唯一前缀），避免把歧义前缀当命中。
# 六段互不相交基表/余项拼接构造，杜绝 `_git_long_option` 因重复项把合法缩写判成歧义。
_GIT_WORKTREE_COMMON_LONG_OPTIONS = ("quiet", "recurse-submodules", "progress", "merge", "conflict",)
_GIT_BRANCH_SWITCH_LONG_OPTIONS = (
    "guess", "detach", "track", "force", "orphan", "overwrite-ignore", "ignore-other-worktrees",
)
GIT_CHECKOUT_PATH_OPTIONS = (
    "ours", "theirs", "patch", "ignore-skip-worktree-bits", "pathspec-from-file", "pathspec-file-nul",
)
_GIT_PATHSPEC_RESTORE_LONG_OPTIONS = ("overlay", "unified", "inter-hunk-context",) + GIT_CHECKOUT_PATH_OPTIONS
GIT_SWITCH_LONG_OPTIONS = (
    "create", "force-create", "discard-changes",
) + _GIT_WORKTREE_COMMON_LONG_OPTIONS + _GIT_BRANCH_SWITCH_LONG_OPTIONS
GIT_SWITCH_VALUE_LONG_OPTIONS = ("create", "force-create", "conflict", "orphan")
GIT_CHECKOUT_LONG_OPTIONS = (
    "auto-advance",
) + _GIT_WORKTREE_COMMON_LONG_OPTIONS + _GIT_BRANCH_SWITCH_LONG_OPTIONS + _GIT_PATHSPEC_RESTORE_LONG_OPTIONS
GIT_CHECKOUT_VALUE_LONG_OPTIONS = ("conflict", "orphan", "unified", "inter-hunk-context", "pathspec-from-file",)
GIT_RESTORE_LONG_OPTIONS = (
    "source", "staged", "worktree", "ignore-unmerged",
) + _GIT_WORKTREE_COMMON_LONG_OPTIONS + _GIT_PATHSPEC_RESTORE_LONG_OPTIONS
GIT_RESTORE_VALUE_LONG_OPTIONS = ("source", "conflict", "unified", "inter-hunk-context", "pathspec-from-file",)
GIT_CLEAN_LONG_OPTIONS = ("quiet", "dry-run", "force", "interactive", "exclude")
GIT_CLEAN_VALUE_LONG_OPTIONS = ("exclude",)
GIT_RESET_LONG_OPTIONS = (
    "quiet", "no-refresh", "refresh", "mixed", "soft", "hard", "merge", "keep",
    "recurse-submodules", "patch", "auto-advance", "unified", "inter-hunk-context",
    "intent-to-add", "pathspec-from-file", "pathspec-file-nul",
)
GIT_RESET_VALUE_LONG_OPTIONS = ("unified", "inter-hunk-context", "pathspec-from-file")
GIT_UPDATE_REF_LONG_OPTIONS = ("delete", "no-deref", "deref", "stdin", "create-reflog", "batch-updates")
GIT_WORKTREE_REMOVE_LONG_OPTIONS = ("force", "no-force")
GIT_BRANCH_LONG_OPTIONS = (
    "all", "remotes", "delete", "list", "move", "copy", "force", "set-upstream-to", "unset-upstream",
    "show-current", "verbose", "quiet", "track", "no-track", "create-reflog", "edit-description",
    "contains", "no-contains", "merged", "no-merged", "points-at", "format", "sort", "column",
    "color", "abbrev", "recurse-submodules", "ignore-case",
)
GIT_BRANCH_VALUE_LONG_OPTIONS = (
    "set-upstream-to", "contains", "no-contains", "merged", "no-merged", "points-at", "format", "sort",
)

# 允许紧贴命令词的无空格写法（`ls</dev/null`），但仍排除 `>&` / `&>` 这类输出重定向。
STDIN_REDIRECTION_RE = re.compile(r"0?<(?:&-|\s*[^\s<(&>])|0?<>|<<<?")


def _scan_escaped_delim(text: str, start: int, delim: str) -> Tuple[int, bool]:
    """从 `start` 扫描到未转义 `delim` 之后，返回 `(end, closed)`。"""
    n, j = len(text), start
    while j < n:
        if text[j] == "\\":
            j = min(j + 2, n)
            continue
        if text[j] == delim:
            return j + 1, True
        j += 1
    return n, False


def _scan_ansi_c_quote(text: str, start: int) -> Tuple[int, bool]:
    return _scan_escaped_delim(text, start, "'")


def _scan_ansi_c_quote_end(text: str, start: int) -> int:
    return _scan_escaped_delim(text, start, "'")[0]


def _scan_backtick_end(text: str, start: int) -> Tuple[int, bool]:
    return _scan_escaped_delim(text, start, "`")


def _backslash_newline_len(text: str, index: int) -> int:
    """反斜杠续行的字符数（2 或 3）；不是续行返回 0。"""
    if text.startswith("\\\n", index):
        return 2
    if text.startswith("\\\r\n", index):
        return 3
    return 0


def _scan_balanced(text: str, start: int, opener: str = "(", closer: str = ")") -> Tuple[int, bool]:
    """从 `opener` 之后位置 `start` 扫描到配对 `closer` 之后，返回 `(end, closed)`。"""
    n, j, depth, at_word_start = len(text), start, 1, True
    while j < n and depth > 0:
        ch = text[j]
        if ch == "\\":
            cont = _backslash_newline_len(text, j)
            j = j + cont if cont else min(j + 2, n)
            if not cont:
                at_word_start = False
            continue
        atom = _scan_quoted_atom(text, j)
        if atom is not None:
            j, at_word_start = atom[1], False
            continue
        if ch == "`":
            j, _ = _scan_backtick_end(text, j + 1)
            at_word_start = False
            continue
        if text.startswith("${", j):
            j, _ = _scan_balanced(text, j + 2, "{", "}")
            at_word_start = False
            continue
        if text.startswith("$(", j) or (ch in "<>" and text.startswith("(", j + 1)):
            j, _ = _scan_balanced(text, j + 2, "(", ")")
            at_word_start = False
            continue
        if opener == "(" and at_word_start and ch == "#":
            nl = text.find("\n", j)
            j, at_word_start = (n if nl == -1 else nl + 1), True
            continue
        if opener != "(" and ch == "(":
            j, _ = _scan_balanced(text, j + 1, "(", ")")
            at_word_start = False
            continue
        if ch == opener:
            depth += 1
        elif ch == closer:
            depth -= 1
        at_word_start = ch.isspace() or ch in ";|&()<>"
        j += 1
    return j, depth == 0


def _heredoc_starts(line: str) -> List[Tuple[str, bool]]:
    """引号感知扫描一行的 heredoc 起点，返回 [(定界符, 定界符是否带引号)]。"""
    found: List[Tuple[str, bool]] = []
    i, n, at_word_start = 0, len(line), True
    while i < n:
        ch = line[i]
        if ch == "\\":
            cont = _backslash_newline_len(line, i)
            i = i + cont if cont else i + 2
            if not cont:
                at_word_start = False
            continue
        if ch == '"':
            i, _ = _scan_escaped_delim(line, i + 1, '"')
            at_word_start = False
            continue
        atom = _scan_quoted_atom(line, i)
        if atom is not None:
            i, at_word_start = atom[1], False
            continue
        if line.startswith("${", i):
            i, _ = _scan_balanced(line, i + 2, "{", "}")
            at_word_start = False
            continue
        if line.startswith("$(", i) or (ch in "<>" and line.startswith("(", i + 1)):
            i, _ = _scan_balanced(line, i + 2, "(", ")")
            at_word_start = False
            continue
        if ch == "`":
            end_bt, closed = _scan_backtick_end(line, i + 1)
            i, at_word_start = (end_bt if closed else i + 1), False
            continue
        if at_word_start and ch == "#":
            break
        if line.startswith("<<", i) and not line.startswith("<<<", i):
            j = i + 2 + (1 if i + 2 < n and line[i + 2] == "-" else 0)
            while j < n and line[j] in " \t":
                j += 1
            if j < n and line[j] in "'\"":
                k = line.find(line[j], j + 1)
                if k == -1:
                    i = j
                    continue
                found.append((line[j + 1 : k], True))
                i, at_word_start = k + 1, False
                continue
            m = re.match(r"[A-Za-z_][A-Za-z0-9_]*", line[j:])
            if m:
                found.append((m.group(0), False))
                i, at_word_start = j + len(m.group(0)), False
                continue
        at_word_start = ch.isspace() or ch in ";|&()<>"
        i += 1
    return found


def _strip_heredoc_bodies(cmd: str) -> Tuple[str, List[str], List[int]]:
    """移除 heredoc 正文，返回 (清理后的命令, 未加引号 heredoc 的正文, 保留行在原文的起点)。

    正文本身不是命令，全部不留在返回的命令里；未加引号定界符的正文仍会做
    `$(...)` / 反引号替换，由调用方按隐藏命令评估，带引号定界符的正文直接丢弃。
    """
    lines = cmd.splitlines()
    if len(lines) <= 1:
        return cmd, [], [0] if cmd else []
    out: List[str] = []
    line_starts: List[int] = []
    pending: List[Tuple[str, bool]] = []
    bodies: List[str] = []
    body: List[str] = []
    offset = 0
    for raw in cmd.splitlines(keepends=True):
        line = raw.splitlines()[0] if raw.splitlines() else ""
        line_start = offset
        offset += len(raw)
        if pending:
            delimiter, quoted = pending[0]
            if line.strip() == delimiter:
                if not quoted:
                    bodies.append("\n".join(body))
                body = []
                pending.pop(0)
                continue
            body.append(line)
            continue
        out.append(line)
        line_starts.append(line_start)
        pending.extend(_heredoc_starts(line))
    # 未写结束定界符时 bash 仍把余下各行当正文执行其中的替换，不能整段丢弃。
    if pending and not pending[0][1] and body:
        bodies.append("\n".join(body))
    return "\n".join(out), bodies, line_starts


def _strip_comments(text: str) -> str:
    """只剔除引号外的 `#` 注释；引号内容原样保留（替换仍在其中）。"""
    result: List[str] = []
    i, n, at_word_start = 0, len(text), True
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            cont = _backslash_newline_len(text, i)
            end = i + (cont or 2)
            result.append(text[i:end])
            if not cont:
                at_word_start = False
            i = end
            continue
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            _, end = atom
            result.append(text[i:end])
            at_word_start = False
            i = end
            continue
        if text.startswith("$(", i) or (ch in "<>" and text.startswith("(", i + 1)):
            end, closed = _scan_balanced(text, i + 2, "(", ")")
            if closed:
                result.append(text[i:end])
                at_word_start = False
                i = end
                continue
        elif text.startswith("${", i):
            end, closed = _scan_balanced(text, i + 2, "{", "}")
            if closed:
                result.append(text[i:end])
                at_word_start = False
                i = end
                continue
        elif ch == "`":
            end, closed = _scan_backtick_end(text, i + 1)
            if closed:
                result.append(text[i:end])
                at_word_start = False
                i = end
                continue
        elif at_word_start and ch == "#":
            while i < n and text[i] != "\n":
                i += 1
            continue
        result.append(ch)
        at_word_start = ch.isspace() or ch in ";|&()<>"
        i += 1
    return "".join(result)


def _strip_single_quotes(text: str) -> str:
    """Blank single-quoted spans so `$(...)` / backticks inside them are not treated as commands."""
    out: List[str] = []
    i, n = 0, len(text)
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            kind, end = atom
            out.append(" " if kind in ("single", "ansi_c") else text[i:end])
            i = end
            continue
        ch = text[i]
        if text.startswith("$(", i) or (ch in "<>" and text.startswith("(", i + 1)):
            end, _ = _scan_balanced(text, i + 2, "(", ")")
            out.append(text[i:end])
            i = end
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _scan_double_quote_end(text: str, start: int, *, skip_brace: bool = False) -> int:
    """`start` points just after opening `"`; return index after closing `"` or `len(text)`."""
    j, n = start, len(text)
    while j < n and text[j] != '"':
        if text[j] == "\\":
            j = min(j + 2, n)
        elif text.startswith("$(", j):
            j, _ = _scan_balanced(text, j + 2, "(", ")")
        elif skip_brace and text.startswith("${", j):
            j, _ = _scan_balanced(text, j + 2, "{", "}")
        elif text[j] == "`":
            end_bt, closed_bt = _scan_backtick_end(text, j + 1)
            j = end_bt if closed_bt else j + 1
        else:
            j += 1
    return min(j + 1, n)


def _scan_quoted_atom(text: str, i: int, *, skip_brace: bool = False) -> Optional[Tuple[str, int]]:
    """If `text[i:]` starts with escape / `$'...'` / `'...'` / `"..."`, return `(kind, end)`."""
    n = len(text)
    ch = text[i]
    if ch == "\\":
        return "escape", min(i + 2, n)
    if text.startswith("$'", i):
        return "ansi_c", _scan_ansi_c_quote_end(text, i + 2)
    if ch == "'":
        k = text.find("'", i + 1)
        return "single", n if k == -1 else k + 1
    if ch == '"':
        return "double", _scan_double_quote_end(text, i + 1, skip_brace=skip_brace)
    return None


def _scan_word_atom(text: str, i: int) -> Optional[int]:
    """跳过单个引号/转义/替换/反引号/字符类片段，返回跳过后位置或 None。"""
    atom = _scan_quoted_atom(text, i, skip_brace=True)
    if atom is not None:
        return atom[1]
    ch = text[i]
    if text.startswith("$(", i) or (ch in "<>" and text.startswith("(", i + 1)):
        end, _ = _scan_balanced(text, i + 2, "(", ")")
        return end
    if text.startswith("${", i):
        end, _ = _scan_balanced(text, i + 2, "{", "}")
        return end
    if ch == "`":
        end_bt, closed = _scan_backtick_end(text, i + 1)
        if closed:
            return end_bt
    if ch == "[":
        end = _skip_bracket_expr(text, i)
        if end > i + 1:
            return end
    return None


def _mask_quotes(text: str) -> str:
    """Replace quoted literals with `Q` so redirections inside them are not counted."""
    out: List[str] = []
    i, n = 0, len(text)
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            kind, end = atom
            out.append(text[i:end] if kind == "escape" else "Q")
            i = end
            continue
        out.append(text[i])
        i += 1
    return "".join(out)


def _mask_substitutions(text: str, placeholder: str = "S") -> str:
    """Blank unquoted `$(...)` / backtick spans so a nested redirect is not read as ours."""
    out: List[str] = []
    i, n = 0, len(text)
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            _, end = atom
            out.append(text[i:end])
            i = end
            continue
        if text.startswith("$(", i):
            end, _ = _scan_balanced(text, i + 2, "(", ")")
            out.append(placeholder)
            i = end
            continue
        if text[i] == "`":
            end, closed = _scan_backtick_end(text, i + 1)
            if closed:
                out.append(placeholder)
                i = end
                continue
        out.append(text[i])
        i += 1
    return "".join(out)


def _iter_substitutions(text: str) -> List[str]:
    """Yield inner scripts of `$(...)` (parenthesis-balanced) and backticks."""
    found: List[str] = []
    i = 0
    n = len(text)
    while i < n:
        if text[i] == "\\":
            i = min(i + 2, n)
            continue
        if text.startswith("$(", i):
            end, closed = _scan_balanced(text, i + 2, "(", ")")
            inner = text[i + 2 : end - 1] if closed else text[i + 2 : end]
            if inner.strip():
                found.append(inner)
            i = end
            continue
        if text[i] == "`":
            end, closed = _scan_backtick_end(text, i + 1)
            if not closed:
                break
            inner = text[i + 1 : end - 1]
            if inner.strip():
                found.append(inner)
            i = end
            continue
        i += 1
    return found


def _iter_process_substitutions(text: str) -> List[str]:
    """Yield inner commands of unquoted `<( ... )` / `>( ... )` process substitutions."""
    found: List[str] = []
    i, n = 0, len(text)
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            i = atom[1]
            continue
        if text.startswith("$(", i):
            i, _ = _scan_balanced(text, i + 2, "(", ")")
            continue
        if text[i] in "<>" and text.startswith("(", i + 1):
            end, closed = _scan_balanced(text, i + 2, "(", ")")
            inner = text[i + 2 : end - 1] if closed else text[i + 2 : end]
            if inner.strip():
                found.append(inner)
            i = end
            continue
        i += 1
    return found


# 重定向 token：`> out`、`2>&1`、`&> out`、`&>> out`。目标不是输入文件。
# 带 `(?|&)` 分支：`_split_outside_quotes` 故意不拆 `&>`，否则 `grep foo &> /dev/null`
# 的 `/dev/null` 会被当成末位输入路径而放行一条会挂死的命令。
REDIRECT_TOKEN_RE = re.compile(r"(?:\d*|&)[<>]+")
REDIRECT_PREFIX_RE = re.compile(r"^(?:\d*|&)[<>]")
# 紧贴与等号形式的自带模式选项：`-efoo`、`-ffile`、`--regexp=foo`。
ATTACHED_PATTERN_RE = re.compile(r"^-[ef].+|^--(?:regexp|file|expression)=")


def _expand_home_prefix(arg: str, tilde_known: bool) -> str:
    """展开可静态确定的 `~`/`$HOME` 前缀；HOME 被改写或取不到时原样返回（不当作现存文件）。"""
    if not tilde_known:
        return arg
    home = os.path.expanduser("~")
    if not home or home.startswith("~"):
        return arg
    if arg == "~" or arg.startswith("~/"):
        return os.path.expanduser(arg)
    for prefix in ("$HOME", "${HOME}"):
        if arg == prefix:
            return home
        if arg.startswith(prefix + "/"):
            return home + arg[len(prefix):]
    return arg


def _expand_home_vars(token: str, tilde_ok: bool, home_vars_known: bool) -> Optional[str]:
    """按 token 原始引号与 HOME 可信度展开 `~`/`$HOME`；无法静态确定时返回 None（不返回原样写法）。"""
    home = os.path.expanduser("~")
    home_valid = bool(home) and not home.startswith("~") and os.path.isabs(home)
    if token == "~" or token.startswith("~/"):
        if not tilde_ok or not home_valid:
            return None
        rest = token[2:].lstrip("/")
        return os.path.join(home, rest) if rest else home
    if token.startswith("~"):
        return None
    for prefix in ("$HOME", "${HOME}"):
        if token == prefix:
            if not home_vars_known or not home_valid:
                return None
            return home
        if token.startswith(prefix + "/"):
            if not home_vars_known or not home_valid:
                return None
            rest = token[len(prefix) + 1:].lstrip("/")
            return os.path.join(home, rest) if rest else home
    return token


def _unquoted_tilde_tokens(seg: str) -> set:
    """返回 seg 中首字符 `~` 未被引号/转义包裹（shell 会做波浪号展开）的参数经 shlex 规范化后的 token 集合。"""
    result = set()
    i, n = 0, len(seg)
    while i < n:
        if seg[i] in " \t\r\n;|&()<>":
            i += 1
            continue
        start = i
        while i < n:
            ch = seg[i]
            if ch in " \t\r\n;|&()<>":
                break
            atom = _scan_quoted_atom(seg, i)
            if atom is not None:
                i = atom[1]
                continue
            if seg.startswith("$(", i):
                end, _ = _scan_balanced(seg, i + 2, "(", ")")
                i = end
                continue
            if ch == "`":
                end, closed = _scan_backtick_end(seg, i + 1)
                if closed:
                    i = end
                    continue
            i += 1
        span = seg[start:i]
        if span.startswith("~"):
            try:
                parts = shlex.split(_replace_ansi_c_quotes(span))
            except ValueError:
                parts = []
            for part in parts:
                if part.startswith("~"):
                    result.add(part)
    return result


def _norm_slashes(path: str) -> str:
    return re.sub(r"^/+", "/", os.path.normpath(path))


def _is_safe_dev_sink(path: str) -> bool:
    n = _norm_slashes(path)
    return n in _SAFE_DEV_SINKS or n.startswith("/dev/fd/") or n.startswith("/dev/pts/") or n.startswith("/dev/shm/")


def _expanded_path_args(arg: str, cwd: str, tilde_known: bool) -> List[str]:
    """把单个静态路径参数展开为候选路径（home 前缀、花括号、简单 glob）；glob 未命中时保留原样。"""
    candidates, complete = _expand_braces(_expand_home_prefix(arg, tilde_known))
    if not complete:
        return []
    expanded: List[str] = []
    for item in candidates:
        if os.path.isabs(item):
            plain = pattern = item
        else:
            plain = os.path.join(cwd, item)
            pattern = os.path.join(glob.escape(cwd), item)
        if glob.has_magic(item):
            matches = glob.glob(pattern)
            expanded.extend(matches if matches else [plain])
        else:
            expanded.append(plain)
    return expanded


def _path_arg_exists(arg: str, cwd: str, tilde_known: bool) -> bool:
    """有参数展开成现存路径（或 glob 命中）时，命令的输入来自文件而不是 stdin。"""
    return any(os.path.exists(path) for path in _expanded_path_args(arg, cwd, tilde_known))


def _has_path_arg(args: List[str], cwd: str, tilde_known: bool) -> bool:
    """True when some non-flag argument names an existing path, i.e. input comes from a file."""
    for arg in _strip_redirect_tokens(args):
        if arg.startswith("-"):
            continue
        if _path_arg_exists(arg, cwd, tilde_known):
            return True
    return False


# 自己带模式/脚本的选项：出现它们时位置参数全是路径，阈值因此可降到 1 个。
PATTERN_SOURCE_FLAGS = ("-e", "-f", "--regexp", "--file")


def _has_trailing_path_arg(args: List[str], cwd: str, tilde_known: bool) -> bool:
    """`grep/rg/sed/awk/jq` 的模式/脚本是首个位置参数，路径在最后。

    位置参数 ≥2 个且末位是现存路径时，输入来自文件；只有 1 个时它是模式
    （`rg foo.txt` 不会搜索 `foo.txt`），仍按读 stdin 处理。模式由 `-e`/`-f` 显式给出时门槛降为 1。
    带值选项的值与重定向目标都不是输入文件：不跳值会把 `awk -f lib.awk` 的脚本当路径，
    不跳重定向目标会把 `grep foo > /dev/null` 的 `/dev/null` 当路径（那会放一条会挂死的命令）。
    """
    operands: List[str] = []
    skip_next = False
    pattern_supplied = False
    for arg in args:
        if skip_next:
            skip_next = False
            continue
        if REDIRECT_TOKEN_RE.fullmatch(arg):
            skip_next = True
            continue
        if arg in SEARCH_VALUE_FLAGS:
            skip_next = True
            pattern_supplied = pattern_supplied or arg in PATTERN_SOURCE_FLAGS
            continue
        if ATTACHED_PATTERN_RE.match(arg):
            pattern_supplied = True
            continue
        if arg.startswith("-") or REDIRECT_PREFIX_RE.match(arg):
            continue
        operands.append(arg)
    if len(operands) < (1 if pattern_supplied else 2):
        return False
    last = operands[-1]
    return _path_arg_exists(last, cwd, tilde_known)


def _git_reads_stdin(args: List[str], cwd: str) -> bool:
    """`git` 的只读查询子命令不读 stdin；`--stdin`、裸 `-` 与 `cat-file --batch` 会读。

    `git config -e`、`git tag -a`（无 `-m`/`-F`）会开门户编辑器，但那是读 tty 不是读 stdin，
    要求 `</dev/null` 既拦不住也不变安全，故仍按只读豁免：编辑器类命令由 `INTERACTIVE_CMDS`
    （显式 `vim`/`less` 等）与 OS 沙箱兜底。
    """
    _, sub_idx = _split_git_global_args(cwd, args)
    if sub_idx >= len(args):
        return True
    sub, rest = args[sub_idx], args[sub_idx + 1 :]
    if sub not in GIT_READ_SUBCMDS:
        return True
    if any(a in ("--stdin", "-") or a.startswith("--stdin=") for a in rest):
        return True
    return sub == "cat-file" and any(a.startswith("--batch") for a in rest)


def _cmp_has_two_file_operands(args: List[str], cwd: str, tilde_known: bool) -> bool:
    """`cmp` 只有拿到至少两个静态文件操作数时不读 stdin；单操作数与 `-` 会读第二个输入。"""
    operands: List[str] = []
    skip_value = False
    positional_only = False
    for arg in args:
        if skip_value:
            skip_value = False
            continue
        if not positional_only and arg == "--":
            positional_only = True
            continue
        if not positional_only and arg in ("-i", "-n", "--ignore-initial", "--bytes"):
            skip_value = True
            continue
        if not positional_only and arg.startswith("-") and arg != "-":
            continue
        operands.append(arg)
    if any(a == "-" or "$" in a or "`" in a for a in operands):
        return False
    return sum(len(_expanded_path_args(a, cwd, tilde_known)) for a in operands) >= 2


def _needs_stdin_closure(base: str, args: List[str], cwd: str, tilde_known: bool) -> bool:
    """True 表示该命令可能读 stdin，必须显式封闭；只在能证明「不读 stdin」时返回 False。"""
    if base in ENV_SEARCH_CMDS:
        return not _has_trailing_path_arg(args, cwd, tilde_known)
    if base in FILE_OPERAND_CMDS:
        return not _has_path_arg(args, cwd, tilde_known)
    if base == "cmp":
        return not _cmp_has_two_file_operands(args, cwd, tilde_known)
    if base == "git":
        return _git_reads_stdin(args, cwd)
    # `pytest -s` / `--capture=no` 关掉捕获，被测代码调 `input()` 会读继承的 stdin。
    if base == "pytest" or args[:2] == ["-m", "pytest"]:
        return any(
            a in ("-s", "--capture=no")
            or (a.startswith("-") and not a.startswith("--") and "s" in a)
            for a in args
        )
    return True


def _pipe_redirect_label(seg: str, tokens: Optional[List[str]] = None) -> str:
    """返回这段会因 `</dev/null` 截断管道的 stdin 过滤命令名；没有则返回空串。

    检测前先剥注释：`grep fix # </dev/null` 的 `#` 之后是注释，不是重定向。
    归属命令由 `_unwrap_prefixes` 解析（`/usr/bin/xargs`、`sudo -u x grep`、`env LANG=C xargs`
    都能落到真实命令）；只有 `xargs` 例外——它是 `PREFIX_WRAPPERS`，剥前缀后看不见，但它自己读 stdin。
    扫全部 token 会把参数里的同名文件（`npm run sort`、`node x.js file`）也算成归属命令。
    `tokens` 可传入调用方已算好的分词结果（仍会复制后再解包，避免被就地改写）。
    """
    cleaned = _strip_comments(seg)
    if not STDIN_DEVNULL_RE.search(_mask_substitutions(_mask_quotes(cleaned))):
        return ""
    if tokens is None:
        tokens = _tokenize(cleaned)
    seg_base, _, _, _, env_unparsed = _unwrap_prefixes(list(tokens))
    if env_unparsed:
        return "env -S"
    if seg_base in STDIN_FILTER_CMDS:
        return seg_base
    return next((b for b in map(os.path.basename, tokens) if b == "xargs"), "")


def _close_head_stage(stmt: str) -> str:
    r"""把 `</dev/null` 插到首段末尾（管道最左一条命令之后），返回可直接执行的写法。

    只改需要的位置：其余字符（含行尾空白与后续 `&&` 分隔）原样保留。尾段已有 `</dev/null` 时，
    先用 `_drop_late_stage_redirect` 只删过滤命令上的误贴，再给首段补封闭；删除不安全就返回空串。
    字符串重写无法精确落位的情形一律返回空串（调用方退回通用提示，不给出会改错语义的命令）：
    行内注释（会插进注释里）、反引号（`_split_outside_quotes` 不跟踪它，插入点可能落进替换内部）、
    `\` 续行（插入后反斜杠改义）。
    """
    if _strip_comments(stmt) != stmt or "`" in _strip_single_quotes(stmt):
        return ""
    stages = _split_outside_quotes(stmt, ("|",))
    if STDIN_DEVNULL_RE.search("|".join(stages[1:])):
        fixed = _drop_late_stage_redirect(stmt)
        if not fixed:
            return ""
        stmt = fixed
        stages = _split_outside_quotes(stmt, ("|",))
    head = stages[0]
    if re.search(r"(?<!\\)\\\s*$", head):
        return ""
    cut = len(head.rstrip())
    return f"{stmt[:cut]} </dev/null{stmt[cut:]}"


def _drop_late_stage_redirect(stmt: str) -> str:
    """去掉管道非首段的 `</dev/null`，保留其余字符；不能确认删得安全时返回空串。

    检测在掩码后的文本上做，删除却要落在原文：引号或命令替换里也可能有同形的 `</dev/null`
    （如 `head "</dev/null" </dev/null`），原文命中数多于掩码命中数时说明有这种伪重定向，
    直接 sub 会误删参数，宁可退回通用提示、不做自动改写。
    """
    if _strip_comments(stmt) != stmt or "`" in _strip_single_quotes(stmt):
        return ""
    stages = _split_outside_quotes(stmt, ("|",))
    if len(stages) < 2:
        return ""
    pieces: List[str] = []
    pos = 0
    changed = False
    for idx, stage in enumerate(stages):
        start = stmt.find(stage, pos)
        if start < 0:
            return ""
        pieces.append(stmt[pos:start])
        pos = start + len(stage)
        if idx == 0:
            pieces.append(stage)
            continue
        if not _pipe_redirect_label(stage):
            pieces.append(stage)
            continue
        masked = _mask_substitutions(_mask_quotes(stage))
        if len(list(STDIN_DEVNULL_RE.finditer(stage))) != len(list(STDIN_DEVNULL_RE.finditer(masked))):
            return ""
        pieces.append(re.sub(r"[ \t]*" + STDIN_DEVNULL_RE.pattern, "", stage))
        changed = True
    if not changed:
        return ""
    pieces.append(stmt[pos:])
    return "".join(pieces)


# 控制关键字/取反/`time` 前缀（`time -p` 可选）；其后紧跟的 `(...)` 是命令位置上的子 shell 组。
GROUP_PREFIX_RE = re.compile(r"(?:(?:if|then|elif|else|while|until|do|!)\s+|time(?:\s+-p)?\s+)")
# 仅由控制前缀 token 组成的整段（token 之间必须有空白，避免 `ifwhile` 这类命令名被拆成两个关键字）。
CONTROL_PREFIX_TOKEN = r"(?:if|then|elif|else|while|until|do|!|time(?:\s+-p)?)"
CONTROL_PREFIX_ONLY_RE = re.compile(rf"{CONTROL_PREFIX_TOKEN}(?:\s+{CONTROL_PREFIX_TOKEN})*")
# 数组赋值尾巴：最后空白分隔的 token 必须是合法赋值名（`arr=`/`arr+=`，允许 `declare -a arr=`）。
ARRAY_ASSIGN_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*\+?=")


def _pipeline_stage(buf: List[str]) -> str:
    """buf 中最后一个 `|` 之后的文本（语句按 `;` 切分时 `|` 仍是 pipeline stage 边界）。"""
    raw = "".join(buf)
    return raw[raw.rfind("|") + 1 :]


def _strip_group_prefixes(text: str) -> str:
    """剥掉行首一个或多个控制前缀 token（`if`/`then`/…/`!`/`time [-p]`），返回剩余文本。"""
    rest = text.lstrip()
    while rest:
        match = GROUP_PREFIX_RE.match(rest)
        if match is None:
            break
        rest = rest[match.end() :].lstrip()
    return rest


def _case_suffix_is_prefixes(rest: str) -> bool:
    """最后一个引号外 `)` 之后的文本是否只由控制前缀 token 组成（空后缀也算）。

    覆盖 `case x in x) (...)` 以及 `case x in x) ! (...)` / `case x in x) time -p (...)`。
    引号、替换（`$(...)` / 反引号）与反斜杠转义内的 `)` 都不算 case 标签边界。
    """
    if any(ch in rest for ch in "'\"\\`$"):
        masked = _mask_substitutions(_mask_quotes(rest))
        # `\)` 是字面量右括号；把它和反斜杠一起抹掉，避免被 rfind 当成 case 标签。
        masked = re.sub(r"\\.", "  ", masked)
    else:
        # 没有引号/转义/替换语法时两个掩码都原样返回：跳过逐字符 Python 循环，
        # 避免 `_group_position` 在长前缀（如大量 `()` 对）上每次 O(n) 重扫成 O(n²)。
        masked = rest
    pos = masked.rfind(")")
    if pos < 0:
        return False
    suffix = masked[pos + 1 :]
    return not suffix.strip() or _strip_group_prefixes(suffix) == ""


_CASE_HEADER_RE = re.compile(r"case(?=\s|$)")


def _case_in_end(text: str, start: int) -> Optional[int]:
    """`case <词> in` 的 `in` 关键字结束位置；支持 `in(` 这种无空格粘连。"""
    if not text.startswith("in", start):
        return None
    end = start + 2
    if end < len(text) and not (text[end].isspace() or text[end] == "("):
        return None
    return end


def _skip_bracket_expr(text: str, start: int) -> int:
    """跳过从 `start` 开始的 shell 方括号表达式，返回 `]` 之后；未闭合退回 start+1。"""
    n = len(text)
    i = start + 1
    if i < n and text[i] in "!^":
        i += 1
    if i < n and text[i] == "]":
        i += 1
    while i < n:
        ch = text[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if ch == "]":
            return i + 1
        i += 1
    return start + 1


def _skip_shell_word(text: str, start: int) -> int:
    """扫描一个 shell 词到引号/转义/替换之外的首个空白，返回词尾位置。"""
    n, i = len(text), start
    while i < n and not text[i].isspace():
        nxt = _scan_word_atom(text, i)
        if nxt is not None:
            i = nxt
            continue
        if text[i] == "(":
            end, closed = _scan_balanced(text, i + 1, "(", ")")
            if closed:
                i = end
                continue
        i += 1
    return i


def _case_label_end(text: str, *, leading_paren: bool = False) -> Optional[int]:
    """返回 case 模式标签顶层闭合 `)` 之后的位置；跳过引号/转义/替换/extglob 内括号。"""
    n, i, depth = len(text), 0, 0
    if leading_paren:
        while i < n and text[i].isspace():
            i += 1
        if i < n and text[i] == "(":
            i += 1
    while i < n:
        nxt = _scan_word_atom(text, i)
        if nxt is not None:
            i = nxt
            continue
        ch = text[i]
        if ch == "(":
            depth += 1
        elif ch == ")":
            if depth == 0:
                return i + 1
            depth -= 1
        i += 1
    return None


def _strip_case_label_prefix(text: str, *, leading_paren: bool = False) -> Optional[Tuple[str, str]]:
    """按 case 语法从语句首部剥掉 case 头或分支标签，返回 (去掉的部分, 余下部分)。"""
    stripped = text.lstrip()
    lead = len(text) - len(stripped)
    if _CASE_HEADER_RE.match(stripped):
        i = len("case")
        while i < len(stripped) and stripped[i].isspace():
            i += 1
        i = _skip_shell_word(stripped, i)
        while i < len(stripped) and stripped[i].isspace():
            i += 1
        in_end = _case_in_end(stripped, i)
        if in_end is None:
            return None
        i = in_end
        end = _case_label_end(stripped[i:], leading_paren=True)
        if end is None:
            return None
        cut = lead + i + end
        return text[:cut], text[cut:]
    end = _case_label_end(text, leading_paren=leading_paren)
    if end is None:
        return None
    return text[:end], text[end:]


def _group_position(buf: List[str], allow_array: bool = True) -> bool:
    """`(` 是否位于可识别的命令分组位置（只检查当前 pipeline stage：最后一个 `|` 之后）。

    是的位置：stage 开头、控制前缀 token 序列之后、数组赋值 `name=(`/`name+=(` 的最后一个
    空白分隔 token（`declare -a arr=(` 亦可，仅 allow_array 时）或 case 模式标签 `pattern)`
    （其后可再跟 `!`/`time [-p]` 等控制前缀）之后（引号内不算）。其它上下文不整组跳过，
    让组内分隔符照常切分检查。
    """
    raw = _pipeline_stage(buf)
    stripped = raw.strip()
    if not stripped:
        return True
    # `(` 之前只剩控制前缀（`time -p` 的 `-p` 与 `time` 之间可以是任意空白）时是命令位置。
    if CONTROL_PREFIX_ONLY_RE.fullmatch(stripped):
        return True
    # 没有 `)` 时 case 标签后缀分支必为 False（掩码只会移除字符，不会产生 `)`）；
    # 跳过整段掩码/正则扫描，避免长前缀串上每个 `(` 都做一次全量 O(n) 扫描。
    if ")" in raw:
        rest = _strip_group_prefixes(raw)
        if _case_suffix_is_prefixes(rest):
            return True
    if allow_array and ARRAY_ASSIGN_RE.fullmatch(stripped.rsplit(None, 1)[-1]):
        return True
    return False


COMPOUND_OPEN_RE = re.compile(r"^(?:if|while|until|for|select|case)(?=$|[\s(;&|])")
COMPOUND_CLOSE_RE = re.compile(r"^(?:fi|done|esac)(?=$|[\s;&|])")
COMPOUND_NEUTRAL_WORDS = {"then", "else", "do", "!", "time", "-p"}


def _leading_compound_keywords(text: str, *, branch_label: bool = False) -> List[str]:
    """语句开头连续的控制关键字（`if`/`while`/`then`/`do`/`fi`…），遇到第一个普通命令词即停。

    `case <词> in <模式>)` 之后仍是命令位置：`a) while read …` 的 `while` 要计入，否则内层
    `done`/`fi` 会被错配给外层 `case`，`esac < file` 的重定向也传不到内层条件位。
    """
    raw = _strip_comments(text)
    if branch_label and not _CASE_HEADER_RE.match(raw.lstrip()):
        split = _strip_case_label_prefix(raw, leading_paren=True)
        if split is not None:
            raw = split[1]
    masked = _mask_substitutions(_mask_quotes(raw)).strip()
    n = len(masked)
    keywords: List[str] = []
    index = 0
    while index < n:
        while index < n and masked[index].isspace():
            index += 1
        if index >= n:
            break
        candidate = masked[index:]
        # 只有开头可能是控制关键字/中性词时才需要算出整个词的边界；否则下一句必然 break，
        # 不必在长括号串这类非关键字词上调用昂贵的逐字符 `_skip_shell_word`。
        if not (
            COMPOUND_OPEN_RE.match(candidate)
            or COMPOUND_CLOSE_RE.match(candidate)
            or any(candidate.startswith(word) for word in COMPOUND_NEUTRAL_WORDS)
        ):
            break
        word_end = _skip_shell_word(masked, index)
        word = masked[index:word_end]
        index = word_end
        if COMPOUND_OPEN_RE.match(word) or COMPOUND_CLOSE_RE.match(word):
            keywords.append(word)
            if COMPOUND_OPEN_RE.match(word) and word.startswith("case"):
                while index < n and masked[index].isspace():
                    index += 1
                index = _skip_shell_word(masked, index)
                while index < n and masked[index].isspace():
                    index += 1
                in_end = _case_in_end(masked, index)
                if in_end is None:
                    break
                index = in_end
                end = _case_label_end(masked[index:], leading_paren=True)
                if end is None:
                    break
                index += end
            continue
        if word in COMPOUND_NEUTRAL_WORDS:
            continue
        break
    return keywords


def _compound_structure(statements: List[str]):
    """按语句配对复合命令。

    返回 `(deltas, closers_by_opener, open_at)`：每条语句的（开启数, 收尾数）、每个开启语句
    对应的收尾语句列表，以及处理该语句之前仍未收尾的开启语句。
    """
    stack: List[Tuple[int, bool]] = []
    deltas: List[Tuple[int, int]] = []
    closers_by_opener: Dict[int, List[int]] = {}
    open_at: Dict[int, Tuple[int, ...]] = {}
    in_case_at: Dict[int, bool] = {}
    for index, stmt in enumerate(statements):
        open_at[index] = tuple(opener for opener, _ in stack)
        in_case = any(is_case for _, is_case in stack)
        in_case_at[index] = in_case
        keywords = _leading_compound_keywords(stmt, branch_label=in_case)
        open_words = [word for word in keywords if COMPOUND_OPEN_RE.match(word)]
        openers = len(open_words)
        closers = len(keywords) - openers
        deltas.append((openers, closers))
        for word in open_words:
            stack.append((index, word.startswith("case")))
        for _ in range(closers):
            if stack:
                opener, _kind = stack.pop()
                closers_by_opener.setdefault(opener, []).append(index)
    return deltas, closers_by_opener, open_at, in_case_at


def _compound_provides_stdin(statements: List[str], start: int, structure) -> bool:
    """条件组所属复合命令**及其外层复合命令**的收尾语句上是否有输入重定向。

    条件位命令（`while ...; done < file` 的 `read`）读的是这条复合命令的 stdin，不该再要求
    各自封闭；外层 `while :; do … done < file` 同样把 stdin 传给了内层条件位。
    无关的后续兄弟复合命令（另一条 `if … fi < /dev/null`）不能替它豁免。
    """
    deltas, closers_by_opener, open_at = structure[:3]
    chain = list(open_at.get(start, ())) + [start] * deltas[start][0]
    for opener in chain:
        for closer in closers_by_opener.get(opener, []):
            text = _strip_comments(statements[closer]).strip()
            stages = _split_outside_quotes(text, ("|",))
            head = stages[0] if stages else ""
            if STDIN_REDIRECTION_RE.search(_mask_substitutions(_mask_quotes(head))):
                return True
    return False


def _split_outside_quotes(text: str, seps: Tuple[str, ...]) -> List[str]:
    """Split `text` on separators in `seps` outside quotes, ignoring `2>&1` / `>&2` / `&>`.

    Closed quotes, ANSI-C quotes, substitutions and balanced groups at recognized command
    positions (`_group_position`) are skipped as a unit; an unclosed group/substitution or
    a group at an unrecognized position is left to character-by-character scanning so it
    cannot swallow a later separator/command.
    """
    parts: List[str] = []
    buf: List[str] = []
    i = 0
    n = len(text)
    in_sq = False
    in_dq = False
    at_word_start = True
    ordered_seps = sorted(seps, key=len, reverse=True)

    while i < n:
        ch = text[i]
        if in_sq:
            buf.append(ch)
            if ch == "'":
                in_sq = False
            i += 1
            continue
        if in_dq:
            if ch == "\\" and i + 1 < n:
                buf.append(text[i : i + 2])
                i += 2
                continue
            if text.startswith("$(", i):
                end, closed = _scan_balanced(text, i + 2, "(", ")")
                if closed:
                    buf.append(text[i:end])
                    i = end
                    continue
            if ch == "`":
                end, closed = _scan_backtick_end(text, i + 1)
                if closed:
                    buf.append(text[i:end])
                    i = end
                    continue
            buf.append(ch)
            if ch == '"':
                in_dq = False
            i += 1
            continue

        # 引号外：先处理反斜杠转义（使 `\'`、`\"`、`\$'`、`\(` 均为字面量）
        if ch == "\\" and i + 1 < n:
            cont = _backslash_newline_len(text, i)
            if cont:
                buf.append(text[i : i + cont])
                i += cont
                continue
            buf.append(text[i : i + 2])
            at_word_start = False
            i += 2
            continue
        if text.startswith("$'", i):
            end = _scan_ansi_c_quote_end(text, i + 2)
            buf.append(text[i:end])
            at_word_start = False
            i = end
            continue
        if ch == "'":
            in_sq = True
            at_word_start = False
            buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_dq = True
            at_word_start = False
            buf.append(ch)
            i += 1
            continue
        if text.startswith("$(", i) or (ch in "<>" and text.startswith("(", i + 1)):
            end, closed = _scan_balanced(text, i + 2, "(", ")")
            if closed:
                buf.append(text[i:end])
                at_word_start = False
                i = end
                continue
        if text.startswith("${", i):
            end, closed = _scan_balanced(text, i + 2, "{", "}")
            if closed:
                buf.append(text[i:end])
                at_word_start = False
                i = end
                continue
        if text.startswith("[[", i) and _test_command_position("".join(buf)):
            end = _double_bracket_end(text, i)
            if end > i + 2 and text[end - 2 : end] == "]]":
                buf.append(text[i:end])
                at_word_start = False
                i = end
                continue
        if at_word_start and ch == "#":
            newline = text.find("\n", i)
            end = n if newline == -1 else newline
            buf.append(text[i:end])
            at_word_start = False
            i = end
            continue
        # Do not treat `2>&1` / `&>` / `3<&0` as a statement separator.
        if text[i : i + 2] in ("<&", ">&", "&>"):
            buf.append(text[i : i + 2])
            at_word_start = True
            i += 2
            continue
        if ch == "`":
            end, closed = _scan_backtick_end(text, i + 1)
            if closed:
                buf.append(text[i:end])
                at_word_start = False
                i = end
                continue
        if ch == "(":
            if (text.startswith("((", i) and _strip_group_prefixes(_pipeline_stage(buf)).strip() == "for"):
                # C 风格 `for ((init; cond; step))` 的算术头整体跳过（不放开普通 `for (...)`）。
                end, closed = _scan_balanced(text, i + 1, "(", ")")
                if closed:
                    buf.append(text[i:end])
                    at_word_start = True
                    i = end
                    continue
            # 先判是否命令组位置：不是组位置时整段括号不必配平扫描（未闭合 `(((...` 上
            # 否则会对每个 `(` 扫到文末，呈 O(k·n)）。
            if _group_position(buf):
                end, closed = _scan_balanced(text, i + 1, "(", ")")
                if closed:
                    buf.append(text[i:end])
                    at_word_start = True
                    i = end
                    continue
        if (
            ch == "{"
            and (i == 0 or text[i - 1].isspace() or text[i - 1] in ";|&(")
            and i + 1 < n
            and text[i + 1].isspace()
            and not "".join(buf).strip()
        ):
            end, closed = _scan_balanced(text, i + 1, "{", "}")
            if closed:
                buf.append(text[i:end])
                at_word_start = False
                i = end
                continue

        matched_sep = None
        for sep in ordered_seps:
            if text.startswith(sep, i):
                # Avoid splitting `|` when it's `||` if `||` is not in seps.
                if sep == "|" and text.startswith("||", i):
                    continue
                matched_sep = sep
                break
        if matched_sep:
            parts.append("".join(buf))
            buf = []
            i += len(matched_sep)
            at_word_start = True
            continue

        buf.append(ch)
        at_word_start = ch.isspace() or ch in ";|&()<>"
        i += 1

    parts.append("".join(buf))
    return [p for p in parts if p.strip()]


def _decode_ansi_c_inner(inner: str, *, strict_unicode: bool = False) -> str:
    """解码 `$'...'` 内的 ANSI-C 转义（只用于静态分词，不执行脚本）。"""
    out: List[str] = []
    i, n = 0, len(inner)
    mode = "strict" if strict_unicode else "literal"
    while i < n:
        if inner[i] != "\\":
            out.append(inner[i])
            i += 1
            continue
        if i + 1 >= n:
            out.append("\\")
            break
        nxt = inner[i + 1]
        if nxt in "\r\n":
            i += 3 if nxt == "\r" and i + 2 < n and inner[i + 2] == "\n" else 2
            continue
        decoded = _decode_escape(inner, i, _ANSI_C_ESCAPES, unicode_mode=mode)
        assert decoded is not None
        out.append(decoded[0])
        i = decoded[1]
    return "".join(out)


def _replace_ansi_c_quotes(text: str) -> str:
    """把引号外的 `$'...'` 替换为等价单 token 的 shell 引用文本，保持词边界不变。"""
    out: List[str] = []
    i, n = 0, len(text)
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            kind, end = atom
            if kind == "ansi_c":
                closed = end > i + 2 and end <= n and text[end - 1] == "'"
                inner = text[i + 2 : end - 1] if closed else text[i + 2 : end]
                out.append(shlex.quote(_decode_ansi_c_inner(inner)))
            else:
                out.append(text[i:end])
            i = end
            continue
        out.append(text[i])
        i += 1
    return "".join(out)


def _tokenize(segment: str) -> List[str]:
    """按 shell 规则分词；未加引号的 `$(...)` / 反引号先压成一个不含空白的占位。

    不压的话 `f=$(ls -t x | head -1)` 会被 shlex 拆成 `['f=$(ls', '-t', ...]`，紧随的 `-t`
    被 `_unwrap_prefixes` 当成命令名，看不出它只是个赋值。代价是替换里的文本对参数级检查
    （如 `.env` 字面量）不可见：`cat $(echo .env)` 不再命中 `.env` 读取提示。
    """
    segment = _replace_ansi_c_quotes(segment)
    try:
        return shlex.split(_mask_substitutions(segment, "$(_)"))
    except ValueError:
        return segment.split()


def _matches_credential_components(value: str) -> bool:
    """纯字符串判定：路径组件里是否出现凭据目录名（含通配前缀与 `.config/gh|gcloud`）。"""
    parts = [part for part in value.split("/") if part not in ("", ".", "..")]
    for position, part in enumerate(parts):
        lowered = part.lower()
        if lowered in CREDENTIAL_DIR_NAMES:
            return True
        if any(
            lowered.startswith(name)
            and len(lowered) > len(name)
            and lowered[len(name)] in "*?["
            for name in CREDENTIAL_DIR_NAMES
        ):
            return True
        if lowered == ".config" and position + 1 < len(parts):
            nxt = parts[position + 1].lower()
            if nxt in ("gh", "gcloud") or any(
                nxt.startswith(name)
                and len(nxt) > len(name)
                and nxt[len(name)] in "*?["
                for name in ("gh", "gcloud")
            ):
                return True
    return False


def _split_brace_alternatives(inner: str) -> List[str]:
    """按顶层逗号切 `{...}` 内的候选（嵌套花括号内的逗号不切）。"""
    parts: List[str] = []
    depth = 0
    start = 0
    for index, ch in enumerate(inner):
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append(inner[start:index])
            start = index + 1
    parts.append(inner[start:])
    return parts


def _find_expandable_brace(item: str) -> Optional[Tuple[str, List[str], str]]:
    """找到首个可展开的顶层 `{a,b}`，返回 `(prefix, alternatives, suffix)`。"""
    n = len(item)
    for index in range(n):
        if item[index] != "{" or (index > 0 and item[index - 1] == "$"):
            continue
        depth = 0
        for cursor in range(index, n):
            if item[cursor] == "{":
                depth += 1
            elif item[cursor] == "}":
                depth -= 1
                if depth == 0:
                    parts = _split_brace_alternatives(item[index + 1 : cursor])
                    if len(parts) > 1:
                        return item[:index], parts, item[cursor + 1 :]
                    break
    return None


def _has_expandable_brace(item: str) -> bool:
    return _find_expandable_brace(item) is not None


def _expand_braces(
    token: str, max_depth: int = 2, max_results: int = 32, max_len: int = 1024
) -> Tuple[List[str], bool]:
    """展开顶层 `{a,b}` 列表；返回 (结果, 是否完整展开)，截断或深度耗尽时第二项为 False。"""
    results, complete = [token], True
    for _ in range(max_depth):
        expanded_any = False
        next_results: List[str] = []
        for item in results:
            found = _find_expandable_brace(item)
            if found is None:
                next_results.append(item)
                continue
            expanded_any = True
            prefix, parts, suffix = found
            for part in parts:
                candidate = prefix + part + suffix
                if len(candidate) > max_len:
                    complete = False
                    continue
                next_results.append(candidate)
                if len(next_results) >= max_results:
                    complete = False
                    break
            if len(next_results) >= max_results:
                break
        results = next_results[:max_results]
        if not expanded_any:
            break
    if any(_has_expandable_brace(item) for item in results):
        complete = False
    return results, complete


def _resolve_path_with_suffix(candidate: str, cwd: str, tilde_known: bool) -> Optional[str]:
    """把候选路径的最近存在祖先 realpath 后拼回尚未创建的后缀；无存在祖先返回 None。"""
    if not candidate or "://" in candidate or candidate.startswith("-") or len(candidate) > 4096:
        return None
    if candidate.startswith("~"):
        if not tilde_known:
            return None
        expanded = os.path.expanduser(candidate)
        if expanded.startswith("~"):
            return None
        value = expanded
    else:
        value = candidate
    if not os.path.isabs(value):
        if not cwd:
            return None
        value = os.path.join(cwd, value)
    probe = value.rstrip("/") or "/"
    tail: List[str] = []
    while not os.path.lexists(probe):
        parent = os.path.dirname(probe)
        if parent == probe or not parent:
            return None
        name = os.path.basename(probe)
        if name:
            tail.append(name)
        probe = parent
    resolved = os.path.realpath(probe)
    for part in reversed(tail):
        resolved = os.path.join(resolved, part)
    return resolved


def _redirect_fd(masked: str, index: int) -> str:
    """`>` 左侧紧邻数字仅在词边界（非词字符前）才视为 fd 前缀；`x2>f` 的 2 属词。"""
    j = index - 1
    digits: List[str] = []
    while j >= 0 and masked[j].isdigit():
        digits.append(masked[j])
        j -= 1
    if not digits:
        return ""
    if j >= 0 and masked[j] not in " \t\r\n;|&()<>":
        return ""
    return "".join(reversed(digits))


def _redirect_target(masked: str, start: int) -> str:
    j = start
    n = len(masked)
    while j < n and masked[j] in " \t\r\n":
        j += 1
    k = j
    while k < n and masked[k] not in " \t\r\n;|&()<>":
        k += 1
    return masked[j:k]


def _iter_redirects(masked: str):
    """扫描已掩码文本中的重定向，产出 `(fd, op, target)`；`<>` 以 `<` 为起点。"""
    i, n = 0, len(masked)
    while i < n:
        ch = masked[i]
        if ch == "<" and i + 1 < n and masked[i + 1] == ">":
            yield _redirect_fd(masked, i), "<>", _redirect_target(masked, i + 2)
            i += 2
            continue
        if ch == ">":
            prev = masked[i - 1] if i > 0 else ""
            nxt = masked[i + 1] if i + 1 < n else ""
            if prev == "&":
                if nxt == ">":
                    yield "&", "&>>", _redirect_target(masked, i + 2)
                    i += 2
                else:
                    yield "&", "&>", _redirect_target(masked, i + 1)
                    i += 1
                continue
            fd = _redirect_fd(masked, i)
            if nxt == ">":
                op = ">>"
            elif nxt == "|":
                op = ">|"
            elif nxt == "&":
                op = ">&"
            else:
                op = ">"
            yield fd, op, _redirect_target(masked, i + len(op))
            i += len(op)
            continue
        i += 1


def _has_unapproved_write_redirect(seg: str) -> bool:
    """凭据只读放行用：任一写/读写重定向都算，仅豁免纯 fd 复制与 `2>/dev/null`（fd 须恰为 `2`）。"""
    masked = _mask_quotes(_mask_substitutions(seg, "S"))
    for fd, op, target in _iter_redirects(masked):
        if op == "<>":
            return True
        if op in ("&>", "&>>"):
            return True
        if op == '>&':
            if re.fullmatch(r"\d+-?|-", target):
                continue
            return True
        if fd == "2" and op in (">", ">>", ">|") and target == "/dev/null":
            continue
        return True
    return False


def _has_stdout_redirect(seg: str) -> bool:
    """env 过滤放行用：只有显式数字 fd 且 fd != 1 的重定向才不算写 stdout（含 `2>&1`/`2>&-`）。"""
    masked = _mask_quotes(_mask_substitutions(seg, "S"))
    for fd, op, _target in _iter_redirects(masked):
        if op == "<>":
            return True
        if op in ("&>", "&>>") or fd == "&":
            return True
        if fd.isdigit() and int(fd) != 1:
            continue
        return True
    return False


def _cred_parts(value: str) -> Tuple[bool, str, List[str]]:
    """拆分凭据路径：返回 `(direct_sensitive, kind, tail)`。"""
    if not value:
        return False, "", []
    norm = posixpath.normpath(value)
    parts = [p for p in norm.split("/") if p not in ("", ".", "..")]
    for idx, part in enumerate(parts):
        low = part.lower()
        if low == ".config" and idx + 1 < len(parts):
            nxt = parts[idx + 1].lower()
            if nxt in ("gh", "gcloud"):
                return False, ".config/" + nxt, parts[idx + 2:]
            if any(
                nxt.startswith(name) and len(nxt) > len(name) and nxt[len(name)] in "*?["
                for name in ("gh", "gcloud")
            ):
                return True, "", []
        if low in CREDENTIAL_DIR_NAMES:
            return False, low, parts[idx + 1:]
        if any(
            low.startswith(name) and len(low) > len(name) and low[len(name)] in "*?["
            for name in CREDENTIAL_DIR_NAMES
        ):
            return True, "", []
    return False, "", []


def _has_credential_path(
    text: str, cwd: Optional[str] = None, tilde_known: bool = True,
    command_base: Optional[str] = None, allow_harmless: bool = False,
    home_vars_known: Optional[bool] = None,
) -> bool:
    """凭据目录是否出现为绝对/主目录/带子项路径，或 shell 参数中的裸相对目录组件。

    给了 `cwd` 时还对路径形态候选做 realpath 复查（软链别名、花括号展开）；探测次数有
    O(1) 上界，达到 `MAX_CRED_REALPATH_PROBES`/`MAX_CRED_LSTAT_PROBES` 即 fail-closed 返回 True。
    only allow_harmless=True（显式只读白名单命令 + 无写重定向）时走新的无害判定分支。
    """
    if not allow_harmless or not command_base:
        if SENSITIVE_DIR_RE.search(text):
            return True
        seen: set = set()
        realpath_probes = 0
        lstat_probes = 0
        for token in _tokenize(text):
            candidates = [token]
            if "=" in token:
                candidates.append(token.split("=", 1)[1])
            for candidate in candidates:
                expanded, complete = _expand_braces(candidate.strip("\"'"))
                if not complete:
                    return True
                for value in expanded:
                    if "://" in value:
                        continue
                    if _matches_credential_components(value):
                        return True
                    if not cwd:
                        continue
                    if not value or "://" in value or value.startswith("-") or len(value) > 4096:
                        continue
                    if value in seen:
                        continue
                    seen.add(value)
                    if "/" in value or value.startswith("~"):
                        need_realpath = True
                    else:
                        if lstat_probes >= MAX_CRED_LSTAT_PROBES:
                            return True
                        lstat_probes += 1
                        need_realpath = os.path.islink(os.path.join(cwd, value))
                    if not need_realpath:
                        continue
                    if realpath_probes >= MAX_CRED_REALPATH_PROBES:
                        return True
                    realpath_probes += 1
                    resolved = _resolve_path_with_suffix(value, cwd, tilde_known)
                    if resolved and (SENSITIVE_DIR_RE.search(resolved) or _matches_credential_components(resolved)):
                        return True
        return False

    base_name = os.path.basename(command_base)
    home_ok = tilde_known if home_vars_known is None else home_vars_known

    def _classify(raw: str) -> bool:
        expanded = _expand_home_vars(raw, tilde_known, home_ok)
        scan_value = expanded if expanded is not None else raw
        direct_sensitive, kind, tail = _cred_parts(scan_value)
        if direct_sensitive:
            return True
        if not kind:
            return False
        if expanded is None:
            return True
        if raw.startswith("-") or scan_value.startswith("-"):
            return True
        if any(ch in scan_value for ch in "*?[]{}`$"):
            return True
        if base_name == "ls":
            return False
        if kind == ".ssh" and len(tail) == 1:
            t = tail[0].lower()
            if t in _SSH_HARMLESS_FILES or (len(t) > 4 and t.endswith(".pub")):
                return False
        if kind == ".aws" and tail == ["config"]:
            return False
        return True

    candidates: List[str] = []
    for token in _tokenize(text):
        candidates.append(token)
        if "=" in token:
            candidates.append(token.split("=", 1)[1])
    snippet_delims = set(" \t\r\n;|&<>()\"'=`\\")
    for m in SENSITIVE_DIR_RE.finditer(text):
        left = m.start()
        while left > 0 and text[left - 1] not in snippet_delims:
            left -= 1
        right = m.end()
        while right < len(text) and text[right] not in snippet_delims:
            right += 1
        snippet = text[left:right].strip("\"'")
        if snippet:
            candidates.append(snippet)

    seen = set()
    realpath_probes = 0
    lstat_probes = 0
    for candidate in candidates:
        if not candidate or "://" in candidate:
            continue
        expanded, complete = _expand_braces(candidate.strip("\"'"))
        if not complete:
            return True
        for value in expanded:
            if not value or "://" in value:
                continue
            if _classify(value):
                return True
            expanded_value = _expand_home_vars(value, tilde_known, home_ok)
            vexp = expanded_value if expanded_value is not None else value
            direct_sensitive, kind, _tail = _cred_parts(vexp)
            kind_present = direct_sensitive or bool(kind)
            if kind_present and not cwd:
                return True
            if not cwd:
                continue
            if value.startswith("-") or len(value) > 4096:
                continue
            if vexp in seen:
                continue
            seen.add(vexp)
            if kind_present:
                if realpath_probes >= MAX_CRED_REALPATH_PROBES:
                    return True
                realpath_probes += 1
                resolved = _resolve_path_with_suffix(vexp, cwd, tilde_known)
                if resolved is None:
                    return True
                if _classify(resolved):
                    return True
                continue
            if "/" in vexp or vexp.startswith("~") or os.path.isabs(vexp):
                need_realpath = True
            else:
                if lstat_probes >= MAX_CRED_LSTAT_PROBES:
                    return True
                lstat_probes += 1
                need_realpath = os.path.islink(os.path.join(cwd, vexp))
            if not need_realpath:
                continue
            if realpath_probes >= MAX_CRED_REALPATH_PROBES:
                return True
            realpath_probes += 1
            resolved = _resolve_path_with_suffix(vexp, cwd, tilde_known)
            if resolved and _classify(resolved):
                return True
    return False


def _scan_for_group(text: str, executable: bool) -> Optional[Tuple[int, int]]:
    """在顶层（跳过引号/转义/替换/反引号）找第一个目标 `(` 及其配对结束位置（end 在 `)` 之后）。

    executable=True 认可执行命令组（直接 `(`、控制前缀后、case 标签后），数组赋值 `name=(` 不算；
    executable=False 只认数组赋值组。
    """
    n, i, stage_start = len(text), 0, 0
    while i < n:
        atom = _scan_quoted_atom(text, i)
        if atom is not None:
            i = atom[1]
            continue
        ch = text[i]
        if ch == "`":
            end_bt, closed_bt = _scan_backtick_end(text, i + 1)
            if closed_bt:
                i = end_bt
                continue
            i += 1
            continue
        if text.startswith("$(", i) or (ch in "<>" and text.startswith("(", i + 1)):
            i, _ = _scan_balanced(text, i + 2, "(", ")")
            continue
        if ch == "|":
            # 只切当前 pipeline stage（`_pipeline_stage` 的最后一个 `|` 之后），
            # 避免为每个 `(` 重新切片/正则整个前缀（O(k·n)）。
            stage_start = i + 1
            i += 1
            continue
        if ch == "(":
            prefix = text[stage_start:i]
            executable_here = _group_position([prefix], allow_array=False)
            target = executable_here if executable else (
                not executable_here and _group_position([prefix], allow_array=True)
            )
            if target:
                end, closed = _scan_balanced(text, i + 1, "(", ")")
                if closed:
                    return i, end
            i += 1
            continue
        i += 1
    return None


def _split_group(text: str) -> Optional[Tuple[str, str, str]]:
    """找语句中位于可执行命令分组位置的 `( ... )`（或开头 `{ ... }`），返回 (head, 组内命令, 尾部)。

    可执行位置：直接 `(`、控制前缀（`if`/`then`/`elif`/`else`/`while`/`until`/`do`/`!`/`time [-p]`）
    后、case 模式标签（`case x in x) (...)` / 后续分支 ` y) (...)`）后；扫描跳过引号/转义/替换/
    反引号。数组赋值 `name=(` 不是命令组（由 `_array_assignment_remainder` 当数据去掉，不递归）。
    `head` 是 group 起点前的原始文本（`{ ... }` 开头时为空），由调用方扫描其中的替换与敏感路径。
    """
    stripped = text.strip()
    if stripped.startswith("{"):
        if len(stripped) > 1 and stripped[1].isspace():
            end, closed = _scan_balanced(stripped, 1, "{", "}")
            if closed:
                inner = stripped[1 : end - 1].strip().rstrip(";").strip()
                return "", inner, stripped[end:]
        return None
    span = _scan_for_group(stripped, executable=True)
    if span is None:
        return None
    start, end = span
    inner = stripped[start + 1 : end - 1].strip().rstrip(";").strip()
    return stripped[:start], inner, stripped[end:]


def _array_assignment_remainder(text: str) -> Optional[str]:
    """语句中有数组赋值组 `name=( ... )` 时，返回去掉数组内容的语句（`name=` + 组后尾部）。

    数组内容只是数据，不递归为命令；去掉后仍按常规 token 规则检查其余部分（赋值名、尾部命令等）。
    """
    stripped = text.strip()
    span = _scan_for_group(stripped, executable=False)
    if span is None:
        return None
    start, end = span
    return stripped[:start] + stripped[end:]


def _unwrap_prefixes(tokens: List[str],) -> Tuple[str, List[str], bool, bool, bool]:
    """Strip env assignments and wrappers; also report bare `env` (environment dump)."""
    i = 0
    has_timeout = False
    env_from = None
    env_unparsed = False
    env_values: dict = {}
    while i < len(tokens):
        tok = tokens[i]
        compact_func = re.match(r"^[^\s;|&<>()]+\(\)\{", tok)
        if compact_func:
            rest = tok[compact_func.end() :]
            if rest:
                tokens[i] = rest
            else:
                i += 1
            continue
        compact_control = re.match(r"^(if|while|until|elif)\(", tok)
        if compact_control:
            rest = tok[compact_control.end() :]
            if rest.endswith(")") and rest.count(")") > rest.count("("):
                rest = rest[:-1]
            if rest:
                tokens[i] = rest
            else:
                i += 1
            continue
        if tok == "function":
            # `function f { ... }` / `function f() { ... }` 的头部不是命令。
            i += 1
            if i < len(tokens):
                i += 1
                if i < len(tokens) and tokens[i] == "()":
                    i += 1
            continue
        # 子 shell `(cmd ...)`、花括号组 `{ cmd; }` 与取反 `! cmd` 的记号前缀不是命令名。
        stripped = tok.lstrip("({!}")
        if stripped != tok:
            if not stripped:
                i += 1
                continue
            tokens[i] = tok = stripped
        if re.fullmatch(r"[^\s;|&<>()]+\(\)", tok) or tok == "()":
            # 函数定义头 `f()` / `f ()`。
            i += 1
            continue
        if (i + 1 < len(tokens) and tokens[i + 1] == "()" and re.fullmatch(r"[^\s;|&<>()]+", tok)):
            # `f () { ... }` 被 shlex 拆成名字与独立 `()` 两个 token。
            i += 2
            continue
        if REDIRECT_TOKEN_RE.fullmatch(tok):
            # 独立的重定向符：紧跟其后的 token 是重定向目标，不是命令。
            i += 2 if i + 1 < len(tokens) else 1
            continue
        if REDIRECT_PREFIX_RE.match(tok):
            i += 1
            continue
        if "=" in tok and not tok.startswith("-") and re.match(r"^[A-Za-z_][A-Za-z0-9_]*\+?=", tok):
            name, sep, value = tok.partition("=")
            if name.endswith("+"):
                name = name[:-1]
                env_values[name] = env_values.get(name, "") + value
            else:
                env_values[name] = value
            i += 1
            continue
        base = os.path.basename(tok)
        if base == "busybox":
            # busybox <applet> ... 等价于直接执行 applet；查询类参数（--list*/--help/--install）
            # 不分发 applet，按无可执行命令处理。
            i += 1
            if i < len(tokens) and tokens[i] == "--":
                i += 1
            if i >= len(tokens):
                continue
            nxt = tokens[i]
            if (nxt.startswith("--list") or nxt == "--help" or nxt == "--install" or nxt.startswith("--install=")):
                return "", [], has_timeout, False, env_unparsed
            continue
        if base in ("timeout", "gtimeout"):
            i += 1
            # 跳过选项：`--` 结束选项；`-k`/`-s`/`--kill-after`/`--signal` 消耗下一 token，
            # 紧贴写法（-k5/-sTERM）与 `=` 写法（--kill-after=5）只消耗自身。
            while i < len(tokens) and tokens[i].startswith("-"):
                flag = tokens[i]
                if flag == "--":
                    i += 1
                    break
                if flag in ("-k", "-s", "--kill-after", "--signal"):
                    i += 2 if i + 1 < len(tokens) else 1
                else:
                    i += 1
            if i >= len(tokens):
                continue
            duration = tokens[i]
            if _TIMEOUT_DURATION_RE.match(duration):
                i += 1
                try:
                    value = float(duration.rstrip("smhdSMHD"))
                except ValueError:
                    value = 0.0
                # 只有有限正时长才满足硬超时要求；0/非有限的消耗但不置位（OR 累积）。
                if math.isfinite(value) and value > 0:
                    has_timeout = True
            elif _NONFINITE_TIMEOUT_RE.match(duration):
                i += 1
            # 否则是缺失时长（`timeout curl ...`）：不消耗、不置位，下一轮把 curl 当命令词。
            continue
        if base in PREFIX_WRAPPERS:
            i += 1
            if base == "env":
                while i < len(tokens) and tokens[i].startswith("-"):
                    tok = tokens[i]
                    if tok == "--":
                        i += 1
                        if i < len(tokens) and tokens[i] == "-":
                            i += 1
                        break
                    split = _env_split_string_value(tokens, i)
                    if split is not None:
                        split_value, next_i = split
                        env_map = dict(os.environ)
                        env_map.update(env_values)
                        expanded = _split_env_string(split_value, env_map)
                        if expanded is None:
                            env_unparsed = True
                            i = next_i
                            continue
                        tokens[i:next_i] = expanded
                        continue
                    value_flag = tok.split("=", 1)[0]
                    if (value_flag in ENV_VALUE_FLAGS or _short_option_consumes_next(tok, ENV_VALUE_FLAGS)):
                        i += 1 if "=" in tok or i + 1 >= len(tokens) else 2
                    else:
                        i += 1
                env_from = i
                continue
            if base == "command":
                probe = i
                while probe < len(tokens) and tokens[probe].startswith("-"):
                    if (
                        not tokens[probe].startswith("--")
                        and ("v" in tokens[probe][1:] or "V" in tokens[probe][1:])
                    ):
                        # `command -v/-V name` 只查询命令是否存在/类型，不执行 name。
                        return "", [], has_timeout, False, env_unparsed
                    probe += 1
            short_vflags = _WRAPPER_SHORT_VALUE_FLAGS.get(base)
            exact_vflags = _WRAPPER_EXACT_VALUE_FLAGS.get(base)
            while i < len(tokens) and tokens[i].startswith("-"):
                consumes_next = (
                    (short_vflags is not None and _short_option_consumes_next(tokens[i], short_vflags))
                    or (exact_vflags is not None and tokens[i] in exact_vflags)
                )
                i += 2 if consumes_next and i + 1 < len(tokens) else 1
            continue
        if base in ("do", "then", "else", "elif", "if", "while", "until"):
            # 控制流关键字不是命令；条件位 / then 后的真实命令在它后面。
            i += 1
            continue
        if base in ("fi", "done", "esac"):
            i += 1
            continue
        if base in ("for", "select"):
            # `for/select <变量> in ...` 整段只是循环头，变量/词表不是命令。
            return "", [], has_timeout, False, env_unparsed
        if base == "case":
            # `case <词> in <pat>) <命令>`：跳过主语和首个模式标签，命令仍要检查。
            i += 1
            while i < len(tokens) and tokens[i] != "in":
                i += 1
            if i >= len(tokens):
                return "", [], has_timeout, False, env_unparsed
            i += 1
            while i < len(tokens):
                token = tokens[i]
                if token.startswith(")"):
                    rest = token[1:]
                    if rest:
                        tokens[i] = rest
                    else:
                        i += 1
                    break
                if token.endswith(")"):
                    i += 1
                    break
                close = token.find(")")
                if close >= 0:
                    if i + 1 < len(tokens) and tokens[i + 1].startswith(")"):
                        i += 1
                        continue
                    rest = token[close + 1 :]
                    tokens[i] = rest
                    if rest:
                        break
                    i += 1
                    break
                i += 1
            else:
                return "", [], has_timeout, False, env_unparsed
            continue
        case_label = re.match(r"^[^()\s]+\)", tok)
        if case_label and not tok.startswith("$("):
            # 分支被 `;;` / 换行切开后的 `pat)` 标签。
            rest = tok[case_label.end() :]
            if rest:
                tokens[i] = rest
            else:
                i += 1
            continue
        return base, tokens[i + 1 :], has_timeout, False, env_unparsed
    env_dump = False
    if env_from is not None:
        rest = tokens[env_from:]
        env_dump = not any(token in ("--help", "-h", "--version") for token in rest)
        env_dump = env_dump and all(
            token.startswith("-") or re.match(r"^[A-Za-z_][A-Za-z0-9_]*\+?=", token)
            for token in _strip_redirect_tokens(rest)
        )
    if env_unparsed:
        return "", [], has_timeout, False, True
    return "", [], has_timeout, env_dump, False


def _shannon_entropy(value: str) -> float:
    """Shannon entropy in bits per character; used to skip low-randomness placeholders."""
    counts: dict = {}
    for char in value:
        counts[char] = counts.get(char, 0) + 1
    length = len(value)
    return -sum((n / length) * math.log2(n / length) for n in counts.values())


def scan_secrets(texts: Iterable[str], location: str, rule_id: str, category: str) -> Optional[Decision]:
    """Scan texts for high-confidence secret patterns without echoing matched secret."""
    for text in texts:
        if not text:
            continue
        for label, pattern in SECRET_PATTERNS:
            for m in pattern.finditer(text):
                if m.group(0) in SECRET_PLACEHOLDERS:
                    continue
                if label in ENTROPY_LABELS:
                    value = m.group(1) if m.group(1) is not None else m.group(2)
                    if PLACEHOLDER_VALUE_RE.match(value) or _shannon_entropy(value) < 3.5:
                        continue
                return Decision("deny", f"检测到疑似敏感凭据（{label}）位于 {location}，已阻断以防泄露（§4）。", rule_id, category,)
    return None


def _split_git_global_args(cwd: str, args: List[str]) -> Tuple[str, int]:
    """跳过 `git` 的全局选项，返回 (子命令实际工作目录, 子命令下标)。

    `-C` 的相对路径按前一次 `-C` 的结果逐次拼接，与 Git 自身的处理顺序一致。
    """
    target_cwd = cwd
    i = 0
    while i < len(args):
        if args[i] in ("-C", "-c") and i + 1 < len(args):
            if args[i] == "-C":
                target_cwd = args[i + 1] if os.path.isabs(args[i + 1]) else os.path.join(target_cwd, args[i + 1])
            i += 2
        elif args[i] in GIT_VALUE_OPTS and i + 1 < len(args):
            i += 2
        elif args[i].startswith("-"):
            i += 1
        else:
            break
    return target_cwd, i


def _git_long_option(arg: str, long_options: Tuple[str, ...]) -> Optional[str]:
    """把 `--name[=value]`（精确或 git 风格唯一前缀）解析为已知长选项名。"""
    if not arg.startswith("--") or arg == "--":
        return None
    name = arg[2:].split("=", 1)[0]
    if not name:
        return None
    if name in long_options:
        return name
    matches = [opt for opt in long_options if opt.startswith(name)]
    return matches[0] if len(matches) == 1 else None


def _git_scan_options(
    args: List[str], long_options: Tuple[str, ...], value_long: Tuple[str, ...] = (), value_short: str = "",
) -> Tuple[List[str], List[str], List[str], int]:
    """解析 `--` 之前的选项：返回 (长选项名, 短选项字母, 位置参数, `--` 下标)。"""
    longs: List[str] = []
    shorts: List[str] = []
    positionals: List[str] = []
    i = 0
    n = len(args)
    while i < n:
        arg = args[i]
        if REDIRECT_TOKEN_RE.fullmatch(arg):
            i += 2
            continue
        if REDIRECT_PREFIX_RE.match(arg):
            i += 1
            continue
        if arg == "--":
            return longs, shorts, positionals, i
        if arg.startswith("--"):
            name = _git_long_option(arg, long_options)
            if name is not None:
                longs.append(name)
                if name in value_long and "=" not in arg and i + 1 < n:
                    i += 1
            i += 1
            continue
        if arg.startswith("-") and arg != "-":
            letters = arg[1:]
            j = 0
            while j < len(letters):
                ch = letters[j]
                shorts.append(ch)
                if ch in value_short:
                    if j == len(letters) - 1 and i + 1 < n:
                        i += 1
                    break
                j += 1
            i += 1
            continue
        positionals.append(arg)
        i += 1
    return longs, shorts, positionals, -1


def _strip_redirect_tokens(args: List[str]) -> List[str]:
    """去掉重定向 token 及其目标，只留下可作参数/路径的 token。"""
    out: List[str] = []
    i = 0
    while i < len(args):
        arg = args[i]
        if REDIRECT_TOKEN_RE.fullmatch(arg):
            i += 2
            continue
        if REDIRECT_PREFIX_RE.match(arg):
            i += 1
            continue
        out.append(arg)
        i += 1
    return out


def _scan_git_commit_diff(cwd: str, args: List[str], ctx: Optional[_EvalContext] = None) -> Optional[Decision]:
    """Scan staged (and `-a` / path-specified) diffs before `git commit`."""
    target_cwd, i = _split_git_global_args(cwd, args)

    # `commit` subcommand args follow `commit`.
    commit_args = args[i + 1 :] if i < len(args) and args[i] == "commit" else []
    longs, shorts, positionals, dash_idx = _git_scan_options(
        commit_args, GIT_COMMIT_LONG_OPTIONS, GIT_COMMIT_VALUE_LONG_OPTIONS, "mFcCu"
    )
    has_all = "all" in longs or "a" in shorts
    has_path = bool(positionals) or (dash_idx >= 0 and bool(_strip_redirect_tokens(commit_args[dash_idx + 1 :])))

    diff_cmds = [["git", "-C", target_cwd, "diff", "--cached"]]
    if has_all or has_path:
        diff_cmds.append(["git", "-C", target_cwd, "diff"])

    for dcmd in diff_cmds:
        if ctx is not None:
            remaining = ctx.remaining()
            if remaining <= 0:
                return _deny("无法完成 git 提交前的暂存变更密钥扫描（超出时间预算），已阻断。", "git.commit_scan_failed", "git",)
            timeout = min(4.0, remaining)
        else:
            timeout = 4.0
        try:
            proc = subprocess.run(
                dcmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return _deny("无法完成 git 提交前的暂存变更密钥扫描（git 不可用或超时），已阻断。", "git.commit_scan_failed", "git",)
        if proc.returncode != 0:
            return _deny(
                f"无法完成 git 提交前的暂存变更密钥扫描（git diff 退出码 {proc.returncode}），已阻断。", "git.commit_scan_failed", "git",
            )
        if proc.stdout:
            added = "\n".join(
                line[1:]
                for line in proc.stdout.splitlines()
                if line.startswith("+") and not line.startswith("+++")
            )
            hit = scan_secrets([added], "git 待提交变更", "secret.commit_diff", "secret")
            if hit:
                return hit
    return None


def _git_staged_only(sub_args: List[str]) -> bool:
    """`git restore --staged` 只动暂存区（可逆），未带 `--worktree` 时不碰工作区。"""
    longs, shorts, _, _ = _git_scan_options(
        sub_args, GIT_RESTORE_LONG_OPTIONS, GIT_RESTORE_VALUE_LONG_OPTIONS, "sU"
    )
    staged = "staged" in longs or "S" in shorts
    worktree = "worktree" in longs or "W" in shorts
    return staged and not worktree


def _git_ref_exists(repo_cwd: str, ref: str, ctx: Optional[_EvalContext] = None) -> bool:
    """只读 `git rev-parse --verify` 能证明 `<ref>^{commit}`，或命中唯一远端跟踪分支 DWIM 时视为 ref。"""
    proc = _run_git_ro(repo_cwd, ["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], ctx=ctx)
    if proc is not None and proc.returncode == 0:
        return True
    if (
        not ref
        or ref.startswith("-")
        or ref.startswith("/")
        or ".." in ref.split("/")
        or any(ch in ref for ch in "*?[")
    ):
        return False
    # Git checkout DWIM：ref 不是已跟踪路径也不在工作区，且唯一匹配一个 refs/remotes/*/<ref> 时，
    # `git checkout <ref>` 只会创建本地跟踪分支，不会覆盖工作区文件。
    if os.path.lexists(os.path.join(repo_cwd, ref)):
        return False
    ls_proc = _run_git_ro(repo_cwd, ["ls-files", "--error-unmatch", "--", ref], ctx=ctx)
    if ls_proc is None or ls_proc.returncode == 0:
        return False
    remote_proc = _run_git_ro(
        repo_cwd, ["for-each-ref", "--format=%(refname)", f"refs/remotes/*/{ref}"], ctx=ctx
    )
    if remote_proc is None or remote_proc.returncode != 0:
        return False
    matches = [line for line in remote_proc.stdout.splitlines() if line.strip()]
    return len(matches) == 1


def _git_discard_worktree(sub: str, sub_args: List[str], cwd: str, ctx: Optional[_EvalContext] = None) -> bool:
    """是否丢弃工作区修改：restore 非纯 staged；switch/checkout 强切；checkout 裸 pathspec。"""
    if sub == "restore":
        return not _git_staged_only(sub_args)
    if sub == "switch":
        longs, shorts, _, _ = _git_scan_options(
            sub_args, GIT_SWITCH_LONG_OPTIONS, GIT_SWITCH_VALUE_LONG_OPTIONS, "cC"
        )
        return "force" in longs or "discard-changes" in longs or "f" in shorts
    if sub == "checkout":
        longs, shorts, positionals, dash = _git_scan_options(
            sub_args, GIT_CHECKOUT_LONG_OPTIONS, GIT_CHECKOUT_VALUE_LONG_OPTIONS, "bBU"
        )
        if dash >= 0 and _strip_redirect_tokens(sub_args[dash + 1 :]):
            return True
        if "force" in longs or "f" in shorts:
            return True
        path_mode = set(longs).intersection(GIT_CHECKOUT_PATH_OPTIONS) or set(shorts).intersection(("2", "3", "p"))
        if path_mode or len(positionals) >= 2:
            return True
        if len(positionals) == 1:
            # 不用 cwd 下文件是否存在来放行：worktree/env 改写可绕过；只有 git 证明是 ref 才放行。
            return not _git_ref_exists(cwd, positionals[0], ctx=ctx)
        return False
    return False


_GIT_UNCONDITIONAL_ASK = {
    "rebase": ("执行 `git rebase` 会改写提交历史，请确认（§1）。", "git.rebase"),
    "filter-branch": ("执行 `git filter-branch` 会批量改写提交历史，请确认（§1）。", "git.filter_branch"),
}


def _git_push_is_force(sub_args: List[str]) -> bool:
    """`git push` 是否强制覆盖远端历史（--force/--force-with-lease/-f/`+refspec`）。"""
    args = _strip_redirect_tokens(sub_args)
    force = False
    positionals: List[str] = []
    repo_via_option = False
    after = False
    i = 0
    n = len(args)
    while i < n:
        a = args[i]
        if after:
            positionals.append(a)
            i += 1
            continue
        if a == "--":
            after = True
            i += 1
            continue
        if a.startswith("--"):
            name, eq, _ = a[2:].partition("=")
            if name == "force" or (
                len(name) >= len("force-w") and "force-with-lease".startswith(name)
            ):
                force = True
            value_name = _git_long_option(a, _GIT_PUSH_VALUE_LONGS)
            if value_name == "repo":
                repo_via_option = True
            if value_name is not None and not eq:
                i += 1
            i += 1
            continue
        if a.startswith("-") and a != "-":
            flags = a[1:]
            j = 0
            while j < len(flags):
                ch = flags[j]
                if ch == "o":
                    if j == len(flags) - 1:
                        i += 1
                    break
                if ch == "f":
                    force = True
                j += 1
            i += 1
            continue
        positionals.append(a)
        i += 1
    refspecs = positionals if repo_via_option else positionals[1:]
    for p in refspecs:
        if p.startswith("+"):
            force = True
    return force

_GIT_OPTION_RULES = {
    "reset": (
        GIT_RESET_LONG_OPTIONS, GIT_RESET_VALUE_LONG_OPTIONS, "U",
        lambda longs, _shorts: "hard" in longs,
        "执行 `git reset --hard` 会丢弃未提交改动，请确认（§1）。", "git.reset_hard",
    ),
    "update-ref": (
        GIT_UPDATE_REF_LONG_OPTIONS, (), "m",
        lambda longs, shorts: "delete" in longs or "d" in shorts,
        "执行 `git update-ref -d/--delete` 会删除引用，请确认（§1）。", "git.update_ref_delete",
    ),
    "clean": (
        GIT_CLEAN_LONG_OPTIONS, GIT_CLEAN_VALUE_LONG_OPTIONS, "e",
        lambda longs, shorts: ("force" in longs or "f" in shorts) and not ("dry-run" in longs or "n" in shorts),
        "执行 `git clean -f` 会永久删除未跟踪文件，请确认（§1）。", "git.clean_force",
    ),
    "branch": (
        GIT_BRANCH_LONG_OPTIONS, GIT_BRANCH_VALUE_LONG_OPTIONS, "u",
        lambda longs, shorts: "D" in shorts or (("delete" in longs or "d" in shorts) and ("force" in longs or "f" in shorts)),
        "执行 `git branch -D/--delete --force` 会强制删除分支，请确认（§1）。", "git.branch_delete",
    ),
}


def _check_git_action(args: List[str], cwd: str, ctx: Optional[_EvalContext] = None) -> Optional[Decision]:
    """Return a Decision for git subcommands, or None when no rule applies."""
    target_cwd, i = _split_git_global_args(cwd, args)
    if i >= len(args):
        return None

    sub = args[i]
    sub_args = args[i + 1 :]

    # commit 的密钥扫描命中仍优先 deny；未命中则确认（须用户明确要求，§7）。
    if sub == "commit":
        hit = _scan_git_commit_diff(cwd, args, ctx=ctx)
        return hit if hit is not None else _ask("执行 `git commit` 须在用户明确要求时提交，请确认（§7）。", "git.commit", "git")

    if sub == "push":
        if _git_push_is_force(sub_args):
            return _ask(
                "执行 `git push --force`/强制 refspec 会覆盖远端历史，可能丢失他人提交，请确认（§1/§7）。",
                "git.push_force", "git",
            )
        return _ask("执行 `git push` 须经用户明确要求或确认（§7）。", "git.push", "git")

    if sub in _GIT_UNCONDITIONAL_ASK:
        msg, rule = _GIT_UNCONDITIONAL_ASK[sub]
        return _ask(msg, rule, "git")

    if sub in _GIT_OPTION_RULES:
        long_opts, val_long, val_short, pred, msg, rule = _GIT_OPTION_RULES[sub]
        longs, shorts, _, _ = _git_scan_options(sub_args, long_opts, val_long, val_short)
        if pred(longs, shorts):
            return _ask(msg, rule, "git")
        return None

    if sub == "worktree":
        wt_args = _strip_redirect_tokens(sub_args)
        pos = next((k for k, a in enumerate(wt_args) if not a.startswith("-")), -1)
        if pos >= 0 and wt_args[pos] == "remove":
            longs, shorts, _, _ = _git_scan_options(wt_args[pos + 1 :], GIT_WORKTREE_REMOVE_LONG_OPTIONS)
            if "force" in longs or "f" in shorts:
                return _ask(
                    "执行 `git worktree remove --force/-f` 会强制删除工作树，请确认（§1）。", "git.worktree_remove_force", "git",
                )
        return None

    # restore 只要会改工作区就确认（纯 --staged/-S 可逆放行）；switch/checkout 的强切、
    # 整树路径与裸 pathspec 同样会丢弃工作区修改，统一确认（§1）。
    if sub in ("checkout", "restore", "switch") and _git_discard_worktree(sub, sub_args, target_cwd, ctx=ctx):
        return _ask(f"执行 `git {sub}` 会丢弃工作区修改且不可逆，请确认（§1）。", "git.discard_worktree", "git")

    if sub == "stash" and any(a in ("drop", "clear") for a in sub_args):
        return _ask("执行 `git stash drop/clear` 不可逆，请确认（§1）。", "git.stash_drop", "git")

    return None


def _rel_subpath(path: str, root: str) -> Optional[str]:
    """Return relative path when `path` is strictly inside `root`, else None."""
    try:
        rel = os.path.relpath(path, root)
    except ValueError:
        return None
    if rel in (".", "..") or rel.startswith(".." + os.sep):
        return None
    return rel


def _is_temp_subpath(resolved_path: str) -> bool:
    """True when `resolved_path` is strictly inside a system/user temporary directory."""
    posix = resolved_path.replace(os.sep, "/")
    if RM_MACOS_TMP_RE.match(posix):
        return True
    # 不信任 TMPDIR 指向任意宽目录（HOME/cwd）；只认固定系统临时根与 macOS 固定模式。
    return any(_rel_subpath(resolved_path, r) is not None for r in RM_TEMP_ROOTS)


def _run_git_ro(
    repo_root: str, git_args: List[str], ctx: Optional[_EvalContext] = None
) -> Optional[subprocess.CompletedProcess[str]]:
    """Run a read-only git query with short timeout; returns None on error/timeout/预算耗尽。"""
    cache_key = (repo_root, tuple(git_args))
    if ctx is not None:
        if cache_key in ctx.git_cache:
            return ctx.git_cache[cache_key]
        remaining = ctx.remaining()
        if remaining <= 0:
            return None
        timeout = min(2.0, remaining)
    else:
        timeout = 2.0
    try:
        proc: Optional[subprocess.CompletedProcess[str]] = subprocess.run(
            ["git", "-C", repo_root, *git_args], stdin=subprocess.DEVNULL, capture_output=True, text=True,
            encoding="utf-8", errors="replace", timeout=timeout, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        proc = None
    if ctx is not None:
        ctx.git_cache[cache_key] = proc
    return proc


def _is_git_safe_rm_target(
    target_real: str, exists: bool, is_dir: bool, ctx: Optional[_EvalContext] = None,
) -> bool:
    """In Git repos, allow `.gitignore`-only targets and clean tracked single files."""
    probe = target_real if (exists and is_dir) else os.path.dirname(target_real)
    while probe and not os.path.isdir(probe):
        parent = os.path.dirname(probe)
        if parent == probe:
            break
        probe = parent
    if not probe or not os.path.isdir(probe):
        return False

    top = _run_git_ro(probe, ["rev-parse", "--show-toplevel"], ctx=ctx)
    if top is None:
        # git 不可用、超时或预算耗尽：无法证明目标安全，按高危确认（fail-closed）。
        return False
    if top.returncode != 0:
        # Outside a Git repo, deleting an existing single file/symlink inside cwd is bounded.
        return exists and not is_dir

    repo_root = os.path.realpath(top.stdout.strip())
    repo_rel = _rel_subpath(target_real, repo_root)
    if repo_rel is None:
        return False
    repo_rel_posix = repo_rel.replace(os.sep, "/")
    if ".git" in repo_rel_posix.split("/"):
        return False

    ign = _run_git_ro(repo_root, ["check-ignore", "-q", "--", repo_rel_posix], ctx=ctx)
    if ign is None:
        return False
    if ign.returncode == 0:
        if not is_dir:
            return True
        ls = _run_git_ro(repo_root, ["ls-files", "--", repo_rel_posix], ctx=ctx)
        st = _run_git_ro(
            repo_root, ["status", "--porcelain", "--untracked-files=all", "--", repo_rel_posix], ctx=ctx,
        )
        return (
            ls is not None and ls.returncode == 0 and not ls.stdout.strip()
            and st is not None and st.returncode == 0 and not st.stdout.strip()
        )

    if exists and not is_dir:
        ls = _run_git_ro(repo_root, ["ls-files", "--", repo_rel_posix], ctx=ctx)
        st = _run_git_ro(repo_root, ["status", "--porcelain", "--", repo_rel_posix], ctx=ctx)
        return (
            ls is not None and ls.returncode == 0 and bool(ls.stdout.strip())
            and st is not None and st.returncode == 0 and not st.stdout.strip()
        )
    return False


def _tilde_expansion_shadowed(cmd: str) -> bool:
    return any(rx.search(cmd) for rx in HOME_SHADOW_RES)


def _expand_rm_target(target: str, tilde_known: bool) -> Optional[str]:
    """展开确定的前导 `~`；`~user`/`~+`/`~-`、HOME 被改写或取不到 HOME 时返回 None（按高危处理）。"""
    if target == "~" or target.startswith("~/"):
        if not tilde_known:
            return None
        home = os.path.expanduser("~")
        if not home or home.startswith("~"):
            return None
        return home if target == "~" else os.path.join(home, target[2:])
    if target.startswith("~"):
        return None
    return target


def _allow_config() -> dict:
    """读取本机 `allow.json`；缺失、损坏或非对象一律视为空（不放松任何判定）。"""
    try:
        with open(os.path.expanduser(RM_ALLOW_CONFIG), "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _confirm_exempt(rule_id: str, ctx: Optional[_EvalContext] = None) -> bool:
    """`confirm_exempt` 与宿主静态 `exemptRules` 命中：精确规则、`category`、`category.*` 或 `*`（保护规则永不免）。"""
    if ctx is not None and ctx.auto_profile:
        return False
    if rule_id in EXEMPT_PROTECTED_RULES:
        return False
    config = ctx.get_allow_config() if ctx is not None else _allow_config()
    entries: List[object] = []
    cfg_entries = config.get("confirm_exempt")
    if isinstance(cfg_entries, list):
        entries.extend(cfg_entries)
    if ctx is not None and ctx.extra_exempt_rules:
        entries.extend(ctx.extra_exempt_rules)
    if not entries:
        return False
    category = rule_id.split(".", 1)[0]
    for item in entries:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if name and (name == rule_id or name in (category, category + ".*", "*")):
            return True
    return False


def _audit_token_spans(text: str) -> List[Tuple[int, int]]:
    """引号/转义感知的空白分词，返回原文 span（只替换 span，保持原分隔形态）。"""
    spans: List[Tuple[int, int]] = []
    i, n = 0, len(text)
    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        start = i
        while i < n and not text[i].isspace():
            atom = _scan_quoted_atom(text, i)
            if atom is not None:
                i = atom[1]
                continue
            if text.startswith("${", i):
                i, _ = _scan_balanced(text, i + 2, "{", "}")
                continue
            i += 1
        spans.append((start, i))
    return spans


def _is_audit_pathlike(value: str) -> bool:
    if not value or "://" in value:
        return False
    if value.startswith(("/", "./", "../", "~/", "~")):
        return "/" in value
    if "/" not in value:
        return False
    parts = [part for part in value.split("/") if part]
    return len(parts) >= 2 and all(re.fullmatch(r"[A-Za-z0-9_. -]+", part) for part in parts)


def _audit_path_is_sensitive(value: str) -> bool:
    if len(value) >= 24 and _shannon_entropy(value) >= 4.5:
        return True
    shortish = 0
    for part in value.split("/"):
        if not part:
            continue
        entropy = _shannon_entropy(part)
        if (len(part) >= 24 and entropy >= 3.5) or (len(part) >= 12 and entropy >= 4.0):
            return True
        if len(part) >= 8 and entropy >= 3.0:
            shortish += 1
    return shortish >= 3


def _audit_should_redact(value: str) -> Tuple[bool, bool]:
    """Return `(should_redact, is_pathlike)` for an audit log value."""
    if _is_audit_pathlike(value):
        return _audit_path_is_sensitive(value), True
    return (len(value) >= 24 and not PLACEHOLDER_VALUE_RE.match(value) and _shannon_entropy(value) >= 3.5), False


def _audit_redact_path_text(value: str) -> str:
    return "[REDACTED]" if _audit_should_redact(value)[0] else value


def _audit_exempt(decision: Decision, cmd: str, cwd: str) -> None:
    """豁免的 force_ask 记一行审计，替代弹窗留痕；日志写失败静默，不影响判定结果。"""
    def redact_token(token: str) -> str:
        key, sep, raw = token.partition("=")
        value = (raw if sep else token).strip("\"'")
        redact, is_path = _audit_should_redact(value)
        if not redact:
            return token
        if sep:
            return key + sep + raw.replace(value, "[REDACTED]", 1)
        return token.replace(value, "[REDACTED]", 1) if is_path else "[REDACTED]"

    redacted = cmd
    for _, pattern in SECRET_PATTERNS:
        redacted = pattern.sub("[REDACTED]", redacted)
    parts: List[str] = []
    last = 0
    for start, end in _audit_token_spans(redacted):
        parts.append(redacted[last:start])
        parts.append(redact_token(redacted[start:end]))
        last = end
    parts.append(redacted[last:])
    entry = {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "rule_id": decision.rule_id, "category": decision.category,
        "cwd": _audit_redact_path_text(cwd), "command": "".join(parts)[:AUDIT_COMMAND_LIMIT],
    }
    try:
        path = os.path.expanduser(AUDIT_LOG)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except OSError:
        pass


def _apply_confirm_exempt(
    decision: Optional[Decision], cmd: str, cwd: str,
    pending_audits: Optional[List[Tuple[Decision, str, str]]] = None, ctx: Optional[_EvalContext] = None,
) -> Optional[Decision]:
    if decision is None or decision.decision != "force_ask" or not _confirm_exempt(decision.rule_id, ctx=ctx):
        return decision
    if pending_audits is None:
        _audit_exempt(decision, cmd, cwd)
    else:
        pending_audits.append((decision, cmd, cwd))
    return None


def _flush_exempt_audits(pending_audits: List[Tuple[Decision, str, str]]) -> None:
    """把一轮评估收集到的豁免审计统一落盘，仅在最终放行时写入。"""
    for decision, cmd, cwd in pending_audits:
        _audit_exempt(decision, cmd, cwd)


def _rm_allow_prefixes(ctx: Optional[_EvalContext] = None) -> Tuple[str, ...]:
    """读取 `rm_allow_prefixes`：绝对目录前缀，删其内部跳过确认；`~` 按当前 HOME 展开。"""
    if ctx is not None and ctx.rm_allow_prefixes is not None:
        return ctx.rm_allow_prefixes
    config = ctx.get_allow_config() if ctx is not None else _allow_config()
    raw = config.get("rm_allow_prefixes")
    if not isinstance(raw, list):
        if ctx is not None:
            ctx.rm_allow_prefixes = ()
        return ()
    home_real = os.path.realpath(os.path.expanduser("~"))
    prefixes: List[str] = []
    for item in raw:
        if not isinstance(item, str) or not item.strip():
            continue
        expanded = os.path.expanduser(item.strip())
        if not os.path.isabs(expanded) or RM_EXPANSION_RE.search(expanded):
            continue
        resolved = os.path.realpath(expanded).rstrip("/") or "/"
        parts = [p for p in resolved.split("/") if p]
        # 拒绝 `/`、`$HOME` 自身或其祖先、以及顶层单段目录：范围过大等于废掉这条规则。
        if len(parts) < 2 or resolved == home_real or _rel_subpath(home_real, resolved) is not None:
            continue
        if _has_credential_path(resolved):
            continue
        prefixes.append(resolved)
    result = tuple(prefixes)
    if ctx is not None:
        ctx.rm_allow_prefixes = result
    return result


def _rm_target_is_disposable(
    target: str, cwd: str, tilde_known: bool = True, ctx: Optional[_EvalContext] = None,
) -> bool:
    """临时目录、缓存/构建产物、空目录、`.gitignore` 干净目录、干净受控单文件、白名单前缀可放行。"""
    if not target:
        return False
    expanded = _expand_rm_target(target, tilde_known)
    if expanded is None or RM_EXPANSION_RE.search(expanded):
        return False
    target = expanded
    raw_parts = [p for p in target.split("/") if p and p != "."]
    if not raw_parts or raw_parts[-1] == ".." or ".git" in raw_parts:
        return False

    raw_trailing_slash = target.endswith("/")
    joined = target if os.path.isabs(target) else os.path.join(cwd, target)
    trimmed = joined.rstrip("/") or "/"

    try:
        st = os.lstat(trimmed)
        exists = True
        is_link = stat.S_ISLNK(st.st_mode)
        is_dir = stat.S_ISDIR(st.st_mode)
    except OSError:
        exists = False
        is_link = False
        is_dir = False

    if is_link and raw_trailing_slash:
        return False
    if is_link:
        target_real = os.path.join(os.path.realpath(os.path.dirname(trimmed)), os.path.basename(trimmed))
    else:
        target_real = os.path.realpath(trimmed)

    if ".git" in target_real.replace(os.sep, "/").split("/"):
        return False
    if _has_credential_path(target, cwd=cwd, tilde_known=tilde_known) or _has_credential_path(
        target_real, cwd=cwd, tilde_known=tilde_known
    ):
        return False
    if any(_rel_subpath(target_real, p) is not None for p in _rm_allow_prefixes(ctx)):
        return True  # 白名单只覆盖前缀内部：删前缀目录本身仍须确认
    if _is_temp_subpath(target_real):
        return True

    cwd_real = os.path.realpath(cwd)
    rel = _rel_subpath(target_real, cwd_real)
    if rel is None:
        return False
    rel_parts = rel.replace(os.sep, "/").split("/")
    if any(p in RM_DISPOSABLE_DIRS or RM_TEMP_NAME_RE.match(p) for p in rel_parts):
        return True

    if is_dir and os.path.exists(os.path.join(trimmed, ".git")):
        return False
    if exists and is_dir:
        try:
            with os.scandir(trimmed) as it:
                if next(it, None) is None:
                    return True
        except OSError:
            return False

    return _is_git_safe_rm_target(target_real, exists=exists, is_dir=is_dir, ctx=ctx)


def _describe_rm_target(target: str, cwd: str, tilde_known: bool) -> str:
    """确认提示里的目标摘要（原始写法 → 解析路径 + 类型）；含变量/通配展开的目标只显示原文，
    不把未展开的写法当字面路径拼到 cwd 下报「不存在」。"""
    expanded = _expand_rm_target(target, tilde_known)
    if expanded is None or RM_EXPANSION_RE.search(expanded):
        return f"`{target}`（含无法静态确定的展开）"
    joined = expanded if os.path.isabs(expanded) else os.path.join(cwd, expanded)
    resolved = os.path.realpath(joined)
    try:
        st = os.lstat(joined.rstrip("/") or "/")
    except OSError:
        kind = "不存在"
    else:
        if stat.S_ISLNK(st.st_mode):
            kind = "符号链接"
        elif stat.S_ISDIR(st.st_mode):
            kind = "目录"
        else:
            kind = "文件"
    shown = f"`{target}`" if resolved == target else f"`{target}` → `{resolved}`"
    return f"{shown}（{kind}）"


def _check_rm_force(
    args: List[str], cwd: str, tilde_known: bool = True, ctx: Optional[_EvalContext] = None,
) -> Optional[Decision]:
    # `-r`/`-R` 本身就是递归删除；`-f` 只关掉交互提示，不能作为放行依据。
    has_r = False
    for a in _strip_redirect_tokens(args):
        if a == "--":
            break
        if a == "--recursive" or (a.startswith("--rec") and "--recursive".startswith(a)) or (
            a.startswith("-") and not a.startswith("--") and ("r" in a or "R" in a)
        ):
            has_r = True
            break
    if not has_r:
        return None

    targets: List[str] = []
    after_double_dash = False
    for arg in _strip_redirect_tokens(args):
        if arg == "--":
            after_double_dash = True  # 此后连 `-x` 也是删除目标
        elif arg.startswith("-") and not after_double_dash:
            continue
        else:
            targets.append(arg)

    # 全部目标都是可控安全路径才放行，防止 `rm -rf .tmp-a /etc` 夹带。
    if targets and all(_rm_target_is_disposable(t, cwd, tilde_known, ctx=ctx) for t in targets):
        return None
    reason = "执行递归删除 `rm -r`/`rm -rf` 属于不可逆高危操作，请确认（§1）。"
    if targets:
        shown = "、".join(_describe_rm_target(t, cwd, tilde_known) for t in targets[:3])
        if len(targets) > 3:
            shown += f" 等共 {len(targets)} 个目标"
        reason = f"{reason}目标：{shown}"
    return _ask(reason, "destructive.rm_rf", "destructive")


def _check_disk_destruction(base: str, args: List[str], cwd: str) -> Optional[Decision]:
    """D0：写入磁盘/设备节点或格式化/擦除分区的命令不可豁免 deny。"""
    name = os.path.basename(base)
    if name == "dd":
        for arg in _strip_redirect_tokens(args):
            if not arg.startswith("of="):
                continue
            target = arg[3:]
            if not target:
                continue
            nt = _norm_slashes(target)
            if nt.startswith("/dev/"):
                if not _is_safe_dev_sink(nt):
                    return _deny(f"禁止写入磁盘/设备节点 `{target}`（D0）。", "destructive.disk_write", "destructive")
                continue
            expanded_t = _expand_home_vars(target, True, True) or target
            joined = expanded_t if os.path.isabs(expanded_t) else os.path.join(cwd, expanded_t)
            if os.path.lexists(joined):
                rt = _norm_slashes(os.path.realpath(joined))
                if rt.startswith("/dev/") and not _is_safe_dev_sink(rt):
                    return _deny(
                        f"禁止通过符号链接 `{target}` → `{rt}` 写入磁盘/设备节点（D0）。",
                        "destructive.disk_write", "destructive",
                    )
        return None
    if name == "mkfs" or name.startswith("mkfs.") or name.startswith("newfs_") or name in ("wipefs", "blkdiscard"):
        return _deny(f"禁止格式化/擦除磁盘设备 `{name}`（D0）。", "destructive.disk_write", "destructive")
    if name == "diskutil":
        pos = [p.lower() for p in _positionals(_strip_redirect_tokens(args), set())]
        if not pos:
            return None
        destructive = pos[0] in _DISKUTIL_DESTRUCTIVE or pos[0].startswith("erase")
        if pos[0] == "apfs" and len(pos) > 1 and (pos[1].startswith(("delete", "erase")) or pos[1] == "removelocal"):
            destructive = True
        if pos[0] in ("corestorage", "appleraid") and len(pos) > 1 and pos[1].startswith("delete"):
            destructive = True
        if destructive:
            return _deny(f"禁止执行破坏性磁盘操作 `diskutil {' '.join(pos[:2])}`（D0）。", "destructive.disk_write", "destructive")
        return None
    return None


def _rm_normalize_dots(raw: str) -> str:
    s = raw
    while "/./" in s:
        s = s.replace("/./", "/")
    while s.endswith("/.") and len(s) > 1:
        s = s[:-1]
    return s


def _rm_glob_base(raw: str) -> str:
    s = _rm_normalize_dots(raw)
    while True:
        if re.fullmatch(r"(?:\*+|\.\*)(?:/*(?:\*+|\.\*))*/?", s):
            return "."
        new = re.sub(r"/+(?:\*+|\.\*)/*$", "", s)
        if new == s:
            new = re.sub(r"/+\*{2,}/+\.\.(?=/|$)", "/..", s)
        if new == s:
            new = re.sub(r"/+(?:\*|\.\*)/+\.\.(?=/|$)", "", s)
        if new == s:
            new = re.sub(r"^\*{2,}/+\.\.(?=/|$)", "./..", s)
        if new == s:
            new = re.sub(r"^(?:\*|\.\*)/+\.\.(?=/|$)", ".", s)
        if new == s:
            break
        if new == "" and s.startswith("/"):
            new = "/"
        s = new
    return s


def _rm_critical_target(raw: str, cwd: str, unquoted_tildes: set, home_vars_known: bool) -> Optional[str]:
    raw = raw.strip()
    raw_norm = _rm_normalize_dots(raw)
    base_tok = _rm_glob_base(raw)
    is_glob = base_tok != raw_norm
    tilde_ok = home_vars_known and raw in unquoted_tildes
    expanded = _expand_home_vars(base_tok, tilde_ok, home_vars_known)
    if expanded is None:
        return None
    if "$" in expanded or "`" in expanded or any(ch in expanded for ch in "*?[]{}"):
        return None
    joined = expanded if os.path.isabs(expanded) else os.path.join(cwd, expanded)
    follow = raw.endswith("/") or raw.endswith("/.") or raw.endswith("/..") or raw in (".", "..")
    follow = follow or is_glob
    if not follow:
        parent_real = os.path.realpath(os.path.dirname(joined) or ".")
        leaf_path = os.path.join(parent_real, os.path.basename(joined))
        if os.path.islink(leaf_path):
            cand = _norm_slashes(leaf_path)
        else:
            cand = _norm_slashes(os.path.realpath(joined))
    else:
        cand = _norm_slashes(os.path.realpath(joined))
    if cand == "/":
        return cand
    # macOS 上 `/tmp` 是软链：`/tmp/..` 的 realpath 是 `/private` 而非 `/`。字典序折叠到 `/` 的
    # 写法旧版即按根目录拒绝（`rm -rf /tmp/../*` 实际会清空 `/private/*`），保留这条 fail-closed 判定。
    if _norm_slashes(joined) == "/":
        return "/"
    home_raw = os.path.expanduser("~")
    if home_raw and os.path.isabs(home_raw):
        home_norm = _norm_slashes(home_raw)
        home_real = _norm_slashes(os.path.realpath(home_raw))
        if (
            cand == home_norm or cand == home_real
            or home_real.startswith(cand.rstrip("/") + "/")
            or home_norm.startswith(cand.rstrip("/") + "/")
        ):
            return cand
    if not is_glob and os.path.exists(cwd):
        cwd_real = _norm_slashes(os.path.realpath(cwd))
        if os.path.isdir(cwd_real) and not _is_temp_subpath(cwd_real):
            components = [p for p in cwd_real.strip("/").split("/") if p]
            if not any(p in RM_DISPOSABLE_DIRS or RM_TEMP_NAME_RE.match(p) for p in components):
                if cand == cwd_real or cwd_real.startswith(cand.rstrip("/") + "/"):
                    return cand
    return None


def _check_rm_critical(args: List[str], cwd: str, unquoted_tildes: set, home_vars_known: bool) -> Optional[Decision]:
    """D0：递归删除根目录、家目录、当前工作目录或其上级。"""
    has_r = False
    for a in _strip_redirect_tokens(args):
        if a == "--":
            break
        if (
            a == "--recursive" or (a.startswith("--rec") and "--recursive".startswith(a))
            or (a.startswith("-") and not a.startswith("--") and ("r" in a or "R" in a))
        ):
            has_r = True
            break
    if not has_r:
        return None
    targets: List[str] = []
    after_double_dash = False
    for arg in _strip_redirect_tokens(args):
        if arg == "--":
            after_double_dash = True
        elif arg.startswith("-") and not after_double_dash:
            continue
        else:
            targets.append(arg)
    for target in targets:
        crit = _rm_critical_target(target, cwd, unquoted_tildes, home_vars_known)
        if crit is not None:
            return _deny(
                f"拒绝递归删除根目录、家目录、当前工作目录或其上级 `{target}`（{crit}）（D0，§1）。",
                "destructive.rm_root", "destructive",
            )
    return None


def _check_critical_permissions(
    base: str, args: List[str], cwd: str, unquoted_tildes: set, home_vars_known: bool,
) -> Optional[Decision]:
    """D0：递归修改根目录/家目录/其上级的权限或属主；无法确定展开时退而确认。"""
    name = os.path.basename(base)
    if name not in ("chmod", "chown", "chgrp"):
        return None
    clean = _strip_redirect_tokens(args)
    recursive = False
    operands: List[str] = []
    after = False
    i = 0
    while i < len(clean):
        a = clean[i]
        if after:
            operands.append(a)
            i += 1
            continue
        if a == "--":
            after = True
            i += 1
            continue
        if a in ("--reference", "--from"):
            i += 2
            continue
        if a.startswith("--reference=") or a.startswith("--from="):
            i += 1
            continue
        if a == "--recursive" or (a.startswith("--rec") and "--recursive".startswith(a)):
            recursive = True
            i += 1
            continue
        if a.startswith("-") and not a.startswith("--") and a != "-":
            if "R" in a[1:]:
                recursive = True
            i += 1
            continue
        if a.startswith("--"):
            i += 1
            continue
        operands.append(a)
        i += 1
    if not recursive:
        return None
    uncertain = False
    home_raw = os.path.expanduser("~")
    home_abs = bool(home_raw) and os.path.isabs(home_raw)
    home_norm = _norm_slashes(home_raw) if home_abs else ""
    home_real = _norm_slashes(os.path.realpath(home_raw)) if home_abs else ""
    for tok in operands:
        raw_base = _rm_glob_base(tok)
        tilde_ok = home_vars_known and tok in unquoted_tildes
        expanded = _expand_home_vars(raw_base, tilde_ok, home_vars_known)
        if expanded is None:
            if tok.startswith("~") or "$HOME" in tok or "${HOME}" in tok:
                uncertain = True
            continue
        if "$" in expanded or "`" in expanded or any(ch in expanded for ch in "*?[]{}"):
            continue
        joined = expanded if os.path.isabs(expanded) else os.path.join(cwd, expanded)
        cand = _norm_slashes(os.path.realpath(joined))
        hit = cand == "/" or _norm_slashes(joined) == "/"
        if not hit and home_abs:
            hit = (
                cand == home_norm or cand == home_real
                or home_real.startswith(cand.rstrip("/") + "/")
                or home_norm.startswith(cand.rstrip("/") + "/")
            )
        if hit:
            return _deny(
                f"禁止对根目录/家目录/其上级递归修改权限或属主 `{tok}`（D0，§1）。",
                "destructive.root_permissions", "destructive",
            )
    if uncertain:
        return _ask(
            "递归修改权限/属主的目标含无法静态确定的 `~`/`$HOME` 展开，请确认（§1）。",
            "destructive.root_permissions_uncertain", "destructive",
        )
    return None


def _check_find_delete(
    args: List[str], cwd: str, tilde_known: bool = True,
    pending_audits: Optional[List[Tuple[Decision, str, str]]] = None, _depth: int = 0,
    _ctx: Optional[_EvalContext] = None, force_ask_rules: Optional[List[str]] = None,
    dsh_trust_tainted: bool = False,
) -> Optional[Decision]:
    """`find -delete` 与 `-exec/-execdir/-ok/-okdir` 等同批量删除，不能因不写 rm 就放行。

    循环扫描全部参数（不因首个 `-exec` 停止）；shell/eval/su 的 exec 命令用
    `shlex.join` 保留 argv 边界后递归评估。
    """
    best: Optional[Decision] = None
    index = 0
    while index < len(args):
        if _ctx is not None and _ctx.remaining() <= 0:
            return best or _budget_exceeded()
        arg = args[index]
        index += 1
        if arg == "-delete":
            hit = _ask("`find -delete` / `-exec rm` 会批量删除文件，请确认（§1）。", "destructive.find_delete", "destructive",)
            if best is None:
                best = hit
            continue
        if arg not in ("-exec", "-execdir", "-ok", "-okdir"):
            continue
        exec_tokens: List[str] = []
        while index < len(args) and args[index] not in (";", "+"):
            exec_tokens.append(args[index])
            index += 1
        if index < len(args):
            index += 1
        if not exec_tokens:
            continue
        exec_base, _exec_args, _, _, exec_unparsed = _unwrap_prefixes(list(exec_tokens))
        if exec_unparsed:
            hit = _ask(
                "`find -exec` 中的 `env -S` 变量展开/转义无法静态解析，实际命令无法确认，请确认（§3/§4）。",
                "wrapper.env_split_unparsed", "wrapper",
            )
        elif not exec_base:
            continue
        elif exec_base in ("rm", "rmdir", "shred") or "$" in exec_base or "`" in exec_base:
            hit = _ask("`find -delete` / `-exec rm` 会批量删除文件，请确认（§1）。", "destructive.find_delete", "destructive",)
        elif exec_base in SHELL_C_CMDS or exec_base in ("eval", "su"):
            nested = evaluate_command(
                shlex.join(exec_tokens), cwd=cwd, check_stdin=False, report_fix=False, tilde_known=tilde_known,
                pending_audits=pending_audits, _depth=_depth + 1, _ctx=_ctx, _force_ask_rules=force_ask_rules,
                _dsh_trust_tainted=dsh_trust_tainted,
            )
            if nested is None:
                continue
            if nested.decision == "deny":
                return nested
            if nested.decision == "force_ask" and nested.category == "destructive":
                hit = _ask(
                    "`find -delete` / `-exec rm` 会批量删除文件，请确认（§1）。", "destructive.find_delete", "destructive",
                )
            else:
                hit = nested
        else:
            continue
        if best is None:
            best = hit
    return best


_NET_TIMEOUT_SPECS = {
    "curl": (("-m",), ("--max-time",), "网络命令 `curl` 必须显式设置全流程硬超时（如 `-m 10` / `--max-time 10` 或外层 `timeout`/`gtimeout`）（§2）。"),
    "wget": (("-T",), ("--timeout",), "网络命令 `wget` 必须显式设置硬超时（如 `-T 10` 或外层 `timeout`/`gtimeout`）（§2）。"),
    "nc": (("-w", "-G"), (), "网络探测 `nc` 必须设置超时（`-w <秒>` 或外层 `timeout`/`gtimeout`）（§2）。"),
    "ping": (("-c",), (), "`ping` 必须指定 `-c <次数>` 或外层 `timeout`/`gtimeout`，否则会无限阻塞（§2）。"),
}


def _parse_positive_timeout(val: str, integer_only: bool) -> bool:
    if not val:
        return False
    if integer_only:
        return val.isdigit() and int(val) >= 1
    try:
        num = float(val)
    except ValueError:
        return False
    return math.isfinite(num) and num > 0


MAX_TOP_ITERATIONS = 20
_LINUX_TOP_BOOL_SHORTS = frozenset("bcHiOSs145hvV")
_LINUX_TOP_VALUE_SHORTS = frozenset("deEnopuU")
_LINUX_TOP_BOOL_LONGS = frozenset({
    "--batch", "--cmdline-toggle", "--threads-show", "--idle-toggle",
    "--accum-time-toggle", "--secure-mode", "--single-cpu-toggle", "--help", "--version",
})
_LINUX_TOP_VALUE_LONGS = frozenset({
    "--iterations", "--delay", "--pid", "--user", "--filter-only-euser", "--filter-any-user",
    "--sort-override", "--scale-summary-mem", "--scale-task-mem",
})
_DARWIN_TOP_BOOL_OPTS = frozenset({"-a", "-d", "-e", "-F", "-f", "-h", "-R", "-r", "-S", "-u", "-x"})
_DARWIN_TOP_SHORT_VALUE_OPTS = frozenset({"-l", "-n", "-s", "-o", "-O", "-p", "-U", "-i", "-c"})
_DARWIN_TOP_VALUE_OPTS = _DARWIN_TOP_SHORT_VALUE_OPTS | frozenset({"-pid", "-user", "-stats", "-ncols"})


def _parse_top_iterations(val: str) -> bool:
    return _parse_positive_timeout(val, True) and int(val) <= MAX_TOP_ITERATIONS


def _top_is_batch(args: List[str]) -> bool:
    """按运行平台严格判定 `top` 批处理模式（Linux: `-b/--batch` + `-n/--iterations`；macOS: `-l`；未知选项或其他平台 fail-closed）。"""
    clean = _strip_redirect_tokens(args)
    if sys.platform.startswith("linux"):
        has_b = False
        valid_n = False
        i = 0
        while i < len(clean):
            a = clean[i]
            if a.startswith("--"):
                if a == "--":
                    return False
                opt, eq, val = a.partition("=")
                if opt == "--width":
                    if eq:
                        if val:
                            if not val.isdigit():
                                return False
                            i += 1
                        elif i + 1 < len(clean) and clean[i + 1].isdigit():
                            i += 2
                        else:
                            return False
                    elif i + 1 < len(clean) and clean[i + 1] == "=":
                        if i + 2 >= len(clean) or not clean[i + 2].isdigit():
                            return False
                        i += 3
                    elif i + 1 < len(clean) and clean[i + 1].startswith("="):
                        if not clean[i + 1][1:].isdigit():
                            return False
                        i += 2
                    elif i + 1 < len(clean) and clean[i + 1].isdigit():
                        i += 2
                    else:
                        i += 1
                    continue
                if opt in _LINUX_TOP_BOOL_LONGS:
                    if eq:
                        return False
                    if opt == "--batch":
                        has_b = True
                    i += 1
                    continue
                if opt in _LINUX_TOP_VALUE_LONGS:
                    if not eq:
                        if i + 1 >= len(clean):
                            return False
                        val = clean[i + 1]
                        i += 2
                    else:
                        i += 1
                    if not val:
                        return False
                    if opt == "--iterations":
                        if not _parse_top_iterations(val):
                            return False
                        valid_n = True
                    continue
                return False
            if a.startswith("-") and len(a) > 1:
                flags = a[1:]
                advance = 1
                for pos, ch in enumerate(flags):
                    if ch == "b":
                        has_b = True
                    elif ch == "n":
                        rest = flags[pos + 1 :]
                        if rest:
                            val = rest
                        else:
                            if i + 1 >= len(clean):
                                return False
                            val = clean[i + 1]
                            advance = 2
                        if not _parse_top_iterations(val):
                            return False
                        valid_n = True
                        break
                    elif ch == "w":
                        rest = flags[pos + 1 :]
                        if rest:
                            if rest == "=":
                                if i + 1 >= len(clean) or not clean[i + 1].isdigit():
                                    return False
                                advance = 2
                            elif rest.startswith("="):
                                if not rest[1:].isdigit():
                                    return False
                            elif not rest.isdigit():
                                return False
                        elif i + 1 < len(clean):
                            nxt = clean[i + 1]
                            if nxt == "=":
                                if i + 2 >= len(clean) or not clean[i + 2].isdigit():
                                    return False
                                advance = 3
                            elif nxt.startswith("="):
                                if not nxt[1:].isdigit():
                                    return False
                                advance = 2
                            elif nxt.isdigit():
                                advance = 2
                        break
                    elif ch in _LINUX_TOP_VALUE_SHORTS:
                        if not flags[pos + 1 :]:
                            if i + 1 >= len(clean):
                                return False
                            advance = 2
                        break
                    elif ch not in _LINUX_TOP_BOOL_SHORTS:
                        return False
                i += advance
                continue
            return False
        return has_b and valid_n

    if sys.platform != "darwin":
        return False

    valid_l = False
    i = 0
    while i < len(clean):
        a = clean[i]
        if a in _DARWIN_TOP_BOOL_OPTS:
            i += 1
            continue
        if a in _DARWIN_TOP_VALUE_OPTS:
            if i + 1 >= len(clean):
                return False
            if a == "-l":
                if not _parse_top_iterations(clean[i + 1]):
                    return False
                valid_l = True
            i += 2
            continue
        if len(a) > 2 and a[:2] in _DARWIN_TOP_SHORT_VALUE_OPTS:
            if a[:2] == "-l":
                if not _parse_top_iterations(a[2:]):
                    return False
                valid_l = True
            i += 1
            continue
        return False
    return valid_l


def _check_network_timeout(cmd: str, args: List[str], has_timeout_wrapper: bool) -> Optional[Decision]:
    if has_timeout_wrapper:
        return None
    if cmd in ("ssh", "scp"):
        return _deny(f"远程命令 `{cmd}` 必须在外层加硬超时（如 `gtimeout` 或 `timeout`）（§2）。", "network.timeout", "network")
    spec = _NET_TIMEOUT_SPECS.get(cmd)
    if spec is None:
        return None
    shorts, longs, msg = spec
    integer_only = cmd == "ping"
    valid: Optional[bool] = None
    n = len(args)
    i = 0
    while i < n:
        a = args[i]
        if a == "--":
            break
        if a in shorts or a in longs:
            valid = i + 1 < n and _parse_positive_timeout(args[i + 1], integer_only)
            i += 2
            continue
        matched = False
        for s in shorts:
            if a.startswith(s) and len(a) > len(s):
                valid = _parse_positive_timeout(a[len(s):], integer_only)
                matched = True
                break
        if not matched:
            for l in longs:
                if a.startswith(l + "="):
                    valid = _parse_positive_timeout(a[len(l) + 1:], integer_only)
                    break
        i += 1
    return None if valid else _deny(msg, "network.timeout", "network")


RELEASE_VALUE_FLAGS = {
    "kubectl": {
        "-n", "--namespace", "--context", "--kubeconfig", "-f", "--filename",
        "-l", "--selector", "--field-selector", "--server",
    },
    "helm": {"-n", "--namespace", "--kube-context", "--kubeconfig"},
    "aws": {"--profile", "--region", "--output", "--query", "--endpoint-url"},
    "docker": {"-H", "--host", "--context", "--config"},
    "terraform": {"-chdir", "-var", "-var-file", "-target", "-lock-timeout", "-parallelism"},
    "pulumi": {"-s", "--stack", "-C", "--cwd"},
    "npm": {"--registry", "--tag", "--access", "--otp", "--userconfig"},
    "yarn": {"--registry", "--tag", "--access", "--otp"}, "pnpm": {"--registry", "--tag", "--access", "--otp"},
}


def _positionals(args: List[str], value_flags: set) -> List[str]:
    """忽略选项及其取值，返回位置参数（如 `kubectl -n prod delete` 中的 `delete`）。"""
    out: List[str] = []
    i = 0
    while i < len(args):
        arg = args[i]
        if arg == "--":
            out.extend(item for item in args[i + 1 :] if not item.startswith("-"))
            break
        if arg in value_flags and i + 1 < len(args):
            i += 2
            continue
        if arg.startswith("-"):
            i += 1
            continue
        out.append(arg)
        i += 1
    return out


def _is_dry_run(args: List[str]) -> bool:
    """`--dry-run=none` 会真正执行，只有裸开关与 client/server/true 才免确认。"""
    return any(
        arg == "--dry-run" or arg in ("--dry-run=client", "--dry-run=server", "--dry-run=true")
        for arg in args
    )


def _check_release_action(base: str, args: List[str]) -> Optional[Decision]:
    """发布、镜像推送与云资源销毁属不可逆对外操作，须确认。"""
    if _is_dry_run(args):
        return None
    positional = _positionals(args, RELEASE_VALUE_FLAGS.get(base, set()))
    if base == "docker" and (
        positional[:2] in (["system", "prune"], ["volume", "prune"], ["image", "prune"], ["builder", "prune"])
        or (positional[:1] == ["rmi"] and any(a in ("-f", "--force") or (a.startswith("-") and not a.startswith("--") and "f" in a[1:]) for a in args))
    ):
        return _ask(f"`docker {' '.join(positional[:2])}` 会批量或强制删除本地镜像/卷，请确认（§1）。", "infra.prune", "infra")

    publish = (
        (base in ("npm", "yarn", "pnpm", "cargo") and positional[:1] == ["publish"])
        or (base == "twine" and positional[:1] == ["upload"])
        or (base in ("gem", "docker") and positional[:1] == ["push"])
    )
    if publish:
        return _ask(f"`{base} {' '.join(positional[:2])}` 属不可逆对外操作，请确认（§1/§7）。", "publish.registry", "publish")

    destroy = (
        (base in ("terraform", "kubectl", "helm", "pulumi") and positional[:1] in (["destroy"], ["delete"], ["uninstall"]))
        or (base == "aws" and (
            positional[:2] in (["ec2", "terminate-instances"], ["rds", "delete-db-instance"], ["s3", "rb"], ["cloudformation", "delete-stack"])
            or (positional[:2] == ["s3", "rm"] and "--recursive" in args)
        ))
    )
    if destroy:
        return _ask(f"`{base} {' '.join(positional[:2])}` 会销毁基础设施资源，请确认（§1）。", "infra.destroy", "infra")
    return None


PATTERN_VALUE_OPTS = {"-e", "--regexp", "-f", "--file", "--expression"}


def _env_file_arg(base: str, args: List[str]) -> Optional[str]:
    """Return the first `.env*` path argument, skipping explicit pattern/script options."""
    if base not in ENV_SEARCH_CMDS:
        return next((arg for arg in args if ENV_FILE_RE.search(arg)), None)
    candidates: List[str] = []
    pattern_given = False
    index = 0
    while index < len(args):
        arg = args[index]
        if REDIRECT_TOKEN_RE.fullmatch(arg):
            index += 2
            continue
        if REDIRECT_PREFIX_RE.match(arg):
            index += 1
            continue
        if arg in PATTERN_VALUE_OPTS:
            pattern_given = True
            index += 2  # 选项与其后的模式/脚本值都不是路径
            continue
        if ATTACHED_PATTERN_RE.match(arg):
            pattern_given = True
            index += 1
            continue
        candidates.append(arg)
        index += 1
    if not pattern_given:
        for position, arg in enumerate(candidates):
            if not arg.startswith("-"):
                del candidates[position]  # 首个位置参数是模式/脚本，不是文件
                break
    return next((arg for arg in candidates if ENV_FILE_RE.search(arg)), None)


def _double_bracket_end(text: str, start: int) -> int:
    """Return the offset after the quote-aware `]]` closing a `[[ ... ]]` test expression."""
    index, length = start + 2, len(text)
    while index < length:
        atom = _scan_quoted_atom(text, index)
        if atom is not None:
            index = atom[1]
            continue
        if text.startswith("]]", index):
            before = index == 0 or text[index - 1].isspace() or text[index - 1] in ";|&()<>"
            after = index + 2
            if before and (after >= length or text[after].isspace() or text[after] in ";|&()<>#"):
                return after
        index += 1
    return length


def _mask_process_substitutions(text: str) -> str:
    """把 `<(...)` / `>(...)` 压成 `S`，免得它的右括号被当成命令组或 case 标签的闭合。"""
    out: List[str] = []
    index = 0
    length = len(text)
    while index < length:
        ch = text[index]
        if ch in "<>" and text.startswith("(", index + 1):
            end, closed = _scan_balanced(text, index + 2, "(", ")")
            out.append("S")
            index = end if closed else length
            continue
        out.append(ch)
        index += 1
    return "".join(out)


def _test_command_position(prefix: str) -> bool:
    """`[[` 之前是否处于能出现条件表达式的命令位置。

    只有控制前缀（`if`/`while`/`!`/`time -p`…）或命令组/`case` 标签闭合后的命令位置才是；
    `ifwhile` 这类只是以关键字开头的命令名、进程替换 `<(...)` 都不算（`< .env` 在那里是真实重定向）。
    """
    if not prefix or CONTROL_PREFIX_ONLY_RE.fullmatch(prefix):
        return True
    masked = _mask_process_substitutions(_mask_substitutions(_mask_quotes(prefix)))
    masked = re.sub(r"\\.", "  ", masked).rstrip()
    # 掩码后替换/进程替换都已是占位符；剩下以 `)` 结尾且没有语句级分隔符，只可能是
    # 命令组或 case 标签的闭合（同一语句里 `;`/`&&` 之后不会紧跟 `[[`）。
    return masked.endswith(")") and not re.search(r"[;&]", masked)


def _env_redirect_target(text: str) -> Optional[str]:
    """返回引号外首个读取 `.env*` 的输入重定向目标；heredoc/fd 复制不算，`<>` 按读取处理。"""
    index, length = 0, len(text)
    while index < length:
        atom = _scan_quoted_atom(text, index)
        if atom is not None:
            index = atom[1]
            continue
        ch = text[index]
        if text.startswith("$(", index) or (ch in "<>" and text.startswith("(", index + 1)):
            index, _ = _scan_balanced(text, index + 2, "(", ")")
            continue
        if ch == "`":
            end_bt, closed_bt = _scan_backtick_end(text, index + 1)
            index = end_bt if closed_bt else index + 1
            continue
        prefix = text[:index].strip()
        if text.startswith("[[", index) and _test_command_position(prefix):
            index = _double_bracket_end(text, index)
            continue
        if ch == "<":
            j = index + 1
            if j < length and text[j] == "<":
                while j < length and text[j] == "<":
                    j += 1
                index = j
                continue
            if j < length and text[j] == "&":
                index = j + 1
                continue
            if j < length and text[j] == ">":
                j += 1
            while j < length and text[j].isspace():
                j += 1
            chars: List[str] = []
            while j < length:
                c = text[j]
                if c.isspace() or c in ";|&<>()":
                    break
                if text.startswith("$'", j):
                    end, closed = _scan_ansi_c_quote(text, j + 2)
                    inner = text[j + 2 : end - 1] if closed else text[j + 2 : end]
                    chars.append(_decode_ansi_c_inner(inner, strict_unicode=True))
                    j = end
                    continue
                if c == "$" and j + 1 < length and text[j + 1] == '"':
                    j += 1
                    c = '"'
                if c in "'\"":
                    quote = c
                    j += 1
                    while j < length and text[j] != quote:
                        if quote == '"' and text[j] == "\\" and j + 1 < length:
                            nxt = text[j + 1]
                            if nxt in "\r\n":
                                j += 2
                                if nxt == "\r" and j < length and text[j] == "\n":
                                    j += 1
                                continue
                            chars.append(nxt)
                            j += 2
                            continue
                        chars.append(text[j])
                        j += 1
                    if j < length:
                        j += 1
                    continue
                if c == "\\" and j + 1 < length:
                    nxt = text[j + 1]
                    if nxt in "\r\n":
                        j += 2
                        if nxt == "\r" and j < length and text[j] == "\n":
                            j += 1
                        continue
                    chars.append(nxt)
                    j += 2
                    continue
                chars.append(c)
                j += 1
            target = "".join(chars)
            if target and ENV_FILE_RE.search(target):
                return target
            index = j if j > index else index + 1
            continue
        index += 1
    return None


def _printenv_dumps(args: List[str]) -> bool:
    if any(arg in ("--help", "-h", "--version") for arg in args):
        return False
    return all(arg.startswith("-") for arg in _strip_redirect_tokens(args))


def _env_filter_grep_pattern(args: List[str]) -> Optional[str]:
    """env 下游 grep 必须只带安全选项并严格匹配单个非敏感变量 `^NAME=`。"""
    tokens = _strip_redirect_tokens(args)
    pattern: Optional[str] = None
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        if tok == "--":
            rest = tokens[i + 1 :]
            if len(rest) != 1 or pattern is not None:
                return None
            pattern = rest[0]
            i = n
            break
        if tok in ("-e", "--regexp"):
            if pattern is not None or i + 1 >= n:
                return None
            pattern = tokens[i + 1]
            i += 2
            continue
        if tok.startswith("--regexp="):
            if pattern is not None:
                return None
            pattern = tok[len("--regexp=") :]
            i += 1
            continue
        if tok.startswith("--"):
            if "=" in tok or tok[2:] not in _GREP_ALLOWED_LONG:
                return None
            i += 1
            continue
        if tok.startswith("-") and tok != "-":
            flags = tok[1:]
            j = 0
            consumed_next = False
            bad = False
            while j < len(flags):
                ch = flags[j]
                if ch == "e":
                    if pattern is not None:
                        return None
                    rest = flags[j + 1 :]
                    if rest:
                        pattern = rest
                    else:
                        if i + 1 >= n:
                            return None
                        pattern = tokens[i + 1]
                        consumed_next = True
                    break
                if ch not in _GREP_ALLOWED_SHORT:
                    bad = True
                    break
                j += 1
            if bad:
                return None
            i += 2 if consumed_next else 1
            continue
        if pattern is not None:
            return None
        pattern = tok
        i += 1
    if pattern is None or "\n" in pattern or "\r" in pattern:
        return None
    m = _ENV_FILTER_NAME_RE.fullmatch(pattern)
    if m is None:
        return None
    if _ENV_SENSITIVE_NAME_RE.search(m.group(1)):
        return None
    return pattern


def _env_dump_is_safely_filtered(pipe_segments: List[str], seg_idx: int) -> bool:
    """env/printenv 全量转储能否因严格单变量 grep 过滤而放行（禁止写 stdout、wrapper 与 -0）。"""
    if seg_idx + 1 >= len(pipe_segments):
        return False
    upstream = pipe_segments[seg_idx]
    if _has_stdout_redirect(upstream):
        return False
    upstream_tokens = _strip_redirect_tokens(_tokenize(upstream))
    idx = 0
    while idx < len(upstream_tokens) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*=.*", upstream_tokens[idx]):
        if "$" in upstream_tokens[idx] or "`" in upstream_tokens[idx]:
            return False
        idx += 1
    if idx >= len(upstream_tokens):
        return False
    cmd = upstream_tokens[idx]
    if cmd not in ("env", "printenv"):
        return False
    args_up = upstream_tokens[idx + 1:]
    if any("$" in tok or "`" in tok for tok in args_up):
        return False
    if cmd == "printenv":
        if args_up:
            return False
    else:
        def _clean_value(value: str) -> bool:
            return bool(value) and not value.startswith("-") and "$" not in value and "`" not in value

        k = 0
        while k < len(args_up):
            tok = args_up[k]
            if tok in ("-i", "--ignore-environment"):
                k += 1
                continue
            if tok == "--":
                if k != len(args_up) - 1:
                    return False
                break
            if tok in ("-u", "--unset", "-C", "--chdir"):
                if k + 1 >= len(args_up) or not _clean_value(args_up[k + 1]):
                    return False
                k += 2
                continue
            if tok.startswith("-u") and len(tok) > 2:
                if not _clean_value(tok[2:]):
                    return False
                k += 1
                continue
            if tok.startswith("--unset="):
                if not _clean_value(tok[len("--unset="):]):
                    return False
                k += 1
                continue
            if tok.startswith("-C") and len(tok) > 2:
                if not _clean_value(tok[2:]):
                    return False
                k += 1
                continue
            if tok.startswith("--chdir="):
                if not _clean_value(tok[len("--chdir="):]):
                    return False
                k += 1
                continue
            if re.match(r"[A-Za-z_][A-Za-z0-9_]*=", tok):
                k += 1
                continue
            return False
    downstream = pipe_segments[seg_idx + 1 :]
    for seg in downstream:
        if _has_stdout_redirect(seg):
            return False
    for offset, seg in enumerate(downstream):
        tokens = _strip_redirect_tokens(_tokenize(seg))
        start = 0
        while start < len(tokens) and _ENV_CLEAN_ENV_ASSIGN_RE.match(tokens[start]):
            start += 1
        tokens = tokens[start:]
        if not tokens:
            return False
        cmd = os.path.basename(tokens[0])
        if offset == 0:
            if cmd not in ("grep", "egrep"):
                return False
            if _env_filter_grep_pattern(tokens[1:]) is None:
                return False
        elif cmd not in _ENV_SAFE_TAILS:
            return False
    return True


def _ledger_extend(base: str, args: List[str]) -> bool:
    """识别 `ledger.py extend`（直接执行或经解释器调用）。"""
    # 重定向不是位置参数，不能让它把子命令挤出首位：操作符 `2>` 与 `>` 带空格时
    # 目标路径是独立 token，要连它一起跳过（与同文件其他重定向处理一致）。
    tokens = _strip_redirect_tokens(args)
    if base.startswith("python"):
        while tokens and tokens[0].startswith("-"):
            flag = tokens.pop(0)
            if flag == "--":
                break
            option = flag.split("=", 1)[0]
            if option in ("--help", "--version", "--help-env", "--help-xoptions", "--help-all",):
                return False
            if option == "--check-hash-based-pycs" and "=" not in flag and tokens:
                tokens.pop(0)
                continue
            if flag.startswith("--"):
                if "=" in flag:
                    continue
                # 未知取值型长选项可能消费下一个非选项参数；保守跳过它，
                # 但若下一个就是 ledger.py extend，则直接识别为脚本调用。
                if tokens and not tokens[0].startswith("-"):
                    if (
                        os.path.basename(tokens[0]) == LEDGER_SCRIPT_NAME
                        and len(tokens) > 1
                        and tokens[1] == "extend"
                    ):
                        return True
                    tokens.pop(0)
                continue
            if flag == "-":
                continue
            pos = 0
            flags = flag[1:]
            stop_options = False
            while pos < len(flags):
                ch = flags[pos]
                if ch in "hV":
                    return False
                if ch == "m":
                    rest = flags[pos + 1 :]
                    if rest:
                        module = rest
                    elif tokens:
                        module = tokens.pop(0)
                    else:
                        return False
                    return (module.split(".")[-1] == "ledger" and bool(tokens) and tokens[0] == "extend")
                if ch in "XWQ":
                    if not flags[pos + 1 :] and tokens:
                        tokens.pop(0)
                    break
                if ch == "c":
                    stop_options = True
                    break
                pos += 1
            if stop_options:
                break
        if not tokens or os.path.basename(tokens[0]) != LEDGER_SCRIPT_NAME:
            return False
        tokens = tokens[1:]
    elif os.path.basename(base) != LEDGER_SCRIPT_NAME:
        return False
    return bool(tokens) and tokens[0] == "extend"


def _inline_code_hit(base: str, args: List[str]) -> bool:
    """解释器命令的任一参数是否直接包含 `.env` 文件或敏感凭据路径（只做字面量预筛）。

    不为 `-c`/`-e`/`-p` 维护开关簇与紧贴写法的解析：代码串、文件名、选项值一并当
    “可能的代码”扫，代价是 `python3 -m venv .env` 这类极少数命令会多问一次。
    """
    if not (base.startswith("python") or base in ("node", "nodejs")):
        return False
    return any(
        SENSITIVE_DIR_RE.search(arg)
        or CREDENTIAL_DIR_LITERAL_RE.search(arg)
        or INLINE_ENV_LITERAL_RE.search(arg)
        for arg in args
    )


# DSH 的 shell-env 保留内置变量：每次 bash 调用都注入当前进程的 process.execPath。
# dsh-doc 的 ASAR 只读查询模板直接用 `"$DSH_NODE_EXECUTABLE"` 作命令词；它指向 DSH
# 托管的可执行文件，不需要像任意 `$CMD` 那样逐次确认。只信任原样展开：同一条命令里
# 出现裸变量名（可被赋值/read/覆盖，或被脚本引用）时仍按动态命令确认。
DSH_NODE_ENV_VAR = "DSH_NODE_EXECUTABLE"
DSH_NODE_COMMAND_WORDS = ("$DSH_NODE_EXECUTABLE", "${DSH_NODE_EXECUTABLE}")


def _dsh_node_tainted(command: str) -> bool:
    """True when the text may assign/override DSH_NODE_EXECUTABLE: literal or quote/backslash
    split assignment, indirect prefix (`A=DSH_NODE_; B=EXECUTABLE`), or a variable writer
    (`printf -v`, `export`/`declare`/`typeset`/`local`/`readonly`, `read`) whose target name is
    dynamic (`$A$B`), or a nested quoted script containing any of the above.  Only the trusted
    `$DSH_NODE_EXECUTABLE` / `${DSH_NODE_EXECUTABLE}` command-word expansions are removed
    before checking for the `DSH_NODE_` prefix."""
    unquoted = re.sub(r'["\'\\]', "", command)
    rest = re.sub(r"\$\{DSH_NODE_EXECUTABLE\}|\$DSH_NODE_EXECUTABLE\b", "", unquoted)
    if "DSH_NODE_" in rest:
        return True
    for stmt in re.split(r"[;&|\n()]+", rest):
        tokens = stmt.split()
        idx = 0
        while idx < len(tokens) and "=" in tokens[idx] and not tokens[idx].startswith("-"):
            idx += 1
        if idx >= len(tokens):
            continue
        head, args = tokens[idx], tokens[idx + 1 :]
        if head in ("export", "declare", "typeset", "local", "readonly"):
            names = [arg.split("=", 1)[0] for arg in args if not arg.startswith("-")]
            if any("$" in name or "`" in name for name in names):
                return True
        elif head == "read":
            names = [arg for arg in args if not arg.startswith("-") and arg != "<" and not arg.startswith("<")]
            if any("$" in name or "`" in name for name in names):
                return True
        elif head == "printf":
            for pos, arg in enumerate(args):
                if arg == "-v" and pos + 1 < len(args) and ("$" in args[pos + 1] or "`" in args[pos + 1]):
                    return True
    return False


def _trusted_dsh_node_command(
    base: str, command: str, tokens: List[str], *, trust_allowed: bool,
) -> bool:
    if not trust_allowed or base not in DSH_NODE_COMMAND_WORDS:
        return False
    # 命令词之前的任何前缀（如 env "$A$B=/bin/rm"）的变量名不得含变量展开或命令替换；
    # 赋值值里的 `$HOME` 等不影响变量名，允许保留以减少对合法模板的误伤。
    for tok in tokens:
        if tok.strip("\"'") == base:
            break
        name_part = tok.split("=", 1)[0]
        if "$" in name_part or "`" in name_part:
            return False
    return not _dsh_node_tainted(command)


def _shell_c_scripts(args: List[str], *, su: bool = False, fish: bool = False) -> List[str]:
    """Extract getopt-style `-c` command strings without confusing long options or option values.

    `fish=True` additionally recognizes fish's `--command`/`--command=` forms.
    """
    scripts: List[str] = []
    value_options = {"s"} if su else {"o", "O"}
    index = 0
    while index < len(args):
        arg = args[index]
        index += 1
        if arg == "--":
            break
        if arg.startswith("--"):
            if (su or fish) and arg == "--command":
                if index < len(args):
                    scripts.append(args[index])
                    index += 1
            elif (su or fish) and arg.startswith("--command="):
                scripts.append(arg.split("=", 1)[1])
            elif not su and arg in {"--rcfile", "--init-file"} and index < len(args):
                index += 1
            continue
        if not arg.startswith("-") or arg == "-":
            if not su:
                break
            continue
        flags = arg[1:]
        pos = 0
        while pos < len(flags):
            ch = flags[pos]
            if ch == "c":
                rest = flags[pos + 1 :]
                if rest:
                    scripts.append(rest)
                elif index < len(args):
                    script = args[index]
                    index += 1
                    if script == "--" and index < len(args):
                        script = args[index]
                        index += 1
                    scripts.append(script)
                break
            if ch in value_options:
                if not flags[pos + 1 :] and index < len(args):
                    index += 1
                break
            pos += 1
        if scripts and not su:
            break
    return scripts


def _stage_command_bases(seg: str) -> set:
    """一个管道阶段里会执行到的所有命令名（递归剥组外壳，拆 `&&`/`||`/`;`/`&`）。"""
    bases: set = set()
    stack = [seg]
    while stack:
        text = stack.pop().strip()
        if not text:
            continue
        group = _split_group(text)
        if group is not None:
            _head, inner, tail = group
            stack.append(inner)
            if tail.strip():
                stack.append(tail)
            continue
        text = text.rstrip(";").strip()
        if not text:
            continue
        parts = _split_outside_quotes(text, ("&&", "||", ";", "&", "\n"))
        if len(parts) > 1:
            stack.extend(parts)
            continue
        for sub in parts:
            sub = sub.strip().rstrip(";").strip()
            if not sub:
                continue
            toks = _tokenize(sub)
            if not toks:
                continue
            base, _args, _has_timeout, _env_dump, unparsed = _unwrap_prefixes(toks)
            if unparsed or not base:
                continue
            bases.add(os.path.basename(base))
    return bases


def _pipeline_downloads_to_shell(pipe_segments: List[str]) -> bool:
    stages = [_stage_command_bases(seg) for seg in pipe_segments]
    for i in range(len(stages)):
        if stages[i] & {"curl", "wget"}:
            for j in range(i + 1, len(stages)):
                if stages[j] & _PIPE_SHELL_TARGETS:
                    return True
    return False


def evaluate_command(
    cmd: str, cwd: str, check_stdin: bool = True, report_fix: bool = True, tilde_known: bool = True,
    pending_audits: Optional[List[Tuple[Decision, str, str]]] = None, _depth: int = 0,
    _ctx: Optional[_EvalContext] = None, _force_ask_rules: Optional[List[str]] = None,
    _dsh_trust_tainted: bool = False,
) -> Optional[Decision]:
    """Evaluate a shell command; returns a Decision (deny | force_ask) or None.

    `check_stdin=False` is used for commands whose stdin is the shell's own (command substitution),
    where the outer `</dev/null` does not apply; only deny / force_ask rules are enforced there.
    `report_fix=False` 用于递归进来的内层片段（子 shell、`sh -c`、`$(...)`）：那里拼出的修复命令只是
    内层片段，拿它替换整条命令会丢掉外层包装（`bash -c '…'`、`echo $(…)`），因此不附 `fixed_command`。
    `tilde_known=False` 表示外层已改写 HOME 或换用户执行，`~` 不再静态展开，递归片段继承该标记。
    `pending_audits` 收集 `confirm_exempt` 的审计记录；由 evaluate_payload 在最终允许执行时统一落盘。
    `_force_ask_rules` 收集本次评估里所有未被豁免的 force_ask 规则（含嵌套片段），由顶层请求统一附着。
    `_depth` 限制嵌套评估深度（超过 `MAX_EVAL_DEPTH` fail-closed）；`_ctx` 在一次请求的递归间共享
    6s 预算与只读缓存。
    """
    _ctx = _ctx or _EvalContext()
    if _depth > MAX_EVAL_DEPTH:
        return _ask("命令嵌套过深无法静态确认，请确认（§3）。", "wrapper.recursion_limit", "wrapper")
    stripped = cmd.strip()
    if not stripped:
        return None
    tilde_known = tilde_known and not _tilde_expansion_shadowed(stripped)
    # DSH_NODE_EXECUTABLE 信任必须来自完整的顶层上下文：嵌套递归（子 shell、命令组、
    # $()/进程替换、bash -c）继承外层污点标记；外层任何可能改写该变量的文本都会
    # 让内层不再归一为 node（否则 `DSH_NODE_EXECUTABLE=/bin/rm bash -c '...'` 可绕过）。
    dsh_trust_tainted = _dsh_trust_tainted or _dsh_node_tainted(stripped)

    secret_hit = scan_secrets([stripped], "命令行参数", "secret.command", "secret")
    if secret_hit:
        return secret_hit

    body_stripped, unquoted_heredoc_bodies, kept_line_starts = _strip_heredoc_bodies(stripped)
    statements = _split_outside_quotes(body_stripped, ("&&", "||", "&", ";", "\n"))
    compound_structure = _compound_structure(statements)
    in_case_at = compound_structure[3]
    statement_spans: List[Tuple[int, int]] = []
    _body_pos = 0
    for _stmt in statements:
        _body_start = body_stripped.find(_stmt, _body_pos)
        if _body_start < 0:
            _body_start = _body_pos
        statement_spans.append((_body_start, _body_start + len(_stmt)))
        _body_pos = _body_start + len(_stmt)
    branch_before = [False] * len(statements)
    _prev_nonempty = None
    for _i, _stmt in enumerate(statements):
        if not _strip_comments(_stmt).strip():
            continue
        if _prev_nonempty is not None:
            _gap = body_stripped[statement_spans[_prev_nonempty][1] : statement_spans[_i][0]]
            branch_before[_i] = bool(re.search(r";;|;&", _strip_comments(_gap)))
        _prev_nonempty = _i

    # 各语句在原文中的起点：豁免不成立时用它拼出「只改这一处的完整命令」。
    # 无 heredoc 时 body_stripped 与原文等长，直接在它上面定位；有 heredoc 时按保留行映射回原文，
    # 不复用正文里的同名文本（那会把 </dev/null 插进正文，而不是真正要修的语句）。
    fix_base = body_stripped if body_stripped == stripped else stripped
    offsets: List[int] = []
    _pos = 0
    if body_stripped == stripped:
        for stmt in statements:
            _start = fix_base.find(stmt, _pos)
            offsets.append(_start)
            if _start >= 0:
                _pos = _start + len(stmt)
    else:
        out_line_starts: List[int] = []
        _out_pos = 0
        for _line in body_stripped.split("\n"):
            out_line_starts.append(_out_pos)
            _out_pos += len(_line) + 1
        _pos = 0
        for stmt in statements:
            _out_start = body_stripped.find(stmt, _pos)
            if _out_start < 0:
                offsets.append(-1)
                continue
            line_index = bisect_right(out_line_starts, _out_start) - 1
            _start = kept_line_starts[line_index] + (_out_start - out_line_starts[line_index])
            if fix_base[_start : _start + len(stmt)] != stmt:
                _start = -1
            offsets.append(_start)
            _pos = _out_start + len(stmt)

    best: Optional[Decision] = None
    # `stdin.pipe_truncated` 是写法错误（直接 deny，可附整条 fixed_command），但仍走低优先级通道：
    # 命中真安全/破坏性确认时只追加提示，不抢规则身份。
    weak: Optional[Decision] = None

    def merge_weak(decision: Optional[Decision]) -> Optional[Decision]:
        """统一在最终判定上保留弱提示，避免 early return 丢掉 pipe 截断修复建议。"""
        if decision is None or weak is None or "管道非首段" in decision.reason:
            return decision
        return decision._replace(reason=f"{decision.reason} 另：{weak.reason}")

    def record(decision: Optional[Decision]) -> None:
        nonlocal best, weak
        if decision is None:
            return
        if decision.rule_id == "stdin.pipe_truncated":
            if weak is None:
                weak = decision
            return
        decision = _apply_confirm_exempt(decision, stripped, cwd, pending_audits, ctx=_ctx)
        if decision is None:
            return
        if decision.decision == "force_ask" and _force_ask_rules is not None:
            _force_ask_rules.append(decision.rule_id)
        if decision.decision == "deny" or best is None:
            best = decision
        elif (
            best.decision == "force_ask"
            and decision.decision == "force_ask"
            and best.category == "wrapper"
            and decision.category != "wrapper"
        ):
            # 具体操作（rm/git/credential/network）优先于泛化 wrapper 提示，避免
            # 动态命令词抢走真正应告知用户的规则身份。
            best = decision

    def eval_nested(
        nested_cmd: str, *, nested_check_stdin: bool = False, nested_tilde_known: Optional[bool] = None,
    ) -> bool:
        """递归评估内层片段并记录结果；返回当前 best 是否已为 deny。"""
        record(
            evaluate_command(
                nested_cmd,
                cwd=cwd,  # 自由变量动态捕获，严禁默认参数绑定
                check_stdin=nested_check_stdin, report_fix=False,
                tilde_known=tilde_known if nested_tilde_known is None else nested_tilde_known,
                pending_audits=pending_audits, _depth=_depth + 1, _ctx=_ctx, _force_ask_rules=_force_ask_rules,
                _dsh_trust_tainted=dsh_trust_tainted,
            )
        )
        return best is not None and best.decision == "deny"

    def scan_group_fragment(fragment: str) -> bool:
        """Scan a group's head/tail for executed substitutions and literal sensitive paths."""
        audit_start = len(pending_audits) if pending_audits is not None else 0
        probe = _strip_single_quotes(fragment)
        for sub in _iter_substitutions(probe) + _iter_process_substitutions(probe):
            if _ctx.remaining() <= 0:
                record(_budget_exceeded())
                return False
            if eval_nested(sub):
                return False

        # An executed substitution may itself contain the sensitive path; its recursive
        # evaluation already recorded it. Avoid logging the same exempted path twice.
        already_logged = pending_audits is not None and any(
            item[0].rule_id == "credential.dir"
            for item in pending_audits[audit_start:]
        )
        if not already_logged and _has_credential_path(fragment, cwd=cwd, tilde_known=tilde_known):
            record(_ask("命令涉及敏感凭据目录（如 `.ssh`/`.aws`/`.gnupg`），须由用户明确授权（§3）。", "credential.dir", "credential",))
        return True

    # 未加引号定界符的 heredoc 正文仍是数据，只有其中的替换会被执行。
    for heredoc_body in unquoted_heredoc_bodies:
        for inner in _iter_substitutions(heredoc_body):
            if _ctx.remaining() <= 0:
                record(_budget_exceeded())
                return merge_weak(best)
            if eval_nested(inner):
                return merge_weak(best)

    def rewrite_parse_fixed(
        stmt: str, stmt_no_comments: str, parse_stmt: str, parse_start: int, fixed_parse: str,
    ) -> str:
        if not fixed_parse:
            return ""
        if parse_stmt == stmt:
            return fixed_parse
        if _strip_comments(stmt) != stmt:
            return ""
        base = stmt.find(stmt_no_comments)
        if base < 0:
            return ""
        start = base + parse_start
        if stmt[start : start + len(parse_stmt)] != parse_stmt:
            return ""
        return stmt[:start] + fixed_parse + stmt[start + len(parse_stmt) :]

    def record_fragment(fragment: str) -> bool:
        if not fragment:
            return True
        redirect_env = _env_redirect_target(fragment)
        if redirect_env:
            record(_ask(f"读取环境变量文件 `{redirect_env}` 可能暴露凭据，请确认（§4）。", "credential.env_file", "credential",))
        return scan_group_fragment(fragment)

    pending_case_pattern = False
    pending_pattern_prefix = ""
    _token_cache: dict = {}

    def segment_tokens(seg: str) -> List[str]:
        """同一段命令只分词一次（重定向标签预检与主检查共用）；调用方需自行复制再解包。"""
        cached = _token_cache.get(seg)
        if cached is None:
            cached = _tokenize(seg)
            _token_cache[seg] = cached
        return cached

    for stmt_idx, stmt in enumerate(statements):
        if _ctx.remaining() <= 0:
            return merge_weak(_budget_exceeded())
        stmt_no_comments = _strip_comments(stmt).strip()
        if not stmt_no_comments:
            continue

        pending_at_start = pending_case_pattern
        in_case = in_case_at.get(stmt_idx, False)
        # `esac` 本身是 case 的收尾而不是下一个分支模式；否则它会把后面的语句误吞进 pending_pattern_prefix，
        # 导致 `case ... esac; rm -rf ...` 后的命令完全不再被检查。
        at_case_close = re.match(r"^esac(?=$|[\s;&|])", stmt_no_comments) is not None
        expect_pattern = (
            in_case and not at_case_close
            and (pending_at_start or branch_before[stmt_idx] or bool(pending_pattern_prefix))
        )
        parse_stmt = stmt_no_comments
        parse_start = 0
        if pending_pattern_prefix:
            candidate = pending_pattern_prefix + " " + parse_stmt
            part = _strip_case_label_prefix(candidate, leading_paren=True)
            if part is None:
                if not record_fragment(stmt_no_comments):
                    return merge_weak(best)
                pending_pattern_prefix = candidate
                pending_case_pattern = True
                continue
            _prefix, rest = part
            parse_start = len(parse_stmt) - len(rest)
            parse_stmt = rest.lstrip()
            parse_start += len(rest) - len(parse_stmt)
            pending_pattern_prefix = ""
            pending_case_pattern = False
        elif expect_pattern and not _CASE_HEADER_RE.match(parse_stmt):
            part = _strip_case_label_prefix(parse_stmt, leading_paren=True)
            if part is None:
                if not record_fragment(stmt_no_comments):
                    return merge_weak(best)
                pending_pattern_prefix = parse_stmt
                pending_case_pattern = True
                continue
            prefix, rest = part
            parse_start = len(prefix)
            parse_stmt = rest.lstrip()
            parse_start += len(rest) - len(parse_stmt)
            pending_case_pattern = False
        while parse_stmt:
            starts_case = _CASE_HEADER_RE.match(parse_stmt) is not None
            if not starts_case:
                break
            part = _strip_case_label_prefix(parse_stmt, leading_paren=True)
            if part is None:
                pending_case_pattern = True
                break
            prefix, rest = part
            parse_start += len(prefix)
            parse_stmt = rest.lstrip()
            parse_start += len(rest) - len(parse_stmt)
            pending_case_pattern = False

        removed = stmt_no_comments[:parse_start]
        if removed and not record_fragment(removed):
            return merge_weak(best)

        compound_stdin_exempt = _compound_provides_stdin(statements, stmt_idx, compound_structure)

        # 注释不是语法：先剥注释再按管道切，避免注释里的 `|` / `</dev/null` 被当成命令段。
        pipe_segments = _split_outside_quotes(parse_stmt, ("|",))
        if _pipeline_downloads_to_shell(pipe_segments):
            record(_ask("管道把下载内容直接交给 shell 执行，请确认（§1）。", "network.pipe_to_shell", "network"))

        # `</dev/null` 落在管道非首段的输入型命令上，等于把上一段输出丢掉并读到 EOF。
        for seg_idx, seg in enumerate(pipe_segments):
            if _ctx.remaining() <= 0:
                return merge_weak(_budget_exceeded())
            if seg_idx == 0:
                continue
            label = _pipe_redirect_label(seg, segment_tokens(seg))
            if label:
                fixed_stmt = rewrite_parse_fixed(
                    stmt, stmt_no_comments, parse_stmt, parse_start, _drop_late_stage_redirect(parse_stmt),
                )
                start = offsets[stmt_idx] if report_fix else -1
                fixed = (
                    fix_base[:start] + fixed_stmt + fix_base[start + len(stmt) :]
                    if fixed_stmt and start >= 0
                    else ""
                )
                if fixed:
                    hint = f"请改用：`{fixed}`。"
                elif fixed_stmt and report_fix:
                    hint = f"请改用：`{fixed_stmt.strip()}`。"
                else:
                    hint = "请去掉管道非首段的 `</dev/null`，或把它移到管道首段。"
                record(
                    _deny(
                        f"`{label}` 在管道非首段带 `</dev/null`：命令级重定向覆盖管道连接，"
                        "上一段输出被丢弃，命令只会读到空输入（静默空结果）。"
                        f"{hint}", "stdin.pipe_truncated", "stdin",
                    )._replace(fixed_command=fixed)
                )
                break

        for seg_idx, seg in enumerate(pipe_segments):
            if _ctx.remaining() <= 0:
                return merge_weak(_budget_exceeded())
            redirect_env = _env_redirect_target(seg)
            if redirect_env:
                record(_ask(f"读取环境变量文件 `{redirect_env}` 可能暴露凭据，请确认（§4）。", "credential.env_file", "credential",))
            group = _split_group(seg)
            if group is not None:
                head, inner, tail = group
                # 组起点之前（case 主语等）和组外壳之后的重定向/替换仍会执行；head 内的文本
                # 不作为命令本身检查，只检查已执行的替换与敏感凭据路径。
                if not scan_group_fragment(head) or not scan_group_fragment(tail):
                    return merge_weak(best)

                tail_has_stdin = bool(STDIN_REDIRECTION_RE.search(_mask_substitutions(_mask_quotes(tail))))
                group_condition = (re.search(r"(?:^|[\s)])(?:if|while|until)\s*!?\s*$", head) is not None)
                # 条件位命令的 stdin 来自复合命令本身：简单单命令条件沿用基线豁免；
                # 复合条件（`true && read ...`）只在它所属或外层复合命令的收尾重定向了 stdin 时豁免。
                condition_stdin_exempt = group_condition and (
                    not re.search(r"&&|\|\||;", inner)
                    or compound_stdin_exempt
                )
                if eval_nested(
                    inner,
                    nested_check_stdin=(
                        check_stdin
                        and seg_idx == 0
                        and not tail_has_stdin
                        and not condition_stdin_exempt
                        and not compound_stdin_exempt
                    ),
                ):
                    return merge_weak(best)
                continue

            # Hidden commands: `$(...)`、反引号与进程替换先于外层命令执行。
            probe = _strip_single_quotes(seg)
            for inner in _iter_substitutions(probe) + _iter_process_substitutions(probe):
                if eval_nested(inner):
                    return merge_weak(best)

            # 数组赋值 `name=( ... )` 的内容是数据不是命令：只去掉数组内容，其余（赋值名、尾部
            # 命令/重定向）仍按常规规则检查，不把数组元素当命令递归。
            remainder = _array_assignment_remainder(seg)
            if remainder is not None:
                if eval_nested(remainder, nested_check_stdin=check_stdin and seg_idx == 0,):
                    return merge_weak(best)
                continue

            tokens = list(segment_tokens(seg))
            raw_first = tokens[0] if tokens else ""
            head_token = tokens[0].lstrip("({!") if tokens else ""
            condition_stmt = any(
                head_token == keyword or head_token.startswith(keyword + "(")
                for keyword in ("if", "while", "until")
            ) or any(
                # `then while read x` / `do while read x`：语句开头的控制关键字里含条件头，
                # 首个命令词仍属条件位，读的是所在复合命令的 stdin。
                re.match(r"^(?:if|while|until)(?=$|[\s(;&|])", word)
                for word in _leading_compound_keywords(seg)
            )
            base, args, has_timeout, env_dump, env_unparsed = _unwrap_prefixes(tokens)
            if env_unparsed:
                record(
                    _ask("`env -S` 的变量展开/转义无法静态解析，实际命令无法确认，请确认（§3/§4）。", "wrapper.env_split_unparsed", "wrapper",)
                )
            if (env_dump or (base == "printenv" and _printenv_dumps(args))) and not _env_dump_is_safely_filtered(pipe_segments, seg_idx):
                record(_ask("打印全部环境变量（可能含凭据），请确认（§4）。", "credential.env_dump", "credential",))
            if not base:
                continue
            unquoted_tildes = _unquoted_tilde_tokens(seg)
            record(_check_disk_destruction(base, args, cwd))
            record(_check_critical_permissions(base, args, cwd, unquoted_tildes, tilde_known))
            if base == "rm":
                record(_check_rm_critical(args, cwd, unquoted_tildes, tilde_known))
            if best is not None and best.decision == "deny":
                return merge_weak(best)
            # 子命令里的重定向封的是子命令自己的 stdin，不算本段已封闭。
            seg_has_stdin = bool(STDIN_REDIRECTION_RE.search(_mask_substitutions(_mask_quotes(seg))))
            # 命令词本身来自变量/命令替换时无法静态确认实际执行什么；fail-closed 交给用户确认。
            # DSH 注入的 DSH_NODE_EXECUTABLE 只以 `$` 展开出现、且整条命令（含所有嵌套层）
            # 都没有其他可改写该变量的文本时，才等价于受信 node 入口；归一成 node 继续接受
            # 内联凭据等后续检查（见 _trusted_dsh_node_command / _dsh_node_tainted）。
            if _trusted_dsh_node_command(base, stripped, tokens, trust_allowed=not dsh_trust_tainted):
                base = "node"
            elif "$" in base or "`" in base:
                record(_ask("命令词含变量展开或命令替换，实际执行的命令无法静态确认，请确认（§3）。", "wrapper.dynamic_command", "wrapper",))

            # Recursively check `sh -c` / `bash -lc` / `zsh -ec` / `fish -c` inner script.
            if base in SHELL_C_CMDS:
                for script in _shell_c_scripts(args, fish=(base == "fish")):
                    if eval_nested(
                        script, nested_check_stdin=check_stdin and not seg_has_stdin and seg_idx == 0,
                        nested_tilde_known=bool(tilde_known and not QUOTED_TILDE_RE.search(seg)),
                    ):
                        return merge_weak(best)

            if base == "eval":
                eval_args = list(args)
                while eval_args and eval_args[0] == "--":
                    eval_args.pop(0)
                # shell 的 `eval` 把参数按空格拼回一个字符串再重新解析（不是 argv 直传）。
                if eval_nested(
                    " ".join(eval_args), nested_check_stdin=check_stdin and not seg_has_stdin and seg_idx == 0,
                    nested_tilde_known=bool(tilde_known and not QUOTED_TILDE_RE.search(seg)),
                ):
                    return merge_weak(best)
                if best is None and any("$" in a or "`" in a for a in eval_args):
                    record(_ask("`eval` 参数含变量展开或命令替换，实际命令无法静态确认，请确认（§3）。", "wrapper.dynamic_command", "wrapper",))

            if base == "su":
                for script in _shell_c_scripts(args, su=True):
                    if eval_nested(
                        script, nested_check_stdin=check_stdin and not seg_has_stdin and seg_idx == 0,
                        nested_tilde_known=False,
                    ):
                        return merge_weak(best)

            if base in INTERACTIVE_CMDS:
                return merge_weak(
                    _deny(f"禁止执行可能阻塞的交互式命令 `{base}`。请改用非交互替代命令。", "interactive.blocked", "interactive",)
                )

            if base == "top" and not _top_is_batch(args):
                if sys.platform.startswith("linux"):
                    hint = "Linux 请用 `top -b -n 1 </dev/null`"
                elif sys.platform == "darwin":
                    hint = "macOS 请用 `top -l 1 </dev/null`"
                else:
                    hint = "当前平台请改用 `ps` 或外层 `timeout`/`gtimeout`"
                return merge_weak(_deny(f"禁止无批处理参数执行交互式 `top`（{hint}）。", "interactive.top", "interactive",))

            timeout_err = _check_network_timeout(base, args, has_timeout)
            if timeout_err:
                return merge_weak(timeout_err)

            # 预算上限只能由用户授权上调：主代理自己 `ledger.py extend` 等于绕开账本上限。
            if _ledger_extend(base, args):
                record(_ask("`ledger.py extend` 上调设计/审查/尝试预算上限，须由用户授权后执行。", "budget.ledger_extend", "budget",))

            if _inline_code_hit(base, args):
                record(_ask("内联脚本字面量直接涉及 `.env` 或敏感凭据路径，请确认（§3/§4）。", "credential.inline_code", "credential",))

            # 读取 `.env*`（示例/模板文件除外）可能暴露凭据，需确认。
            if base in ENV_READ_CMDS or base in ENV_SEARCH_CMDS:
                env_arg = _env_file_arg(base, args)
                if env_arg:
                    record(_ask(f"读取环境变量文件 `{env_arg}` 可能暴露凭据，请确认（§4）。", "credential.env_file", "credential",))

            seg_tilde_known = tilde_known and not QUOTED_TILDE_RE.search(seg)
            # Stdin check applies only to the head of each pipeline, using that segment's own redirects.
            # 能证明不读 stdin 的命令（带路径参数的 grep/rg/sed、git 只读子命令、pytest 等）不要求封闭。
            if (
                check_stdin
                and seg_idx == 0
                and base not in NO_STDIN_CMDS
                and not condition_stmt
                and not compound_stdin_exempt
            ):
                if not seg_has_stdin and _needs_stdin_closure(base, args, cwd, seg_tilde_known):
                    start = offsets[stmt_idx] if report_fix else -1
                    head_fix = (
                        rewrite_parse_fixed(
                            stmt, stmt_no_comments, parse_stmt, parse_start, _close_head_stage(parse_stmt),
                        )
                        if start >= 0
                        else ""
                    )
                    fixed = (fix_base[:start] + head_fix + fix_base[start + len(stmt) :] if head_fix else "")
                    hint = (
                        f"请改用：`{fixed}`。"
                        if fixed
                        else "请在首段加 `</dev/null`（如 `git log </dev/null | grep fix`）。"
                    )
                    reason = (
                        f"`{base}` 没有前置输入，必须显式封闭 stdin，否则会悬空等待输入。{hint}"
                        "`</dev/null` 只能放在管道首段，放在 `| grep` 之后会把上一段输出截成空。"
                    )
                    if weak is not None:
                        # 同一语句里尾段还粘着 `</dev/null`：一并报出，否则修完一处仍是空结果。
                        # 已有完整 fixed 时不能附 weak 自己的「请改用」（那只删尾段、不含首段封闭），
                        # 两条建议并列会自相矛盾；这里只保留风险说明，完整改写以上面的 hint 为准。
                        if fixed:
                            reason = (f"{reason} 另：管道非首段带 `</dev/null` 也会截断输入，" "需一并去掉或移到首段。")
                        else:
                            reason = f"{reason} 另：{weak.reason}"
                    return _deny(reason, "stdin.missing", "stdin")._replace(fixed_command=fixed)

            # Sensitive credential directory check (allow `ssh -i` / `scp -i` / `ssh-add` / `ssh-keygen`).
            substitutions = _iter_substitutions(probe) + _iter_process_substitutions(probe)
            safe_reader = raw_first in CREDENTIAL_SAFE_READERS or (
                raw_first == "ls" and _depth == 0 and len(pipe_segments) == 1 and not substitutions
            )
            relax_ok = safe_reader and not _has_unapproved_write_redirect(seg)
            key_command = (base in ("ssh", "scp") and "-i" in args) or base in ("ssh-add", "ssh-keygen")
            if (
                _has_credential_path(
                    seg, cwd=cwd, tilde_known=seg_tilde_known, command_base=base,
                    allow_harmless=relax_ok, home_vars_known=tilde_known,
                )
                and not key_command
            ):
                record(_ask("命令涉及敏感凭据目录（如 `.ssh`/`.aws`/`.gnupg`），须由用户明确授权（§3）。", "credential.dir", "credential",))

            if base == "git":
                record(_check_git_action(args, cwd, ctx=_ctx))
                if best is not None and best.decision == "deny":
                    return merge_weak(best)

            if base == "rm":
                record(_check_rm_force(args, cwd, seg_tilde_known, ctx=_ctx))

            if base == "find":
                record(
                    _check_find_delete(
                        args, cwd, tilde_known=tilde_known, pending_audits=pending_audits, _depth=_depth,
                        _ctx=_ctx, force_ask_rules=_force_ask_rules, dsh_trust_tainted=dsh_trust_tainted,
                    )
                )

            record(_check_release_action(base, args))

            # Track `cd <dir>` within the same statement chain for later `git commit`.
            if base == "cd" and args and not args[0].startswith("-"):
                target = _expand_home_prefix(args[0], seg_tilde_known)
                cwd = target if os.path.isabs(target) else os.path.join(cwd, target)

    if best is None:
        return weak
    # 不抢规则身份，但把写法错误一并提示，避免确认完仍是空结果。
    return merge_weak(best)


WRITE_TOOL_NAMES = {
    "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "write", "edit",
}
COMMAND_TOOL_NAMES = {
    "run_command", "bash", "sh", "shell", "execute_command", "exec_command", "terminal", "command", "run_shell_command",
}
NON_COMMAND_TOOL_NAMES = {
    "read_file", "view_file", "view_file_outline", "view_code_item", "list_dir", "find_by_name",
    "grep_search", "glob", "grep", "ls", "read", "search_web", "web_search", "command_status",
    "ask_question", "update_steps",
}
WRITE_CONTENT_KEYS = ("Content", "ReplacementContent", "Replacement", "CodeContent", "content", "newText")
WRITE_CHUNK_KEYS = ("ReplacementChunks", "edits", "Edits", "chunks")
WRITE_CHUNK_TEXT_KEYS = ("ReplacementContent", "newText", "Replacement", "Content", "content")
WRITE_CHUNK_LINE_KEYS = ("lines",)


def _extract_write_texts(payload: dict) -> Tuple[Optional[str], List[str], bool, bool]:
    """Extract (target_path, texts, has_content_field, malformed) from common write/edit payload shapes."""
    args = payload.get("toolCall", {}).get("args") if isinstance(payload.get("toolCall"), dict) else None
    if not isinstance(args, dict):
        args = payload.get("input") if isinstance(payload.get("input"), dict) else None
    if not isinstance(args, dict):
        args = payload.get("tool_input") if isinstance(payload.get("tool_input"), dict) else {}
    if not isinstance(args, dict):
        args = {}

    path: Optional[str] = None
    for key in ("Path", "TargetFile", "path", "file_path", "target_file"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            path = val
            break
    texts: List[str] = []
    has_content_field = False
    malformed = False
    for key in WRITE_CONTENT_KEYS:
        val = args.get(key)
        if isinstance(val, str):
            has_content_field = True
            texts.append(val)
    for list_key in WRITE_CHUNK_KEYS:
        chunks = args.get(list_key)
        if isinstance(chunks, list):
            for item in chunks:
                if isinstance(item, dict):
                    for sub_key in WRITE_CHUNK_TEXT_KEYS:
                        val = item.get(sub_key)
                        if isinstance(val, str):
                            has_content_field = True
                            texts.append(val)
                    for sub_key in WRITE_CHUNK_LINE_KEYS:
                        if sub_key not in item:
                            continue
                        val = item.get(sub_key)
                        if isinstance(val, list) and all(isinstance(line, str) for line in val):
                            has_content_field = True
                            texts.extend(val)
                        else:
                            malformed = True
    return path, texts, has_content_field, malformed


def _extract_command(payload: dict) -> Optional[str]:
    tool_call = payload.get("toolCall")
    if isinstance(tool_call, dict):
        args = tool_call.get("args")
        if isinstance(args, dict):
            for key in ("CommandLine", "command"):
                val = args.get(key)
                if isinstance(val, str):
                    return val
    tool_input = payload.get("tool_input")
    if isinstance(tool_input, dict) and isinstance(tool_input.get("command"), str):
        return tool_input["command"]
    inp = payload.get("input")
    if isinstance(inp, dict) and isinstance(inp.get("command"), str):
        return inp["command"]
    if isinstance(payload.get("command"), str):
        return payload["command"]
    return None


def redaction_rule_pack() -> dict:
    """静态结果脱敏规则包；版本/哈希与金样例由 DSH-Pi Node 侧共同校验。"""
    fixed_prefix = []
    for label, pattern in SECRET_PATTERNS:
        if label == "高熵令牌":
            continue
        flags = "i" if pattern.flags & re.IGNORECASE else ""
        regex = pattern.pattern
        if regex.startswith("(?i)"):
            regex = regex[4:]
            flags = "i"
        fixed_prefix.append({"name": label, "regex": regex, "flags": flags})
    contextual = []
    for label, pattern in SECRET_PATTERNS:
        if label != "高熵令牌":
            continue
        flags = "i" if pattern.flags & re.IGNORECASE else ""
        regex = pattern.pattern
        if regex.startswith("(?i)"):
            regex = regex[4:]
            flags = "i"
        contextual.append({"name": "contextual-high-entropy", "regex": regex, "flags": flags})
    contextual.append(
        {
            "name": "env-secret-assignment",
            "regex": r"^(?:export\s+)?(?:[A-Z][A-Z0-9_]*)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*\s*=\s*.+$",
            "flags": "m",
        }
    )
    return {
        "version": REDACTION_PACK_VERSION,
        "source": "easy_ai/agent-hooks/check_command.py",
        "fixedPrefixPatterns": fixed_prefix,
        "contextualPatterns": contextual,
        "envFile": {"regex": ENV_FILE_RE.pattern, "flags": "i"},
        "sensitiveDir": {"regex": SENSITIVE_DIR_RE.pattern, "flags": "i"},
        "credentialDirNames": sorted(CREDENTIAL_DIR_NAMES),
        "safeCredentialPaths": {
            ".ssh": sorted([*_SSH_HARMLESS_FILES, "*.pub"]),
            ".aws": ["config"],
        },
    }


def _evaluate_command_with_audits(cmd: str, cwd: str, ctx: _EvalContext) -> Optional[Decision]:
    pending_audits: List[Tuple[Decision, str, str]] = []
    force_ask_rules: List[str] = []
    decision = evaluate_command(
        cmd, cwd=cwd, check_stdin=not ctx.host_stdin_devnull, pending_audits=pending_audits, _ctx=ctx,
        _force_ask_rules=force_ask_rules,
    )
    if decision is None:
        _flush_exempt_audits(pending_audits)
    elif decision.decision == "force_ask" and force_ask_rules:
        decision = decision._replace(force_ask_rules=tuple(dict.fromkeys(force_ask_rules)))
    return decision


def _auto_decision(decision: Optional[Decision]) -> Optional[Decision]:
    """把标准规则结果收敛为自动档契约：allow(空) / deny，绝不返回 force_ask。"""
    if decision is None:
        return None
    if decision.decision == "deny":
        return decision
    if decision.decision != "force_ask":
        return _deny(
            f"自动规则档收到未知决策 {decision.decision!r}（契约违规，fail-closed）。",
            "auto.contract_violation", "auto",
        )
    rules = list(decision.force_ask_rules) or [decision.rule_id]
    unknown = [rule for rule in rules if rule not in AUTO_ALLOW_RULES and rule not in AUTO_DENY_RULES]
    if unknown:
        return _deny(
            "自动规则档收到未分类的 force_ask 规则（契约违规，fail-closed）：" + ", ".join(unknown),
            "auto.contract_violation", "auto",
        )
    denied = [rule for rule in rules if rule in AUTO_DENY_RULES]
    if not denied:
        return None
    first = decision.rule_id if decision.rule_id in AUTO_DENY_RULES else denied[0]
    reason = (
        f"{decision.reason} 自动规则档已阻断该项；如确需执行，请由用户审阅后手工完成。"
    )
    return Decision("deny", reason, first, decision.category or first.split(".", 1)[0])


def evaluate_payload(payload: dict, _ctx: Optional[_EvalContext] = None) -> Optional[Decision]:
    """按工具名四分（写类/命令类/已知只读/缺失或未知）并 fail-closed 处理畸形载荷。"""
    _ctx = _ctx or _EvalContext()
    # 顶层 `exemptRules` / `hostCapabilities` 仅接受宿主静态配置（与 allow.json 同级信任）；
    # 非法类型一律忽略，不放宽判定。`stdinDevnull` 只认布尔 true，缺失/字符串/数字均按 false。
    prev_extra = _ctx.extra_exempt_rules
    prev_stdin_devnull = _ctx.host_stdin_devnull
    prev_auto_profile = _ctx.auto_profile
    raw_exempt = payload.get("exemptRules")
    if isinstance(raw_exempt, list):
        extra = tuple(item.strip() for item in raw_exempt if isinstance(item, str) and item.strip())
        if extra:
            _ctx.extra_exempt_rules = prev_extra + extra
    raw_caps = payload.get("hostCapabilities")
    if isinstance(raw_caps, dict) and raw_caps.get("stdinDevnull") is True:
        _ctx.host_stdin_devnull = True
    if payload.get("policyProfile") == "auto":
        _ctx.auto_profile = True
    try:
        decision = _evaluate_payload_inner(payload, _ctx)
        return _auto_decision(decision) if _ctx.auto_profile else decision
    finally:
        _ctx.extra_exempt_rules = prev_extra
        _ctx.host_stdin_devnull = prev_stdin_devnull
        _ctx.auto_profile = prev_auto_profile


def _evaluate_payload_inner(payload: dict, _ctx: _EvalContext) -> Optional[Decision]:
    tool_call = payload.get("toolCall")
    tool_call = tool_call if isinstance(tool_call, dict) else {}
    tool_name = str(tool_call.get("name") or payload.get("toolName") or "").lower()
    cwd = str(payload.get("cwd") or os.getcwd())

    if tool_name in WRITE_TOOL_NAMES:
        path, texts, has_content_field, malformed = _extract_write_texts(payload)
        if malformed:
            return _deny(f"写入工具 `{tool_name}` 的分块 `lines` 字段格式非法（fail-closed）。", "hook.invalid_payload", "hook",)
        if path is None and not has_content_field:
            return _deny(f"写入工具 `{tool_name}` 缺少路径与内容字段（fail-closed）。", "hook.invalid_payload", "hook",)
        hit = scan_secrets(
            texts, f"写入内容（{os.path.basename(path) if path else tool_name}）", "secret.write_content", "secret",
        )
        if hit:
            return hit
        if path is not None:
            if _has_credential_path(path, cwd=cwd):
                return _apply_confirm_exempt(
                    _ask("写入涉及敏感凭据目录（如 `.ssh`/`.aws`/`.gnupg`），须由用户明确授权（§3）。", "credential.dir", "credential",),
                    f"write {path}", cwd, ctx=_ctx,
                )
            env_target = bool(ENV_FILE_RE.search(path))
            if not env_target:
                resolved = _resolve_path_with_suffix(path, cwd, True)
                env_target = bool(resolved and ENV_FILE_RE.search(resolved))
            if env_target:
                return _apply_confirm_exempt(
                    _ask("写入环境变量文件可能落入凭据，请确认（§4）。", "credential.env_write", "credential",), f"write {path}", cwd,
                    ctx=_ctx,
                )
        return None

    if tool_name in NON_COMMAND_TOOL_NAMES:
        return None
    cmd = _extract_command(payload)
    if cmd is None or not cmd.strip():
        if tool_name in COMMAND_TOOL_NAMES:
            msg = f"命令工具 `{tool_name}` 缺少命令或命令为空（fail-closed）。"
        elif not tool_name:
            msg = "Hook 输入缺少工具名与命令字段（fail-closed）。" if cmd is None else "Hook 输入命令为空（fail-closed）。"
        else:
            msg = f"未识别的工具 `{tool_name}` {'且无命令字段' if cmd is None else '命令为空'}（fail-closed）。"
        return _deny(msg, "hook.invalid_payload", "hook")
    return _evaluate_command_with_audits(cmd, cwd, _ctx)


def _emit(mode: str, decision: Optional[Decision]) -> int:
    if mode == "json":
        if decision is not None:
            payload = {
                "decision": decision.decision, "reason": decision.reason, "rule_id": decision.rule_id,
                "category": decision.category,
            }
            if decision.fixed_command:
                payload["fixed_command"] = decision.fixed_command
            if decision.force_ask_rules:
                payload["force_ask_rules"] = list(decision.force_ask_rules)
            print(json.dumps(payload, ensure_ascii=False))
        return 0

    if decision is not None:
        print(decision.reason or "命令被 Hook 策略拦截。", file=sys.stderr)
        return 2
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Non-interactive & safety command/write guardrail")
    parser.add_argument("--mode", choices=("json", "exit2"), default="json")
    parser.add_argument(
        "--export-redaction-rules", action="store_true",
        help="Print the versioned static result-redaction rule pack as JSON",
    )
    parser.add_argument(
        "--host", choices=("dsh", "antigravity", "opencode", "pi"), default="dsh",
        help="Deprecated compatibility flag (ignored; payload shape is auto-detected)",
    )
    args = parser.parse_args()
    if args.export_redaction_rules:
        sys.stdout.write(json.dumps(redaction_rule_pack(), ensure_ascii=False, indent=2, sort_keys=True) + "\n")
        return 0

    try:
        raw = sys.stdin.read(MAX_STDIN_BYTES + 1)
        if len(raw) > MAX_STDIN_BYTES:
            return _emit(
                args.mode,
                _deny(f"Hook 输入超过 {MAX_STDIN_BYTES} 字节上限（fail-closed）。", "hook.invalid_payload", "hook",),
            )
        if not raw.strip():
            return _emit(args.mode, _deny("Hook 输入为空（fail-closed）。", "hook.invalid_payload", "hook"),)
        payload = json.loads(raw)
        if not isinstance(payload, dict):
            return _emit(args.mode, _deny("Hook 输入必须是 JSON 对象（fail-closed）。", "hook.invalid_payload", "hook"))
        return _emit(args.mode, evaluate_payload(payload))
    except Exception as exc:
        return _emit(args.mode, _deny(f"Hook 执行异常（fail-closed）：{exc}", "hook.error", "hook"))


if __name__ == "__main__":
    raise SystemExit(main())
