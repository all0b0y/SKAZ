import { useEffect, useState } from 'react';
import type { KbSpeechMaterial } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { useLibrary, useServices } from '../state/context';
import { Button, IconButton } from '../ui';
import './intake.css';

export interface ImportTask {
  id: string;
  title: string;
  state: string;
  done?: boolean;
  failed?: boolean;
  materialId?: string;
}

function speechTask(item: KbSpeechMaterial): ImportTask {
  const stage = item.import_stage?.replaceAll('_', ' ');
  const failed = item.status === 'failed' || item.import_state === 'interrupted' || item.import_state === 'cancelled';
  const ready = item.status === 'ready' || item.import_state === 'completed';
  return {
    id: item.session_id, materialId: item.material_id, title: item.title, done: failed || ready, failed,
    state: failed ? item.error || 'Import stopped' : ready ? 'Ready'
      : stage ? stage.charAt(0).toUpperCase() + stage.slice(1) : 'Processing',
  };
}

interface TrayProps { documents: Array<ImportTask>; onDismiss: () => void }

export function ImportTray(props: TrayProps) {
  const library = useLibrary((s) => s.library);
  return library?.state === 'ready' ? <LibraryImports key={library.root} {...props} /> : null;
}

function LibraryImports({ documents, onDismiss }: TrayProps) {
  const { client, ui, library } = useServices();
  const revision = useLibrary((s) => s.revision);
  const [jobs, setJobs] = useState<Array<ImportTask>>([]);
  const [mini, setMini] = useState(false);
  const [error, setError] = useState('');
  const [retry, refresh] = useState(0);

  // Include imports started before this view opened and those started by the native file picker.
  useEffect(() => {
    let current = true;
    void client.call('GET /kb/imports/active').then((items) => {
      if (!current || !items.length) { return; }
      const running = items.map(speechTask);
      setJobs((previous) => [...previous.filter((row) => !running.some((task) => task.materialId === row.materialId)), ...running]);
    }, (error_: unknown) => {
      if (current) { setError(errorText(error_)); }
    });
    return () => { current = false; };
  }, [client, revision, retry]);

  useEffect(() => {
    const pending = jobs.filter((row) => !row.done);
    if (!pending.length || error) { return undefined; }
    let current = true;
    const update = async () => {
      if (document.hidden) { return; }
      try {
        const changed = await Promise.all(pending.map(async (row) => {
          if (!row.materialId) { return row; }
          const item = await client.call('GET /kb/imports/{material_id}', { path: { material_id: row.materialId } });
          return speechTask(item);
        }));
        if (!current) { return; }
        setJobs((prev) => prev.map((row) => changed.find((task) => task.materialId === row.materialId) ?? row));
        if (changed.some((task) => task.done)) { void library.getState().loadContent(); }
      } catch (error_) { if (current) { setError(errorText(error_)); } }
    };
    const timer = window.setTimeout(() => void update(), 2500);
    const wake = () => {
      if (!document.hidden) { window.clearTimeout(timer); void update(); }
    };
    document.addEventListener('visibilitychange', wake);
    return () => {
      current = false;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [client, library, error, jobs]);

  const tasks = [...documents, ...jobs];
  if (!tasks.length && !error) { return null; }
  const pending = tasks.filter((task) => !task.done).length;
  return <section className="kb-imports" aria-label="Imports">
    <header>
      <strong>{pending ? 'Importing ' + pending : 'Imports'}</strong>
      <IconButton size="sm" icon={mini ? 'chevronDown' : 'minus'} label={mini ? 'Show details' : 'Hide details'}
        aria-expanded={!mini} onClick={() => setMini(!mini)} />
      {(!pending || error) && <IconButton size="sm" icon="close" label="Close imports" onClick={() => {
        setJobs([]); setError(''); onDismiss();
      }} />}
    </header>
    {!mini && <div>
      {error && <p role="alert">{error} <Button size="sm" onClick={() => { setError(''); refresh((n) => n + 1); }}>Try again</Button></p>}
      {tasks.map((row) => <article key={row.id}>
        <span>{row.title}<small role={row.failed ? 'alert' : undefined}>{row.state}</small></span>
        {row.done && row.materialId && <Button size="sm" onClick={() => {
          if (row.materialId) { ui.getState().openDocument({ type: 'material', id: row.materialId }); }
        }}>Open</Button>}
      </article>)}
    </div>}
  </section>;
}
