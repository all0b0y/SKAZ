import { readGraph } from '../graph/readGraph';
import { useLoad } from '../document/useLoad';
import { useFolderTone } from '../document/parts';
import { useLibrary, useServices } from '../state/context';
import { plural } from '../document/text';

export function PaperConnections({ id }: { id: string }) {
  const { client, ui } = useServices();
  const folders = useLibrary(s => s.folders);
  const tone = useFolderTone();
  const revision = useLibrary(s => s.revision);
  const { state } = useLoad(id + ':' + revision, () => readGraph(client, revision, '', true));
  const graph = state.value;
  if (!graph) { return null; }
  const adjacent = new Set(graph.edges.flatMap(e => e.source === id ? [e.target] : e.target === id ? [e.source] : []));
  const neighbors = graph.nodes.filter(n => n.kind !== 'folder' && n.id !== id && adjacent.has(n.id))
    .sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title));
  if (!neighbors.length) { return null; }
  return <section className="kb-paper-brief" aria-label="Connections">
    <h3>Connections · {neighbors.length}</h3>
    <ul className="kb-paper-links">{neighbors.slice(0, 6).map(node => {
      const folder = folders.find(f => node.folder_ids.includes(f.id));
      return <li key={node.id}><button type="button" className="kb-paper-link" onClick={event => ui.getState().openDocument({ type: 'page', id: node.id },
        { destination: 'heading', origin: event.currentTarget, preserveCloseFocus: true })}>
        {folder && <i aria-hidden="true" className="kb-fdot" style={{ background: tone(folder.id) ?? 'var(--kb-line)' }} />}
        <b>{node.title}</b><small>{[folder?.name, plural(node.degree, 'connection')].filter(Boolean).join(' · ')}</small>
      </button></li>;
    })}</ul>
    {neighbors.length > 6 && <button type="button" className="kb-link" onClick={() => ui.getState().openGraph(id)}>{neighbors.length - 6} more · Open in the graph</button>}
  </section>;
}
