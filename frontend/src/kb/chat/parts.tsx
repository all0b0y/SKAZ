import type { ReactNode } from 'react';
import type { KbCitation, KbConnectionFolder, KbPageRef } from '../../api/kb/types.gen';
import { SourceMarks } from '../cite/SourceMarks';
import { WebCitation } from '../cite/WebCitation';
import type { InlineSlot } from './Message';
import { Chip, Icon } from '../ui';
import { clock } from '../ui/time';
import { citationRef, pageRef, useOpenDocument } from '../state/document';
import { useLibrary } from '../state/context';
import './connectionNote.css';

/** Source chip (▶ recording · time / document · page): opens the material on the right. */
export function CiteChip({ citation }: { citation: KbCitation }) {
  const open = useOpenDocument();
  const kind = citation.start_ms !== null ? 'recording' : 'document';
  const meta = citation.start_ms !== null ? clock(citation.start_ms) : citation.page !== null ? `p. ${citation.page}` : undefined;
  const label = citation.material_title ?? 'Source';
  if (!citation.available) {
    return <span className="kb-chip is-gone" role="note" aria-label={`${label}: no longer available`}><Icon name="error" size={12} />{label}</span>;
  }
  return <Chip kind={kind} label={label} meta={meta} onClick={() => open(citationRef(citation))} />;
}

/** Wiki page chip: opens the page on the right; a page that is gone says so and opens nothing (QA D5). */
export function PageChip({ page, blockId, available = true }: { page: KbPageRef; blockId?: string | null; available?: boolean }) {
  const open = useOpenDocument();
  if (!available) {
    return (
      <span className="kb-chip is-gone" role="note" aria-label={`${page.title}: page was removed`} title="Page was removed">
        <Icon name="error" size={12} />{page.title}<span className="kb-chip__meta">Page was removed</span>
      </span>
    );
  }
  return <Chip kind="wiki" label={page.title} onClick={() => open(pageRef(page, blockId))} />;
}

/** An inline slot of an answer: material sources, a web passage, or a wiki page. */
export function InlinePart({ part }: { part: InlineSlot }): ReactNode {
  if (part.type === 'cites') { return <SourceMarks citations={part.citations} />; }
  if (part.type === 'web_cite') { return <WebCitation key={part.id} part={part} />; }
  return <PageChip page={part.page} blockId={part.block_id} available={part.available !== false} />;
}

/** Colour of a folder by its place in the library (four folder colours, never the only cue). */
export function useFolderTone(): (folderId: string) => number {
  const folders = useLibrary((s) => s.folders);
  return (folderId) => {
    const own = folders.filter((f) => !f.system);
    const i = own.findIndex((f) => f.id === folderId);
    return ((i < 0 ? hash(folderId) : i) % 4) + 1;
  };
}

function hash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) { h = (h * 31 + text.charCodeAt(i)) >>> 0; }
  return h;
}

export function ConnectionBlock({ folders, inference, page }: { folders: Array<KbConnectionFolder>; inference: string; page: KbPageRef | null }) {
  const open = useOpenDocument();
  return (
    <section className="x-note kb-connection" aria-label="Connection across folders">
      <div className="x-note__l kb-connection__header">
        <b>Connection across folders</b>
        {page && (
          <button type="button" className="x-note__a" aria-label={`Wiki page: ${page.title}`} onClick={() => open(pageRef(page))}>
            {page.title}
          </button>
        )}
      </div>
      <ul className="kb-connection__evidence" aria-label="Folder evidence">
        {folders.map((folder, i) => (
          <li className="kb-connection__row" key={`${folder.folder_id}-${i}`}>
            <b className="kb-connection__label">{folder.folder_name}</b>
            <span>{folder.text} <SourceMarks citations={[folder.citation]} /></span>
          </li>
        ))}
      </ul>
      <div className="kb-connection__row kb-connection__inference">
        <b className="kb-connection__label">Agent inference</b>
        <span>{inference}</span>
      </div>
    </section>
  );
}
