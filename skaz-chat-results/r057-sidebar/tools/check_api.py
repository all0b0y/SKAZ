"""Check that every request the mockup names exists in the real backend.

Reads the FastAPI decorators (no import, no server) and the call(...) lines in
src/app/js. Chat operations go through the app's chat client instead of a path
and are compared with BbChatRequest in frontend/src/api/bbChat.ts.

    python3 tools/check_api.py          problems only, exit 1 if there are any
    python3 tools/check_api.py --routes wiki     print the real routes with "wiki"
"""
import ast, pathlib, re, sys

HERE = pathlib.Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
METHODS = {"get", "post", "put", "patch", "delete"}


def routes():
    out, over = set(), nested()
    for f in (ROOT / "backend/src/skaz").rglob("*.py"):
        text = f.read_text()
        if "APIRouter(" not in text:
            continue
        tree, prefix = ast.parse(text), {}
        for n in ast.walk(tree):
            if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call) and getattr(n.value.func, "id", "") == "APIRouter":
                p = next((k.value.value for k in n.value.keywords if k.arg == "prefix" and isinstance(k.value, ast.Constant)), "") or over.get(f.stem, "")
                prefix[n.targets[0].id] = p
        for n in ast.walk(tree):
            if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for d in n.decorator_list:
                if (isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute) and d.func.attr in METHODS
                        and getattr(d.func.value, "id", None) in prefix and d.args and isinstance(d.args[0], ast.Constant)):
                    out.add((d.func.attr.upper(), prefix[d.func.value.id] + d.args[0].value, f"{f.relative_to(ROOT)}:{n.lineno}"))
    return out


def nested():
    """Routers without a prefix of their own take the one of the router that includes them."""
    out = {}
    for f in (ROOT / "backend/src/skaz").rglob("*.py"):
        text = f.read_text()
        base = re.search(r"^router = APIRouter\(\s*prefix=\"([^\"]+)", text, re.M)
        for m in re.finditer(r"^router\.include_router\((\w+)\.router\)", text, re.M):
            out[m[1]] = base[1] if base else ""
    return out


def chat_ops():
    """Operations of the app's chat client: the BbChatRequest union, plus the grouped ones used in paper/src/chats."""
    text = (ROOT / "frontend/src/api/bbChat.ts").read_text()
    ops = {q for m in re.finditer(r"op: ((?:'\w+'(?: \| )?)+)", text) for q in re.findall(r"'(\w+)'", m[1])}
    client = "\n".join(f.read_text() for f in (ROOT / "paper/src").rglob("*.ts*"))
    return ops | {f"{a}.{b}" for a, b in re.findall(r"\b(interactions|toolGrants|product|skills|usage)\??\.(\w+)", client)}


def shape(path):
    """Path as segments; a parameter is '*'."""
    path = re.sub(r"\$\{[^}]*\}|\{[^}]*\}", "*", path.split("?")[0])
    return tuple(path.strip("/").split("/"))


def same(a, b):
    return len(a) == len(b) and all(x == y or y == "*" for x, y in zip(a, b))


def paths(expr, text):
    """Every path a call can produce: a template, `… + (x ? 'a' : 'b')`, or a name looked up in SAVES."""
    m = re.match(r"(['`])(.*?)\1(?: \+ \([^?]*\? '([\w-]+)' : '([\w-]+)'\))?", expr)
    if not m:
        return re.findall(r"'(/kb/[^']+)'", expr.split(', {')[0]) or [expr[:60]]
    out = [m[2] + t for t in (m[3], m[4])] if m[3] else [m[2]]
    if "${SAVES[id]}" in m[2]:
        table = text[text.index("const SAVES = {"):]
        names = sorted(set(re.findall(r": '(\w+)'", table[:table.index("};")])))
        out = [m[2].replace("${SAVES[id]}", n) for n in names]
    return out


def main():
    real = routes()
    if "--routes" in sys.argv:
        want = sys.argv[-1] if sys.argv[-1] != "--routes" else ""
        for m, p, w in sorted(real, key=lambda r: (r[1], r[0])):
            if want in p:
                print(f"{m:6} {p}   {w}")
        return 0
    ops, bad, seen = chat_ops(), [], 0
    for f in sorted((HERE / "src/app/js").glob("*.js")):
        text = f.read_text()
        for m in re.finditer(r"(?<!function )\bcall\('(\w+)', ", text):
            where, rest = f"{f.name}:{text.count(chr(10), 0, m.start()) + 1}", text[m.end():m.end() + 300]
            if m[1] == "chat":
                op = re.match(r"'([\w.]+)'", rest)
                seen += 1
                if not op or op[1] not in ops:
                    bad.append(f"{where}  chat {rest[:40]!r} is not an operation of the chat client")
                continue
            for path in paths(rest, text):
                seen += 1
                got = shape(path)
                if not any(meth == m[1] and same(got, shape(p)) for meth, p, _ in real):
                    other = sorted({meth for meth, p, _ in real if same(got, shape(p))})
                    bad.append(f"{where}  {m[1]} {path}" + (f"   (exists as {', '.join(other)})" if other else ""))
    print(f"{len(real)} real routes, {seen} requests in the mockup, {len(bad)} do not match")
    print("\n".join(bad))
    return bool(bad)


if __name__ == "__main__":
    sys.exit(main())
