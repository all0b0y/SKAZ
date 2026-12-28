import { z } from 'zod'
import { ChildListSchema, ChildSchema, DynamicBooleanSchema, DynamicNumberSchema, DynamicStringSchema } from '@a2ui/web_core/v1_0'
import type { JsonObj } from './messages'
import { extractVars, isSafeExpr, isSafeSvgPath } from './expr'

/** The same catalog and limits as the backend check (`answer_blocks/canvas.py`). */
export const CATALOG_ID = 'skaz:canvas/v1'
export const ROOT = 'root'
export const MAX_COMPONENTS = 80
export const MAX_DEPTH = 8
const MAX_CHILDREN = 24
const MAX_ROW = 4
const MAX_SCENE_ELEMENTS = 120
const MAX_SCENE_GROUP_DEPTH = 3

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype', '..'])
const POINTER_RE = /^\/[A-Za-z0-9_./-]{1,80}$/u

export function safePointer(path: string): boolean {
  if (path === '/') {return true}
  if (!POINTER_RE.test(path) || path.includes('//')) {return false}
  return path.slice(1).split('/').every(seg => seg.length > 0 && !FORBIDDEN.has(seg))
}

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u)
const lengthAtMost = (max: number) => (s: string) => s.length <= max || Array.from(s).length <= max
const line = (max: number) => z.string().refine(lengthAtMost(max)).transform(value=>value.trim()).refine(Boolean)
// Pydantic's non-strict scalar conversions apply only to typed fields. In
// scalar unions keep strings and booleans that already match a member.
function numeric(value: unknown) {
  if (typeof value === 'boolean') {return Number(value)}
  if (typeof value !== 'string') {return value}
  const text = value.trim().replaceAll(/(?<=\d)_(?=\d)/gu, '')
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(text) ? Number(text) : value
}
const finite = z.preprocess(numeric, z.number().finite())
// Pydantic accepts a zero fractional part for integers, but no exponent or rounding.
const integer = (min: number, max: number) => z.preprocess(value => {
  if (typeof value !== 'string') {return numeric(value)}
  const digits = /^\p{White_Space}*([+-]?\d(?:_?\d)*)(?:\.0+)?\p{White_Space}*$/u.exec(value)?.[1]
  return digits === undefined ? value : Number(digits.replaceAll('_', ''))
}, z.number().finite().int().min(min).max(max))
const flag = z.preprocess(value => {
  if (value === 1 || (typeof value === 'string' && /^(?:1|on|true|t|yes|y)$/iu.test(value))) {return true}
  if (value === 0 || (typeof value === 'string' && /^(?:0|off|false|f|no|n)$/iu.test(value))) {return false}
  return value
}, z.boolean())
const cell = z.union([z.string().refine(lengthAtMost(200)), finite, z.null()])
const variant = z.enum(['title', 'subtitle', 'body', 'caption'])

export const DataPathSchema = z.object({ '@path': z.string().refine(safePointer) }).strict()

type CallArg = string | number | boolean | null | z.infer<typeof DataPathSchema> | CanvasCall
type CanvasCall = { '@call': 'calc' | 'format' | 'when'; args?: Record<string, CallArg> }
const callArgSchema: z.ZodType<CallArg> = z.lazy(() => z.union([
  z.string().refine(lengthAtMost(400)),
  z.number().finite(),
  z.boolean(),
  z.null(),
  DataPathSchema,
  FuncCallSchema,
]))

export const FuncCallSchema: z.ZodType<CanvasCall> = z.object({
  '@call': z.enum(['calc', 'format', 'when']),
  args: z.record(z.string().min(1).max(40), callArgSchema).optional(),
}).strict().superRefine((val, ctx) => {
  const args = val.args ?? {}
  if (Object.keys(args).length > 16) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'too many call arguments' })
    return
  }
  if (val['@call'] === 'calc') {
    if (typeof args.expr !== 'string' || !isSafeExpr(args.expr)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid calc expr' })
    }
  } else if (val['@call'] === 'format') {
    if (typeof args.template !== 'string' || args.template.length < 1 || args.template.length > 400) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid format template' })
    }
  } else if (val['@call'] === 'when') {
    if (!('cond' in args) || !('then' in args)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'when needs cond and then' })
    } else if (typeof args.cond === 'string' && args.cond.trim() && !isSafeExpr(args.cond)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid when cond' })
    }
  }
})

