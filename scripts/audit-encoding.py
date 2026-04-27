#!/usr/bin/env python3
"""
Audit source files for UTF-8 validity and common CP1251 mojibake markers.
"""

from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]

EXCLUDED_DIRS = {
    ".git",
    ".claude",
    "node_modules",
    "dist",
    "release",
}

TEXT_EXTS = {
    ".js",
    ".jsx",
    ".ts",
    ".tsx",
    ".css",
    ".html",
    ".md",
    ".json",
    ".txt",
    ".yml",
    ".yaml",
    ".cjs",
    ".mjs",
    ".py",
}

# Most frequent mojibake fragments when UTF-8 text is decoded as cp1251.
MOJIBAKE_MARKERS = (
    "\u0420\u045f\u0420",
    "\u0421\u0402",
    "\u0432\u0402",
    "\u0440\u045f",
)


def is_text_file(path: Path) -> bool:
    if path.name in {"package.json", "package-lock.json", "index.html"}:
        return True
    return path.suffix.lower() in TEXT_EXTS


def scan() -> tuple[list[tuple[str, str]], list[tuple[str, tuple[str, ...]]]]:
    non_utf8: list[tuple[str, str]] = []
    mojibake: list[tuple[str, tuple[str, ...]]] = []

    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        if any(part in EXCLUDED_DIRS for part in path.parts):
            continue
        if not is_text_file(path):
            continue

        raw = path.read_bytes()
        if b"\x00" in raw:
            continue

        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            non_utf8.append((str(path.relative_to(ROOT)), str(exc)))
            continue

        hits = tuple(marker for marker in MOJIBAKE_MARKERS if marker in text)
        if hits:
            mojibake.append((str(path.relative_to(ROOT)), hits))

    return non_utf8, mojibake


def main() -> int:
    non_utf8, mojibake = scan()

    print(f"Checked root: {ROOT}")
    print(f"Non-UTF8 files: {len(non_utf8)}")
    print(f"Mojibake marker hits: {len(mojibake)}")

    if non_utf8:
        print("\n[non-utf8]")
        for rel, err in non_utf8:
            print(f"- {rel}: {err}")

    if mojibake:
        print("\n[mojibake]")
        for rel, hits in mojibake:
            markers = ", ".join(h.encode("unicode_escape").decode("ascii") for h in hits)
            print(f"- {rel}: {markers}")

    return 1 if non_utf8 or mojibake else 0


if __name__ == "__main__":
    raise SystemExit(main())
