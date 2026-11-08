"""生成菜单栏 / 托盘图标，输出到 assets/tray/；同时生成 Dock 图标 assets/icon/icon.png。

状态用形状区分，不只靠颜色（需求 N-08、design-spec 9.3）：
- idle：空心圆环
- running：实心圆
- paused：圆环里两道竖线
每种状态另有 attention 版本：右上角挖出一圈透明边后画一个实心点（快捷键注册失败、连接异常、有待确认的建议）。

macOS 用模板图（黑色 + 透明，系统按明暗自动着色），文件名带 Template 后缀；Windows、Linux 用彩色图。
用法：python scripts/generate-tray-icons.py（需要 Pillow）
"""
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'assets' / 'tray'
ICON_OUT = ROOT / 'assets' / 'icon'
SS = 8  # 先放大画再缩小，得到抗锯齿的边缘


def draw_glyph(size: int, color, state: str, attention: bool, background) -> Image.Image:
    big = size * SS
    img = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    u = big / 16  # 以 16 格为单位描述图形
    stroke = max(1, round(1.6 * u))
    if background is not None:
        d.rounded_rectangle([0.5 * u, 0.5 * u, 15.5 * u, 15.5 * u], radius=3.5 * u, fill=background)
    cx, cy, r = 8 * u, 8.5 * u, 5.2 * u
    if state == 'running':
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=color)
    else:
        d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=stroke)
        if state == 'paused':
            w = max(1, round(1.4 * u))
            d.line([(cx - 1.4 * u, cy - 2.2 * u), (cx - 1.4 * u, cy + 2.2 * u)], fill=color, width=w)
            d.line([(cx + 1.4 * u, cy - 2.2 * u), (cx + 1.4 * u, cy + 2.2 * u)], fill=color, width=w)
    if attention:
        ax, ay, ar = 13 * u, 3.2 * u, 2.6 * u
        d.ellipse([ax - ar - u, ay - ar - u, ax + ar + u, ay + ar + u], fill=(0, 0, 0, 0))
        mark = color if background is None else (245, 166, 35, 255)
        d.ellipse([ax - ar, ay - ar, ax + ar, ay + ar], fill=mark)
    return img.resize((size, size), Image.LANCZOS)


def draw_app_icon(size: int) -> Image.Image:
    """Dock 图标：与 icon.svg 同一图形（日历页 + 两行横线 + 圆点）。"""
    big = size * SS
    img = Image.new('RGBA', (big, big), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    u = big / 64
    d.rounded_rectangle([8 * u, 12 * u, 56 * u, 56 * u], radius=8 * u, fill=(77, 107, 254, 255))
    d.rounded_rectangle([8 * u, 12 * u, 56 * u, 24 * u], radius=6 * u, fill=(54, 81, 212, 255))
    d.rounded_rectangle([18 * u, 6 * u, 23 * u, 18 * u], radius=2.5 * u, fill=(36, 53, 143, 255))
    d.rounded_rectangle([41 * u, 6 * u, 46 * u, 18 * u], radius=2.5 * u, fill=(36, 53, 143, 255))
    w = round(4 * u)
    d.line([(19 * u, 34 * u), (45 * u, 34 * u)], fill=(255, 255, 255, 255), width=w)
    d.line([(19 * u, 42 * u), (37 * u, 42 * u)], fill=(255, 255, 255, 255), width=w)
    d.ellipse([41 * u, 39 * u, 51 * u, 49 * u], fill=(255, 255, 255, 255))
    return img.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    ICON_OUT.mkdir(parents=True, exist_ok=True)
    black = (0, 0, 0, 255)
    white = (255, 255, 255, 255)
    brand = (77, 107, 254, 255)
    for state in ('idle', 'running', 'paused'):
        for attention in (False, True):
            name = state + ('-attention' if attention else '')
            draw_glyph(16, black, state, attention, None).save(OUT / f'tray-{name}Template.png')
            draw_glyph(32, black, state, attention, None).save(OUT / f'tray-{name}Template@2x.png')
            draw_glyph(16, white, state, attention, brand).save(OUT / f'tray-{name}.png')
            draw_glyph(32, white, state, attention, brand).save(OUT / f'tray-{name}@2x.png')
    draw_app_icon(512).save(ICON_OUT / 'icon.png')
    print('wrote', sorted(p.name for p in OUT.iterdir()), 'and icon/icon.png')


if __name__ == '__main__':
    main()
