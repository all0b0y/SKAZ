import { useEffect, useMemo, useRef, useState } from 'react';
import type { KbJob, KbMaterial, KbMaterialDisplay } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useInterval, useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Button } from '../ui';

interface ScanProps {
  material: KbMaterial;
  display: KbMaterialDisplay;
  first: number;
  step: number;
  jobs: KbJob[];
  reload: () => void;
}

function pageLabel(pages: number[]) {
  const ranges: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i];
    while (pages[i + 1] === pages[i]! + 1) { i++; }
    ranges.push(start === pages[i] ? String(start) : start + '–' + pages[i]);
  }
  if (ranges.length > 5) { return pages.length + ' pages'; }
  return (pages.length === 1 ? 'Page ' : 'Pages ') + ranges.join(', ');
}

export function ReadScans({ material, display, first, step, jobs, reload }: ScanProps) {
  const { client, library, ui } = useServices();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState('');
  const [request, setRequest] = useState<{ id: string; pages: number[] } | null>(null);
  const finished = useRef('');
  const job = request ? jobs.find((j) => j.id === request.id) : undefined;
  useInterval(!!request && !job, 2000, reload);
  const running = starting || jobs.some((j) => j.kind === 'corrections' && (j.state === 'running' || j.state === 'queued'));
  const missing = useMemo(() => {
    const covered = new Set(material.fragments.map((f) => f.page ?? 1));
    return Array.from({ length: display.page_count ?? 0 }, (_, i) => i + 1).filter((p) => !covered.has(p));
  }, [material.fragments, display.page_count]);
  const visible = missing.find((page) => page >= first && page < first + step);
  const page = useLoad(visible && visible !== 1 ? material.id + '/' + visible : null, () =>
    client.call('GET /kb/materials/{material_id}/display', { path: { material_id: material.id }, query: { page: visible } }));
  const html = visible === 1 ? display.content : page.state.value?.content;

  useEffect(() => {
    if (!request || !job || job.state === 'running' || job.state === 'queued') { return; }
    // A synchronous library refresh can render the containing catalog before React
    // commits the local reset. Apply each terminal job exactly once.
    if (finished.current === request.id) { return; }
    finished.current = request.id;
    setRequest(null);
    if (job.state !== 'done') {
      setError(job.error || 'SKAZ couldn’t finish reading these pages.');
      return;
    }
    const read = request.pages.filter((n) => !missing.includes(n));
    if (read.length) {
      ui.getState().showToast({ text: pageLabel(read) + (read.length === 1 ? ' is' : ' are') + ' now text — searchable and citable' });
    }
    void library.getState().loadContent();
    reload();
  }, [job, request, library, ui, missing, reload]);

  async function read() {
    setStarting(true);
    setError('');
    try {
      const result = await client.call('POST /kb/materials/{material_id}/recognition-check', { path: { material_id: material.id } });
      setRequest({ id: result.id, pages: missing });
      reload();
    } catch (cause) { setError(errorText(cause)); } finally { setStarting(false); }
  }

  // A blank divider or an excluded page has no fragments either. Offer OCR on a visible picture only.
  if (!visible || !html?.includes('<figure ') || html.includes('data-blocked="1"') || html.includes('data-text="1"')) { return null; }
  const label = pageLabel(missing);
  return <aside className="kb-scan-gap" aria-label="Pages without text">
    <div aria-hidden="true">{missing.slice(0, 4).map((n) => <span key={n}>p. {n}</span>)}</div>
    <section>
      <b>{label}{missing.length === 1 ? ' is a picture of a page' : ' are pictures of pages'}</b>
      <p>{missing.length === 1 ? 'It was scanned without text, so SKAZ can’t search or cite it yet.'
        : 'They were scanned without text, so SKAZ can’t search or cite them yet.'}</p>
      <Button variant="outline" size="sm" disabled={running || !!request} onClick={() => void read()}>
        {running || request ? 'Reading ' + label.toLowerCase() + '…' : 'Read the text on these pages'}
      </Button>
      {error && <p role="alert">{error}</p>}
    </section>
  </aside>;
}
