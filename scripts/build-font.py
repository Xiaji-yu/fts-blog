#!/usr/bin/env python3
"""把中文字体切成按常用度排序的 woff2 分片，供全站按需加载。

背景
----
font/屏显臻宋-瘦金风格.ttf 是 3.2MB 的全量字体。浏览器要等 HTML → CSS
解析完、布局确定用到哪些字之后才开始下载它，再配合 font-display: swap
先画系统字体、后替换，首次无缓存访问就能看到明显的「默认字体闪一下」。

这里的做法：
  1. 按 Google Fonts Noto Sans SC 的 unicode-range 常用度顺序，把字体
     字符切成每片约 500 字的 woff2；
  2. 生成 public/css/fonts.css，用 unicode-range 告诉浏览器每片负责
     哪些字符。页面只下载实际用到的片——首屏通常 1~2 片，几十 KB；
  3. 生成 manifest.json，app.js 据此在 <head> 里 preload 最常用的那片，
     让字体和 CSS/JS 并行下载，而不是等布局完成才开始。

依赖
----
    python3 -m pip install fonttools brotli

用法
----
    python3 scripts/build-font.py
    python3 scripts/build-font.py --face public/fonts/屏显臻宋-瘦金风格.ttf \
                                 --slice-size 500

字体更新后重新跑一次即可。文件名带内容 hash，旧的 woff2 不会被覆盖，
已缓存的页面不会 404；需要清理时加 --prune。
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import sys
from pathlib import Path

try:
    from fontTools.ttLib import TTFont
    from fontTools.subset import Options, Subsetter
except ImportError:  # pragma: no cover - 只在没装依赖时给出可操作的提示
    sys.exit(
        "缺少 fonttools。先安装：\n"
        "    python3 -m pip install fonttools brotli"
    )

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_FACE = ROOT / "public" / "fonts" / "屏显臻宋-瘦金风格.ttf"
RANGES_FILE = Path(__file__).resolve().parent / "font-slice-ranges.txt"
OUT_DIR = ROOT / "public" / "fonts" / "pxzs"
CSS_FILE = ROOT / "public" / "css" / "fonts.css"
MANIFEST_FILE = OUT_DIR / "manifest.json"
FONT_FAMILY = "屏显臻宋-瘦金风格"


def parse_unicode_ranges(value: str):
    """把 'U+4E00-4E05, U+3000' 解析成 [(start, end), ...]。"""
    out = []
    for part in value.split(","):
        part = part.strip()
        if not part:
            continue
        if part.upper().startswith("U+"):
            part = part[2:]
        if "-" in part:
            a, b = part.split("-", 1)
            out.append((int(a, 16), int(b, 16)))
        else:
            code = int(part, 16)
            out.append((code, code))
    return out


def load_ordered_chars(cmap: set[int]):
    """按「最常用在前」返回字体实际拥有的字符。

    font-slice-ranges.txt 的块顺序来自 Noto Sans SC，越靠后越常用，
    所以倒序遍历；再补上该顺序没覆盖到的字符（标点、扩展区等）。
    """
    blocks = []
    for line in RANGES_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        blocks.append(parse_unicode_ranges(line))

    ordered: list[int] = []
    seen: set[int] = set()
    for block in reversed(blocks):
        for start, end in block:
            for code in range(start, end + 1):
                if code in cmap and code not in seen:
                    seen.add(code)
                    ordered.append(code)

    # Noto 的 101 个块没有覆盖到的字形（通常是中文标点 / 兼容区）。
    rest = sorted(code for code in cmap if code not in seen)
    ordered.extend(rest)
    return ordered, len(rest)


def chunk(items: list[int], size: int):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def format_unicode_range(codes: list[int]) -> str:
    """把码位列表压成尽量短的 unicode-range 值。"""
    codes = sorted(codes)
    parts = []
    start = prev = codes[0]
    for code in codes[1:]:
        if code == prev + 1:
            prev = code
            continue
        parts.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
        start = prev = code
    parts.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
    return ", ".join(parts)


def build_slice(face: Path, codes: list[int]) -> bytes:
    font = TTFont(str(face))
    options = Options()
    options.flavor = "woff2"
    options.layout_features = ["*"]
    options.notdef_outline = True
    options.recalc_bounds = True
    subsetter = Subsetter(options=options)
    subsetter.populate(unicodes=codes)
    subsetter.subset(font)
    font.flavor = "woff2"

    buf = io.BytesIO()
    font.save(buf)
    font.close()
    return buf.getvalue()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--face", type=Path, default=DEFAULT_FACE, help="源 TTF/OTF 字体")
    parser.add_argument("--slice-size", type=int, default=500, help="每片字符数（默认 500）")
    parser.add_argument("--prune", action="store_true", help="删除 OUT_DIR 里本次未生成的旧 woff2")
    args = parser.parse_args()

    face = args.face if args.face.is_absolute() else ROOT / args.face
    if not face.exists():
        sys.exit(f"找不到字体文件：{face}")
    if args.slice_size < 100:
        sys.exit("--slice-size 至少 100")

    base = TTFont(str(face), lazy=True)
    cmap = set(base.getBestCmap())
    base.close()

    ordered, rest_count = load_ordered_chars(cmap)
    if not ordered:
        sys.exit("字体里没有可用的字符")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    slices = []
    for index, codes in enumerate(chunk(ordered, args.slice_size), start=1):
        data = build_slice(face, codes)
        digest = hashlib.sha256(data).hexdigest()[:10]
        filename = f"pxzs-{index:02d}.{digest}.woff2"
        (OUT_DIR / filename).write_bytes(data)
        slices.append(
            {
                "file": filename,
                "chars": len(codes),
                "bytes": len(data),
                "unicodeRange": format_unicode_range(codes),
            }
        )
        print(f"  [{index:02d}] {len(codes):>3} 字  {len(data) / 1024:>6.1f} KB  {filename}")

    total = sum(item["bytes"] for item in slices)
    core = slices[0]["file"]

    manifest = {
        "family": FONT_FAMILY,
        "core": core,
        "sliceSize": args.slice_size,
        "totalBytes": total,
        "slices": [
            {"file": item["file"], "chars": item["chars"], "bytes": item["bytes"]}
            for item in slices
        ],
    }
    MANIFEST_FILE.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    css_lines = [
        "/* 由 scripts/build-font.py 自动生成，请勿手改。",
        "   源字体：public/fonts/屏显臻宋-瘦金风格.ttf",
        "   分片按常用度排序，浏览器只会下载页面实际用到的 unicode-range。 */",
        "",
    ]
    for item in slices:
        css_lines.extend(
            [
                "@font-face {",
                f'  font-family: "{FONT_FAMILY}";',
                "  font-style: normal;",
                "  font-weight: 400;",
                "  font-display: swap;",
                f'  src: url("/fonts/pxzs/{item["file"]}") format("woff2");',
                f'  unicode-range: {item["unicodeRange"]};',
                "}",
                "",
            ]
        )
    CSS_FILE.write_text("\n".join(css_lines), encoding="utf-8")

    if args.prune:
        keep = {item["file"] for item in slices}
        for old in OUT_DIR.glob("pxzs-*.woff2"):
            if old.name not in keep:
                old.unlink()

    print()
    print(f"✓ {len(slices)} 个分片，共 {total / 1024:.1f} KB")
    print(f"✓ 首片（preload）：{core}  {slices[0]['bytes'] / 1024:.1f} KB")
    print(f"✓ 未覆盖、补在末尾的字符：{rest_count}")
    print(f"✓ 写入 {CSS_FILE.relative_to(ROOT)}")
    print(f"✓ 写入 {MANIFEST_FILE.relative_to(ROOT)}")
    print()
    print("提示：线上若启用了 Nginx，给 /fonts/pxzs/ 设长缓存；")
    print("      app.js 已对 /fonts/pxzs 设置 immutable。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
