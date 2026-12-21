"""Build the clickable r057 mockup (every page) into one offline HTML file.

Same fonts, icons and agent marks as the shipped renderer (paper/). The animal engine is a port of paper/src/composer/zoo.js
and is wrapped so its names stay apart from the page's.
Run from anywhere: python3 skaz-chat-results/r057-sidebar/tools/build_app.py
"""
import base64
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[3]
HERE = pathlib.Path(__file__).resolve().parents[1]
APP = HERE / 'src' / 'app'
read = lambda p: p.read_text(encoding='utf-8')

faces = []
for name, rng in [
    ('inter-latin', 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+2000-206F, U+20AC, U+2122, U+2190-2199, U+2212, U+2318'),
    ('inter-cyrillic', 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116'),
]:
    data = base64.b64encode((ROOT / 'paper' / 'fonts' / f'{name}.woff2').read_bytes()).decode()
    faces.append("@font-face { font-family: 'SKAZ Inter'; font-style: normal; font-weight: 100 900; font-display: block; "
                 f"src: url(data:font/woff2;base64,{data}) format('woff2'); unicode-range: {rng}; }}")
sprite = ''.join(re.findall(r'<svg[^>]*>(?:(?!</svg>).)*?<symbol.*?</svg>', read(ROOT / 'paper' / 'index.html'), re.S))

css = read(APP / 'css' / 'base.css').replace('/*@FONTS@*/', '\n'.join(faces)) + '\n' + read(APP / 'css' / 'app.css')
js = lambda n: read(APP / 'js' / f'{n}.js')
zoo = f"const ZOO = (() => {{\n{js('species')}\n{js('zoo')}\nreturn {{ mount, thumbs, sprite, mountPerch, dropDrawings, SPECIES, ORDER, SIZE_L, COUNT_L }};\n}})();"
code = '\n'.join([zoo, *(js(n) for n in ['catalog', 'core', 'data', 'shell', 'chat', 'library', 'explore', 'study', 'misc', 'settings'])])
assert '</script' not in code.lower(), 'a closing script tag inside the code would end the page early'
used = set(re.findall(r"#i-([a-z0-9-]+)", read(APP / 'index.html'))) | set(re.findall(r"\bic\('([a-z0-9-]+)'", code))
missing = sorted(i for i in used if f'id="i-{i}"' not in sprite + read(APP / 'index.html'))
assert not missing, f'icons missing from the sprite: {missing}'

out = read(APP / 'index.html').replace('/*@CSS@*/', css).replace('<!--@SPRITE@-->', sprite).replace('/*@JS@*/', '"use strict";\n' + code)
dest = HERE / 'skaz-057-app.html'
dest.write_text(out, encoding='utf-8')
print(dest, len(out) // 1024, 'KB')
