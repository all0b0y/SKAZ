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
  const covered = new Set(m.fragments.map(f => f.page));
  const issues = m.origin?.ocr_issues ?? {};
  const pages = new Set(figures.figures.map(f => f.page).filter(n => !covered.has(n) && issues[n] !== 'blank'));
  // Mixed scans can have a good line in the index and an unreadable line below it.
  for (const [key, reason] of Object.entries(issues)) {
    const n = Number(key);
    if (reason !== 'blank' && Number.isSafeInteger(n) && n > 0) {pages.add(n);}
  }
  return [...pages].sort((a,b) => a - b);
}

const issueMessage = new Map([
  ['language', 'A local recognition language is missing. Install the language data, then try again.'],
  ['timeout', 'Reading timed out. Try one page at a time.'],
  ['unavailable', 'Local text recognition is unavailable. Check the OCR installation.'],
  ['corrupt', 'SKAZ couldn’t read this scan. Check the page and OCR installation.'],
  ['low_confidence', 'Some text was uncertain. Check the original before quoting it.'],
]);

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
  const [selected, setSelected] = useState(0);
  const [stopping, setStopping] = useState(false);
  const target = pages.includes(selected) ? selected : 0;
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
        invalidate('reader:regions:' + id + ':');
        invalidate('reader:ocr:' + id);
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
      const query = target ? '?page=' + target : '';
      setJob(await send<KbJob>('POST', materialPath(id) + '/recognition-check' + query));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Couldn’t start reading.');
    } finally {setStarting(false);}
  }
  async function stop() {
    if (!job || stopping || !running(job)) {return;}
    setStopping(true);
    try {
      const path = materialPath(id) + '/recognition-check/' + encodeURIComponent(job.id) + '/cancel';
      setJob(await send<KbJob>('POST', path));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Couldn’t stop reading.');
    } finally {setStopping(false);}
  }
  if (!first && storedDocument(m) && m.status === 'ready' && (m.origin?.extraction_version ?? 1) < 2) {
    const page = m.fragments.find(f => f.page)?.page ?? 1;
    return { first: page, gap: <p className="t-meta">
      This document uses an older layout. Add the same original file again to refresh the text and figures.
      Existing passages and citations will stay in place.
    </p> };
  }
  const label = pageLabel(target ? [target] : pages);
  const reasons = new Set((target ? [target] : pages).map(n => issueMessage.get(m.origin?.ocr_issues?.[n] ?? '')).filter(Boolean));
  const count = job?.progress.parts_total ? ` ${job.progress.parts_done}/${job.progress.parts_total}` : '';
  return { first, gap: first ? <div className="rdr-b" data-mark={'p. ' + first}>
    <div className="rdr-gap" data-gap="">
      <div className="rdr-gap__pages" aria-hidden="true">{pages.slice(0,4).map(n => <PaperPage key={n} n={n} />)}</div>
      <div className="rdr-gap__t">
        <b>{label} · Incomplete text</b>
        {[...reasons].map(reason => <p key={reason}>{reason}</p>)}
        <p>Read on this computer. Existing passages and citations will stay in place.</p>
        {pages.length > 1 && <select aria-label="Pages to read" value={target} disabled={busy}
          onChange={event => setSelected(Number(event.currentTarget.value))}>
          <option value="0">All incomplete pages</option>
          {pages.map(n => <option key={n} value={n}>Page {n}</option>)}
        </select>}
        <button type="button" className="btn line sm" data-act="rdr-ocr" disabled={busy} onClick={() => void read()}>
          {busy && <AnimalLoader size="icon"/>}
          {busy ? 'Reading ' + label.toLowerCase() + '…' + count : 'Read text'}
        </button>
        {job && running(job) && <button type="button" className="btn line sm" disabled={stopping}
          onClick={() => void stop()}>{stopping ? 'Stopping…' : 'Stop'}</button>}
        {failure && <p role="alert">{failure}</p>}
      </div>
    </div>
  </div> : null };
}
