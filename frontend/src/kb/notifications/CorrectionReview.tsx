import { PaperIcon } from '../paper/Icon';
import { useState } from 'react';
import type { KbNotification, KbPlayback } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { getPlayback } from '../api/playback';
import { useLoad } from '../document/useLoad';
import { formatTime } from '../library/materialMeta';
import { siteCommand } from '../media/sitePlayer';
import { useServices } from '../state/context';
import { Button, Spinner } from '../ui';

function Listen({ source, start }: { source: KbPlayback; start: number }) {
  const [error, setError] = useState(false);
  if (!source.url || source.kind === 'none' || error) {
    return <p role="status">{source.file_state === 'moved' ? 'Find the original in the material to play it.' :
      'Audio is unavailable. Open the transcript to read this passage.'}</p>;
  }
  return source.kind === 'embed'
    ? <iframe title="Listen in context" src={source.url} allow="autoplay; encrypted-media" sandbox="allow-scripts allow-same-origin allow-presentation"
        onLoad={({ currentTarget }) => {
          siteCommand(currentTarget, 'init');
          siteCommand(currentTarget, 'seek', start / 1000);
          siteCommand(currentTarget, 'play');
        }} />
    : <audio aria-label="Listen in context" controls autoPlay src={source.url} onError={() => setError(true)}
        onLoadedMetadata={({ currentTarget }) => { currentTarget.currentTime = start / 1000; }} />;
}

/** Only fetch the source's playback URL in response to Play. */
export function CorrectionReview({ item }: { item: KbNotification }) {
  const { client, ui, notifications } = useServices();
  const materialId = typeof item.payload.material_id === 'string' ? item.payload.material_id : '';
  const ids = item.payload.correction_ids;
  const [original, keep] = useState<ReadonlySet<string>>(new Set());
  const [start, play] = useState<number | null>(null);
  const [busy, saving] = useState(false);
  const [error, report] = useState('');
  const source = useLoad(start === null ? null : materialId, () => getPlayback(client, materialId));
  const { state, reload } = useLoad(item.id, async () => {
    const path = { material_id: materialId };
    const [all, record] = await Promise.all([
      client.call('GET /kb/materials/{material_id}/corrections', { path }),
      client.call('GET /kb/materials/{material_id}', { path }),
    ]);
    return all.filter((c) => Array.isArray(ids) && ids.includes(c.id) && c.state === 'doubtful')
      .map((c) => ({ ...c, time: record.fragments.find((f) => f.seg === c.seg)?.start_ms }));
  });
  if (state.load === 'error') { return <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>; }
  if (state.load === 'loading') { return <Spinner label="Loading corrections" size="sm" />; }
  const changes = state.value;
  const count = changes.filter((c) => !original.has(c.id)).length;
  const save = async () => {
    saving(true);
    report('');
    try {
      // Keep unchecked words before applying the checked ones. If one fails,
      // refresh the surviving choices and leave the decision open.
      for (const c of changes.filter((row) => original.has(row.id))) {
        await client.call('POST /kb/corrections/{correction_id}/keep', { path: { correction_id: c.id } });
      }
      const result = await notifications.getState().resolve(item.id, 'accept_all');
      if (!result.ok) { report(result.error); reload(); }
    } catch (error_) { report(errorText(error_)); reload(); }
    finally { saving(false); }
  };
  return <div className="nb-corr" role="group" aria-label="Corrections">
    {changes.map((c) => <div className="nb-corr__r" key={c.id}>
      <label style={{display:"contents"}}>
        <input type="checkbox" checked={!original.has(c.id)} disabled={busy} onChange={(e) => {
          const next = new Set(original);
          if (e.target.checked) { next.delete(c.id); } else { next.add(c.id); }
          keep(next);
        }} />
        <span className="box" aria-hidden="true"><PaperIcon name="check"/></span><del>{c.before}</del><span className="nb-arw" aria-hidden="true">→</span><ins>{c.after}</ins>
      </label>
      {typeof c.time === 'number' && <button type="button" className="nb-ts" aria-label={'Play at ' + formatTime(c.time)} onClick={() => play(c.time ?? null)}>
        <PaperIcon name="play"/>{formatTime(c.time)}</button>}
    </div>)}
    {start !== null && (source.state.load === 'error' ? <p role="alert">{source.state.error}</p> :
      source.state.value && <Listen key={start} start={start} source={source.state.value} />)}
    <p className="nb-why">Unticked words stay as heard.</p>
    {error && <p role="alert">{error}</p>}
    <footer>
      <Button size="sm" variant="quiet" onClick={() => ui.getState().openDocument({ type: 'material', id: materialId,
        seg: changes.find((c) => c.time === start)?.seg ?? changes[0]?.seg })}>Read in context</Button>
      <Button size="sm" busy={busy} disabled={busy} onClick={() => void save()}>
        {count ? 'Accept ' + count : changes.length ? 'Keep originals' : 'Done'}</Button>
    </footer>
  </div>;
}
