import { useLayoutEffect, useMemo, useRef } from 'react'
import { A2uiSurface } from '@a2ui/react'
import { MessageProcessor } from '@a2ui/web_core'
import type { KbCanvasBlock } from '../../types'
import { catalog } from './catalog'
import { componentsOf, dataUpdatesOf, readStreamingPreview, readValues } from './messages'
import type { DataUpdate } from './messages'
import { CATALOG_ID, Draft } from './schema'
import type { Component } from './schema'
import './canvas.css'

const SURFACE = 'canvas'

/**
 * One A2UI surface drawn by the official React renderer. Components come in already checked
 * (see `Draft`); only changed components and new data updates are sent to the renderer so user
 * interactions (sliders, toggles, selections) are never reset while streaming or re-rendering.
 */
function Surface({ components, dataUpdates }: {
  components: ReadonlyArray<Component>
  dataUpdates?: ReadonlyArray<DataUpdate>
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
  const { components, dataUpdates } = useMemo(() => {
    const draft = new Draft()
    draft.add(block.components)
    const dm = block.data_model
    const updates: Array<DataUpdate> = dm && Object.keys(dm).length > 0 ? [{ path: '/', value: dm }] : []
    return { components: draft.tree(), dataUpdates: updates }
  }, [block])
  return <div className="cv">{components.length > 0 && <Surface key={JSON.stringify(block.data_model ?? {})} components={components} dataUpdates={dataUpdates} />}</div>
}

type Reader = { text: string; next: number; draft: Draft; components: Array<Component>; dataUpdates: Array<DataUpdate> }

/** A canvas fence while the agent writes it: each complete line or component is drawn as it arrives. */
export function LiveCanvas({ body, closed }: { body: string; closed: boolean }) {
  const reader = useRef<Reader>(undefined)
  let state = reader.current
  if (!state || !body.startsWith(state.text.slice(0, state.next))) {
    state = reader.current = { text: '', next: 0, draft: new Draft(), components: [], dataUpdates: [] }
  }
  if (body !== state.text) {
    const { values, next } = readValues(body, state.next)
    state.text = body
    state.next = next
    if (values.length) {
      const data = dataUpdatesOf(values)
      if (data.length) {state.dataUpdates = [...state.dataUpdates, ...data]}
      state.draft.add(componentsOf(values))
      state.components = state.draft.tree()
    }
  }
  let { components } = state
  const { dataUpdates } = state
  if (!closed && state.next < body.length) {
    const preview = readStreamingPreview(body, state.next)
    if (preview.length) {
      const overlay = state.draft.clone()
      overlay.add(preview)
      components = overlay.tree()
    }
  }
  return <figure className={'b54 cv' + (!closed ? ' cv-live-stage' : '')} data-block="canvas" aria-busy={!closed}>
    {components.length > 0 ? <>
      <Surface components={components} dataUpdates={dataUpdates} />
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
