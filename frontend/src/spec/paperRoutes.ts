import { parse } from '@babel/parser';
import babelTraverse from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import { isCallExpression, isIdentifier, isMemberExpression, isJSXIdentifier, isStringLiteral, isObjectExpression, isObjectProperty } from '@babel/types';
import type { Program, CallExpression, OptionalCallExpression, Node } from '@babel/types';
import { dirname, resolve } from 'node:path';

// Inspect actual requests in renderer code. Contract names, test doubles, comments and
// arbitrary URL strings are not evidence. A dynamic value can fill one ID, never a verb
// or a fixed path component. Restrict resolution to the expressions used by Paper.
const traverse = typeof babelTraverse === 'function' ? babelTraverse : (babelTraverse as { default: typeof babelTraverse }).default;
type Paths = Array<string>;
const append = (left: Paths, right: Paths): Paths => left.flatMap((a) => right.map((b) => a + b));
const clean = (file: string) => file.replace(/\.tsx?$/, '');

type SourceMap = ReadonlyMap<string, string>;

function fromNetwork(p: NodePath, name: string) {
  const binding = p.scope.getBinding(name)?.path;
  return binding?.isImportSpecifier() && binding.parentPath.isImportDeclaration()
    && /(?:^|\/)(?:core|network)$/.test(binding.parentPath.node.source.value);
}