const dynNumber = z.union([finite, DataPathSchema, FuncCallSchema])
const dynString = (max: number) => z.union([line(max), DataPathSchema, FuncCallSchema])
const dynBool = z.union([flag, DataPathSchema, FuncCallSchema])

export const TONE = z.enum(['ink', 'muted', 'accent', 'positive', 'negative', 'caution', 'info'])
export const FILL = z.enum(['none', 'solid', 'soft', 'hatch', 'dots', 'grid', 'stripe'])
export const STROKE = z.enum(['solid', 'dashed', 'dotted', 'none'])

const dynTone = z.union([TONE, DataPathSchema, FuncCallSchema])
const dynFill = z.union([FILL, DataPathSchema, FuncCallSchema])
const dynStroke = z.union([STROKE, DataPathSchema, FuncCallSchema])

const selectSchema = z.object({
  path: z.string().refine(safePointer),
  value: z.union([z.string().refine(lengthAtMost(120)), z.number().finite(), z.boolean()]),
}).strict()

const styledFields = {
  tone: dynTone.nullish(),
  fill: dynFill.nullish(),
  stroke: dynStroke.nullish(),
  strokeWidth: z.preprocess(numeric, z.number().finite().min(0.5).max(12)).nullish(),
  opacity: dynNumber.nullish(),
  visible: dynBool.nullish(),
  onSelect: selectSchema.nullish(),
}

const pair = z.tuple([dynNumber, dynNumber])
const svgPath = z.string().min(1).max(2000).refine(isSafeSvgPath)

const sceneLeafRaw = z.discriminatedUnion('shape', [
  z.object({ shape: z.literal('circle'), cx: dynNumber, cy: dynNumber, r: dynNumber, label: dynString(500).nullish(), ...styledFields }).strict(),
  z.object({ shape: z.literal('ellipse'), cx: dynNumber, cy: dynNumber, rx: dynNumber, ry: dynNumber, label: dynString(500).nullish(), ...styledFields }).strict(),
  z.object({ shape: z.literal('rect'), x: dynNumber, y: dynNumber, width: dynNumber, height: dynNumber, rx: dynNumber.nullish(), label: dynString(500).nullish(), ...styledFields }).strict(),
  z.object({
    shape: z.literal('line'),
    x1: dynNumber, y1: dynNumber, x2: dynNumber, y2: dynNumber,
    arrow: z.enum(['none', 'end', 'start', 'both']).nullish(),
    label: dynString(500).nullish(),
    tone: dynTone.nullish(), stroke: dynStroke.nullish(),
    strokeWidth: z.preprocess(numeric, z.number().finite().min(0.5).max(12)).nullish(),
    opacity: dynNumber.nullish(), visible: dynBool.nullish(),
  }).strict(),
  z.object({ shape: z.literal('polyline'), points: z.array(pair).min(2).max(120), ...styledFields }).strict(),
  z.object({ shape: z.literal('polygon'), points: z.array(pair).min(3).max(60), label: dynString(500).nullish(), ...styledFields }).strict(),
  z.object({ shape: z.literal('path'), d: z.union([svgPath, DataPathSchema, FuncCallSchema]), ...styledFields }).strict(),
  z.object({
    shape: z.literal('curve'),
    xExpr: z.string().min(1).max(300).refine(isSafeExpr),
    yExpr: z.string().min(1).max(300).refine(isSafeExpr),
    tMin: finite.nullish(), tMax: finite.nullish(),
    samples: integer(2, 200).optional(),
    closed: flag.nullish(),
    ...styledFields,
  }).strict(),
  z.object({
    shape: z.literal('text'),
    x: dynNumber, y: dynNumber,
    text: dynString(500),
    align: z.enum(['start', 'middle', 'end']).nullish(),
    size: z.enum(['sm', 'md', 'lg']).nullish(),
    weight: z.enum(['normal', 'bold']).nullish(),
    tone: dynTone.nullish(), opacity: dynNumber.nullish(), visible: dynBool.nullish(),
    onSelect: selectSchema.nullish(),
  }).strict(),
])

