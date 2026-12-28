import { createElement, Fragment, lazy, Suspense, useContext } from 'react';
import { LocalMarkdown } from './localMarkdown';
import { AnimalLoader } from './AnimalLoader';
import type { ReactNode } from 'react';
import { mathematical } from './markdown';
import { diagramFence } from './diagramHeader';
import { CARET, gfm, MARK, markIndex, plainProse, repair } from './liveMarkdown';

type Node = ReturnType<typeof gfm.parse>['topNode'];
const tags = new Map(Object.entries({
  BulletList:'ul', OrderedList:'ol', ListItem:'li', Blockquote:'blockquote',
  Emphasis:'em', StrongEmphasis:'strong', Strikethrough:'del', Paragraph:'p',
  ATXHeading1:'h1', ATXHeading2:'h2', ATXHeading3:'h3', ATXHeading4:'h4',
  ATXHeading5:'h5', ATXHeading6:'h6', SetextHeading1:'h1', SetextHeading2:'h2',
}));
const leaveOut = /^(?:EmphasisMark|StrikethroughMark|ListMark|QuoteMark|HeaderMark|LinkMark|LinkTitle|CodeMark|CodeInfo|TableDelimiter|Comment|CommentBlock)$/;
const Diagram = lazy(async () => ({ default: (await import('./diagram')).Diagram }));

const entities = new Map(Object.entries({amp:'&', lt:'<', gt:'>', quot:'"', apos:"'", nbsp:'\u00A0', mdash:'—', ndash:'–', hellip:'…'}));
function entity(value:string) {
  const name = value.slice(1,-1);
  const code = /^#(?:x([\da-f]{1,6})|(\d{1,7}))$/i.exec(name);
  const point = code ? Number.parseInt(code[1] ?? code[2] ?? '', code[1] ? 16 : 10) : 0;
  return point > 31 && point < 0x11_00_00 && (point < 0xD8_00 || point > 0xF8_FF) ? String.fromCodePoint(point) : entities.get(name) ?? value;
}

// Outside the private characters of liveMarkdown's marks: with \uE001 and \uE002 here, an answer with a formula
// lost its second and third citation.
const MATH_OPEN = '\uFDD0';
const MATH_CLOSE = '\uFDD1';
const MATH_TOKEN = /\uFDD0(\d+)\uFDD1/gu;

type ShieldedMath = { text: string; formulas: Array<string> };

