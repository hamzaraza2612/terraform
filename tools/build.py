"""Build index.html from src/app.html, src/catalog.js, src/cloud.js, src/shell.js and src/vm.js.

Usage: python tools/build.py
"""
from pathlib import Path

root = Path(__file__).resolve().parent.parent
app = (root / "src" / "app.html").read_text(encoding="utf-8")
catalog = (root / "src" / "catalog.js").read_text(encoding="utf-8")
cloud = (root / "src" / "cloud.js").read_text(encoding="utf-8")
shell = (root / "src" / "shell.js").read_text(encoding="utf-8")
vm = (root / "src" / "vm.js").read_text(encoding="utf-8")
for mark in ("/*CATALOG*/", "/*CLOUD*/", "/*SHELL*/", "/*VM*/"):
    if mark not in app:
        raise SystemExit(f"src/app.html is missing the {mark} placeholder")
(root / "index.html").write_text(app.replace("/*CATALOG*/", catalog).replace("/*CLOUD*/", cloud).replace("/*SHELL*/", shell).replace("/*VM*/", vm), encoding="utf-8")
print("Built index.html")
