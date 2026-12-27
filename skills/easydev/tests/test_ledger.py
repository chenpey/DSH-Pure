"""Regression tests for skills/easydev/scripts/ledger.py (pytest-style, stdlib only)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

LEDGER_SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "ledger.py"


def run_ledger(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-B", str(LEDGER_SCRIPT), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )


def init_ledger(directory: str, *extra: str) -> subprocess.CompletedProcess[str]:
    return run_ledger("init", "--dir", directory, *extra)


def read_ledger(directory: str) -> dict:
    return json.loads((Path(directory) / "ledger.json").read_text(encoding="utf-8"))


def test_init_default_caps_are_two_rounds() -> None:
    with tempfile.TemporaryDirectory() as td:
        res = init_ledger(td, "--task", "demo")
        assert res.returncode == 0, res.stderr
        data = read_ledger(td)
        assert data["caps"] == {"d": 2, "r": 2, "attempt": 3}
        assert data["counters"] == {"d": 0, "r": 0}

        status = run_ledger("status", "--dir", td, "--verbose")
        assert status.returncode == 0, status.stderr
        payload = json.loads(status.stdout)
        assert payload["remaining"]["d"] == 2
        assert payload["remaining"]["r"] == 2


def test_init_overrides_and_bounds() -> None:
    with tempfile.TemporaryDirectory() as td:
        res = init_ledger(td, "--d-max", "4", "--r-max", "3")
        assert res.returncode == 0, res.stderr
        assert read_ledger(td)["caps"] == {"d": 4, "r": 3, "attempt": 3}

    for bad in (["--d-max", "0"], ["--r-max", "101"], ["--d", "3"], ["--attempt", "x=4"], ["--attempt", "a=1", "--attempt", "A =1"]):
        with tempfile.TemporaryDirectory() as td:
            res = init_ledger(td, *bad)
            assert res.returncode != 0, f"expected rejection for {bad}"


def test_bump_hits_cap_with_exit_code_3() -> None:
    with tempfile.TemporaryDirectory() as td:
        assert init_ledger(td).returncode == 0
        assert run_ledger("bump", "d", "--dir", td).returncode == 0
        assert run_ledger("bump", "d", "--dir", td).returncode == 0
        capped = run_ledger("bump", "d", "--dir", td)
        assert capped.returncode == 3
        assert json.loads(capped.stdout)["state"] == "capped"
        assert read_ledger(td)["counters"]["d"] == 2


def test_extend_only_raises_caps_and_respects_bounds() -> None:
    with tempfile.TemporaryDirectory() as td:
        assert init_ledger(td).returncode == 0
        assert run_ledger("extend", "--dir", td, "--d-max", "2").returncode != 0
        assert run_ledger("extend", "--dir", td, "--d-max", "1").returncode != 0
        assert run_ledger("extend", "--dir", td, "--d-max", "101").returncode != 0
        assert run_ledger("extend", "--dir", td, "--d-max", "4", "--r-max", "3").returncode == 0
        assert read_ledger(td)["caps"]["d"] == 4
        assert read_ledger(td)["caps"]["r"] == 3


def test_ledger_symlink_is_rejected() -> None:
    with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as outside:
        target = Path(outside) / "real-ledger.json"
        target.write_text('{"version":1}\n', encoding="utf-8")
        os.symlink(target, Path(td) / "ledger.json")
        res = run_ledger("status", "--dir", td)
        assert res.returncode != 0
        assert "符号链接" in res.stderr


def test_lock_file_symlink_is_rejected() -> None:
    with tempfile.TemporaryDirectory() as td, tempfile.TemporaryDirectory() as outside:
        target = Path(outside) / "outside.lock"
        target.write_text("keep\n", encoding="utf-8")
        os.symlink(target, Path(td) / ".ledger.lock")
        res = init_ledger(td)
        assert res.returncode != 0
        assert "符号链接" in res.stderr
        assert target.read_text(encoding="utf-8") == "keep\n"
        assert not (Path(td) / "ledger.json").exists()


def test_corrupt_ledger_is_rejected() -> None:
    with tempfile.TemporaryDirectory() as td:
        (Path(td) / "ledger.json").write_text("{not json", encoding="utf-8")
        res = run_ledger("status", "--dir", td)
        assert res.returncode != 0


if __name__ == "__main__":
    failures = 0
    for name, fn in sorted(globals().items()):
        if name.startswith("test_") and callable(fn):
            try:
                fn()
                print("PASS", name)
            except Exception as exc:  # noqa: BLE001
                failures += 1
                print("FAIL", name, repr(exc))
    raise SystemExit(1 if failures else 0)
