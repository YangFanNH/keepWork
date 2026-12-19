#!/usr/bin/env python
"""把 output/site-shots 里的截图转成落地页资源（WebP / favicon / og 图）。

为什么单独一步而不是塞进 capture-site-shots.js：Node 原生没有 WebP 编码，
而仓库约定「图标唯一真源是 tools/make-ico.js」。这里只做格式转换与排版，
不产生新的图形资产——图标是从 make-ico.js 的 --preview 产物裁的。

用法（在仓库根目录）：
  python tools/build-site-assets.py
前置：先跑 node tools/make-ico.js --preview output/site-shots/logo-256.png
输出：site/assets/shots/*.webp、site/assets/favicon-32.png、site/assets/apple-touch-icon.png、
      site/assets/og.png
"""
import os
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:
    sys.exit('缺少 Pillow；用 DSH 自带 Python（见 load_workspace_dependencies）')

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / 'output' / 'site-shots'
OUT = ROOT / 'site' / 'assets'
SHOTS = OUT / 'shots'

BRAND_TOP = (76, 141, 255)     # #4c8dff
BRAND_BOTTOM = (30, 63, 168)   # #1e3fa8
INK = (23, 35, 61)             # #17233d
MUTED = (110, 124, 152)
CANVAS = (238, 244, 255)


def gradient(size, top, bottom):
    """垂直渐变，够用即可（不做抖动，压缩后看不出条带）"""
    width, height = size
    img = Image.new('RGB', size)
    px = img.load()
    for y in range(height):
        t = y / max(1, height - 1)
        row = tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3))
        for x in range(width):
            px[x, y] = row
    return img


def convert_shots():
    SHOTS.mkdir(parents=True, exist_ok=True)
    total = 0
    for png in sorted(SRC.glob('panel-*.png')):
        img = Image.open(png).convert('RGBA')
        # 截出来的 PNG 是 2x（1920 宽 + 上下留白），落地页按 960 CSS 宽显示，
        # 保留原尺寸当 @2x 用；只把四周的透明留白裁掉一点点避免过大。
        target = SHOTS / (png.stem + '.webp')
        img.save(target, 'WEBP', quality=86, method=6)
        size = target.stat().st_size
        total += size
        print(f'  OK {target.name}  {img.width}×{img.height}  {size / 1024:.0f} KB')
    print(f'  截图合计 {total / 1024:.0f} KB')


def build_icons():
    logo_path = SRC / 'logo-256.png'
    if not logo_path.exists():
        sys.exit('缺 logo 预览图，先跑：node tools/make-ico.js --preview output/site-shots/logo-256.png')
    logo = Image.open(logo_path).convert('RGBA')
    for name, size in [('favicon-32.png', 32), ('favicon-192.png', 192), ('apple-touch-icon.png', 180)]:
        target = OUT / name
        logo.resize((size, size), Image.LANCZOS).save(target, 'PNG', optimize=True)
        print(f'  OK {name}  {size}×{size}  {target.stat().st_size / 1024:.1f} KB')


def fit_font(path_candidates, size):
    for path in path_candidates:
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    return ImageFont.load_default()


def build_og():
    """1200×630 分享图：左文案右截图，社交平台裁切安全区内"""
    W, H = 1200, 630
    canvas = gradient((W, H), (245, 248, 255), (222, 233, 255)).convert('RGBA')

    # 右上角一团品牌色光晕
    glow = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([W - 460, -280, W + 140, 340], fill=(76, 141, 255, 44))
    canvas = Image.alpha_composite(canvas, glow)
    draw = ImageDraw.Draw(canvas)

    msyh = 'C:/Windows/Fonts/msyhbd.ttc'
    msyh_regular = 'C:/Windows/Fonts/msyh.ttc'
    segoe = 'C:/Windows/Fonts/segoeui.ttf'
    segoe_bold = 'C:/Windows/Fonts/segoeuib.ttf'

    # 图标 + 品牌名
    logo = Image.open(SRC / 'logo-256.png').convert('RGBA').resize((64, 64), Image.LANCZOS)
    canvas.paste(logo, (72, 62), logo)
    draw.text((152, 74), 'keepWork', font=fit_font([segoe_bold, msyh], 36), fill=INK)

    # 左栏文案：宽度必须收在 520px 内，给右侧截图留位置
    draw.text((72, 178), '多开 WorkBuddy', font=fit_font([msyh, segoe_bold], 52), fill=INK)
    draw.text((72, 248), '会话还在同一份里', font=fit_font([msyh, segoe_bold], 52), fill=(30, 63, 168))

    font_sub = fit_font([msyh_regular, segoe], 22)
    draw.text((72, 340), '多账号并存 · 一键切换 · 双向同步', font=font_sub, fill=MUTED)
    draw.text((72, 376), '不改官方安装包 · 零遥测 · 只连 127.0.0.1', font=font_sub, fill=MUTED)

    # 右下角截图：只裁面板本体（去掉四周留白与连拍气泡），再做圆角
    shot = Image.open(SRC / 'panel-accounts.png').convert('RGBA')
    pad = 56 * 2
    body_bottom = shot.height - 208  # 底部多留的 104×2 是给气泡的，这里要切掉
    shot = shot.crop((pad, pad, shot.width - pad, body_bottom))
    shot.thumbnail((520, 420), Image.LANCZOS)
    radius = 16
    mask = Image.new('L', shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width, shot.height], radius, fill=255)
    shot.putalpha(mask)
    sx, sy = 636, 108
    shadow = Image.new('RGBA', canvas.size, (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        [sx + 8, sy + 16, sx + shot.width + 8, sy + shot.height + 16], radius, fill=(30, 63, 168, 38))
    canvas = Image.alpha_composite(canvas, shadow)
    canvas.alpha_composite(shot, (sx, sy))

    target = OUT / 'og.png'
    canvas.convert('RGB').save(target, 'PNG', optimize=True)
    print(f'  OK og.png  1200×630  {target.stat().st_size / 1024:.0f} KB')


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    print('生成截图 WebP：')
    convert_shots()
    print('生成图标：')
    build_icons()
    print('生成分享图：')
    build_og()
    print(f'\n完成：{OUT}')


if __name__ == '__main__':
    main()