/** Protects TeX delimiters outside code blocks/spans so @lezer/markdown never splits `_`, `\!`, `{}` inside formulas. */
function shieldMath(source: string): ShieldedMath {
  if (!source.includes('$') && !source.includes('\\')) {return { text: source, formulas: [] } satisfies ShieldedMath;}
  const clean = source.includes(MATH_OPEN) || source.includes(MATH_CLOSE)
    ? source.replaceAll(MATH_OPEN, '').replaceAll(MATH_CLOSE, '')
    : source;
  const formulas: Array<string> = [];
  let out = '';
  let i = 0;
  const pushMath = (raw: string) => {
    const idx = formulas.push(raw) - 1;
    out += MATH_OPEN + idx + MATH_CLOSE;
  };
  while (i < clean.length) {
    const ch = clean[i] ?? '';
    if ((i === 0 || clean[i - 1] === '\n') && /^[ \t]{0,3}(`{3,}|~{3,})/u.test(clean.slice(i))) {
      const m = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(clean.slice(i));
      const fence = m?.[1] ?? '```';
      let pos = clean.indexOf('\n', i);
      if (pos < 0) {out += clean.slice(i); break;}
      pos++;
      let close = -1;
      while (pos < clean.length) {
        const nextNl = clean.indexOf('\n', pos);
        const lineEnd = nextNl < 0 ? clean.length : nextNl;
        if (clean.slice(pos, lineEnd).trim().startsWith(fence) && new RegExp(`^[${fence[0]}]{${fence.length},}$`, 'u').test(clean.slice(pos, lineEnd).trim())) {
          close = nextNl < 0 ? clean.length : nextNl + 1;
          break;
        }
        if (nextNl < 0) {break;}
        pos = nextNl + 1;
      }
      const end = close < 0 ? clean.length : close;
      out += clean.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '`') {
      const run = /^`+/u.exec(clean.slice(i))?.[0] ?? '`';
      const end = clean.indexOf(run, i + run.length);
      if (end >= 0 && !clean.slice(i + run.length, end).includes('\n')) {
        out += clean.slice(i, end + run.length);
        i = end + run.length;
        continue;
      }
      out += run;
      i += run.length;
      continue;
    }
    if (ch === '\\') {
      const next = clean[i + 1];
      if (next === '(' || next === '[') {
        const closeSeq = next === '(' ? String.raw`\)` : String.raw`\]`;
        const end = clean.indexOf(closeSeq, i + 2);
        if (end > i + 2) {
          pushMath(clean.slice(i, end + 2));
          i = end + 2;
          continue;
        }
      }
      out += clean.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (clean[i + 1] === '$') {
        let end = i + 2;
        while (end < clean.length) {
          const hit = clean.indexOf('$$', end);
          if (hit < 0) {end = -1; break;}
          if (clean[hit - 1] !== '\\') {end = hit; break;}
          end = hit + 2;
        }
        if (end > i + 2) {
          pushMath(clean.slice(i, end + 2));
          i = end + 2;
          continue;
        }
      } else {
        const afterOpen = clean[i + 1] ?? '';
        if (afterOpen && !/[\s$\n]/u.test(afterOpen)) {
          const nl = clean.indexOf('\n', i + 1);
          const limit = nl < 0 ? clean.length : nl;
          let end = -1;
          for (let j = i + 1; j < limit; j++) {
            if (clean[j] === '\\') {j++; continue;}
            if (clean[j] === '$') {
              const beforeClose = clean[j - 1] ?? '';
              const afterClose = clean[j + 1] ?? '';
              // A `$` right after whitespace opens a new token/price (e.g. "Cost $5 and $x+1$").
              if (/\s/u.test(beforeClose)) {break;}
              // Avoid treating currency ranges like "$5-$10" as inline TeX.
              if (/[-(/]$/u.test(beforeClose) && /\d/u.test(afterClose)) {break;}
              if (!/\d/u.test(afterClose)) {end = j; break;}
            }
          }
          if (end > i + 1) {
            pushMath(clean.slice(i, end + 1));
            i = end + 1;
            continue;
          }
        }
      }
    }
    out += ch;
    i++;
  }
  return { text: out, formulas } satisfies ShieldedMath;
}

// Very long runs of mixed scripts and fallback fonts can take seconds to
// shape in Chromium. Keep the Markdown paragraph and every original space,
// but give layout smaller inline runs after parsing the markup.
function chatProse(value: string): ReactNode {
  if (value.length <= 8192) {return value;}
  const run = 1024;
  const pieces: Array<ReactNode> = [];
  let graphemes: Intl.Segments | undefined;
  let start = 0;
  while (value.length - start > run) {
    const gap = value.slice(start,start + run).lastIndexOf(' ');
    let end = start + gap + 1;
    if (gap < run / 2) {
      graphemes ??= new Intl.Segmenter().segment(value);
      const cluster = graphemes.containing(start + run);
      if (!cluster) {break;}
      end = cluster.index > start ? cluster.index : start + cluster.segment.length;
    }
    pieces.push(<span key={start}>{value.slice(start,end)}</span>);
    start = end;
  }
  if (start < value.length) {pieces.push(<span key={start}>{value.slice(start)}</span>);}
  return pieces;
}

/** `marks` are the nodes behind the marks of liveMarkdown.ts. */
export default function Rich({text:source,inline,chatId,marks}:{text:string;inline:boolean;chatId?:string;marks?:ReadonlyArray<ReactNode>}) {
  const local = useContext(LocalMarkdown);
  const { text: shielded, formulas } = shieldMath(source);
  const text = inline ? shielded : repair(shielded);
  const raw = (node:Node) => text.slice(node.from,node.to);
  const run = (part: string) => chatId || marks ? chatProse(part) : part;
  function words(value:string):ReactNode {
    if (!MARK.test(value)) {return run(value);}
    return value.split(MARK).map((piece,i) => i % 2 === 0 ? run(piece) : <Fragment key={'m'+i}>
      {piece === CARET ? <span className="tx-caret has-on" aria-hidden="true"/> : marks?.[markIndex(piece)]}</Fragment>);
  }
  const renderMathOrWords = (value: string): ReactNode => {
    const found = mathematical(value);
    return Array.isArray(found) ? found.map((piece:ReactNode,i) => typeof piece === 'string' ?
      <Fragment key={'w'+i}>{words(piece)}</Fragment> : piece) : typeof found === 'string' ? words(found) : found;
  };
  const prose = (value:string):ReactNode => {
    if (!formulas.length || !value.includes(MATH_OPEN)) {return renderMathOrWords(value);}
    const parts: Array<ReactNode> = [];
    let last = 0;
    for (const match of value.matchAll(MATH_TOKEN)) {
      const idx = match.index;
      if (idx > last) {parts.push(<Fragment key={'t'+last}>{renderMathOrWords(value.slice(last, idx))}</Fragment>);}
      const rawFormula = formulas[Number(match[1])];
      if (rawFormula !== undefined) {
        parts.push(<Fragment key={'f'+idx}>{renderMathOrWords(rawFormula)}</Fragment>);
      }
      last = idx + match[0].length;
    }
    if (last < value.length) {parts.push(<Fragment key={'t'+last}>{renderMathOrWords(value.slice(last))}</Fragment>);}
    return parts;
  };
  function content(node:Node, depth:number):ReactNode {
    if (depth>48) {return raw(node);}
    const children: Array<ReactNode> = [];
    let start=node.from;
    const block=/^(?:Document|ListItem|OrderedList|BulletList|Blockquote)$/.test(node.name);
    function gap(end:number) {
      if (end<=start || block) {return;}
      const value = text.slice(start,end);
      children.push(<Fragment key={'g'+start}>{prose(value)}</Fragment>);
    }
    for (let child=node.firstChild;child;child=child.nextSibling) {
      gap(child.from);
      start=child.to;
      if (leaveOut.test(child.name) || (/^(?:Link|Image)$/.test(node.name) && child.name==='URL')) {continue;}
      children.push(<Fragment key={child.from}>{render(child,depth+1)}</Fragment>);
    }
    gap(node.to);
    return children;
  }
  function render(node:Node,depth:number): ReactNode {
    const {name}=node;
    if (name==='HardBreak') {return <br/>;}
    if (name==='HorizontalRule') {return <hr/>;}
    if (name==='InlineCode') {return <code>{words(raw(node).replaceAll(/^\u0060+|\u0060+$/g,''))}</code>;}
    if (name==='CodeBlock'||name==='FencedCode') {
      const source = node.getChildren('CodeText').map(raw).join('\n');
      if (!local && !inline && name==='FencedCode' && node.getChildren('CodeMark').length >= 2) {
        const info = node.getChild('CodeInfo');
        if (diagramFence(info ? raw(info) : undefined, source)) {
          return <Suspense fallback={<AnimalLoader size="panel"/>}><Diagram source={source} chatId={chatId}/></Suspense>;
        }
      }
      return <pre><code>{words(source)}</code></pre>;
    }
    if (name==='Link' || name==='Autolink' || name==='URL') {
      const url = node.getChild('URL');
      const written = url ? raw(url) : raw(node).replaceAll(/^<|>$/g,'');
      const href = written.split(MARK)[0] ?? written;
      const label = name==='Link'?content(node,depth):href;
      // A citation that follows a bare address is not part of the address.
      const after = name==='Link' ? null : words(written.slice(href.length));
      return <>{!local && /^https?:\/\/[^\s]+$/i.test(href) ?
        <a target="_blank" rel="noopener noreferrer" href={href}>{label}</a> : label}{after}</>;
    }
    if (name==='Image') {return content(node,depth);}
    if (name==='Entity') {return entity(raw(node));}
    if (name==='HTMLTag' && /^<br\s*\/?>$/i.test(raw(node))) {return <br/>;}
    if (name==='Task') {return content(node,depth);}
    if (name==='TaskMarker') {return <input type="checkbox" disabled checked={/x/i.test(raw(node))} readOnly/>;}
    if (name==='Table' && !inline) {
      const row = (n:Node, type:'td'|'th') => <tr key={n.from}>
        {n.getChildren('TableCell').map(cell=>createElement(type,{key:cell.from},content(cell,depth+1)))}
      </tr>;
      const head = node.getChild('TableHeader');
      return <div className="paper-table"><table>{head && <thead>{row(head,'th')}</thead>}
        <tbody>{node.getChildren('TableRow').map(n=>row(n,'td'))}</tbody></table></div>;
    }
    if (name==='Escape') {return raw(node).slice(1);}
    const tag=tags.get(name);
    if (!tag) {return prose(raw(node));}
    if (tag==='ol') {
      const first = node.firstChild?.getChild('ListMark');
      const start = first ? Number.parseInt(raw(first),10) : 1;
      return <ol start={start > 1 ? start : undefined}>{content(node,depth)}</ol>;
    }
    if (inline && !['em','strong','del'].includes(tag)) {return content(node,depth);}
    return createElement(tag,null,content(node,depth));
  }
  if (!formulas.length && text.endsWith(CARET) && plainProse(text.slice(0, -CARET.length))) {
    return inline ? <>{words(text)}</> : <p>{words(text)}</p>;
  }
  return <>{content(gfm.parse(text).topNode,0)}</>;
}
