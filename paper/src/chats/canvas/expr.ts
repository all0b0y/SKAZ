import { z } from 'zod'
import { computed, createFunctionImplementation, getValue } from '@a2ui/web_core'
import type { DataContext } from '@a2ui/web_core'

export const MAX_EXPR_CHARS = 300
const MAX_TOKENS = 200
const MAX_DEPTH = 16
const MAX_STEPS = 500

const CONSTANTS = {
  pi: Math.PI,
  PI: Math.PI,
  e: Math.E,
  E: Math.E,
  true: true,
  false: false,
} satisfies { [key: string]: number | boolean }

type ExprScalar = number | boolean | string
export type ExprVal = ExprScalar | null | undefined
type ExprRecord = { [name: string]: ExprVal | ExprRecord }
export function scalar(value: unknown): ExprVal {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {return value}
  return undefined
}
type ParsedExpr = { ast: Node; vars: Set<string> }

function isExprRecord(v: unknown): v is ExprRecord {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
const SVG_PATH_RE = /^\s*[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE.,+\-\s]{0,1999}$/u

export function isSafeSvgPath(d: string): boolean {
  return SVG_PATH_RE.test(d.trim())
}

function clamp(v: number, lo: number, hi: number): number {
  const min = Math.min(lo, hi)
  const max = Math.max(lo, hi)
  return Math.min(Math.max(v, min), max)
}

const roundFn = (x: number, digits = 0): number => {
  if (!Number.isFinite(digits) || digits < 0 || digits > 10) {throw new Error('digits out of range')}
  const d = Math.trunc(digits)
  const f = 10 ** d
  return d ? Math.round(x * f) / f : Math.round(x)
}

type Operation = { fn: (...args: Array<number>) => number; min: number; max: number | null }
const operations = {
  abs: { fn: Math.abs, min: 1, max: 1 },
  sqrt: { fn: Math.sqrt, min: 1, max: 1 },
  cbrt: { fn: Math.cbrt, min: 1, max: 1 },
  pow: { fn: Math.pow, min: 2, max: 2 },
  sin: { fn: Math.sin, min: 1, max: 1 },
  cos: { fn: Math.cos, min: 1, max: 1 },
  tan: { fn: Math.tan, min: 1, max: 1 },
  asin: { fn: Math.asin, min: 1, max: 1 },
  acos: { fn: Math.acos, min: 1, max: 1 },
  atan: { fn: Math.atan, min: 1, max: 1 },
  atan2: { fn: Math.atan2, min: 2, max: 2 },
  sinh: { fn: Math.sinh, min: 1, max: 1 },
  cosh: { fn: Math.cosh, min: 1, max: 1 },
  tanh: { fn: Math.tanh, min: 1, max: 1 },
  exp: { fn: Math.exp, min: 1, max: 1 },
  ln: { fn: Math.log, min: 1, max: 1 },
  log: { fn: (x, base = Math.E) => Math.log(x) / Math.log(base), min: 1, max: 2 },
  log10: { fn: Math.log10, min: 1, max: 1 },
  log2: { fn: Math.log2, min: 1, max: 1 },
  floor: { fn: Math.floor, min: 1, max: 1 },
  ceil: { fn: Math.ceil, min: 1, max: 1 },
  round: { fn: roundFn, min: 1, max: 2 },
  trunc: { fn: Math.trunc, min: 1, max: 1 },
  sign: { fn: Math.sign, min: 1, max: 1 },
  min: { fn: (...xs) => Math.min(...xs), min: 1, max: null },
  max: { fn: (...xs) => Math.max(...xs), min: 1, max: null },
  clamp: { fn: clamp, min: 3, max: 3 },
  lerp: { fn: (a, b, t) => a + (b - a) * t, min: 3, max: 3 },
  mod: { fn: (a, b) => { if (b === 0) {throw new Error('mod by zero')} return a % b }, min: 2, max: 2 },
} satisfies Record<string, Operation>
const FUNCTIONS = new Map<string, Operation>(Object.entries(operations))
const constants = new Map<string, number | boolean>(Object.entries(CONSTANTS))

type Tok =
  | { kind: 'num'; val: number }
  | { kind: 'str'; val: string }
  | { kind: 'id'; val: string }
  | { kind: 'op'; val: string }
  | { kind: 'lpar' | 'rpar' | 'comma' | 'q' | 'colon' | 'eof'; val: string }

const NUMBER_RE = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/u
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/u
const FORMAT_FIELD_RE = /\{([A-Za-z_][A-Za-z0-9_.]*)(?::\.([0-6])f)?\}/gu

function tokenize(expr: string): Array<Tok> {
  if (typeof expr !== 'string' || expr.length > MAX_EXPR_CHARS) {
    throw new Error('Expression invalid or too long')
  }
  const tokens: Array<Tok> = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i] ?? ''
    if (/\s/u.test(ch)) {i++; continue}
    if (ch === '(') {tokens.push({ kind: 'lpar', val: ch }); i++}
    else if (ch === ')') {tokens.push({ kind: 'rpar', val: ch }); i++}
    else if (ch === ',') {tokens.push({ kind: 'comma', val: ch }); i++}
    else if (ch === '?') {tokens.push({ kind: 'q', val: ch }); i++}
    else if (ch === ':') {tokens.push({ kind: 'colon', val: ch }); i++}
    else if (['<=', '>=', '==', '!=', '&&', '||'].includes(expr.slice(i, i + 2))) {
      tokens.push({ kind: 'op', val: expr.slice(i, i + 2) }); i += 2
    } else if ('+-*/%^<>!'.includes(ch)) {
      tokens.push({ kind: 'op', val: ch }); i++
    } else if (ch === '"' || ch === "'") {
      const q = ch
      i++
      let out = ''
      while (i < expr.length && expr[i] !== q) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          const nxt = expr[i + 1] ?? ''
          out += nxt === 'n' ? '\n' : nxt === 't' ? '\t' : nxt
          i += 2
        } else {
          out += expr[i]
          i++
        }
      }
      if (i >= expr.length || expr[i] !== q) {throw new Error('Unterminated string')}
      i++
      tokens.push({ kind: 'str', val: out })
    } else if (/\d/u.test(ch) || (ch === '.' && i + 1 < expr.length && /\d/u.test(expr[i + 1] ?? ''))) {
      const m = NUMBER_RE.exec(expr.slice(i))
      if (!m) {throw new Error('Invalid number')}
      const n = Number(m[0])
      if (!Number.isFinite(n)) {throw new Error('Non-finite number')}
      tokens.push({ kind: 'num', val: n })
      i += m[0].length
    } else if (/[A-Za-z_]/u.test(ch)) {
      const m = IDENT_RE.exec(expr.slice(i))
      if (!m) {throw new Error('Invalid identifier')}
      const name = m[0]
      if (name.split('.').some(p => FORBIDDEN.has(p))) {throw new Error('Forbidden identifier')}
      tokens.push({ kind: 'id', val: name })
      i += name.length
    } else {
      throw new Error(`Unexpected character '${ch}'`)
    }
    if (tokens.length > MAX_TOKENS) {throw new Error('Too many tokens')}
  }
  tokens.push({ kind: 'eof', val: '' })
  return tokens
}

