import { useEffect, useState } from 'react';
import type { KbMaterialSummary } from '../../api/kb/types.gen';
import { useLibrary, useServices } from '../state/context';
import type { CatalogStatus } from '../state/library';
import { Icon } from '../ui';
import { matchesCatalogStatus } from './catalogPage';

const statuses = [
  ['processing', 'Processing', 'retry'],
  ['attention', 'Needs a look', 'warning'],
  ['failed', 'Failed', 'close'],
] as const;

function count(rows: Array<KbMaterialSummary>, totals = { processing: 0, attention: 0, failed: 0 }) {
  for (const row of rows) {
    for (const [key] of statuses) {
      if (matchesCatalogStatus(key, row)) { totals[key]++; }
    }
  }
  return totals;
}

// The library store holds the first fifty summaries. For larger libraries count the
// remaining pages only while the catalog is open, retaining just the three totals.
function useCounts(active: boolean) {
  const { client } = useServices();
  const first = useLibrary((s) => s.materials);
  const total = useLibrary((s) => s.materialTotal);
  const [counts, setCounts] = useState<ReturnType<typeof count> | null>(null);
  useEffect(() => {
    let cancelled = false;
    async function complete() {
      setCounts(null);
      if (!active || first.length >= total || !first.length) { return; }
      const totals = count(first);
      let cursor = first.at(-1);
      let seen = first.length;
      while (cursor && seen < total && !cancelled) {
        const batch = await client.materialPage({ limit: 50, after_key: cursor.created_at, after_id: cursor.id });
        const last = batch.at(-1);
        if (!last || last.id === cursor.id) { return; }
        count(batch, totals);
        cursor = last;
        seen += batch.length;
      }
      if (!cancelled && seen === total) { setCounts(totals); }
    }
    // An unavailable count should never stop someone opening a filter.
    void complete().catch(() => undefined);
    return () => { cancelled = true; };
  }, [active, client, first, total]);
  return first.length === total ? count(first) : counts;
}

export function CatalogStatuses({ active, status }: { active: boolean; status: CatalogStatus }) {
  const { library, ui } = useServices();
  const totals = useCounts(active);
  return <>
    <h3 className="kb-subhead">Status</h3>
    {statuses.map(([key, title, icon]) => (
      <button key={key} type="button" className={'kb-row' + (active && status === key ? ' is-current' : '')}
        aria-label={title} aria-pressed={active && status === key}
        onClick={() => {
          library.setState({ catalogStatus: active && status === key ? 'all' : key });
          ui.getState().showCenter('materials');
        }}>
        <Icon name={icon} size={15} className="kb-row__icon" />
        <span className="kb-row__text">{title}</span>
        {totals && <span className="kb-row__count">{totals[key]}</span>}
      </button>
    ))}
  </>;
}
