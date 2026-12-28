"""Build the clickable r061 mockup: the r057 app with a new Graph and vault menu, in one offline HTML file.

The frame, the sidebar and the other pages come from r057-sidebar/src/app.
Run from anywhere: python3 skaz-chat-results/r061-graph/tools/build.py
"""
import pathlib
import re

HERE = pathlib.Path(__file__).resolve().parents[1]
OLD = HERE.parent / 'r057-sidebar'
SRC = HERE / 'src'
read = lambda p: p.read_text(encoding='utf-8')
tool = read(OLD / 'tools' / 'build_app.py').split("\nout = ")[0]
tool = tool.replace("ROOT = pathlib.Path(__file__).resolve().parents[3]", f"ROOT = pathlib.Path({str(HERE.parents[1])!r})")
tool = tool.replace("HERE = pathlib.Path(__file__).resolve().parents[1]", f"HERE = pathlib.Path({str(OLD)!r})")
# the new files go in front of settings.js, whose last lines start the page
new = [read(SRC / f'{n}.js') for n in ('data', 'layout', 'graph', 'panel')]
tool = tool.replace("js = lambda n: read(APP / 'js' / f'{n}.js')", "js = lambda n: '\\n'.join([*NEW, read(APP / 'js' / f'{n}.js')]) if n == 'settings' else read(APP / 'js' / f'{n}.js')")
ns = {'__name__': 'r061', 'NEW': new}
exec(compile(tool, 'build_app.py', 'exec'), ns)
page = read(ns['APP'] / 'index.html')
out = page.replace('/*@CSS@*/', ns['css'] + '\n' + read(SRC / 'graph.css')).replace('<!--@SPRITE@-->', ns['sprite']).replace('/*@JS@*/', '"use strict";\n' + ns['code'])
out = re.sub(r'<title>.*?</title>', '<title>SKAZ: graph of connections, r061</title>', out)
assert "PAGES[s] ? s : 'chats'" in out
out = out.replace("PAGES[s] ? s : 'chats'", "PAGES[s] ? s : 'graph'")  # the file opens on the page it is about
missing = {n for n in re.findall(r"\bic\('([a-z0-9-]+)'", '\n'.join(new)) if f'id="i-{n}"' not in out}
assert not missing, f'icons not in the sprite: {missing}'
dest = HERE / 'skaz-061-graph.html'
dest.write_text(out, encoding='utf-8')
print(dest, len(out) // 1024, 'KB')
