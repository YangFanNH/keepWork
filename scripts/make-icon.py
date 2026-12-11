#!/usr/bin/env python3
"""兼容入口：图标统一由 tools/make-ico.js 生成。

旧的 ImageMagick / rsvg / iconutil 链路依赖三个外部工具，而且图形来自旧机器人
SVG。现在品牌图标是「蓝底白 K」，几何写在 tools/make-ico.js 里，Node 内置能力
直接渲染 ICO / ICNS / 前景 PNG，任何机器都能重建。

保留本文件只是为了不打断旧脚本里的 `python scripts/make-icon.py`：
它会把产物同步到 release/keepWork.ico（Windows 打包脚本仍在读这个位置）。
"""

import os
import shutil
import subprocess


ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
ASSETS = os.path.join(ROOT, 'scripts', 'assets')
RELEASE = os.path.join(ROOT, 'release')


def main():
    subprocess.run(['node', os.path.join(ROOT, 'tools', 'make-ico.js'), '--all'], check=True)
    os.makedirs(RELEASE, exist_ok=True)
    shutil.copyfile(os.path.join(ASSETS, 'keepWork.ico'), os.path.join(RELEASE, 'keepWork.ico'))
    print(f'macOS icon: {os.path.join(ASSETS, "keepWork.icns")}')
    print(f'Windows icon: {os.path.join(RELEASE, "keepWork.ico")}')


if __name__ == '__main__':
    main()
