"""Build the clickable r058 mockup: the whole r057 app with a new Explore, in one offline HTML file.

Sidebar, chat, Study and the other pages come from r057-sidebar/src/app; explore.js is replaced, and more.js adds commands and compaction to the ordinary chat.
Run from anywhere: python3 skaz-chat-results/r058-explore/tools/build.py
"""
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parents[1]
OLD = HERE.parent / 'r057-sidebar'
SRC = HERE / 'src'
tool = (OLD / 'tools' / 'build_app.py').read_text(encoding='utf-8').split("\nout = ")[0]
tool = tool.replace("ROOT = pathlib.Path(__file__).resolve().parents[3]", f"ROOT = pathlib.Path({str(HERE.parents[1])!r})")
tool = tool.replace("HERE = pathlib.Path(__file__).resolve().parents[1]", f"HERE = pathlib.Path({str(OLD)!r})")
tool = tool.replace("js = lambda n: read(APP / 'js' / f'{n}.js')",
                    f"NEW = pathlib.Path({str(SRC)!r})\njs = lambda n: '\\n'.join(read(NEW / f'{{x}}.js') for x in ('faces', 'data', 'guests', 'explore', 'more')) if n == 'explore' else read(APP / 'js' / f'{{n}}.js')")
ns = {'__name__': 'r058'}
exec(compile(tool, 'build_app.py', 'exec'), ns)  # the r057 builder, stopped before it writes its own file
css = '\n'.join([ns['css'], *((SRC / f'{n}.css').read_text(encoding='utf-8') for n in ('explore', 'more'))])
page = (ns['APP'] / 'index.html').read_text(encoding='utf-8')
out = page.replace('/*@CSS@*/', css).replace('<!--@SPRITE@-->', ns['sprite']).replace('/*@JS@*/', '"use strict";\n' + ns['code'])
out = re.sub(r'<title>.*?</title>', '<title>SKAZ — r058, Explore agent</title>', out)
missing = {n for n in re.findall(r"\bic\('([a-z0-9-]+)'", (SRC / 'explore.js').read_text(encoding='utf-8') + (SRC / 'more.js').read_text(encoding='utf-8')) if f'id="i-{n}"' not in out}
assert not missing, f'icons not in the sprite: {missing}'
dest = HERE / 'skaz-058-explore.html'
dest.write_text(out, encoding='utf-8')
print(dest, len(out) // 1024, 'KB')
