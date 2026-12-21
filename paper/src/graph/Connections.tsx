import { useLayoutEffect, useRef } from 'react';
import { Aside, get, go, Icon, useData, useLook } from '../core';
import { AnimalLoader } from '../shared/AnimalLoader';
import type { KbGraph, KbLibrary } from '../types';
import { connectionsFor } from '../wiki/connections';
import { graphView } from './graphView';
import { readInk } from './ink';
import './graph.css';

function MiniGraph({id, data}: {id: string; data: ReturnType<typeof connectionsFor>}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<ReturnType<typeof graphView> | null>(null);
  const palette = useRef<ReturnType<typeof readInk> | null>(null);
  const {theme, accent, glass, motion} = useLook();
  useLayoutEffect(() => {
    palette.current = null;
    view.current?.repaint();
  }, [theme, accent, glass]);
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) {return;}
    const current = graphView(element, data.graph, {
      places: data.places, margin: 26, reduced: motion !== 'full',
      ink: () => palette.current ??= readInk(element),
      onSelect: key => {if (key && key !== id) {go('wiki', {p: key});}},
    });
    view.current = current;
    return () => {current.dispose(); view.current = null;};
  }, [id, data, motion]);
  return <div className="g54-mini"><canvas ref={canvas} role="img" aria-label="Connections" /></div>;
}

export default function Connections({id, onClose}: {id: string; onClose: () => void}) {
  const {data: library, error: libraryError, reload: reloadLibrary} = useData('library', () => get<KbLibrary>('/kb/library'), true);
  const key = library?.state === 'ready' ? `wiki:connections:${library.library_id}:${id}` : null;
  const {data, error, reload} = useData(key, async () =>
    connectionsFor(id, await get<KbGraph>('/kb/graph', {page_id: id})));
  const neighbours = data?.graph.nodes.filter(node => node.id !== id);
  return <Aside onClose={onClose}>
    <div className="as-head">
      <span className="where">Connections</span>
      <button type="button" className="btn ghost sm" onClick={() => go('graph', {p: id})}>Open in graph</button>
      <button type="button" className="ib sm" data-tip="Close" aria-label="Close" onClick={onClose}><Icon name="x" /></button>
    </div>
    <div className="g54-card" style={{paddingTop: 6}}>
      {error || (!key && libraryError) ? <p role="alert">{error?.message ?? libraryError?.message}
        {' '}<button type="button" className="lnk" onClick={key ? reload : reloadLibrary}>Retry</button></p>
        : !data ? <AnimalLoader size="panel" label="Loading connections…"/>
        : <>
          {data.graph.nodes.length > 0 && <MiniGraph id={id} data={data} />}
          {neighbours?.length ? <>
            <h3>Links here</h3>
            {neighbours.map(node => <button type="button" key={node.id} className="g54-ln" data-g={node.id}
              onClick={() => go('wiki', {p: node.id})}>
              <i className={node.kind === 'concept' ? undefined : 'm'} /><span className="t">{node.title}</span>
            </button>)}
          </> : <p>Nothing to connect yet</p>}
        </>}
    </div>
  </Aside>;
}
