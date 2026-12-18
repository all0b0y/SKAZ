import { z } from 'zod'
import { ChildListSchema, ChildSchema, DynamicBooleanSchema, DynamicNumberSchema, DynamicStringSchema } from '@a2ui/web_core/v1_0'
import { isSafeExpr, isSafeSvgPath } from './expr'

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

function safePointer(path: string): boolean {
  if (path === '/') {return true}
  if (!POINTER_RE.test(path) || path.includes('//')) {return false}
  return path.slice(1).split('/').every(seg => seg.length > 0 && !FORBIDDEN.has(seg))
}

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u)
const line = (max: number) => z.string().max(max).trim().min(1)
const finite = z.number().finite()
const cell = z.union([z.string().max(200), finite, z.null()])
const variant = z.enum(['title', 'subtitle', 'body', 'caption'])

export const DataPathSchema = z.object({ '@path': z.string().refine(safePointer) }).strict()

const callArgSchema: z.ZodType<unknown> = z.lazy(() => z.union([
  z.string().max(400),
  finite,
  z.boolean(),
  z.null(),
  DataPathSchema,
  FuncCallSchema,
]))

export const FuncCallSchema: z.ZodType<{ '@call': 'calc' | 'format' | 'when'; args?: Record<string, unknown> }> = z.object({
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
const dynBool = z.union([z.boolean(), DataPathSchema, FuncCallSchema])

export const TONE = z.enum(['ink', 'muted', 'accent', 'positive', 'negative', 'caution', 'info'])
export const FILL = z.enum(['none', 'solid', 'soft', 'hatch', 'dots', 'grid', 'stripe'])
export const STROKE = z.enum(['solid', 'dashed', 'dotted', 'none'])

const dynTone = z.union([TONE, DataPathSchema, FuncCallSchema])
const dynFill = z.union([FILL, DataPathSchema, FuncCallSchema])
const dynStroke = z.union([STROKE, DataPathSchema, FuncCallSchema])

const selectSchema = z.object({
  path: z.string().refine(safePointer),
  value: z.union([z.string().max(120), finite, z.boolean()]),
}).strict()

const styledFields = {
  tone: dynTone.nullish(),
  fill: dynFill.nullish(),
  stroke: dynStroke.nullish(),
  strokeWidth: z.number().finite().min(0.5).max(12).nullish(),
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
    strokeWidth: z.number().finite().min(0.5).max(12).nullish(),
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
    samples: z.number().int().min(2).max(200).nullish(),
    closed: z.boolean().nullish(),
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

const sceneGroup: z.ZodType<SceneGroup> = z.lazy(() => z.object({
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

export const sceneElementSchema: z.ZodType<SceneElement> = z.lazy(() => z.union([sceneLeaf, sceneGroup]))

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

const tab = (child: z.ZodTypeAny) => z.object({ title: line(60), child }).strict()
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
    Text: { text: wired ? DynamicStringSchema : z.union([z.string().max(4000).trim().min(1), DataPathSchema, FuncCallSchema]), variant: variant.nullish(), visible: b.nullish() },
    List: { items: z.array(line(500)).min(1).max(50), ordered: z.boolean().nullish(), visible: b.nullish() },
    Table: { columns: z.array(line(80)).min(1).max(8), rows: z.array(z.array(cell)).min(1).max(100), visible: b.nullish() },
    Chart: {
      variant: z.enum(['bar', 'line', 'plot']).nullish(),
      labels: z.array(line(60)).min(1).max(40).nullish(),
      series: z.array(seriesSchema).min(1).max(6),
      unit: line(16).nullish(),
      xRange: z.tuple([finite, finite]).nullish(),
      yRange: z.tuple([finite, finite]).nullish(),
      xLabel: line(60).nullish(),
      samples: z.number().int().min(10).max(200).nullish(),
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
      step: finite.positive().nullish(),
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
      width: finite.min(100).max(1200).nullish(),
      height: finite.min(80).max(900).nullish(),
      title: (wired ? DynamicStringSchema : dynString(120)).nullish(),
      grid: z.boolean().nullish(),
      elements: wired ? z.array(z.any()).min(1).max(80) : z.array(sceneElementSchema).min(1).max(80),
      visible: b.nullish(),
    },
  } satisfies Record<string, z.ZodRawShape>
}

const plain = fields(z.array(id).min(1).max(MAX_CHILDREN), z.array(id).min(1).max(MAX_ROW), id, false)
export const api = fields(ChildListSchema, ChildListSchema, ChildSchema, true)
export type Name = keyof typeof plain
export const NAMES = Object.keys(plain) as Array<Name>

type Checked = { [K in Name]: z.infer<z.ZodObject<(typeof plain)[K]>> & { id: string; component: K } }
export type Component = Checked[Name]

const checks = Object.fromEntries(NAMES.map(name => [name,
  z.object({ ...plain[name], id, component: z.literal(name) }).strict()])) as unknown as Record<Name, z.ZodTypeAny>

/** The component if it fits its schema, else undefined (it is left out, as the backend does). */
export function check(raw: Record<string, unknown>): Component | undefined {
  const name = raw.component
  if (typeof name !== 'string' || !(NAMES as Array<string>).includes(name)) {return undefined}
  let result = checks[name as Name].safeParse(raw)
  if (!result.success && name === 'Scene' && Array.isArray(raw.elements)) {
    const validElements = raw.elements.flatMap(el => {
      const parsed = sceneElementSchema.safeParse(el)
      return parsed.success ? [parsed.data] : []
    }).slice(0, 80)
    if (validElements.length) {
      result = checks.Scene.safeParse({ ...raw, elements: validElements })
    }
  }
  if (!result.success) {return undefined}
  const component = result.data as Component
  if (component.component === 'Table' && component.rows.some(row => row.length !== component.columns.length)) {return undefined}
  if (component.component === 'Chart') {
    const hasExpr = component.series.some(s => s.expr != null)
    const hasVals = component.series.some(s => s.values != null)
    if (hasExpr && hasVals) {return undefined}
    if (component.series.some(s => (s.values != null) === (s.expr != null))) {return undefined}
    if (component.yRange && component.yRange[1] <= component.yRange[0]) {return undefined}
    if (hasExpr) {
      if (component.variant === 'bar') {return undefined}
      if (!component.xRange || component.xRange[1] <= component.xRange[0]) {return undefined}
    } else {
      if (!component.labels?.length) {return undefined}
      if (component.series.some(s => !s.values || s.values.length !== component.labels!.length)) {return undefined}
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
    case 'Tabs': return component.tabs.map(item => item.child)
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
      const tabs = component.tabs.filter(item => drawn(item.child))
      return tabs.length ? { ...component, tabs } : undefined
    }
    default: return component
  }
}

// Match backend `_IGNORED` exactly so live preview never accepts invalid `@*` directives.
const IGNORED = new Set(['@accessibility', '@metadata', '@catalogId', 'weight'])

/**
 * The components of a canvas as they arrive. A later definition of an id replaces the earlier one;
 * `tree()` draws what can be drawn now: from `root`, each component in one place, as deep as the
 * backend allows. A child that hasn't arrived yet is left out until it does.
 */
export class Draft {
  private readonly raw = new Map<string, Record<string, unknown>>()
  clone(): Draft {
    const copy = new Draft()
    for (const [key, value] of this.raw) {copy.raw.set(key, value)}
    return copy
  }
  add(components: ReadonlyArray<unknown>) {
    for (const item of components) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {continue}
      const entry = item as Record<string, unknown>
      if (typeof entry.id !== 'string' || (!this.raw.has(entry.id) && this.raw.size >= MAX_COMPONENTS)) {continue}
      this.raw.set(entry.id, Object.fromEntries(Object.entries(entry).filter(([key]) => !IGNORED.has(key))))
    }
  }
  tree(): Array<Component> {
    const valid = new Map<string, Component>()
    const kept = new Map<string, Component>()
    const placed = new Set<string>()
    const valid_ = (cid: string) => {
      if (!valid.has(cid)) {
        const raw = this.raw.get(cid)
        const component = raw && check(raw)
        if (component) {valid.set(cid, component)}
      }
      return valid.get(cid)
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
