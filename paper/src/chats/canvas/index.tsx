import { useLayoutEffect, useMemo, useRef } from 'react'
import { A2uiSurface } from '@a2ui/react'
import { MessageProcessor } from '@a2ui/web_core'
import type { KbCanvasBlock } from '../../types'
import { catalog } from './catalog'
import { componentsOf, readValues } from './messages'
import { CATALOG_ID, Draft } from './schema'
import type { Component } from './schema'
import './canvas.css'

const SURFACE = 'canvas'

/**
 * One A2UI surface drawn by the official React renderer. Components come in already checked
 * (see `Draft`); only the ones that changed since the last draw are sent to the renderer.
 */
function Surface({ components }: { components: ReadonlyArray<Component> }) {
  const state = useMemo(() => {
    const processor = new MessageProcessor([catalog], undefined,
      { version: 'v1.0' as never, reportErrorsOnly: true, errorHandler: () => undefined })
    processor.processMessages([{ version: '1.0', createSurface: { surfaceId: SURFACE, catalogId: CATALOG_ID } }] as never)
    const surface = [...processor.model.surfacesMap.values()][0]
    return { processor, surface, sent: new Map<string, string>() }
  }, [])
  useLayoutEffect(() => {
    const changed = components.filter(component => {
      const json = JSON.stringify(component)
      if (state.sent.get(component.id) === json) {return false}
      state.sent.set(component.id, json)
      return true
    })
    if (changed.length) {
      state.processor.processMessages([{ version: '1.0', updateComponents: { surfaceId: SURFACE, components: changed } }] as never)
    }
  }, [components, state])
  return state.surface ? <A2uiSurface surface={state.surface as never} /> : null
}

/** A checked canvas from the answer. */
export function ReadyCanvas({ block }: { block: KbCanvasBlock }) {
  const components = useMemo(() => {
    const draft = new Draft()
    draft.add(block.components)
    return draft.tree()
  }, [block])
  return <div className="cv">{components.length > 0 && <Surface components={components} />}</div>
}

type Reader = { text: string; next: number; draft: Draft; components: Array<Component> }

/** A canvas fence while the agent writes it: each complete line is drawn as it arrives. */
export function LiveCanvas({ body, closed }: { body: string; closed: boolean }) {
  const reader = useRef<Reader>(undefined)
  let state = reader.current
  if (!state || !body.startsWith(state.text.slice(0, state.next))) {
    state = reader.current = { text: '', next: 0, draft: new Draft(), components: [] }
  }
  if (body !== state.text) {
    const { values, next } = readValues(body, state.next)
    state.text = body
    state.next = next
    if (values.length) {
      state.draft.add(componentsOf(values))
      state.components = state.draft.tree()
    }
  }
  const { components } = state
  return <figure className="b54 cv" data-block="canvas" aria-busy={!closed}>
    {components.length > 0 ? <Surface components={components} />
      : closed ? <p className="mut">This canvas could not be drawn.</p>
        : <div className="b54-gh"><span>Drawing</span><i style={{ width: '88%' }} /><i style={{ width: '62%' }} /></div>}
  </figure>
}
