"""Render Vista window, launcher and tray PNGs from the canonical Triad artwork."""

import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# --accent-soft and --selected from web/src/ui/tokens.css.
LIGHT = ('#edf4ff', '#dceaff')
DARK = ('#283142', '#43454a')


def render(output, *, dark=False, pixels=64, mobile=False):
    background, border = DARK if dark else LIGHT
    source = 'mark-dark.svg' if dark else 'mark-light.svg'
    mark = ET.parse(ROOT / 'web/src/brand' / source).getroot()
    # Match the welcome icon's 34 px artwork inside its 52 px border box.
    mark.attrib.update(x='9', y='9', width='34', height='34')
    badge = ET.fromstring('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52"/>')
    if mobile:
        ET.SubElement(badge, 'rect', width='52', height='52', fill=background)
    else:
        ET.SubElement(badge, 'circle', cx='26', cy='26', r='25.5', fill=background, stroke=border)
    badge.append(mark)
    subprocess.run(['rsvg-convert', '-w', str(pixels), '-o', ROOT / output],
                   input=ET.tostring(badge), check=True)


if __name__ == '__main__':
    subprocess.run(['rsvg-convert', '-w', '64', '-o', ROOT / 'desktop/vista-mark.png',
                    ROOT / 'web/src/brand/mark-light.svg'], check=True)
    render('desktop/vista.png')
    render('desktop/vista-tray.png')
    render('desktop/vista-tray-dark.png', dark=True)
    # iOS applies its own mask.
    for name, pixels in [('60x60@2x', 120), ('60x60@3x', 180),
                         ('76x76@2x~ipad', 152), ('83.5x83.5@2x~ipad', 167)]:
        render(f'ios/icons/AppIcon{name}.png', pixels=pixels, mobile=True)
