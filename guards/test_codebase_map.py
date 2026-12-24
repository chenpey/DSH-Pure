import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "guards" / "codebase_map.py"


def run(root: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), str(root), *args], stdin=subprocess.DEVNULL, capture_output=True, text=True,
        timeout=30,
    )


def write(root: Path, relpaths: dict[str, str]) -> None:
    for relpath, text in relpaths.items():
        path = root / relpath
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def test_lists_exports_and_skips_vendored_and_tests(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "app/models.py": "class Article:\n    pass\n\ndef load_users():\n    pass\n",
            "app/text.py": "def slugify(title):\n    return title\n",
            "app/tests/test_text.py": "def test_slugify():\n    pass\n",
            "fixtures/sample.py": "def fixture_only():\n    pass\n",
            "node_modules/pkg/index.js": "export function vendored() {}\n",
            "web/src/App.tsx": "export default function App() { return null; }\n",
        },
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    app_line = next(line for line in proc.stdout.splitlines() if line.startswith("app/:"))
    assert {"Article", "load_users", "slugify"} <= set(app_line.split(": ", 1)[1].split(", "))
    assert "web/src/: App" in proc.stdout
    assert "test_slugify" not in proc.stdout
    assert "fixture_only" not in proc.stdout
    assert "vendored" not in proc.stdout


def test_respects_budget_and_prefers_shared_code(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "zzz/plain.py": "def plain_helper():\n    pass\n", "lib/util.py": "def shared_helper():\n    pass\n",
        },
    )
    proc = run(tmp_path, "--budget", "25")
    assert proc.returncode == 0, proc.stderr
    assert "lib/: shared_helper" in proc.stdout
    assert "zzz/" not in proc.stdout
    assert "1 个目录未列出" in proc.stdout


def test_includes_untracked_but_not_ignored_files(tmp_path: Path) -> None:
    write(tmp_path, {"app/tracked.py": "def tracked_fn():\n    pass\n", "app/new.py": "def new_fn():\n    pass\n"})
    write(tmp_path, {".gitignore": "app/ignored.py\n", "app/ignored.py": "def ignored_fn():\n    pass\n"})
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "app/tracked.py", ".gitignore"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "tracked_fn" in proc.stdout and "new_fn" in proc.stdout
    assert "ignored_fn" not in proc.stdout


def test_walks_non_git_directory(tmp_path: Path) -> None:
    write(tmp_path, {"src/main.go": "package main\n\nfunc Serve() {}\n\ntype Server struct{}\n"})
    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "src/: Serve, Server" in proc.stdout


def test_walk_includes_fourth_level_but_not_fifth(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "a/b/c/d/deep.py": "def deep_fn():\n    pass\n",
            "a/b/c/d/e/too_deep.py": "def too_deep_fn():\n    pass\n",
        },
    )
    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "deep_fn" in proc.stdout
    assert "too_deep_fn" not in proc.stdout


def test_git_includes_fourth_level_but_not_fifth(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "a/b/c/d/deep.py": "def git_deep_fn():\n    pass\n",
            "a/b/c/d/e/too_deep.py": "def git_too_deep_fn():\n    pass\n",
        },
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "git_deep_fn" in proc.stdout
    assert "git_too_deep_fn" not in proc.stdout


def test_shared_directory_wins_past_git_candidate_limit(tmp_path: Path) -> None:
    write(tmp_path, {"zzz/lib/util.py": "def shared_late():\n    pass\n"})
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "zzz/lib/util.py"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    blob = subprocess.run(
        ["git", "hash-object", "-w", "--stdin"], cwd=tmp_path, input="def unused():\n    pass\n", text=True,
        capture_output=True, check=True, timeout=30,
    ).stdout.strip()
    entries = "".join(f"100644 blob {blob}\ta/{i:05d}.py\n" for i in range(10050))
    subprocess.run(
        ["git", "update-index", "--index-info"], cwd=tmp_path, input=entries, text=True, capture_output=True,
        check=True, timeout=30,
    )
    listed = subprocess.run(
        ["git", "ls-files", "--cached", "--others"], cwd=tmp_path, text=True, capture_output=True, check=True,
        timeout=30,
    ).stdout.splitlines()
    assert listed.index("zzz/lib/util.py") > 10000

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "shared_late" in proc.stdout


def test_recognizes_kotlin_and_swift_declarations(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "kt/Models.kt": (
                "data class User(val id: Int)\n\n"
                "object Registry\n\n"
                "suspend fun loadUser(): User? = null\n"
            ),
            "kt/Util.kt": "fun String.slugify(): String = this\n",
            "swift/App.swift": (
                "struct Session {}\n\n"
                "public func fetchUser() -> Session { Session() }\n\n"
                "class func singleton() {}\n"
            ),
            "java/Account.java": "public final class Account {}\n", "cs/Program.cs": "public class Foo {}\n",
            "php/Service.php": "<?php\n\nclass Service {\n    public function bar() {}\n}\n",
        },
    )
    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    for name in (
        "loadUser", "User", "Registry", "slugify", "fetchUser", "Session", "singleton", "Account",
        "Foo", "Service", "bar",
    ):
        assert name in proc.stdout, name


