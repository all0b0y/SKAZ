"""Build the r057 sidebar mockup into one offline HTML file.

Inlines the Inter fonts and the icon sprite from the shipped renderer (paper/),
so the mockup uses the same icons and agent marks as the app.
Run from the repository root: python3 skaz-chat-results/r057-sidebar/tools/build.py
"""
import base64
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[3]
HERE = pathlib.Path(__file__).resolve().parents[1]

src = (HERE / 'src' / 'sidebar.html').read_text(encoding='utf-8')

faces = []
for name, rng in [
    ('inter-latin', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122, U+2190-2199, U+2212, U+2318'),
    ('inter-cyrillic', 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116'),
]:
    data = base64.b64encode((ROOT / 'paper' / 'fonts' / f'{name}.woff2').read_bytes()).decode()
    faces.append("@font-face { font-family: 'SKAZ Inter'; font-style: normal; font-weight: 100 900; font-display: block; "
                 f"src: url(data:font/woff2;base64,{data}) format('woff2'); unicode-range: {rng}; }}")

index = (ROOT / 'paper' / 'index.html').read_text(encoding='utf-8')
sprite = ''.join(re.findall(r'<svg[^>]*>(?:(?!</svg>).)*?<symbol.*?</svg>', index, re.S))

out = src.replace('/*@FONTS@*/', '\n'.join(faces)).replace('<!--@SPRITE@-->', sprite)
dest = HERE / 'skaz-057-sidebar.html'
dest.write_text(out, encoding='utf-8')
print(dest, len(out) // 1024, 'KB')