const sceneLeaf = sceneLeafRaw.superRefine((el, ctx) => {
  if (el.shape === 'curve' && (el.tMax ?? 1) <= (el.tMin ?? 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'tMax must be > tMin' })
  }
})

export type SceneLeaf = z.infer<typeof sceneLeaf>
export type SceneGroup = {
  shape: 'group'
  tx?: z.infer<typeof dynNumber> | null
  ty?: z.infer<typeof dynNumber> | null
  rotate?: z.infer<typeof dynNumber> | null
  scale?: z.infer<typeof dynNumber> | null
  originX?: z.infer<typeof dynNumber> | null
  originY?: z.infer<typeof dynNumber> | null
  opacity?: z.infer<typeof dynNumber> | null
  visible?: z.infer<typeof dynBool> | null
  elements: Array<SceneElement>
}
export type SceneElement = SceneLeaf | SceneGroup

const sceneGroup: z.ZodType<SceneGroup, z.ZodTypeDef, unknown> = z.lazy(() => z.object({
  shape: z.literal('group'),
  tx: dynNumber.nullish(),
  ty: dynNumber.nullish(),
  rotate: dynNumber.nullish(),
  scale: dynNumber.nullish(),
  originX: dynNumber.nullish(),
  originY: dynNumber.nullish(),
  opacity: dynNumber.nullish(),
  visible: dynBool.nullish(),
  elements: z.array(sceneElementSchema).min(1).max(60),
}).strict())

export const sceneElementSchema: z.ZodType<SceneElement, z.ZodTypeDef, unknown> = z.lazy(() => z.union([sceneLeaf, sceneGroup]))

function countScene(elements: ReadonlyArray<SceneElement>, depth: number): number {
  if (depth > MAX_SCENE_GROUP_DEPTH) {return MAX_SCENE_ELEMENTS + 1}
  let total = 0
  for (const el of elements) {
    total++
    if (el.shape === 'group') {total += countScene(el.elements, depth + 1)}
    if (total > MAX_SCENE_ELEMENTS) {return total}
  }
  return total
}

const tab = <T extends z.ZodTypeAny>(child: T) => z.object({ title: line(60), child }).strict()
const choiceOption = z.object({ label: line(60), value: line(60) }).strict()