type Node =
  | { t: 'lit'; v: number | boolean | string }
  | { t: 'var'; name: string }
  | { t: 'un'; op: string; arg: Node }
  | { t: 'bin'; op: string; l: Node; r: Node }
  | { t: 'cond'; c: Node; y: Node; n: Node }
  | { t: 'call'; name: string; args: Array<Node> }

function depthCheck(d: number) {
  if (d > MAX_DEPTH) {throw new Error('Nesting too deep')}
}

function parse(expr: string): ParsedExpr {
  const tokens = tokenize(expr)
  if (tokens.length <= 1) {throw new Error('Empty expression')}
  let pos = 0
  const vars = new Set<string>()
  const cur = (): Tok => tokens[pos] ?? { kind: 'eof', val: '' }
  const eat = (kind: Tok['kind']) => {
    const t = cur()
    if (t.kind !== kind) {throw new Error(`Expected ${kind}`)}
    pos++
    return t
  }

  function ternary(d: number): Node {
    depthCheck(d)
    const c = logicOr(d + 1)
    if (cur().kind === 'q') {
      pos++
      const y = ternary(d + 1)
      eat('colon')
      const n = ternary(d + 1)
      return { t: 'cond', c, y, n }
    }
    return c
  }
  function logicOr(d: number): Node {
    let n = logicAnd(d)
    while (cur().kind === 'op' && cur().val === '||') {pos++; n = { t: 'bin', op: '||', l: n, r: logicAnd(d) }}
    return n
  }
  function logicAnd(d: number): Node {
    let n = eq(d)
    while (cur().kind === 'op' && cur().val === '&&') {pos++; n = { t: 'bin', op: '&&', l: n, r: eq(d) }}
    return n
  }
  function eq(d: number): Node {
    let n = cmp(d)
    let tok = cur()
    while (tok.kind === 'op' && (tok.val === '==' || tok.val === '!=')) {
      const op = tok.val; pos++; n = { t: 'bin', op, l: n, r: cmp(d) }; tok = cur()
    }
    return n
  }
  function cmp(d: number): Node {
    let n = add(d)
    let tok = cur()
    while (tok.kind === 'op' && ['<', '<=', '>', '>='].includes(tok.val)) {
      const op = tok.val; pos++; n = { t: 'bin', op, l: n, r: add(d) }; tok = cur()
    }
    return n
  }
  function add(d: number): Node {
    let n = mul(d)
    let tok = cur()
    while (tok.kind === 'op' && (tok.val === '+' || tok.val === '-')) {
      const op = tok.val; pos++; n = { t: 'bin', op, l: n, r: mul(d) }; tok = cur()
    }
    return n
  }
  function mul(d: number): Node {
    let n = unary(d)
    let tok = cur()
    while (tok.kind === 'op' && (tok.val === '*' || tok.val === '/' || tok.val === '%')) {
      const op = tok.val; pos++; n = { t: 'bin', op, l: n, r: unary(d) }; tok = cur()
    }
    return n
  }
  function unary(d: number): Node {
    depthCheck(d)
    const tok = cur()
    if (tok.kind === 'op' && ['+', '-', '!'].includes(tok.val)) {
      const op = tok.val; pos++; return { t: 'un', op, arg: unary(d + 1) }
    }
    return pow(d)
  }
  function pow(d: number): Node {
    const base = primary(d)
    if (cur().kind === 'op' && cur().val === '^') {pos++; return { t: 'bin', op: '^', l: base, r: unary(d + 1) }}
    return base
  }
  function primary(d: number): Node {
    depthCheck(d)
    const tok = cur()
    if (tok.kind === 'num' || tok.kind === 'str') {pos++; return { t: 'lit', v: tok.val }}
    if (tok.kind === 'lpar') {pos++; const inner = ternary(d + 1); eat('rpar'); return inner}
    if (tok.kind === 'id') {
      pos++
      const name = tok.val
      if (cur().kind === 'lpar') {
        const spec = !name.includes('.') ? FUNCTIONS.get(name) : undefined
        if (!spec) {throw new Error(`Disallowed function '${name}'`)}
        pos++
        const args: Array<Node> = []
        if (cur().kind !== 'rpar') {
          args.push(ternary(d + 1))
          while (cur().kind === 'comma') {pos++; args.push(ternary(d + 1))}
        }
        eat('rpar')
        if (args.length < spec.min || (spec.max !== null && args.length > spec.max)) {
          throw new Error(`Bad arity for '${name}'`)
        }
        return { t: 'call', name, args }
      }
      const constant = constants.get(name)
      if (constant !== undefined) {return { t: 'lit', v: constant }}
      vars.add(name)
      return { t: 'var', name }
    }
    throw new Error('Unexpected token')
  }

  const ast = ternary(1)
  if (cur().kind !== 'eof') {throw new Error('Trailing tokens')}
  return { ast, vars }
}

