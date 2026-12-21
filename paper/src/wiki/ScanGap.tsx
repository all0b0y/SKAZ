import { AnimalLoader } from '../shared/AnimalLoader';
import { useEffect, useMemo, useRef, useState } from 'react';
import { get, invalidate, send, toast } from '../core';
import { halftone } from '../settings/halftone.js';
import type { KbFigures, KbJob, KbMaterial } from '../types';
import { materialPath } from './data';

// Only stored cards take the local read_scans branch of /recognition-check.
// On speech materials this route has an entirely different purpose.
export function storedDocument(m: KbMaterial) {
  return (m.kind === 'pdf' || m.kind === 'book') && m.origin?.display_format === 'document';
}

function missingPages(m: KbMaterial, figures?: KbFigures) {
  if (!storedDocument(m) || !figures || (m.status !== 'ready' && m.status !== 'failed')) {return [];}
  // unreadable_pages describes bad PDF fonts. A picture-only scan can have no
  // such finding. /figures omits blocked images and read_scans skips pages with text.
  const covered = new Set(m.fragments.map(f => f.page));
  const pages = new Set(figures.figures.map(f => f.page).filter(n => !covered.has(n)));
  return [...pages].sort((a,b) => a - b);
}

function running(job: KbJob) {
  return job.state === 'running' || job.state === 'queued';
}

function pageLabel(pages: Array<number>) {
  const first = pages[0], last = pages.at(-1);
  if (pages.length === 1) {return 'Page ' + first;}
  if (first && last && last - first + 1 === pages.length) {return `Pages ${first}–${last}`;}
  return pages.length > 4 ? pages.length + ' pages' : 'Pages ' + pages.join(', ');
}

function PaperPage({ n }: { n: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => ref.current ? halftone(ref.current) : undefined, []);
  return <span className="rdr-gap__pg"><span ref={ref} data-fx="halftone" /><small>p. {n}</small></span>;
}

// r053-paper/src/js/reader.js gapHTML and rdr-ocr. Keep the job outside
// virtual sheets so scrolling away and back never loses the current request.
export function useScanGap(m: KbMaterial, figures?: KbFigures) {
  const pages = useMemo(() => missingPages(m, figures), [m, figures]);
  const [job, setJob] = useState<KbJob>();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState('');
  const busy = starting || !!(job && running(job));
  const failure = problem || (job && !busy && job.state !== 'done' && (job.error || 'Reading stopped. Try again.'));
  const first = pages[0];
  const id = m.id;
  useEffect(() => {
    if (!first) {return;}
    let active = true;
    // Reattach when the reader is reopened during a scan. GET never starts OCR.
    void get<Array<KbJob>>('/kb/jobs', { material_id: id }).then(jobs => {
      const current = jobs.find(j => j.material_id === id && j.kind === 'corrections' && running(j));
      if (active && current) {setJob(previous => previous ?? current);}
    }).catch(() => { /* The backend also rejects duplicate starts. */ });
    return () => {active = false;};
  }, [first, id]);
  useEffect(() => {
    if (!job) {return;}
    if (!running(job)) {
      if (job.state === 'done') {
        invalidate('materials:reader:' + id);
        invalidate('materials:figures:' + id);
        invalidate('materials:preview:' + id);
        invalidate('materials:paper:');
        toast(job.journal.at(-1)?.message || 'Text recognition finished.', 'ok');
      }
      return;
    }
    let active = true;
    const timer = window.setTimeout(() => {
      void get<KbJob>('/kb/jobs/' + encodeURIComponent(job.id)).then(next => {
        if (active) {setJob(next);}
      }, (error: unknown) => {
        if (active) {
          setJob(undefined);
          setProblem(error instanceof Error ? error.message : 'Couldn’t check progress.');
        }
      });
    }, 1000);
    return () => { active = false; clearTimeout(timer); };
  }, [id, job]);
  async function read() {
    if (!first || busy || !storedDocument(m)) {return;}
    setStarting(true);
    setJob(undefined);
    setProblem('');
    try {
      setJob(await send<KbJob>('POST', materialPath(id) + '/recognition-check'));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Couldn’t start reading.');
    } finally {setStarting(false);}
  }
  const label = pageLabel(pages);
  const count = job?.progress.parts_total ? ` ${job.progress.parts_done}/${job.progress.parts_total}` : '';
  return { first, gap: first ? <div className="rdr-b" data-mark={'p. ' + first}>
    <div className="rdr-gap" data-gap="">
      <div className="rdr-gap__pages" aria-hidden="true">{pages.slice(0,4).map(n => <PaperPage key={n} n={n} />)}</div>
      <div className="rdr-gap__t">
        <b>{label} {pages.length === 1 ? 'is a picture of a page' : 'are pictures of pages'}</b>
        <p>SKAZ can’t search or cite these pages yet. It will read all scans that lack text on this computer.</p>
        <button type="button" className="btn line sm" data-act="rdr-ocr" disabled={busy} onClick={() => void read()}>
          {busy && <AnimalLoader size="icon"/>}
          {busy ? 'Reading ' + label.toLowerCase() + '…' + count : 'Read the text on these pages'}
        </button>
        {failure && <p role="alert">{failure}</p>}
      </div>
    </div>
  </div> : null };
}
