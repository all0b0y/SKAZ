import { FolderSelect } from '../library/folderDirectory';
import { useReducedMotion } from '../ui/motionLevel';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent, WheelEvent } from 'react';

const canvasPoint = (e: { currentTarget: HTMLCanvasElement; clientX: number; clientY: number }) => {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
};

import type { KbCitation, KbGraph } from '../../api/kb/types.gen';
import { Banner, Button, EmptyState, Icon, Spinner } from '../ui';
import { CitationChip, FolderTag, PanelFrameButtons, useFolderTone } from '../document/parts';
import { plural } from '../document/text';
import { useLoad } from '../document/useLoad';
import { useLibrary, useServices, useUi } from '../state/context';
import { drawGraph, readPalette } from './draw';
import { createSim, fit, pick, refreshMetadata, toGraph, zoomAt } from './layout';
import type { Sim, View } from './layout';
import { startLayout } from './layoutSession';
import type { LayoutSession } from './layoutSession';

/** The hint line under the graph ("wheel — zoom …") gets its own strip: never drawn over labels. */
const HINT_STRIP = 26;
const fitView = (sim: Sim, w: number, h: number) => fit(sim, w, h, 36, HINT_STRIP);

function NodeCard({ sim, id }: { sim: Sim; id: string }) {
  const { client } = useServices();
  const openDocument = useUi((s) => s.openDocument);
  const folders = useLibrary((s) => s.folders);
  const tone = useFolderTone();
  const node = sim.byId.get(id)?.node;
  const [cites, setCites] = useState<Array<KbCitation> | null>(null);
  useEffect(() => {
    let live = true;

    client.call('GET /kb/wiki/pages/{page_id}', { path: { page_id: id } }).then((raw) => {
      if (!live) {
        return;
      }
      const seen = new Set<string>();
      const out: Array<KbCitation> = [];
      for (const block of raw.blocks) {
        for (const c of block.citations) {
          if (seen.has(c.material_id) || !c.available) {
            continue;
          }
          seen.add(c.material_id);
          out.push(c);
        }
      }
      setCites(out.slice(0, 4));
    }, () => { if (live) { setCites([]); } });
    return () => { live = false; };
  }, [client, id]);
  if (!node) {
    return null;
  }
  const links = sim.adj.get(id)?.size ?? node.degree;
  return (
    <div className="kb-gcard" aria-live="polite">
      <div className="kb-gcard__row">
        <b className="kb-gcard__title">{node.title}</b>
        {node.folder_ids.map((fid) => {
          const name = folders.find((f) => f.id === fid)?.name;
          return name ? <FolderTag key={fid} name={name} tone={tone(fid)} /> : null;
        })}
      </div>
      <div className="kb-gcard__row">
        <span className="kb-muted">{plural(links, 'connection')}</span>
        <span className="kb-head__spacer" />
        <Button size="sm" icon="concept" onClick={() => openDocument({ type: 'page', id })}>Open page</Button>
      </div>
      {cites && cites.length > 0 && (
        <div className="kb-gcard__row kb-chips">{cites.map((c) => <CitationChip key={c.material_id} citation={c} />)}</div>
      )}
    </div>
  );
}

/** Graph of connections in a wide right panel (v4/v5): canvas, own force layout, no library. */
export function GraphPanel() {
  const libraryId = useLibrary((s) => s.library?.library_id);
  return <GraphCanvasPanel key={libraryId ?? ''} />;
}