const AST_CACHE = new Map<string, { ast: Node; vars: Array<string> }>()

function compile(expr: string): { ast: Node; vars: Array<string> } | undefined {
  const cached = AST_CACHE.get(expr)
  if (cached) {return cached}
  try {
    const parsed = parse(expr)
    const entry = { ast: parsed.ast, vars: [...parsed.vars] }
    if (AST_CACHE.size >= 256) {
      const oldest = AST_CACHE.keys().next()
      if (!oldest.done) {AST_CACHE.delete(oldest.value)}
    }
    AST_CACHE.set(expr, entry)
    return entry
  } catch {
    return undefined
  }
}

export function isSafeExpr(expr: string): boolean {
  return compile(expr) !== undefined
}

export function extractVars(expr: string): Array<string> {
  return compile(expr)?.vars ?? []
}

function truthy(v: unknown): boolean {
  if (typeof v === 'boolean') {return v}
  if (typeof v === 'number') {return Number.isFinite(v) && v !== 0}
  if (typeof v === 'string') {return v.length > 0}
  return Boolean(v)
}

function num(v: unknown): number {
  if (typeof v === 'boolean') {return v ? 1 : 0}
  if (typeof v === 'number' && Number.isFinite(v)) {return v}
  throw new Error('expected finite number')
}

