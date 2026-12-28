"""The committed TypeScript contract must equal what the generator produces from the live schema."""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path
from types import ModuleType

import pytest

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / "scripts" / "gen-kb-types.py"


def generator() -> ModuleType:
    spec = importlib.util.spec_from_file_location("gen_kb_types", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_types_gen_ts_is_fresh() -> None:
    module = generator()
    expected = module.render()
    current = module.OUTPUT.read_text(encoding="utf-8") if module.OUTPUT.exists() else ""
    assert current == expected, f"frontend/src/api/kb/types.gen.ts is stale. Run: {module.COMMAND}"


def test_generator_uses_its_checkout_not_an_installed_or_foreign_package(tmp_path: Path) -> None:
    foreign = tmp_path / "foreign"
    package = foreign / "skaz"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("raise RuntimeError('FOREIGN-SKAZ-MUST-NOT-LOAD')\n")
    result = subprocess.run(
        [sys.executable, str(SCRIPT), "--check"], cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": str(foreign)}, capture_output=True, text=True, timeout=45,
        check=False)
    assert result.returncode == 0, result.stdout + result.stderr


def test_generator_refuses_an_already_loaded_foreign_package(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    import skaz

    monkeypatch.setattr(skaz, "__file__", str(tmp_path / "other-checkout" / "skaz" / "__init__.py"))
    with pytest.raises(RuntimeError, match="different checkout"):
        generator().load_openapi()


def test_generator_covers_only_kb_routes_and_their_schemas() -> None:
    text = generator().render()
    assert '"GET /kb/wiki/pages/{page_id}"' in text
    assert "export interface KbPage {" in text
    assert "/sessions" not in text and "HTTPValidationError" not in text
    assert "section: string | null;" in text
    assert 'owner: "agent" | "user" | "user_edited";' in text


def test_ts_rendering_of_schema_shapes() -> None:
    module = generator()
    spec = {
        "paths": {"/kb/x": {"post": {
            "requestBody": {"content": {"application/json": {"schema": {"$ref": "#/components/schemas/In"}}}},
            "responses": {"200": {"content": {"application/json": {"schema": {
                "type": "array", "items": {"$ref": "#/components/schemas/Out"}}}}}},
        }}, "/other": {"get": {"responses": {}}}},
        "components": {"schemas": {
            "In": {"type": "object", "properties": {"tags": {"type": "array", "items": {
                "anyOf": [{"type": "string"}, {"type": "null"}]}}}, "required": []},
            "Out": {"type": "object", "properties": {
                "mode": {"const": "a"},
                "map": {"type": "object", "additionalProperties": {"type": "integer"}},
                "nested": {"type": "object", "properties": {"x-y": {"type": "boolean"}}, "required": ["x-y"]},
            }, "required": ["mode", "map", "nested"]},
            "Unused": {"type": "object", "properties": {"a": {"type": "string"}}},
        }},
    }
    text = module.render(spec)
    assert "tags?: Array<string | null>;" in text
    assert 'mode: "a";' in text and "map: Record<string, number>;" in text
    assert '"x-y": boolean;' in text
    assert "Unused" not in text and "/other" not in text
    assert "response: Array<Out>;" in text


@pytest.mark.parametrize("qualifier_kind", ["object", "string"])
def test_array_schema_does_not_shadow_the_mutable_array_type(tmp_path: Path, qualifier_kind: str) -> None:
    tsc = REPO / "node_modules" / "typescript" / "bin" / "tsc"
    if not tsc.is_file():
        pytest.skip("Compile the generated contract with the project's TypeScript (run npm ci)")

    array_ref = {"$ref": "#/components/schemas/Array"}
    global_ref = {"$ref": "#/components/schemas/globalThis"}
    nullable_array_ref = {"anyOf": [array_ref, {"type": "null"}]}
    qualifier_schema = (
        {"type": "object", "properties": {"token": {"type": "string"}}, "required": ["token"]}
        if qualifier_kind == "object" else {"type": "string"}
    )
    spec = {
        "paths": {"/kb/x": {"get": {
            "parameters": [{"name": "names", "in": "query", "schema": {
                "type": "array", "items": {"type": "string"},
            }}],
            "responses": {"200": {"content": {"application/json": {"schema": {
                "type": "array", "items": array_ref,
            }}}}},
        }}},
        "components": {"schemas": {
            "Array": {"type": "object", "properties": {
                "scope": global_ref,
                "grid": {"type": "array", "items": {"type": "array", "items": nullable_array_ref}},
                "maybe": {"anyOf": [{"type": "array", "items": array_ref}, {"type": "null"}]},
            }, "required": ["scope", "grid", "maybe"]},
            "globalThis": qualifier_schema,
        }},
    }
    (tmp_path / "types.gen.ts").write_text(generator().render(spec), encoding="utf-8")
    scope_type = "{ token: string }" if qualifier_kind == "object" else "string"
    (tmp_path / "contract.ts").write_text(f"""\
import type {{ Array as Schema, globalThis as Scope, KbEndpoints }} from './types.gen';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
type Endpoint = KbEndpoints['GET /kb/x'];
type ScopeShape = Assert<Equal<Scope, {scope_type}>>;
type ResponseShape = Assert<Equal<Endpoint['response'], Schema[]>>;
type QueryShape = Assert<Equal<Endpoint['query'], {{ names?: string[] }}>>;
type ElementScope = Assert<Equal<Schema['scope'], Scope>>;
type NestedNullableElements = Assert<Equal<Schema['grid'], (Schema | null)[][]>>;
type NullableArray = Assert<Equal<Schema['maybe'], Schema[] | null>>;
declare const items: Endpoint['response'];
declare const element: Schema;
items.push(element);
element.grid[0].push(null);
""", encoding="utf-8")
    result = subprocess.run(
        ["node", str(tsc), "--ignoreConfig", "--noEmit", "--strict", "--pretty", "false", "contract.ts"],
        cwd=tmp_path, capture_output=True, text=True, timeout=45, check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
