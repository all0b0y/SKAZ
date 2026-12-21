import { useEffect, useId, useRef, useState } from 'react';
import { DiagramViewer, isSvgRoot } from './diagramViewer';
import { Icon } from './icons';
import { AnimalLoader } from './AnimalLoader';
import { toast } from './state';
import './diagram.css';

// Paper port of frontend/src/kb/ui/markdown/Diagram.tsx. The source may come from an agent.
/** Pele's own limits for untrusted diagrams (its defaults, stated here so they stay ours). */
const SOURCE_LIMIT = 50_000;
const EDGE_LIMIT = 5000;
const ERROR_CHARS = 200;

/** Pele's message, short: the first line and the last (where the parser says what it expected). */
function shortError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const lines = raw.split('\n').map((l) => l.trim()).filter((l) => l && l !== '^');
  const first = lines[0];
  const text = lines.length > 1 && first !== undefined ? `${first.replace(/:$/, '')}: ${lines.at(-1)}` : (first ?? 'Unknown error');
  return text.length > ERROR_CHARS ? `${text.slice(0, ERROR_CHARS - 1)}…` : text;
}

const LINK_ATTR = /^(?:href|xlink:href|src)$/i;
/** Never in a Pele diagram: script/foreign content, media, styles, and SMIL animation (which can set
 * href/style later) — compared by lower-case local name, so SVG's camelCase names match too. */
const REMOVED = new Set([
  'script', 'foreignobject', 'iframe', 'object', 'embed', 'image', 'audio', 'video', 'style',
  'set', 'animate', 'animatetransform', 'animatemotion', 'animatecolor', 'discard',
]);
/** CSS that can load a resource: url(...) not pointing inside the drawing, and any image-set(). */
const LOADS = (value: string) => (/url\(/i.test(value) && /url\(\s*['"]?(?!#)/i.test(value)) || /image-set\(/i.test(value);

/**
 * Pele's SVG as a detached element, or null. Parsed in an inert <template> (nothing loads or runs
 * there), then held to what a Pele diagram is: one <svg>, no script/foreign content, no handlers,
 * no link that leaves the drawing.
 */
export function safeSvg(markup: string, doc: Document = document): SVGSVGElement | null {
  const template = doc.createElement('template');
  template.innerHTML = markup;
  const root = template.content.firstElementChild;
  if (!isSvgRoot(root) || template.content.childElementCount !== 1) {
    return null;
  }
  Array.from(root.querySelectorAll('*')).filter((el) => REMOVED.has(el.localName.toLowerCase())).forEach((el) => el.remove());
  for (const anchor of Array.from(root.querySelectorAll('a'))) {
    anchor.replaceWith(...Array.from(anchor.childNodes));
  }
  for (const el of [root, ...Array.from(root.querySelectorAll('*'))]) {
    for (const attr of Array.from(el.attributes)) {
      const value = attr.value.trim();
      if (/^on/i.test(attr.name) || /javascript:|data:/i.test(value)
        || (LINK_ATTR.test(attr.name) && !value.startsWith('#'))
        || LOADS(value)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  return doc.importNode(root, true);
}

type Drawn = { svg: SVGSVGElement } | { error: string };

/** Pele is loaded on the first diagram, each diagram type's parser when it is first drawn. */
async function drawDiagram(source: string, idPrefix: string, fontFamily: string | undefined): Promise<Drawn> {
  try {
    const { renderAsync } = await import('pele/lazy');
    const result = await renderAsync(source, {
      links: false, images: false, idPrefix, fontFamily, limit: SOURCE_LIMIT, maxEdges: EDGE_LIMIT,
    });
    const svg = safeSvg(result.svg);
    return svg ? { svg } : { error: 'The drawing came out malformed.' };
  } catch (error) {
    return { error: shortError(error) };
  }
}

function fontOf(element: Element | null): string | undefined {
  if (!element) {
    return undefined;
  }
  const style = getComputedStyle(element);
  return style.getPropertyValue('--pele-font').trim() || style.fontFamily || undefined;
}

type Props = {source: string; chatId?: string; pdfCaption?: string};

export function Diagram(props: Props) {
  // Discard an earlier drawing or open viewer when its source changes.
  return <Drawing key={props.source} {...props}/>;
}

function Drawing({source, chatId, pdfCaption}: Props) {
  const canvas = useRef<HTMLDivElement>(null);
  const expand = useRef<HTMLButtonElement>(null);
  const prefix = 'paper-d' + useId().replaceAll(/[^a-zA-Z0-9]/g, '') + '-';
  const [result,setResult] = useState<Drawn>();
  const [viewing,setViewing] = useState(false);
  useEffect(() => {
    const host = canvas.current;
    if (!host) {return;}
    let active = true;
    void drawDiagram(source, prefix, fontOf(host)).then(out => {
      if (!active) {return;}
      if ('svg' in out) {host.replaceChildren(out.svg);}
      setResult(out);
    });
    return () => {active=false;};
  }, [source,prefix]);

  function open() {
    expand.current?.focus({preventScroll:true});
    setViewing(true);
  }
  function ask() {
    // Never append diagram source or parser messages to the user's words.
    const quote = 'Please correct the Mermaid diagram in your answer and resend it in a mermaid code block.\n';
    const event = new CustomEvent('paper:attach', {cancelable:true, detail:{chatId, items:[], quote}});
    if (window.dispatchEvent(event)) {toast('The message field is unavailable.');}
  }

  return <figure className="kb-diagram" aria-label="Diagram" aria-busy={!result}>
    {!result && <AnimalLoader size="panel" aria-label="Drawing diagram"/>}
    <div ref={canvas} className="kb-diagram__canvas" onClick={()=>{
      if (result && 'svg' in result && (window.getSelection()?.isCollapsed ?? true)) {open();}
    }}/>
    {result && ('svg' in result ? <>
      <button type="button" ref={expand} className="ib sm kb-diagram__tools" aria-label="Open full size"
        data-tip="Open full size" onClick={open}><Icon name="expand"/></button>
      {viewing && <DiagramViewer svg={result.svg} source={source} onClose={()=>setViewing(false)}/>}
      {pdfCaption && <figcaption className="t-meta">{pdfCaption}</figcaption>}
    </> : <>
      <p className="kb-diagram__error" role="alert">Couldn’t draw this diagram. {result.error}</p>
      {!pdfCaption && <pre aria-label="Diagram source"><code>{source}</code></pre>}
      {chatId && <button type="button" className="btn sm" onClick={ask}>Ask to fix</button>}
    </>)}
  </figure>;
}