// Each component once with plain child ids and once with A2UI's dynamic/child schemas
// for `GenericBinder`.
function fields<C extends z.ZodTypeAny, R extends z.ZodTypeAny, H extends z.ZodTypeAny>(
  children: C, row: R, child: H, wired: boolean,
) {
  const s = wired ? DynamicStringSchema : dynString(4000)
  const n = wired ? DynamicNumberSchema : dynNumber
  const b = wired ? DynamicBooleanSchema : dynBool
  const chartValues = z.array(wired ? DynamicNumberSchema.nullable() : dynNumber.nullable()).min(1).max(40)
  const seriesSchema = z.object({
    name: line(60),
    values: chartValues.nullish(),
    expr: z.string().min(1).max(300).refine(isSafeExpr).nullish(),
  }).strict()
  return {
    Column: { children, visible: b.nullish() },
    Row: { children: row, visible: b.nullish() },
    Card: { title: (wired ? DynamicStringSchema : dynString(120)).nullish(), child, visible: b.nullish() },
    Tabs: { tabs: z.array(tab(child)).min(1).max(6), visible: b.nullish() },
    Divider: { visible: b.nullish() },
    Text: { text: wired ? DynamicStringSchema : z.union([line(4000), DataPathSchema, FuncCallSchema]), variant: variant.nullish(), visible: b.nullish() },
    List: { items: z.array(line(500)).min(1).max(50), ordered: flag.nullish(), visible: b.nullish() },
    Table: { columns: z.array(line(80)).min(1).max(8), rows: z.array(z.array(cell)).min(1).max(100), visible: b.nullish() },
    Chart: {
      variant: z.enum(['bar', 'line', 'plot']).optional(),
      labels: z.array(line(60)).min(1).max(40).nullish(),
      series: z.array(seriesSchema).min(1).max(6),
      unit: line(16).nullish(),
      xRange: z.tuple([finite, finite]).nullish(),
      yRange: z.tuple([finite, finite]).nullish(),
      xLabel: line(60).nullish(),
      samples: integer(10, 200).optional(),
      visible: b.nullish(),
    },
    Stat: {
      value: wired ? DynamicStringSchema : dynString(40),
      label: wired ? DynamicStringSchema : dynString(80),
      note: (wired ? DynamicStringSchema : dynString(200)).nullish(),
      visible: b.nullish(),
    },
    Slider: {
      label: wired ? DynamicStringSchema : dynString(80),
      value: wired ? n : DataPathSchema,
      min: finite,
      max: finite,
      step: z.preprocess(numeric, z.number().finite().positive()).nullish(),
      unit: line(16).nullish(),
      visible: b.nullish(),
    },
    Choice: {
      label: (wired ? DynamicStringSchema : dynString(80)).nullish(),
      value: wired ? s : DataPathSchema,
      options: z.array(choiceOption).min(2).max(8),
      visible: b.nullish(),
    },
    Toggle: {
      label: wired ? DynamicStringSchema : dynString(80),
      value: wired ? b : DataPathSchema,
      visible: b.nullish(),
    },
    Scene: {
      width: z.preprocess(numeric, z.number().finite().min(100).max(1200)).nullish(),
      height: z.preprocess(numeric, z.number().finite().min(80).max(900)).nullish(),
      title: (wired ? DynamicStringSchema : dynString(120)).nullish(),
      grid: flag.nullish(),
      elements: wired ? z.array(z.any()).min(1).max(80) : z.array(sceneElementSchema).min(1).max(80),
      visible: b.nullish(),
    },
  } satisfies Record<string, z.ZodRawShape>
}

const childId = z.string().trim().pipe(id)
const plain = fields(z.array(childId).min(1).max(MAX_CHILDREN), z.array(childId).min(1).max(MAX_ROW), childId, false)
export const api = fields(ChildListSchema, ChildListSchema, ChildSchema, true)
export type Name = keyof typeof plain
export const NAMES: Array<Name> = [
  'Column', 'Row', 'Card', 'Tabs', 'Divider', 'Text', 'List',
  'Table', 'Chart', 'Stat', 'Slider', 'Choice', 'Toggle', 'Scene',
]
const NAME_SET = new Set<string>(NAMES)
const CONTAINERS = new Set(['Column', 'Row', 'Tabs', 'Card'])

function isName(value: unknown): value is Name {
  return typeof value === 'string' && NAME_SET.has(value)
}

