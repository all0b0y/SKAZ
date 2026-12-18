import { z } from 'zod'
import { ChildListSchema, ChildSchema } from '@a2ui/web_core/v1_0'

/** The same catalog and limits as the backend check (`answer_blocks/canvas.py`). */
export const CATALOG_ID = 'skaz:canvas/v1'
export const ROOT = 'root'
export const MAX_COMPONENTS = 80
export const MAX_DEPTH = 8
const MAX_CHILDREN = 24
const MAX_ROW = 4

const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/u)
const line = (max: number) => z.string().max(max).trim().min(1)
const value = z.number().finite().nullable()
const cell = z.union([z.string().max(200), z.number().finite(), z.null()])
const variant = z.enum(['title', 'subtitle', 'body', 'caption'])
const tab = (child: z.ZodTypeAny) => z.object({ title: line(60), child }).strict()

// Each component once with plain child ids (checked here) and once with A2UI's child
// schemas, which tell the renderer which fields hold children.
function fields<C extends z.ZodTypeAny, R extends z.ZodTypeAny, H extends z.ZodTypeAny>(children: C, row: R, child: H) {
  return {
    Column: { children },
    Row: { children: row },
    Card: { title: line(120).nullish(), child },
    Tabs: { tabs: z.array(tab(child)).min(1).max(6) },
    Divider: {},
    Text: { text: z.string().max(4000).trim().min(1), variant: variant.optional() },
    List: { items: z.array(line(500)).min(1).max(50), ordered: z.boolean().optional() },
    Table: { columns: z.array(line(80)).min(1).max(8), rows: z.array(z.array(cell)).min(1).max(100) },
    Chart: {
      variant: z.enum(['bar', 'line']).optional(),
      labels: z.array(line(60)).min(1).max(40),
      series: z.array(z.object({ name: line(60), values: z.array(value).min(1).max(40) }).strict()).min(1).max(6),
      unit: line(16).nullish(),
    },
    Stat: { value: line(40), label: line(80), note: line(200).nullish() },
  } satisfies Record<string, z.ZodRawShape>
}

const plain = fields(z.array(id).min(1).max(MAX_CHILDREN), z.array(id).min(1).max(MAX_ROW), id)
export const api = fields(ChildListSchema, ChildListSchema, ChildSchema)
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
  const result = checks[name as Name].safeParse(raw)
  if (!result.success) {return undefined}
  const component = result.data as Component
  if (component.component === 'Table' && component.rows.some(row => row.length !== component.columns.length)) {return undefined}
  if (component.component === 'Chart' && component.series.some(s => s.values.length !== component.labels.length)) {return undefined}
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

const IGNORED = new Set(['weight'])

/**
 * The components of a canvas as they arrive. A later definition of an id replaces the earlier one;
 * `tree()` draws what can be drawn now: from `root`, each component in one place, as deep as the
 * backend allows. A child that hasn't arrived yet is left out until it does.
 */
export class Draft {
  private readonly raw = new Map<string, Record<string, unknown>>()
  add(components: ReadonlyArray<unknown>) {
    for (const item of components) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {continue}
      const entry = item as Record<string, unknown>
      if (typeof entry.id !== 'string' || (!this.raw.has(entry.id) && this.raw.size >= MAX_COMPONENTS)) {continue}
      this.raw.set(entry.id, Object.fromEntries(Object.entries(entry)
        .filter(([key]) => !key.startsWith('@') && !IGNORED.has(key))))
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
