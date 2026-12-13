import { useMemo } from 'react';
import type { KbWebCitePart } from '../../api/kb/types.gen';
import { copyToClipboard } from '../../lib/clipboard';
import { Icon, useCopied } from '../ui';
import { CitationTrigger } from './SourceMarks';
import { useAddWebPage } from './useAddWebPage';
import { webSource } from './webSource';

/** A server-resolved passage. Its words stay plain text even if the source contains HTML or Markdown. */
export function WebCitation({ part, className, onHover }: {
  part: KbWebCitePart;
  className?: string;
  onHover?: (active: boolean) => void;
}) {
  const { state, error, add } = useAddWebPage(part.url);
  const [copied, markCopied] = useCopied();
  const source = useMemo(() => webSource(part), [part]);
  if (!source) { return <span className="kb-cn is-gone" role="note">Source unavailable</span>; }
  const { site, title, href, openHref } = source;
  const read = new Date(part.fetched_at);
  return (
    <CitationTrigger title={title} label={`Web source · ${site} · ${title}`} className={className ?? 'kb-cn kb-cn--web'}
      scope="window" onHover={onHover}
      preview={(
        <div className="kb-srcpop kb-srcpop--web">
          <div className="kb-srcpop__title">
            <Icon name="web" size={13} /><span title={title}>{title}</span>
          </div>
          <div className="kb-srcpop__item">
            <div className="kb-srcpop__meta">
              <bdi>{site}</bdi>
              {Number.isFinite(read.getTime()) && (
                <time dateTime={part.fetched_at}>Read {read.toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</time>
              )}
            </div>
            <blockquote className="kb-srcpop__quote" tabIndex={0} dir="auto">{part.text}</blockquote>
            <div className="kb-srcpop__actions">
              {openHref ? (
                <a className="kb-srcpop__open" href={openHref} title={part.url} target="_blank" rel="noreferrer noopener">
                  {openHref === href ? 'Open at quote' : 'Open page'}<Icon name="chevronRight" size={12} />
                </a>
              ) : (
                <button type="button" className="kb-srcpop__open" onClick={() => void copyToClipboard(href).then(markCopied)}>
                  {copied ? 'Copied' : 'Copy quote link'}<Icon name="copy" size={12} />
                </button>
              )}
              <button type="button" className="kb-srcpop__open" aria-disabled={state !== 'idle'} onClick={() => void add()}>
                <Icon name={state === 'added' ? 'check' : 'saveWiki'} size={13} />
                <span aria-live="polite">{state === 'added' ? 'In library' : state === 'busy' ? 'Adding…' : 'Add to library'}</span>
              </button>
            </div>
            {error && <p className="kb-inline-error kb-inline-error--flat" role="alert">{error}</p>}
          </div>
        </div>
      )}>
      <Icon name="link" size={11} /><span className="kb-srcs__title">{site}</span>
    </CitationTrigger>
  );
}
