import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { KbMaterialSummary } from '../../api/kb/types.gen';
import { useServices } from '../state/context';
import { KIND_LABEL } from '../library/materialMeta';
import { PaperIcon } from '../paper/Icon';
import { useLoad } from '../document/useLoad';

export const kindIcon = {
  pdf: 'file-text', book: 'book', text: 'sticky-note', docx: 'file-text', web: 'globe',
  image: 'image', video: 'video', video_link: 'video', recording: 'mic', audio: 'audio-lines',
};

const key = (root: string, id: string) => JSON.stringify(['skaz.read', root, id]);

export function readProgress(root: string | null | undefined, id: string) {
  try {
    const value = root ? localStorage.getItem(key(root, id)) : null;
    return value === null ? null : Number(value);
  } catch { return null; }
}

export function rememberProgress(root: string | null | undefined, id: string, value: number) {
  if (!root || !Number.isFinite(value)) { return; }
  try {
    localStorage.setItem(key(root, id), String(Math.round(Math.max(0, Math.min(value, 1)) * 100)));
  } catch { /* Reading remains available when storage is disabled. */ }
}

export function MaterialStats({ item, root, revision, check, status, onOpen }: {
  item: KbMaterialSummary; root?: string | null; revision: number; check: ReactNode; status: ReactNode; onOpen: () => void;
}) {
  const { client } = useServices();
  const ref = useRef<HTMLTableCellElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === 'undefined') { return; }
    const observer = new IntersectionObserver(([row]) => {
      if (row?.isIntersecting) { setVisible(true); observer.disconnect(); }
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const { state } = useLoad(visible ? JSON.stringify([root, item.id, revision, item.wiki_state]) : null, async () => {
    const path = { material_id: item.id };
    const material = await client.call('GET /kb/materials/{material_id}', { path });
    const pages = new Set(material.fragments.flatMap(f => f.page === null ? [] : [f.page])).size;
    const duration = material.fragments.at(-1)?.end_ms;
    const size = pages ? pages + (pages === 1 ? ' page' : ' pages') : duration
      ? Math.ceil(duration / 60000) + ' min' : null;
    return { size, count: material.wiki.concept_count + Number(Boolean(material.wiki.note_page_id)),
      source: material.origin?.file_name || material.origin?.url };
  });
  const stats = state.value;
  const read = readProgress(root, item.id);
  return <>
    <td ref={ref}><div className="mt-material">
      <span className="mt-kind" title={KIND_LABEL[item.kind]}><PaperIcon name={kindIcon[item.kind]} />{check}</span>
      <div className="mt-copy">
        <div className="mt-titleline"><button type="button" className="mt-name" onClick={e => {
          if (e.detail === 0) { onOpen(); }
        }}>{item.title}</button>{status}</div>
        <div className="mt-sub">{[KIND_LABEL[item.kind], stats?.source || item.folder_name].filter(Boolean).join(' · ')}</div>
      </div>
    </div></td>
    <td className="mt-size">{stats?.size ?? (item.fragment_count ? item.fragment_count + (item.fragment_count === 1 ? ' passage' : ' passages') : '—')}</td>
    <td>{read === null ? <span className="t-meta">Not opened</span> :
      <div className="mt-read"><span className="mt-bar"><i style={{ width: read+'%' }} /></span><span className="tnum">{read}%</span></div>}</td>
    <td className="num">{stats?.count ?? '—'}</td>
  </>;
}
