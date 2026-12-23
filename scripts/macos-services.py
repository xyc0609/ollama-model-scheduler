#!/usr/bin/env python3
"""Compatibility entry point; the packaged application uses the Node installer directly."""
import os
from pathlib import Path
import shutil
import sys

node = shutil.which("node")
if not node:
    raise SystemExit("Install Node.js 22 or newer first.")
os.execv(node, [node, str(Path(__file__).resolve().parents[1] / "src" / "service.mjs"), *sys.argv[1:]])
