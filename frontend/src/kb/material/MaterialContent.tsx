import { useState } from 'react';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';
import { Button } from '../ui';
import { ClipArea } from '../media/ClipArea';

function textOf(element: Element) { return element.textContent ?? ''; }

/** Render only the elements in SKAZ's own card format. Source markup never enters the app DOM. */
function DocumentContent({ content }: { content: string }) {
  const doc = new DOMParser().parseFromString(content, 'text/html');
  return <div className="kb-document-content">{Array.from(doc.querySelectorAll('section[data-page]'), (page) =>
    <section key={page.getAttribute('data-page')} data-reader-page={page.getAttribute('data-page')} aria-label={`Page ${page.getAttribute('data-page')}`}>
      {Array.from(page.children, (block, i) => {
        if (block.tagName === 'FIGURE') {
          const asset = doc.getElementById(`asset-${block.getAttribute('data-asset')}`)?.getAttribute('href');
          return asset?.startsWith('data:image/webp;base64,')
            ? <figure key={i}><img src={asset} loading="lazy" alt={`Illustration on page ${page.getAttribute('data-page')}`} /></figure> : null;
        }
        if (block.tagName === 'DETAILS') {
          return <details key={i}><summary>Recognized text</summary>
          {Array.from(block.querySelectorAll('p'), (p, j) => <p key={j}>{textOf(p)}</p>)}</details>;
        }
        if (block.tagName === 'H2') {
          return <h3 key={i}>{textOf(block)}</h3>;
        }
        if (block.tagName === 'H3') {
          return <h4 key={i}>{textOf(block)}</h4>;
        }
        return block.tagName === 'P' ? <p key={i}>{textOf(block)}</p> : null;
      })}
    </section>)}</div>;
}

export function MaterialContent({ id, title }: { id: string; title: string }) {
  const { client } = useServices();
  const [zoom, setZoom] = useState(false);
  const { state, reload } = useLoad(id, () => client.call('GET /kb/materials/{material_id}/display', { path: { material_id: id } }));
  const data = state.value;
  if (state.load === 'error') {
    return <p role="alert">{state.error} <Button size="sm" onClick={reload}>Try again</Button></p>;
  }
  if (!data) {
    return <p role="status" className="kb-muted">Opening material…</p>;
  }
  if (data.format === 'document') {
    return <DocumentContent content={data.content} />;
  }
  if (data.format !== 'image') {
    return null;
  }
  return <ClipArea material={{ id, title }}><div className="kb-material-photo"><button type="button" aria-label={zoom ? 'Fit image to card' : 'Show image at full size'}
    aria-pressed={zoom} onClick={() => setZoom((v) => !v)}><img src={`data:image/webp;base64,${data.content}`}
      className={zoom ? 'is-full-size' : undefined} alt={title} /></button></div></ClipArea>;
}
