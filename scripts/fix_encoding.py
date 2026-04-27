#!/usr/bin/env python3
"""
Fix CP1251 mojibake in source files.

If UTF-8 text is incorrectly decoded as a single-byte Cyrillic encoding,
we recover original bytes and decode back as UTF-8.

Strategy:
  - for each non-ASCII run, try reverse single-byte mapping
  - if UTF-8 decode succeeds: replace segment
  - if decode fails: keep segment unchanged

Hybrid table:
  - cp1251 for defined positions
  - cp1252 fallback for undefined cp1251 slot (0x98 -> U+02DC)
"""

import os
import re

EXTENSIONS = ('.jsx', '.js', '.ts', '.tsx', '.html', '.css')

# Build a hybrid decode/encode table: cp1251 primary, cp1252 for undefined slots
_HYBRID_DECODE = {}  # byte (int) -> char
_HYBRID_ENCODE = {}  # char -> byte (int)

for _i in range(256):
    _b = bytes([_i])
    for _codec in ('cp1251', 'latin-1', 'cp1252'):
        try:
            _c = _b.decode(_codec)
            if _i not in _HYBRID_DECODE:
                _HYBRID_DECODE[_i] = _c
            if _c not in _HYBRID_ENCODE:
                _HYBRID_ENCODE[_c] = _i
            break
        except Exception:
            continue
    if _i not in _HYBRID_DECODE:
        _c = chr(_i)
        _HYBRID_DECODE[_i] = _c
        _HYBRID_ENCODE.setdefault(_c, _i)


def _hybrid_to_bytes(text):
    """Encode text back to bytes using the hybrid table (reverse of the garbling decode)."""
    out = []
    for c in text:
        if ord(c) < 128:
            out.append(ord(c))
        elif c in _HYBRID_ENCODE:
            out.append(_HYBRID_ENCODE[c])
        else:
            raise ValueError(f'Unencodable char: {c!r}')
    return bytes(out)


def fix_segment(text):
    """Try to decode a non-ASCII text segment from mojibake back to correct UTF-8."""
    try:
        raw = _hybrid_to_bytes(text)
        return raw.decode('utf-8')
    except Exception:
        return text


def fix_content(content):
    return re.sub(r'[^\x00-\x7F]+', lambda m: fix_segment(m.group(0)), content)


def fix_file(filepath):
    with open(filepath, 'r', encoding='utf-8') as f:
        original = f.read()
    fixed = fix_content(original)
    if fixed != original:
        with open(filepath, 'w', encoding='utf-8', newline='') as f:
            f.write(fixed)
        print(f'  FIXED: {filepath}')
        return True
    return False


def main():
    base = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    dirs = [os.path.join(base, 'src'), os.path.join(base, 'electron')]

    fixed = 0
    for root_dir in dirs:
        for root, subdirs, files in os.walk(root_dir):
            subdirs[:] = [d for d in subdirs if d != 'node_modules']
            for fname in files:
                if fname.endswith(EXTENSIONS):
                    if fix_file(os.path.join(root, fname)):
                        fixed += 1

    print(f'\nDone. Fixed {fixed} file(s).')


if __name__ == '__main__':
    main()