function lookup(env: ExprRecord, name: string): ExprVal {
  if (Object.hasOwn(env, name)) {
    const direct = env[name]
    return typeof direct === 'number' || typeof direct === 'boolean' || typeof direct === 'string' || direct === null
      ? direct : undefined
  }
  let cur: unknown = env
  for (const part of name.split('.')) {
    if (!isExprRecord(cur) || FORBIDDEN.has(part)) {return undefined}
    cur = cur[part]
  }
  return typeof cur === 'number' || typeof cur === 'boolean' || typeof cur === 'string' || cur === null
    ? cur : undefined
}

function evalNode(node: Node, env: ExprRecord, steps: { count: number }): ExprVal {
  steps.count++
  if (steps.count > MAX_STEPS) {throw new Error('step limit')}
  switch (node.t) {
    case 'lit': return node.v
    case 'var': {
      const val = lookup(env, node.name)
      if (val === undefined || val === null) {throw new Error('missing var')}
      return val
    }
    case 'un': {
      const v = evalNode(node.arg, env, steps)
      if (node.op === '!') {return !truthy(v)}
      const n = num(v)
      return node.op === '-' ? -n : n
    }
    case 'cond':
      return evalNode(truthy(evalNode(node.c, env, steps)) ? node.y : node.n, env, steps)
    case 'call': {
      const spec = FUNCTIONS.get(node.name)
      if (!spec) {throw new Error('unknown fn')}
      const fargs = node.args.map(a => num(evalNode(a, env, steps)))
      const res = spec.fn(...fargs)
      if (!Number.isFinite(res)) {throw new Error('non-finite')}
      return res
    }
    case 'bin': {
      if (node.op === '&&') {
        const l = evalNode(node.l, env, steps)
        return truthy(l) && truthy(evalNode(node.r, env, steps))
      }
      if (node.op === '||') {
        const l = evalNode(node.l, env, steps)
        return truthy(l) || truthy(evalNode(node.r, env, steps))
      }
      const l = evalNode(node.l, env, steps)
      const r = evalNode(node.r, env, steps)
      if (node.op === '==') {return l === r}
      if (node.op === '!=') {return l !== r}
      if (node.op === '<' || node.op === '<=' || node.op === '>' || node.op === '>=') {
        if (typeof l === 'string' && typeof r === 'string') {
          return node.op === '<' ? l < r : node.op === '<=' ? l <= r : node.op === '>' ? l > r : l >= r
        }
        const ln = num(l), rn = num(r)
        return node.op === '<' ? ln < rn : node.op === '<=' ? ln <= rn : node.op === '>' ? ln > rn : ln >= rn
      }
      const ln = num(l), rn = num(r)
      let res: number
      if (node.op === '+') {res = ln + rn}
      else if (node.op === '-') {res = ln - rn}
      else if (node.op === '*') {res = ln * rn}
      else if (node.op === '/') { if (rn === 0) {throw new Error('div/0')} res = ln / rn }
      else if (node.op === '%') { if (rn === 0) {throw new Error('mod/0')} res = ln % rn }
      else if (node.op === '^') {res = Math.pow(ln, rn)}
      else {throw new Error('bad op')}
      if (!Number.isFinite(res)) {throw new Error('non-finite')}
      return res
    }
  }
}

