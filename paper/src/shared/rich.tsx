import { parser, GFM } from '@lezer/markdown';
import { createElement, Fragment, lazy, Suspense } from 'react';
import type { ReactNode } from 'react';
import { mathematical } from './markdown';
import { diagramFence } from './diagramHeader';

const gfm = parser.configure(GFM);
type Node = ReturnType<typeof gfm.parse>['topNode'];
const tags = new Map(Object.entries({
  BulletList:'ul', OrderedList:'ol', ListItem:'li', Blockquote:'blockquote',
  Emphasis:'em', StrongEmphasis:'strong', Strikethrough:'del', Paragraph:'p',
  ATXHeading1:'h1', ATXHeading2:'h2', ATXHeading3:'h3', ATXHeading4:'h4',
  ATXHeading5:'h5', ATXHeading6:'h6', SetextHeading1:'h1', SetextHeading2:'h2',
}));
const leaveOut = /^(?:EmphasisMark|StrikethroughMark|ListMark|QuoteMark|HeaderMark|LinkMark|LinkTitle|CodeMark|CodeInfo|TableDelimiter)$/;
const Diagram = lazy(async () => ({ default: (await import('./diagram')).Diagram }));

export default function Rich({text,inline,chatId}:{text:string;inline:boolean;chatId?:string}) {
  const root = gfm.parse(text).topNode;
  const raw = (node:Node) => text.slice(node.from,node.to);
  function content(node:Node, depth:number):ReactNode {
    if (depth>48) {return raw(node);}
    const children: Array<ReactNode> = [];
    let start=node.from;
    const block=/^(?:Document|ListItem|OrderedList|BulletList|Blockquote)$/.test(node.name);
    function gap(end:number) {
      if (end<=start || block) {return;}
      const value = text.slice(start,end);
      children.push(<Fragment key={'g'+start}>{mathematical(value)}</Fragment>);
    }
    for (let child=node.firstChild;child;child=child.nextSibling) {
      gap(child.from);
      start=child.to;
      if (leaveOut.test(child.name) || (node.name==='Link' && child.name==='URL')) {continue;}
      children.push(<Fragment key={child.from}>{render(child,depth+1)}</Fragment>);
    }
    gap(node.to);
    return children;
  }
  function render(node:Node,depth:number): ReactNode {
    const {name}=node;
    if (name==='HardBreak') {return <br/>;}
    if (name==='HorizontalRule') {return <hr/>;}
    if (name==='InlineCode') {return <code>{raw(node).replaceAll(/^\u0060+|\u0060+$/g,'')}</code>;}
    if (name==='CodeBlock'||name==='FencedCode') {
      const source = node.getChildren('CodeText').map(raw).join('\n');
      if (!inline && name==='FencedCode' && node.getChildren('CodeMark').length >= 2) {
        const info = node.getChild('CodeInfo');
        if (diagramFence(info ? raw(info) : undefined, source)) {
          return <Suspense fallback={null}><Diagram source={source} chatId={chatId}/></Suspense>;
        }
      }
      return <pre><code>{source}</code></pre>;
    }
    if (name==='Link' || name==='Autolink' || name==='URL') {
      const url = node.getChild('URL');
      const href = url ? raw(url) : raw(node).replaceAll(/^<|>$/g,'');
      const label = name==='Link'?content(node,depth):href;
      return /^https?:\/\/[^\s]+$/i.test(href) ?
        <a target="_blank" rel="noopener noreferrer" href={href}>{label}</a> : label;
    }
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
    if (!tag) {return raw(node);}
    if (inline && !['em','strong','del'].includes(tag)) {return content(node,depth);}
    return createElement(tag,null,content(node,depth));
  }
  return <>{content(root,0)}</>;
}
