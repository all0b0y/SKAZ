import { createElement, Fragment, lazy, Suspense } from 'react';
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

/** `marks` are the nodes behind the marks of liveMarkdown.ts. */
export default function Rich({text:source,inline,chatId,marks}:{text:string;inline:boolean;chatId?:string;marks?:ReadonlyArray<ReactNode>}) {
  const text = inline ? source : repair(source);
  const raw = (node:Node) => text.slice(node.from,node.to);
  function words(value:string):ReactNode {
    if (!MARK.test(value)) {return value;}
    return value.split(MARK).map((piece,i) => i % 2 === 0 ? piece : <Fragment key={'m'+i}>
      {piece === CARET ? <span className="tx-caret has-on" aria-hidden="true"/> : marks?.[markIndex(piece)]}</Fragment>);
  }
  const prose = (value:string):ReactNode => {
    const found = mathematical(value);
    return Array.isArray(found) ? found.map((piece:ReactNode,i) => typeof piece === 'string' ?
      <Fragment key={'w'+i}>{words(piece)}</Fragment> : piece) : typeof found === 'string' ? words(found) : found;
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
      if (!inline && name==='FencedCode' && node.getChildren('CodeMark').length >= 2) {
        const info = node.getChild('CodeInfo');
        if (diagramFence(info ? raw(info) : undefined, source)) {
          return <Suspense fallback={null}><Diagram source={source} chatId={chatId}/></Suspense>;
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
      return <>{/^https?:\/\/[^\s]+$/i.test(href) ?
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
  if (text.endsWith(CARET) && plainProse(text.slice(0, -CARET.length))) {
    return inline ? <>{words(text)}</> : <p>{words(text)}</p>;
  }
  return <>{content(gfm.parse(text).topNode,0)}</>;
}