export function evaluateExpr(expr: string, env: ExprRecord): ExprScalar | undefined {
  const compiled = compile(expr)
  if (!compiled) {return undefined}
  try {
    const out = evalNode(compiled.ast, env, { count: 0 })
    if (typeof out === 'number' && !Number.isFinite(out)) {return undefined}
    if (typeof out === 'number' || typeof out === 'boolean' || typeof out === 'string') {return out}
    return undefined
  } catch {
    return undefined
  }
}

/** Read ``vars`` reactively from ``DataContext`` (explicit args win over DataModel signals). */
function readEnv(
  vars: ReadonlyArray<string>,
  args: unknown,
  context: DataContext,
  reserved: ReadonlySet<string>,
) {
  const env: Record<string, ExprVal> = {}
  for (const name of vars) {
    if (!reserved.has(name) && isExprRecord(args) && Object.hasOwn(args, name)) {
      env[name] = scalar(args[name])
      continue
    }
    const pointer = '/' + name.split('.').join('/')
    try {
      env[name] = scalar(getValue(context.dataModel.getSignal(pointer)))
    } catch {
      env[name] = undefined
    }
  }
  return env
}

const RESERVED_CALC = new Set(['expr'])
export const calcFn = createFunctionImplementation(
  {
    name: 'calc',
    returnType: 'any',
    schema: z.object({ expr: z.string().min(1).max(MAX_EXPR_CHARS) }).passthrough(),
  },
  (args, context) => {
    const vars = extractVars(args.expr)
    return computed(() => evaluateExpr(args.expr, readEnv(vars, args, context, RESERVED_CALC)))
  },
)

const RESERVED_FORMAT = new Set(['template', 'digits'])
function formatNum(value: number, digits: number | undefined): string {
  if (digits !== undefined) {
    return new Intl.NumberFormat(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
  }
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(value)
}

export const formatFn = createFunctionImplementation(
  {
    name: 'format',
    returnType: 'string',
    schema: z.object({
      template: z.string().min(1).max(400),
      digits: z.number().int().min(0).max(6).optional(),
    }).passthrough(),
  },
  (args, context) => {
    const vars: Array<string> = []
    for (const match of args.template.matchAll(FORMAT_FIELD_RE)) {
      if (match[1] && !vars.includes(match[1])) {vars.push(match[1])}
    }
    return computed(() => {
      const env = readEnv(vars, args, context, RESERVED_FORMAT)
      return args.template.replaceAll(FORMAT_FIELD_RE, (_full, name: string, d?: string) => {
        const val = lookup(env, name)
        if (val === undefined || val === null) {return '—'}
        if (typeof val === 'boolean') {return val ? 'true' : 'false'}
        if (typeof val === 'number') {
          if (!Number.isFinite(val)) {return '—'}
          const dig = d !== undefined ? Number(d) : args.digits
          return formatNum(val, dig)
        }
        return String(val)
      })
    })
  },
)

const RESERVED_WHEN = new Set(['cond', 'then', 'else'])
export const whenFn = createFunctionImplementation(
  {
    name: 'when',
    returnType: 'any',
    schema: z.object({
      cond: z.unknown(),
      then: z.unknown(),
      else: z.unknown().optional(),
    }).passthrough(),
  },
  (args, context) => {
    if (typeof args.cond === 'string' && args.cond.trim() && isSafeExpr(args.cond)) {
      const expr = args.cond
      const vars = extractVars(expr)
      return computed(() => {
        const env = readEnv(vars, args, context, RESERVED_WHEN)
        return truthy(evaluateExpr(expr, env)) ? args.then : args.else
      })
    }
    return truthy(args.cond) ? args.then : args.else
  },
)
