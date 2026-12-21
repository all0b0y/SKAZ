import { lazy, memo, Suspense, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { mark } from './metrics';
import { withoutMarks } from './liveMarkdown';

// Only the nodes approaching the viewport will load fonts or typeset. Schedule in
// short slices so a long answer cannot monopolize a frame when history opens.
const pending = new Map<HTMLElement, () => void>();
let scheduled = false;
function draw() {
  const start = performance.now();
  for (const [node, render] of pending) {
    pending.delete(node);
    if (node.isConnected) {render();}
    if (performance.now() - start > 5) {break;}
  }
  scheduled = !!pending.size;
  if (scheduled) {requestAnimationFrame(draw);}
}

export function Formula({tex, block}: {tex:string; block:boolean}) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || tex.length > 5000) {return;}
    let active = true;
    const watch = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) {return;}
      watch.disconnect();
      void Promise.all([import('katex'),import('katex/dist/katex.min.css')]).then(([math]) => {
        if (!active) {return;}
        pending.set(node, () => {
          try {
            const start=performance.now();
            math.default.render(tex,node,{displayMode:block,trust:false,strict:'ignore',maxExpand:250,maxSize:10,throwOnError:true});
            mark('P27',performance.now()-start);
          } catch { node.textContent = tex; }
        });
        if (!scheduled) { scheduled=true; requestAnimationFrame(draw); }
      }).catch(() => { /* Keep the original text if fonts or chunk failed. */ });
    },{rootMargin:'140px'});
    watch.observe(node);
    return () => {active=false; watch.disconnect(); pending.delete(node);};
  },[tex,block]);
  return <span className={block?'paper-math block':'paper-math'} ref={ref}>{tex}</span>;
}

// Handles text gaps between Markdown nodes. No HTML, image or raw URL injection.
export function mathematical(text:string): ReactNode {
  if (!text.includes('$') && !text.includes('\\')) {return text;}
  const tokens: Array<ReactNode> = [];
  let end = 0;
  for (const hit of text.matchAll(/(?<!\\)(?:\$\$([^$]+)\$\$|\$([^\s$\n](?:[^$\n]*?[^\s$\n])?)\$(?!\d)|\\\((.+?)\\\)|\\\[([\s\S]+?)\\\])/g)) {
    const tex = hit[1] ?? hit[2] ?? hit[3] ?? hit[4];
    if (!tex) {continue;}
    const i=hit.index;
    tokens.push(text.slice(end,i),<Formula key={i+tex} tex={tex} block={!!hit[1] || !!hit[4]}/>);
    end=i+hit[0].length;
  }
  tokens.push(text.slice(end));
  return tokens;
}

const Rich = lazy(()=>import('./rich'));
const Body = memo(function Body({text,inline,chatId}:{text:string;inline:boolean;chatId?:string}) {
  if (!/[*_~\u0060[#<>|]|^[-+>]\s|^\d+[.)]\s|\\[([]|\n/m.test(text)) {return <>{mathematical(text)}</>;}
  return <Suspense fallback={/(?:\u0060{3}|~{3})/.test(text) ? null : text}>
    <Rich text={text} inline={inline} chatId={chatId}/>
  </Suspense>;
});
export const Inline = memo(function Inline({text}:{text:string}) {return <Body text={text} inline/>;});
export const Markdown = memo(function Markdown({text,className='',chatId}:{text:string;className?:string;chatId?:string}) {
  return <div className={('kb-md '+className).trim()}><Body text={text} inline={false} chatId={chatId}/></div>;
});
/** One document with citations and other nodes in it, see liveMarkdown.ts. `text` decides when to draw again. */
export const Formatted = memo(function Formatted({text,marks,chatId,inline=false}:{text:string;marks?:ReadonlyArray<ReactNode>;chatId?:string;inline?:boolean}) {
  const plain = withoutMarks(text);
  return <Suspense fallback={inline ? plain : <p data-format-pending="">{plain}</p>}><Rich text={text} inline={inline} marks={marks} chatId={chatId}/></Suspense>;
});
/** The chat loads the renderer when it opens, so the first word of an answer is already formatted. */
export const prepareMarkdown = () => void import('./rich');
