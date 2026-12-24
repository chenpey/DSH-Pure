#!/usr/bin/env python3
"""Export the versioned static redaction pack consumed by DSH-Pure's Node filter."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CHECKER = ROOT / "guards" / "check_command.py"
OUTPUT = ROOT / "guards" / "redaction-rules.json"
HASH = ROOT / "guards" / "redaction-rules.sha256"


def render() -> str:
    proc = subprocess.run(
        [sys.executable, str(CHECKER), "--export-redaction-rules"],
        check=True, capture_output=True, text=True, encoding="utf-8",
    )
    data = json.loads(proc.stdout)
    if data.get("version") != "1":
        raise SystemExit(f"unexpected redaction pack version: {data.get('version')!r}")
    return proc.stdout


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if the checked-in pack or hash is stale")
    args = parser.parse_args()
    raw = render()
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    hash_line = f"{digest}  {OUTPUT.name}\n"
    if args.check:
        stale = []
        if not OUTPUT.exists() or OUTPUT.read_text(encoding="utf-8") != raw:
            stale.append(str(OUTPUT))
        if not HASH.exists() or HASH.read_text(encoding="utf-8") != hash_line:
            stale.append(str(HASH))
        if stale:
            print("stale redaction rule files: " + ", ".join(stale), file=sys.stderr)
            return 1
        return 0
    OUTPUT.write_text(raw, encoding="utf-8")
    HASH.write_text(hash_line, encoding="utf-8")
    print(f"wrote {OUTPUT} ({digest})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