function isRecord(value: unknown): value is JsonObj {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

type Checked = { [K in Name]: z.infer<z.ZodObject<(typeof plain)[K]>> & { id: string; component: K } }
export type Component = Checked[Name]

// SKAZ permits ASCII punctuation and a leading digit. The A2UI processor
// rejects an entire update if a component id is not a UAX #31 identifier.
// Escape underscores as well so a literal "_2d" never aliases a dash.
function runtimeId(value:string) {
  return value.replaceAll(/^[0-9]|[_.:-]/gu, char => '_' + char.charCodeAt(0).toString(16))
}

export function originalId(value:string) {
  return value.replaceAll(/_([0-9a-f]{2})/gu, (_,hex:string) => String.fromCodePoint(Number.parseInt(hex,16)))
}

/** Translate definitions and references together, leaving data paths and displayed text intact. */
export function runtimeComponent(component:Component): Component {
  const key=runtimeId(component.id)
  switch(component.component) {
    case 'Column': case 'Row':
      return {...component,id:key,children:component.children.map(runtimeId)}
    case 'Card':
      return {...component,id:key,child:runtimeId(component.child)}
    case 'Tabs':
      return {...component,id:key,tabs:component.tabs.map(item=>({...item,child:runtimeId(item.child)}))}
    default:
      return key===component.id ? component : {...component,id:key}
  }
}

const checks = {
  Column: z.object({ ...plain.Column, id, component: z.literal('Column') }).strict(),
  Row: z.object({ ...plain.Row, id, component: z.literal('Row') }).strict(),
  Card: z.object({ ...plain.Card, id, component: z.literal('Card') }).strict(),
  Tabs: z.object({ ...plain.Tabs, id, component: z.literal('Tabs') }).strict(),
  Divider: z.object({ ...plain.Divider, id, component: z.literal('Divider') }).strict(),
  Text: z.object({ ...plain.Text, id, component: z.literal('Text') }).strict(),
  List: z.object({ ...plain.List, id, component: z.literal('List') }).strict(),
  Table: z.object({ ...plain.Table, id, component: z.literal('Table') }).strict(),
  Chart: z.object({ ...plain.Chart, id, component: z.literal('Chart') }).strict(),
  Stat: z.object({ ...plain.Stat, id, component: z.literal('Stat') }).strict(),
  Slider: z.object({ ...plain.Slider, id, component: z.literal('Slider') }).strict(),
  Choice: z.object({ ...plain.Choice, id, component: z.literal('Choice') }).strict(),
  Toggle: z.object({ ...plain.Toggle, id, component: z.literal('Toggle') }).strict(),
  Scene: z.object({ ...plain.Scene, id, component: z.literal('Scene') }).strict(),
} satisfies Record<Name, z.ZodTypeAny>

/** The component if it fits its schema, else undefined (it is left out, as the backend does). */
function validShapes(elements: Array<unknown>, path: string, issues: Array<string>, depth = 1): Array<SceneElement> {
  const valid: Array<SceneElement> = []
  elements.forEach((item, i) => {
    const here = path + '.elements[' + i + ']'
    if (i >= (depth === 1 ? 80 : 60)) {issues.push(here); return}
    if (depth < MAX_SCENE_GROUP_DEPTH && isRecord(item) && item.shape === 'group' && Array.isArray(item.elements)) {
      const children = validShapes(item.elements, here, issues, depth + 1)
      if (item.elements.length && !children.length) {return}
      item = { ...item, elements: children }
    }
    const parsed = sceneElementSchema.safeParse(item)
    if (parsed.success) {valid.push(parsed.data)}
    else {issues.push(here)}
  })
  return valid
}

export function check(raw: unknown, issues: Array<string> = []): Component | undefined {
  if (!isRecord(raw)) {return undefined}
  const name = raw.component
  if (!isName(name)) {return undefined}
  let result = checks[name].safeParse(raw)
  if (!result.success && name === 'Scene' && Array.isArray(raw.elements)) {
    const validElements = validShapes(raw.elements, String(raw.id), issues)
    if (validElements.length) {
      result = checks.Scene.safeParse({ ...raw, elements: validElements })
    }
  }
  if (!result.success) {
    if (name === 'Text' && typeof raw.text === 'string' && !lengthAtMost(4000)(raw.text)) {
      issues.push(String(raw.id) + ': Text exceeds 4000 characters')
    }
    return undefined
  }
  const component: Component = result.data
  if (component.component === 'Choice' && new Set(component.options.map(opt => opt.value)).size !== component.options.length) {
    issues.push(component.id + ': Choice values must be unique')
    return undefined
  }
  if (component.component === 'Table' && component.rows.some(row => row.length !== component.columns.length)) {return undefined}
  if (component.component === 'Chart') {
    const hasExpr = component.series.some(s => s.expr !== null && s.expr !== undefined)
    const hasVals = component.series.some(s => s.values !== null && s.values !== undefined)
    if (hasExpr && hasVals) {return undefined}
    if (component.series.some(s => (s.values !== null && s.values !== undefined) === (s.expr !== null && s.expr !== undefined))) {return undefined}
    if (component.yRange && component.yRange[1] <= component.yRange[0]) {return undefined}
    if (hasExpr) {
      if (component.variant === 'bar') {return undefined}
      if (!component.xRange || component.xRange[1] <= component.xRange[0]) {return undefined}
      component.variant ??= 'plot'
    } else {
      const labelCount = component.labels?.length ?? 0
      if (!labelCount) {return undefined}
      if (component.series.some(s => !s.values || s.values.length !== labelCount)) {return undefined}
    }
  }
  if (component.component === 'Slider' && component.max <= component.min) {return undefined}
  if (component.component === 'Scene' && countScene(component.elements, 1) > MAX_SCENE_ELEMENTS) {return undefined}
  return component
}

/** The ids drawn inside a component. */
export function refs(component: Component): Array<string> {
  switch (component.component) {
    case 'Column': case 'Row': return component.children
    case 'Card': return [component.child]
    case 'Tabs': return component.tabs.map(item => String(item.child))
    default: return []
  }
}

/** The component with only the children that can be drawn, or undefined when nothing is left. */
function keep(component: Component, drawn: (id: string) => boolean): Component | undefined {
  switch (component.component) {
    case 'Column': case 'Row': {
      const children = component.children.filter(drawn)
      return children.length ? { ...component, children } : undefined
    }
    case 'Card': return drawn(component.child) ? component : undefined
    case 'Tabs': {
      const tabs = component.tabs.filter(item => drawn(String(item.child)))
      return tabs.length ? { ...component, tabs } : undefined
    }
    default: return component
  }
}

function unknownNames(component: Component, data: JsonObj) {
  const missing = new Set<string>()
  function checkNames(expr: unknown, local: Array<string>) {
    if (typeof expr !== 'string') {return}
    for (const name of extractVars(expr)) {
      if (local.includes(name) || Object.hasOwn(data, name)) {continue}
      let value: unknown = data
      for (const key of name.split('.')) {
        if (!isRecord(value) || !Object.hasOwn(value, key)) {missing.add(name); break}
        value = value[key]
      }
    }
  }
  function visit(node: unknown) {
    if (Array.isArray(node)) {node.forEach(visit); return}
    if (!isRecord(node)) {return}
    if (node.shape === 'curve') {
      checkNames(node.xExpr, ['t'])
      checkNames(node.yExpr, ['t'])
    }
    if (isRecord(node.args)) {
      const args = node.args
      if (node['@call'] === 'calc' || node['@call'] === 'when') {
        const key = node['@call'] === 'calc' ? 'expr' : 'cond'
        checkNames(args[key], Object.keys(args).filter(k => k !== key))
      }
      Object.values(args).forEach(visit)
    } else {
      Object.values(node).forEach(visit)
    }
  }
  if (component.component === 'Chart') {
    for (const series of component.series) {checkNames(series.expr, ['x'])}
  }
  visit(component)
  return [...missing].sort()
}

// Match backend `_IGNORED` exactly so live preview never accepts invalid `@*` directives.
const IGNORED = new Set(['@accessibility', '@metadata', '@catalogId', 'weight'])

/**
 * The components of a canvas as they arrive. A later definition of an id replaces the earlier one;
 * `tree()` draws what can be drawn now: from `root`, each component in one place, as deep as the
 * backend allows. A child that hasn't arrived yet is left out until it does.
 */
export class Draft {
  private readonly raw = new Map<string, JsonObj>()
  private readonly checked = new WeakMap<object, { value?: Component; issues: Array<string> }>()
  readonly issues: Array<string> = []
  private overflow = false
  clone(): Draft {
    const copy = new Draft()
    copy.overflow = this.overflow
    for (const [key, value] of this.raw) {copy.raw.set(key, value)}
    return copy
  }
  add(components: ReadonlyArray<unknown>) {
    for (const item of components) {
      if (!isRecord(item)) {continue}
      if (typeof item.id !== 'string') {continue}
      if (!this.raw.has(item.id) && this.raw.size >= MAX_COMPONENTS) {this.overflow = true; break}
      this.raw.set(item.id, Object.fromEntries(Object.entries(item).filter(([key]) => !IGNORED.has(key))))
    }
  }
  private resolveRaw(): Map<string, JsonObj> {
    if (this.raw.has(ROOT)) {return this.raw}
    const referenced = new Set<string>()
    const candidates: Array<string> = []
    for (const [cid, data] of this.raw) {
      const comp = data.component
      let childIds: Array<string> = []
      if ((comp === 'Column' || comp === 'Row') && Array.isArray(data.children)) {
        childIds = data.children.filter((c): c is string => typeof c === 'string')
      } else if (comp === 'Card' && typeof data.child === 'string') {
        childIds = [data.child]
      } else if (comp === 'Tabs' && Array.isArray(data.tabs)) {
        childIds = data.tabs.flatMap(t => isRecord(t) && typeof t.child === 'string' ? [t.child] : [])
      }
      for (const c of childIds) {referenced.add(c)}
      if (typeof comp === 'string' && CONTAINERS.has(comp) && childIds.some(c => this.raw.has(c))) {
        candidates.push(cid)
      }
    }
    const roots = candidates.filter(cid => !referenced.has(cid))
    if (roots.length !== 1) {return this.raw}
    const oldId = roots[0]
    if (oldId === undefined) {return this.raw}
    const promoted = new Map<string, JsonObj>()
    for (const [cid, data] of this.raw) {
      if (cid === oldId) {
        promoted.set(ROOT, { ...data, id: ROOT })
      } else if ((data.component === 'Column' || data.component === 'Row') && Array.isArray(data.children)) {
        promoted.set(cid, { ...data, children: data.children.map(c => c === oldId ? ROOT : c) })
      } else if (data.component === 'Card' && data.child === oldId) {
        promoted.set(cid, { ...data, child: ROOT })
      } else if (data.component === 'Tabs' && Array.isArray(data.tabs)) {
        promoted.set(cid, { ...data, tabs: data.tabs.map(t => isRecord(t) && t.child === oldId ? { ...t, child: ROOT } : t) })
      } else {
        promoted.set(cid, data)
      }
    }
    return promoted
  }
  tree(data?: JsonObj): Array<Component> {
    this.issues.length = 0
    if (this.overflow) {this.issues.push('Too many components'); return []}
    const source = this.resolveRaw()
    const kept = new Map<string, Component>()
    const placed = new Set<string>()
    const valid_ = (cid: string) => {
      const raw = source.get(cid)
      if (!raw) {return undefined}
      let checked = this.checked.get(raw)
      if (!checked) {
        const issues: Array<string> = []
        checked = { value: check(raw, issues), issues }
        this.checked.set(raw, checked)
      }
      if (!checked.value && !checked.issues.length) {this.issues.push(cid)}
      this.issues.push(...checked.issues)
      if (data && checked.value) {
        const missing = unknownNames(checked.value, data)
        if (missing.length) {this.issues.push(cid + ': Unknown name ' + missing.join(', ')); return undefined}
      }
      return checked.value
    }
    const draw = (cid: string, depth: number): boolean => {
      if (placed.has(cid) || depth > MAX_DEPTH) {return false}
      const component = valid_(cid)
      if (!component) {return false}
      placed.add(cid)
      const shown = keep(component, child => draw(child, depth + 1))
      if (!shown) {return false}
      kept.set(cid, shown)
      return true
    }
    if (!draw(ROOT, 1)) {return []}
    const ordered: Array<Component> = []
    const walk = (cid: string) => {
      const component = kept.get(cid)
      if (!component) {return}
      ordered.push(component)
      refs(component).forEach(walk)
    }
    walk(ROOT)
    return ordered
  }
}
