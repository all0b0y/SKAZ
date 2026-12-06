import type { MouseEvent } from 'react';
import type { KbCitation } from '../../api/kb/types.gen';
import { citationRef } from '../state/document';
import { useLibrary, useServices } from '../state/context';
import { useFolderTone } from '../document/parts';
import { Icon } from '../ui';
import { KIND_ICON, KIND_LABEL } from '../library/materialMeta';
import { useCitationPair } from './useCitationPair';
import { where } from './SourceMarks';
import { distinct, quoteKey } from './sources';
import type { SourceEntry } from './sources';
import { excerpt, useFragmentText } from './fragments';

export function SourceCard({ entry, citation, occurrences, scope }: { entry: SourceEntry; citation: KbCitation; occurrences?: ReadonlyArray<KbCitation>; scope: string }) {
  const { ui } = useServices();
  const pair = useCitationPair(scope, entry.key);
  const material = useLibrary(s => s.materials.find(m => m.id === entry.key) ?? s.folderMaterials.find(m => m.id === entry.key));
  const detail = useFragmentText(entry.key, citation.seg, entry.available, true);
  const folderTone = useFolderTone();
  const position = where(citation);
  const headline = citation.quote || (detail.state === 'ready' ? detail.text : entry.title);
  const context = detail.state === 'ready' ? (citation.quote && detail.text !== citation.quote ? detail.text : detail.context) : null;
  const published = material && new Date(material.created_at);
  const date = published && Number.isFinite(published.getTime())
    ? published.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : null;
  const otherPassages = distinct([citation, ...(occurrences ?? []), ...entry.quotes]).slice(1);
  const open = (event: MouseEvent<HTMLAnchorElement>, passage: KbCitation) => {
    event.preventDefault();
    if (!entry.available) { return; }
    ui.getState().openDocument(citationRef(passage), { destination: 'target', origin: event.currentTarget,
      returnFocus: { sourceCard: event.currentTarget.dataset.sourceCard ?? entry.key }, preserveCloseFocus: true });
  };
  return <div className="kb-paper-story"><a {...pair} className="kb-paper-card" data-length={headline.length > 110 ? 'very-long' : headline.length > 70 ? 'long' : undefined} href={entry.available ? '#source-' + encodeURIComponent(entry.key) : undefined}
    role="link" tabIndex={0} aria-disabled={!entry.available || undefined}
    aria-label={'Source ' + entry.n + ': ' + [entry.title, position].filter(Boolean).join(', ') + (entry.available ? '' : ' (no longer available)')}
    data-source-card={entry.key} data-target-key={'source-' + entry.key} data-citation-scope={scope}
    onClick={event => open(event, citation)}>
    <span className="kb-paper-kicker"><span className="kb-paper-number">{entry.n}</span>{[entry.title, position].filter(Boolean).join(' · ')}</span>
    <h3>{headline}</h3>
    {context && <p>{excerpt(context, 180)}</p>}
    {material && <small className="kb-paper-byline">
      {material.folder_name && <><i aria-hidden="true" className="kb-fdot" style={{ background: folderTone(material.folder_id) ?? 'var(--kb-line)' }} />{material.folder_name} · </>}
      <Icon name={KIND_ICON[material.kind]} size={12} />{[KIND_LABEL[material.kind], date].filter(Boolean).join(' · ')}
    </small>}
    {!entry.available && <small>This source is no longer available.</small>}
  </a>
    {entry.available && otherPassages.length > 0 && <ul className="kb-paper-passages" aria-label="Other cited passages">
      {otherPassages.map(passage => {
        const label = passage.quote ? 'Open at quote' : 'Open at fragment';
        const location = where(passage) ?? 'Fragment ' + passage.seg;
        const id = encodeURIComponent(quoteKey(passage));
        return <li key={id}><a href={'#passage-' + id} data-source-card={id} onClick={event => open(event, passage)}
          aria-label={label + ', ' + location}>{location}</a></li>;
      })}
    </ul>}
  </div>;
}
