import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { A2uiSurface } from '@a2ui/react'
import { MessageProcessor, peekValue } from '@a2ui/web_core'
import type { KbCanvasBlock } from '../../types'
import { catalog } from './catalog'
import { componentsOf, dataUpdatesOf, readStreamingPreview, readValues } from './messages'
import type { DataUpdate } from './messages'
import { CATALOG_ID, Draft } from './schema'
import type { Component } from './schema'
import './canvas.css'

const SURFACE = 'canvas'
const MAX_LIVE_EDITS = 16
const liveEdits = new Map<string, Record<string, unknown>>()

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function rememberLiveEdit(key: string, diff: Record<string, unknown>) {
  liveEdits.delete(key)
  liveEdits.set(key, diff)
  if (liveEdits.size > MAX_LIVE_EDITS) {
    const oldest = liveEdits.keys().next().value
    if (oldest !== undefined) {liveEdits.delete(oldest)}
  }
}

function canvasEditsKey(components: ReadonlyArray<Component>, initialData?: Record<string, unknown>): string | undefined {
  const controlIds = components
    .filter(c => c.component === 'Slider' || c.component === 'Choice' || c.component === 'Toggle')
    .map(c => c.id)
    .sort()
  if (!controlIds.length) {return undefined}
  const dataKeys = initialData ? Object.keys(initialData).sort().join(',') : ''
  return `${components[0]?.id ?? ''}|${controlIds.join(',')}|${dataKeys}`
}

function rootDataOf(updates: ReadonlyArray<DataUpdate>): Record<string, unknown> | undefined {
  for (let i = updates.length - 1; i >= 0; i--) {
    const upd = updates[i]
    if (upd?.path === '/' && isPlainObj(upd.value)) {return upd.value}
  }
  return undefined
}

/**
 * One A2UI surface drawn by the official React renderer. Components come in already checked
 * (see `Draft`); only changed components and new data updates are sent to the renderer so user
 * interactions (sliders, toggles, selections) are never reset while streaming or re-rendering.
 */
function Surface({ components, dataUpdates, persistKey, initialData }: {
  components: ReadonlyArray<Component>
  dataUpdates?: ReadonlyArray<DataUpdate>
  persistKey?: string
  initialData?: Record<string, unknown>
}) {
  const state = useMemo(() => {
    const processor = new MessageProcessor([catalog], undefined,
      { version: 'v1.0' as never, reportErrorsOnly: true, errorHandler: () => undefined })
    processor.processMessages([{ version: '1.0', createSurface: { surfaceId: SURFACE, catalogId: CATALOG_ID } }] as never)
    const surface = [...processor.model.surfacesMap.values()][0]
    return { processor, surface }
  }, [])
  const sentRef = useRef(new Map<string, string>())
  const appliedDataRef = useRef(0)
  const persistKeyRef = useRef(persistKey)
  const initialDataRef = useRef(initialData)
  useEffect(() => {
    persistKeyRef.current = persistKey
    initialDataRef.current = initialData
  }, [persistKey, initialData])
  useEffect(() => () => {
    const key = persistKeyRef.current
    const surface = state.surface
    if (!key || !surface) {return}
    const current: unknown = peekValue(surface.dataModel.getSignal('/'))
    if (!isPlainObj(current)) {return}
    const base = initialDataRef.current ?? {}
    const diff: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(current)) {
      if (!Object.is(base[k], v)) {diff[k] = v}
    }
    if (Object.keys(diff).length > 0) {
      rememberLiveEdit(key, diff)
    }
  }, [state])
  useLayoutEffect(() => {
    const messages: Array<unknown> = []
    if (dataUpdates && dataUpdates.length > appliedDataRef.current) {
      for (let i = appliedDataRef.current; i < dataUpdates.length; i++) {
        const upd = dataUpdates[i]
        if (upd) {
          messages.push({ version: '1.0', updateDataModel: { surfaceId: SURFACE, path: upd.path, value: upd.value } })
        }
      }
      appliedDataRef.current = dataUpdates.length
    }
    const changed = components.filter(component => {
      const json = JSON.stringify(component)
      if (sentRef.current.get(component.id) === json) {return false}
      sentRef.current.set(component.id, json)
      return true
    })
    if (changed.length) {
      messages.push({ version: '1.0', updateComponents: { surfaceId: SURFACE, components: changed } })
    }
    if (messages.length) {
      state.processor.processMessages(messages as never)
    }
  }, [components, dataUpdates, state])
  return state.surface ? <A2uiSurface surface={state.surface as never} /> : null
}

/** A checked canvas from the answer. */
export function ReadyCanvas({ block }: { block: KbCanvasBlock }) {
  const { components, dataUpdates, persistKey, initialData } = useMemo(() => {
    const draft = new Draft()
    draft.add(block.components)
    const built = draft.tree()
    const base = block.data_model && isPlainObj(block.data_model) ? block.data_model : undefined
    const key = canvasEditsKey(built, base)
    const saved = key ? liveEdits.get(key) : undefined
    const merged = saved ? { ...(base ?? {}), ...saved } : base
    const updates: Array<DataUpdate> = merged && Object.keys(merged).length > 0 ? [{ path: '/', value: merged }] : []
    return { components: built, dataUpdates: updates, persistKey: key, initialData: base }
  }, [block])
  return <div className="cv">{components.length > 0 && <Surface key={JSON.stringify(block.data_model ?? {})} components={components} dataUpdates={dataUpdates} persistKey={persistKey} initialData={initialData} />}</div>
}

/** A canvas fence while the agent writes it: each complete line or component is drawn as it arrives. */
export function LiveCanvas({ body, closed }: { body: string; closed: boolean }) {
  const { components, dataUpdates, persistKey, initialData } = useMemo(() => {
    const { values, next } = readValues(body, 0)
    const draft = new Draft()
    const updates = values.length ? dataUpdatesOf(values) : []
    if (values.length) {draft.add(componentsOf(values))}
    if (!closed && next < body.length) {
      const preview = readStreamingPreview(body, next)
      if (preview.length) {draft.add(preview)}
    }
    const built = draft.tree()
    const initial = rootDataOf(updates)
    return {
      components: built,
      dataUpdates: updates,
      persistKey: canvasEditsKey(built, initial),
      initialData: initial,
    }
  }, [body, closed])
  return <figure className={'b54 cv' + (!closed ? ' cv-live-stage' : '')} data-block="canvas" aria-busy={!closed}>
    {components.length > 0 ? <>
      <Surface components={components} dataUpdates={dataUpdates} persistKey={persistKey} initialData={initialData} />
      {!closed && <div className="cv-veil-tail" role="status">
        <div className="cv-veil__head"><svg className="i spin" aria-hidden="true"><use href="#i-loader-circle" /></svg><span>Composing next block…</span></div>
        <div className="cv-veil__lines"><i style={{ width: '76%' }} /><i style={{ width: '48%' }} /></div>
      </div>}
    </>
      : closed ? <p className="mut">This canvas could not be drawn (missing root or invalid JSON).</p>
        : <div className="b54-gh cv-veil" role="status">
          <div className="cv-veil__head"><svg className="i spin" aria-hidden="true"><use href="#i-loader-circle" /></svg><span>Building visual canvas…</span></div>
          <div className="cv-veil__lines"><i style={{ width: '88%' }} /><i style={{ width: '64%' }} /></div>
        </div>}
  </figure>
}