export function paperRequests(sources: SourceMap, desktop: SourceMap = new Map()): Set<string> {
  const bridge = new Set<string>();
  function checkBridge(p: NodePath<CallExpression | OptionalCallExpression>) {
    const node = p.node;
    const { callee, arguments: [arg] } = node;
    if (!isMemberExpression(callee) || !isIdentifier(callee.property)) { return; }
    const method = callee.property.name;
    if (isIdentifier(callee.object, { name: 'api' }) && fromNetwork(p, 'api')) {
      if (method === 'showInFinder' && isObjectExpression(arg)) {
        for (const prop of arg.properties) {
          if (isObjectProperty(prop) && isIdentifier(prop.key, { name: 'kind' }) && isStringLiteral(prop.value)) {
            bridge.add(method + ':' + prop.value.value);
          }
        }
      } else { bridge.add(method); }
    }
    if (isCallExpression(callee.object) && isIdentifier(callee.object.callee, { name: 'native' })) {
      const native = p.scope.getBinding('native')?.path;
      if (native?.isFunctionDeclaration()) {
        native.traverse({ ReturnStatement(ret) {
          const value = ret.node.argument;
          if (isMemberExpression(value) && isIdentifier(value.object, { name: 'api' }) &&
            isIdentifier(value.property, { name: 'nativeIntake' }) && fromNetwork(ret, 'api')) {
            bridge.add('native.' + method);
          }
        } });
      }
    }
  }
  const result = new Set<string>();
  const modules = new Map<string, NodePath<Program>>();
  const calls: Array<NodePath<CallExpression>> = [];
  // Follow the actual entry point, including the lazy screens. A spare module
  // containing a request must not keep a disconnected feature green.
  const code = new Map([...sources].map(([file, source]) => [clean(resolve(file)), source]));
  const pending = new Set([...code.keys()].filter((file) => /[\\/]main$/.test(file)));
  for (const file of pending) {
    const source = code.get(file);
    if (!source) { continue; }
    const include = (path: string) => {
      if (!path.startsWith('.')) { return; }
      const target = clean(resolve(dirname(file), path));
      pending.add(code.has(target) ? target : resolve(target, 'index'));
    };
    const ast = parse(source, { sourceType: 'module', sourceFilename: file, plugins: ['typescript', 'jsx'] });
    traverse(ast, {
      Program(p) { modules.set(file, p); },
      ImportDeclaration({ node }) { if (node.importKind !== 'type') { include(node.source.value); } },
      ExportNamedDeclaration({ node }) { if (node.source && node.exportKind !== 'type') { include(node.source.value); } },
      ExportAllDeclaration({ node }) { if (node.exportKind !== 'type') { include(node.source.value); } },
      CallExpression(p) {
        const { callee, arguments: [arg] } = p.node;
        if (callee.type === 'Import' && isStringLiteral(arg)) { include(arg.value); }
        calls.push(p);
        checkBridge(p);
      },
      OptionalCallExpression: checkBridge,
    });
  }

  function declaration(p: NodePath, name: string) {
    const binding = p.scope.getBinding(name)?.path;
    if (binding?.isImportSpecifier() && binding.parentPath.isImportDeclaration() && isIdentifier(binding.node.imported)) {
      const file = p.node.loc?.filename;
      if (!file) { return; }
      const from = clean(resolve(dirname(file), binding.parentPath.node.source.value));
      return modules.get(from)?.scope.getBinding(binding.node.imported.name)?.path;
    }
    return binding;
  }

  function paths(p: NodePath<Node | undefined | null>, condition?: [string, boolean], depth = 0): Paths {
    if (depth > 15) { return ['*']; }
    const read = (other: NodePath<Node | undefined | null>): Paths => paths(other, condition, depth + 1);
    if (p.isStringLiteral()) { return [p.node.value]; }
    if (p.isBinaryExpression({ operator: '+' })) { return append(read(p.get('left')), read(p.get('right'))); }
    if (p.isTemplateLiteral()) {
      const parts = p.get('expressions');
      return p.node.quasis.reduce<Paths>((acc, q, i) =>
        append(append(acc, [q.value.raw]), parts[i] ? read(parts[i]) : ['']), ['']);
    }
    if (p.isConditionalExpression()) {
      if (condition && isIdentifier(p.node.test, { name: condition[0] })) {
        return read(p.get(condition[1] ? 'consequent' : 'alternate'));
      }
      return [...read(p.get('consequent')), ...read(p.get('alternate'))];
    }
    if (p.isIdentifier()) {
      const binding = declaration(p, p.node.name);
      if (binding?.isVariableDeclarator()) {
        if (binding.node.init) { return read(binding.get('init')); }
        const assignments = binding.scope.getBinding(p.node.name)?.constantViolations ?? [];
        return assignments.flatMap((a) => a.isAssignmentExpression() ? read(a.get('right')) : []);
      }
      // A path passed from the parent component or through a helper in the same module.
      if (binding?.isIdentifier() || binding?.isObjectPattern()) {
        const fn = binding.getFunctionParent();
        if (fn?.isFunctionDeclaration() && fn.node.id) {
          const refs = fn.parentPath.scope.getBinding(fn.node.id.name)?.referencePaths ?? [];
          const index = fn.node.params.indexOf(binding.node);
          const data = refs.flatMap(({ parentPath: use }) => {
            if (use?.isCallExpression() && index >= 0) {
              const arg = use.get('arguments')[index];
              return arg ? read(arg) : [];
            }
            if (!use?.isJSXOpeningElement()) { return []; }
            return use.get('attributes').flatMap((attr) => {
              if (!attr.isJSXAttribute() || !isJSXIdentifier(attr.node.name, { name: p.node.name })) { return []; }
              const value = attr.get('value');
              return value.isJSXExpressionContainer() ? read(value.get('expression')) : [];
            });
          });
          if (data.length) { return data; }
        }
        if (fn?.isObjectMethod() && isIdentifier(fn.node.key)) {
          const key = fn.node.key.name;
          const index = fn.node.params.indexOf(binding.node);
          const data = calls.flatMap((call) => {
            const target = call.node.callee;
            if (!isMemberExpression(target) || !isIdentifier(target.property, { name: key })) { return []; }
            const arg = call.get('arguments')[index];
            return arg ? read(arg) : [];
          });
          if (data.length) { return data; }
        }
      }
    }
    if (p.isCallExpression() && isIdentifier(p.node.callee) && /path$/i.test(p.node.callee.name)) {
      const binding = declaration(p, p.node.callee.name);
      const fn = binding?.isVariableDeclarator() ? binding.get('init') : binding;
      if (fn?.isArrowFunctionExpression()) { return read(fn.get('body')); }
      if (fn?.isFunctionDeclaration()) {
        const values: Paths = [];
        fn.traverse({ ReturnStatement(ret) { values.push(...read(ret.get('argument'))); } });
        return values;
      }
    }
    return ['*'];
  }

  for (const call of calls) {
    const fn = call.node.callee;
    const owner = isMemberExpression(fn) ? fn.object : fn;
    if (!isIdentifier(owner)) { continue; }
    if (!fromNetwork(call, owner.name)) { continue; }
    const [first, second] = call.get('arguments');
    if (!first) { continue; }
    function add(method: string, values: Paths) {
      for (const value of values) {
        if (value.startsWith('/')) { result.add(method + ' ' + value); }
      }
    }
    if (isIdentifier(fn, { name: 'get' })) { add('GET', paths(first)); }
    if (isIdentifier(fn, { name: 'send' }) && second) {
      if (first.isConditionalExpression() && isIdentifier(first.node.test)) {
        // A shared conditional selects both the HTTP method and the base URL.
        for (const whenTrue of [true, false]) {
          for (const method of paths(first.get(whenTrue ? 'consequent' : 'alternate'))) {
            add(method, paths(second, [first.node.test.name, whenTrue]));
          }
        }
      } else { for (const method of paths(first)) { add(method, paths(second)); } }
    }
    if (owner.name === 'api' && isMemberExpression(fn) && isIdentifier(fn.property, { name: 'request' }) && first.isObjectExpression()) {
      const props = new Map<string, Paths>();
      for (const prop of first.get('properties')) {
        if (prop.isObjectProperty() && isIdentifier(prop.node.key) && ['method', 'path'].includes(prop.node.key.name)) {
          props.set(prop.node.key.name, paths(prop.get('value')));
        }
      }
      for (const method of props.get('method') ?? []) { add(method, props.get('path') ?? []); }
    }
  }
  // These operations go through dedicated IPC instead of api.request. Require
  // both the renderer action and an HTTP request in its Electron handler.
  for (const [name, source] of desktop) {
    const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
    traverse(ast, { CallExpression(p) {
      const fn = p.node.callee;
      const [first, second] = p.get('arguments');
      const owner = p.getFunctionParent();
      if (name === 'kbBridge' && bridge.has('native.importSelection') && owner?.isObjectMethod()
        && isIdentifier(owner.node.key, { name: 'importSelection' }) && isIdentifier(fn, { name: 'postJson' }) && second?.isStringLiteral()) {
        result.add('POST ' + second.node.value);
      }
      if (name === 'toolSources' && owner?.isFunctionDeclaration() && owner.node.id &&
        bridge.has(owner.node.id.name + 'ToolSource') && isIdentifier(fn, { name: 'post' }) && first?.isStringLiteral()) {
        result.add('POST ' + first.node.value);
      }
      if (name === 'libraryActions' && isMemberExpression(fn) && isIdentifier(fn.property, { name: 'getJson' }) && first) {
        for (const path of paths(first)) {
          const kind = path.startsWith('/kb/materials/') ? 'material' : 'page';
          if (bridge.has('showInFinder:' + kind)) { result.add('GET ' + path); }
        }
      }
    } });
  }
  return result;
}

export function callsRoute(requests: ReadonlySet<string>, route: string, contracts: ReadonlyArray<string> = []): boolean {
  const parts = route.split('/');
  return [...requests].some((request) => {
    if (contracts.includes(request) && request !== route) { return false; }
    const actual = request.split('/');
    return parts.length === actual.length && parts.every((part, i) => part === actual[i]
      || (/^\{\w+\}$/.test(part) && Boolean(actual[i])));
  });
}
