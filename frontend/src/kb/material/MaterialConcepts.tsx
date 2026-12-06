import type { KbPageSummary } from '../../api/kb/types.gen';
import { useLoad } from '../document/useLoad';
import { useServices, useUi } from '../state/context';
import { Button } from '../ui';

export function useMaterialPages(id: string) {
  const { client } = useServices();
  const { state } = useLoad(id, () => client.call('GET /kb/wiki/pages', { query: {} }));
  return state.value?.filter(p => p.sources.includes(id)) ?? [];
}

export function ConceptLinks({ pages }: { pages: ReadonlyArray<KbPageSummary> }) {
  const open = useUi(s => s.openDocument);
  const concepts = pages.filter(p => p.kind === 'concept');
  if (!concepts.length) { return null; }
  return <section className="kb-paper-tags" aria-label="Concepts"><h3>Concepts</h3>
    {concepts.map(p => <Button key={p.id} size="sm" variant="quiet" onClick={event => open({ type: 'page', id: p.id },
      { destination: 'heading', origin: event.currentTarget, preserveCloseFocus: true })}>{p.title}</Button>)}
  </section>;
}

export function MaterialConcepts({ materialId }: { materialId: string }) {
  return <ConceptLinks pages={useMaterialPages(materialId)} />;
}