def test_ordinary_python_declarations_unchanged(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            "app/mod.py": (
                "class Record:\n    pass\n\n"
                "async def fetch():\n    pass\n\n"
                "def save():\n    pass\n"
            ),
        },
    )
    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    line = next(line for line in proc.stdout.splitlines() if line.startswith("app/:"))
    assert set(line.split(": ", 1)[1].split(", ")) == {"Record", "fetch", "save"}


def test_does_not_follow_symlinks_out_of_root(tmp_path: Path) -> None:
    outside = tmp_path.parent / f"outside_{tmp_path.name}.py"
    outside.write_text("def leaked_fn():\n    pass\n", encoding="utf-8")
    write(tmp_path, {"app/models.py": "class Article:\n    pass\n"})
    (tmp_path / "app" / "leak.py").symlink_to(outside)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "Article" in proc.stdout
    assert "leaked_fn" not in proc.stdout


def test_keeps_non_ascii_and_space_paths(tmp_path: Path) -> None:
    write(
        tmp_path, {"app/中文模块.py": "def cn_fn():\n    pass\n", "app/my module.py": "def spaced_fn():\n    pass\n"},
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "cn_fn" in proc.stdout
    assert "spaced_fn" in proc.stdout


def test_subdirectory_uses_git_and_keeps_gitignore(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            ".gitignore": "packages/web/app/ignored.py\n",
            "packages/web/app/keep.py": "def keep_fn():\n    pass\n",
            "packages/web/app/ignored.py": "def ignored_fn():\n    pass\n",
            "packages/api/app/other.py": "def other_fn():\n    pass\n",
        },
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", ".gitignore", "packages/web/app/keep.py", "packages/api/app/other.py"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path / "packages" / "web")
    assert proc.returncode == 0, proc.stderr
    assert "keep_fn" in proc.stdout
    assert "ignored_fn" not in proc.stdout
    assert "other_fn" not in proc.stdout


def test_all_ignored_subdirectory_does_not_fall_back_to_walk(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            ".gitignore": "packages/web/app/*.py\n",
            "packages/web/app/ignored.py": "def ignored_fn():\n    pass\n",
            "packages/api/app/other.py": "def other_fn():\n    pass\n",
        },
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(
        ["git", "add", ".gitignore", "packages/api/app/other.py"],
        cwd=tmp_path, stdin=subprocess.DEVNULL, check=True,
    )

    proc = run(tmp_path / "packages" / "web")
    assert proc.returncode == 1
    assert "ignored_fn" not in proc.stdout


def test_trailing_slash_root_matches(tmp_path: Path) -> None:
    write(tmp_path, {"app/a.py": "def a_fn():\n    pass\n"})
    assert run(tmp_path).stdout == run(str(tmp_path) + "/").stdout


def test_unknown_language_reports_empty(tmp_path: Path) -> None:
    write(tmp_path, {"README.md": "# 空仓库\n"})
    proc = run(tmp_path)
    assert proc.returncode == 1
    assert "未识别到源文件导出" in proc.stderr


def test_large_tree_stays_within_second_budget(tmp_path: Path) -> None:
    write(tmp_path, {f"pkg{i % 40}/mod{i}.py": f"def fn_{i}():\n    pass\n" for i in range(400)})
    start = time.monotonic()
    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    # 目标 ≤1 秒；CI 机器慢时只要求早停前有输出且耗时受限，不断言具体目录被读到。
    assert time.monotonic() - start < 3
    assert "fn_" in proc.stdout


def test_git_mode_skips_dot_dirs_and_handles_uppercase_extensions(tmp_path: Path) -> None:
    write(
        tmp_path,
        {
            ".hidden/secret.py": "def hidden_fn():\n    pass\n",
            "app/MOD.PY": "def upper_ext_fn():\n    pass\n",
            "app/foo_test.PY": "def upper_test_fn():\n    pass\n",
            "app/bundle.MIN.JS": "export function upperMinFn() {}\n",
        },
    )
    subprocess.run(["git", "init", "-q"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)
    subprocess.run(["git", "add", "-A"], cwd=tmp_path, stdin=subprocess.DEVNULL, check=True)

    proc = run(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert "upper_ext_fn" in proc.stdout
    assert "hidden_fn" not in proc.stdout
    assert "upper_test_fn" not in proc.stdout
    assert "upperMinFn" not in proc.stdout