function GraphCanvasPanel() {
  const { client } = useServices();
  const folders = useLibrary((s) => s.folders);
  const openDocument = useUi((s) => s.openDocument);
  /** "Show the graph" from a page selects that page (QA C22). */
  const focus = useUi((s) => (s.right?.kind === 'graph' ? s.right.focus ?? null : null));
  const focusRef = useRef(focus);
  useLayoutEffect(() => { focusRef.current = focus; }, [focus]);
  const reduce = useReducedMotion() ?? false;
  const reduceRef = useRef(reduce);
  useLayoutEffect(() => { reduceRef.current = reduce; }, [reduce]);
  const [folderId, setFolderId] = useState('');
  const { state, reload } = useLoad<KbGraph>(`graph:${folderId}`, async () => {
    const result = await client.call('GET /kb/graph', { query: folderId ? { folder_id: folderId } : {} });
    if (!('nodes' in result)) { throw new Error('Expected a full graph for this view.'); }
    return result;
  });
  const graph = state.value;
  const revision = useLibrary((s) => s.revision);
  const seenRevision = useRef(revision);
  useEffect(() => {
    if (seenRevision.current !== revision) { seenRevision.current = revision; reload(); }
  }, [revision, reload]);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<Sim | null>(null);
  const viewRef = useRef<View>({ x: 0, y: 0, k: 1 });
  const fittedRef = useRef(false);
  /** The user has zoomed or panned: the view no longer follows the layout. */
  const userViewRef = useRef(false);
  const hoverRef = useRef<string | null>(null);
  const dragRef = useRef<{ node: string | null; sx: number; sy: number; vx: number; vy: number; moved: boolean } | null>(null);
  const frameRef = useRef(0);
  const sizeRef = useRef({ w: 0, h: 0 });
  const session = useRef<LayoutSession | null>(null);
  const startAfterSeed = useRef(false);
  const [layoutFailed, setLayoutFailed] = useState(false);
  const [scene, setScene] = useState<{ sim: Sim; graph: KbGraph } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRef = useRef<string | null>(null);
  useLayoutEffect(() => { selectedRef.current = selected; }, [selected]);

  const userFolders = useMemo(() => folders.filter((f) => !f.system), [folders]);
  const slots = useMemo(() => new Map(userFolders.map((folder, i) => [folder.id, i])), [userFolders]);
  const slotsRef = useRef(slots);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const sim = simRef.current;
    if (!canvas || !sim) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return;
    }
    const { w, h } = sizeRef.current;
    if (w === 0 || h === 0) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!fittedRef.current) { viewRef.current = fitView(sim, w, h); fittedRef.current = true; }
    drawGraph(ctx, sim, { view: viewRef.current, hover: hoverRef.current, selected: selectedRef.current },
      readPalette(canvas, (id) => slotsRef.current.get(id) ?? null), w, h);
  }, []);

  /** Input and a fresh snapshot share one paint; an idle view has no animation loop. */
  const request = useCallback(function requestFrame() {
    if (frameRef.current) {
      return;
    }
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0;
      const sim = simRef.current;
      if (!sim || !canvasRef.current) { return; }
      const drag = dragRef.current;
      // Keep the displayed geometry under a click or pan; the worker keeps its newest result.
      const moved = !drag || (drag.node && drag.moved) ? session.current?.consume() : false;
      if (moved && !userViewRef.current && !dragRef.current) { fittedRef.current = false; }
      draw();
      if (startAfterSeed.current) {
        startAfterSeed.current = false;
        const failed = () => { sim.settled = true; setLayoutFailed(true); };
        try { session.current = startLayout(sim, reduceRef.current, requestFrame, failed); }
        catch { failed(); } // Seed, selection and camera still work if worker startup fails.
      }
    });
  }, [draw]);

  useLayoutEffect(() => { slotsRef.current = slots; request(); }, [slots, request]);
  useLayoutEffect(() => { session.current?.motion(reduce); }, [reduce]);

  useLayoutEffect(() => {
    const old = simRef.current;
    if (old && graph && (session.current || startAfterSeed.current) && refreshMetadata(old, graph)) {
      setScene({ sim: old, graph }); request(); return;
    }
    session.current?.dispose(); session.current = null; startAfterSeed.current = false;
    hoverRef.current = null; dragRef.current = null;
    if (!graph) { setScene(null); return; }
    const sim = createSim(graph, 7, old?.byId);
    if (!old || !sim.nodes.some((n) => old.byId.has(n.id))) {
      fittedRef.current = false; userViewRef.current = false;
    }
    simRef.current = sim;
    setScene({ sim, graph }); setLayoutFailed(false);
    startAfterSeed.current = sim.nodes.length > 1;
    const focused = focusRef.current;
    setSelected((s) => (s && sim.byId.has(s) ? s
      : focused && sim.byId.has(focused) ? focused
        : (sim.nodes.find((n) => n.node.hub)?.id ?? sim.nodes[0]?.id ?? null)));
    request();
  }, [graph, request]);

  useEffect(() => { if (focus && simRef.current?.byId.has(focus)) { setSelected(focus); } }, [focus]);
  useEffect(() => { request(); }, [selected, request]);

  // Theme changes repaint (colours are read from CSS on every frame).
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    const obs = new MutationObserver(() => request());
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    mq?.addEventListener?.('change', request);
    return () => { obs.disconnect(); mq?.removeEventListener?.('change', request); };
  }, [request]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) {
      return undefined;
    }
    const measure = () => {
      const r = wrap.getBoundingClientRect();
      sizeRef.current = { w: r.width, h: r.height };
      if (!userViewRef.current) {
        fittedRef.current = false;
      }
      request();
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [request, graph]);

  useLayoutEffect(() => () => {
    cancelAnimationFrame(frameRef.current); frameRef.current = 0; startAfterSeed.current = false;
    session.current?.dispose(); session.current = null; simRef.current = null;
  }, []);

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    const sim = simRef.current;
    if (!sim) {
      return;
    }
    const p = canvasPoint(e);
    const node = pick(sim, viewRef.current, p.x, p.y);
    userViewRef.current = true;
    dragRef.current = { node: node?.id ?? null, sx: e.clientX, sy: e.clientY, vx: viewRef.current.x, vy: viewRef.current.y, moved: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    const sim = simRef.current;
    if (!sim) {
      return;
    }
    const p = canvasPoint(e);
    const drag = dragRef.current;
    if (drag) {
      if (Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) > 3) {
        drag.moved = true;
      }
      if (!drag.moved) {
        return;
      }
      if (drag.node) {
        const n = sim.byId.get(drag.node);
        if (!n) { return; }
        const g = toGraph(viewRef.current, p.x, p.y);
        n.x = g.x; n.y = g.y; n.fixed = true;
        sim.geometryVersion += 1;
        session.current?.drag(n, true);
      } else {
        viewRef.current = { ...viewRef.current, x: drag.vx + (e.clientX - drag.sx), y: drag.vy + (e.clientY - drag.sy) };
        userViewRef.current = true;
      }
      request();
      return;
    }
    const over = pick(sim, viewRef.current, p.x, p.y)?.id ?? null;
    if (over !== hoverRef.current) { hoverRef.current = over; request(); }
    e.currentTarget.style.cursor = over ? 'pointer' : 'grab';
  };
  const finishPointer = (cancelled: boolean) => {
    const drag = dragRef.current;
    dragRef.current = null;
    const sim = simRef.current;
    if (!drag || !sim) {
      return;
    }
    const node = drag.node ? sim.byId.get(drag.node) : undefined;
    if (node?.fixed) { node.fixed = false; session.current?.drag(node, false); }
    if (!cancelled && drag.node && !drag.moved) {
      setSelected(drag.node);
    }
    request();
  };
  const onWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    const p = canvasPoint(e);
    viewRef.current = zoomAt(viewRef.current, p.x, p.y, Math.exp(-e.deltaY * 0.0015));
    userViewRef.current = true;
    request();
  };
  const onKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const sim = simRef.current;
    if (!sim || sim.nodes.length === 0) {
      return;
    }
    const { w, h } = sizeRef.current;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      userViewRef.current = true;
      const order = [...sim.nodes].sort((a, b) => b.links - a.links || a.node.title.localeCompare(b.node.title));
      const i = order.findIndex((n) => n.id === selected);
      const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
      const next = order[(i + order.length + delta) % order.length];
      e.preventDefault();
      if (next) { setSelected(next.id); }
    }
    else if (e.key === 'Enter' && selected) { e.preventDefault(); openDocument({ type: 'page', id: selected }); }
    else if (e.key === '+' || e.key === '=' || e.key === '-') {
      userViewRef.current = true; viewRef.current = zoomAt(viewRef.current, w / 2, h / 2, e.key === '-' ? 0.8 : 1.25); request();
    }
    else if (e.key === '0') {
      // Fit and follow again (QA C5): a snapshot fit while the layout still moves after a drag
      // would leave the graph a small blob once it settles.
      viewRef.current = fitView(sim, w, h);
      userViewRef.current = false;
      fittedRef.current = false;
      request();
    }
  };

  // Native non-passive wheel listener so the page does not scroll while zooming.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return undefined;
    }
    const stop = (e: globalThis.WheelEvent) => e.preventDefault();
    canvas.addEventListener('wheel', stop, { passive: false });
    return () => canvas.removeEventListener('wheel', stop);
  }, [graph]);

  const usedFolders = new Set(graph?.nodes.flatMap((n) => n.folder_ids) ?? []);
  const concepts = graph?.nodes.filter((n) => n.kind === 'concept').length ?? 0;
  // Notes, folder overviews and analyses are drawn too: the count says so (QA C6).
  const others = (graph?.nodes.length ?? 0) - concepts;

  return (
    <>
      <header className="kb-head kb-head--doc kb-head--graph">
        <h2 className="kb-graph__title">Graph of connections</h2>
        {graph && <span className="kb-muted kb-graph__count">{[plural(concepts, 'concept'), others > 0 ? plural(others, 'other page') : '', plural(usedFolders.size, 'folder')].filter(Boolean).join(' · ')}</span>}
        <span className="kb-head__spacer" />
        <label className="kb-select kb-select--sm">
          <span className="kb-visually-hidden">Folder</span>
          <FolderSelect value={folderId} onValue={setFolderId} initialLabel="All folders" />
          <Icon name="chevronDown" size={12} className="kb-select__chev" />
        </label>
        <PanelFrameButtons closeLabel="Close graph" />
      </header>
      <div className="kb-graph">
        <div className="kb-graph__wrap" ref={wrapRef}>
          {state.load === 'loading' && !graph && <div className="kb-doc__wait"><Spinner label="Building the graph" /></div>}
          {state.load === 'error' && !graph && (
            <div className="kb-graph__msg">
              <Banner tone="error" title="Couldn’t build the graph." actions={<Button size="sm" icon="retry" onClick={reload}>Try again</Button>}>{state.error}</Banner>
            </div>
          )}
          {graph && graph.nodes.length === 0 && (
            <EmptyState icon="graph" title="No connections yet" field>Concepts appear here as materials are added to the wiki.</EmptyState>
          )}
          {graph && graph.nodes.length > 0 && (
            <>
              <canvas
                ref={canvasRef}
                className="kb-graph__canvas"
                data-testid="graph-canvas"
                tabIndex={0}
                role="img"
                aria-label={`Graph of ${plural(graph.nodes.length, 'page')} and ${plural(graph.edges.length, 'link')}. Arrow keys choose a node, Enter opens it.`}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={() => finishPointer(false)}
                onPointerCancel={() => finishPointer(true)}
                onLostPointerCapture={() => finishPointer(true)}
                onPointerLeave={() => { if (!dragRef.current && hoverRef.current) { hoverRef.current = null; request(); } }}
                onWheel={onWheel}
                onDoubleClick={(e) => { const sim = simRef.current; const p = canvasPoint(e); const n = sim && pick(sim, viewRef.current, p.x, p.y); if (n) { openDocument({ type: 'page', id: n.id }); } }}
                onKeyDown={onKey}
              />
              {layoutFailed
                ? <p className="kb-graph__hint" role="status">Using initial positions. You can still explore the graph.</p>
                : <p className="kb-graph__hint" aria-hidden="true">wheel — zoom · drag — move · click — select</p>}
            </>
          )}
        </div>
        {scene && scene.graph === graph && selected && scene.sim.byId.has(selected) && <NodeCard key={selected} sim={scene.sim} id={selected} />}
        {graph && graph.nodes.length > 0 && (
          <div className="kb-graph__legend">
            {userFolders.filter((f) => usedFolders.has(f.id)).map((f) => {
              const index = slots.get(f.id);
              if (index === undefined) { return null; }
              return <FolderTag key={f.id} name={f.name} tone={`var(--kb-folder-${(index % 4) + 1})`} />;
            })}
            <span className="kb-graph__key"><span className="kb-ringdot" aria-hidden="true" />rings — concept in several folders</span>
            <span className="kb-graph__key"><span className="kb-dashline" aria-hidden="true" />dashed — link across folders</span>
          </div>
        )}
      </div>
    </>
  );
}
