import { parser, GFM } from '@lezer/markdown';

/**
 * An answer is one Markdown document. Things in it that are not text (a citation,
 * a web link, the caret) each become a short mark before parsing, and come back as
 * React nodes afterwards. Splitting the text around them instead breaks every list,
 * table or bold phrase that contains a citation.
 *
 * A mark is one private character in rare brackets. The brackets count as punctuation,
 * so `**word.**` and `_word_` still close when a citation follows without a space.
 */
export const gfm = parser.configure(GFM);
const FIRST = 0xE0_00;
const LAST = 0xF8_FE;
const wrap = (code:number) => '\u2E28' + String.fromCharCode(code) + '\u2E29';
export const CARET = wrap(LAST + 1);
export const MARK = /(\u2E28[\uE000-\uF8FF]\u2E29)/u;
export const markAt = (index:number) => index <= LAST - FIRST ? wrap(FIRST + index) : '';
export const markIndex = (mark:string) => mark.charCodeAt(1) - FIRST;
export const unavailableWeb = '[Web source unavailable]';
export const compactWebNotices = (text:string) =>
  text.replaceAll(/\[Web source unavailable\](?:\s*(?:[,;]\s*)?\[Web source unavailable\])+/gu, unavailableWeb);
export const withoutMarks = (text:string) => compactWebNotices(text
  .replaceAll(/\uE200cite(?:\uE202turn[0-9]+[A-Za-z]+[0-9]+)+\uE201/gu, unavailableWeb)
  .replace(/\uE200(?:c(?:i(?:t(?:e[^\uE201\n]*)?)?)?)?$/u, '')
  .replaceAll(/\u2E28[\uE000-\uF8FF]\u2E29|[\uE000-\uF8FF]/gu, ''));

// The agent can explain the wire format in an example. Use the same code
// boundaries as Rich, including nested fences and indented code.
function outsideCode(text:string, rewrite:(prose:string, last:boolean) => string) {
  if (!/[`~\t]| {4}/u.test(text)) {return rewrite(text,true);}
  const root = gfm.parse(text).topNode;
  let out = '', start = 0;
  function visit(node:typeof root, depth:number) {
    if (depth > 48 || node.name === 'InlineCode' || node.name === 'FencedCode' || node.name === 'CodeBlock') {
      out += rewrite(text.slice(start,node.from),false) + text.slice(node.from,node.to);
      start = node.to;
      return;
    }
    for (let child=node.firstChild;child;child=child.nextSibling) {visit(child,depth+1);}
  }
  visit(root,0);
  return out + rewrite(text.slice(start),true);
}

export const knowledgeLabel = (ru:boolean) => ru ? 'Из общих знаний' : 'General knowledge';

/** A stopped or recovered answer can contain the raw declaration instead of a typed knowledge part. */
export function finalAnswerText(text:string, own:()=>string) {
  // Only verified web_cite parts may become links. Strip untrusted marks before inserting our own.
  const clean = withoutMarks(text)
  if (!clean.includes('⟦') && !clean.includes('citeturn')) {return clean;}
  return outsideCode(clean, (prose,last) => {
    const shown = prose
      .replaceAll(/⟦w:([^⟦⟧\n]*)⟧/gu, (_match, id:string) => /^wp-[0-9a-f]{12}$/u.test(id.trim()) ? unavailableWeb : '')
      .replaceAll(/\bciteturn\d+(?:search|view|news|open)\d+\b/gu, unavailableWeb)
      .replaceAll('⟦knowledge⟧',own);
    const start = last ? shown.lastIndexOf('⟦') : -1;
    return start >= 0 && '⟦knowledge⟧'.startsWith(shown.slice(start)) ? shown.slice(0,start) : shown;
  });
}

const FENCE = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*(`{3,}|~{3,})/u;
const DELIMITER = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u;
const BLOCK_START = String.raw`#{1,6}[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|>|\||${'`'}{3}|~{3}`;
const MARK_BEFORE_BLOCK = new RegExp(String.raw`^([ \t]*(?:\u2E28[\uE000-\uF8FE]\u2E29)+)[ \t]*(?=${BLOCK_START})`, 'u');

/** Small repairs that models need and CommonMark does not make. Code is left alone. */
export function repair(text:string): string {
  if (!/[|\u2E28]/u.test(text)) {return text;}
  const lines = text.split('\n');
  const out:Array<string> = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const tick = FENCE.exec(line)?.[1];
    if (fence) {
      if (tick && tick.startsWith(fence) && line.trim() === tick) {fence = '';}
      out.push(line);
      continue;
    }
    if (tick) {fence = tick;}
    // "Here is a table:" directly followed by the table.
    const next = lines[i + 1] ?? '';
    if (line.includes('|') && next.includes('|') && DELIMITER.test(next) && out.at(-1)?.trim() && !out.at(-1)?.includes('|')) {out.push('');}
    // The "own knowledge" mark opens the answer, often right before a heading or a list.
    out.push(line.replace(MARK_BEFORE_BLOCK, '$1\n\n'));
  }
  return out.join('\n');
}

const TOKEN = /⟦([^⟦⟧\n]*)⟧|\bmat-[\w-]{1,96}:seg-\d+\b/gu;
/** Replaces the agent's own citation tokens, also one that is still arriving. */
export function hideTokens(text:string, put:(token:string) => string): string {
  if (!text.includes('⟦') && !text.includes('mat-')) {return text;}
  return outsideCode(text, prose => prose.replaceAll(TOKEN, (all, token:string | undefined) => put(token ?? all))
    .replace(/⟦[^⟦⟧]*$/u, ''));
}

/** Whole words only. Chinese, Japanese and a long run without spaces are not held back. */
export function wholeWords(text:string): string {
  if (/[\u3040-\u30FF\u3400-\u9FFF]$/u.test(text)) {return text;}
  const end = /\s\S*$/u.exec(text);
  return end && text.length - end.index <= 40 ? text.slice(0, end.index + 1) : end || text.length > 40 ? text : '';
}

/** The finished top-level blocks never change again, so only the last one is parsed per update. */
export class Blocks {
  private taken = '';
  readonly done:Array<string> = [];
  /** Grows when earlier text changed, so finished blocks are drawn anew. */
  generation = 0;
  last = '';
  update(text:string) {
    if (!text.startsWith(this.taken)) {
      this.taken = '';
      this.done.length = 0;
      this.generation++;
    }
    const rest = text.slice(this.taken.length);
    // A top-level break is impossible until a new line starts.
    if (!rest.includes('\n')) {this.last = rest; return this;}
    const last = gfm.parse(rest).topNode.lastChild;
    const cut = last?.prevSibling ? rest.lastIndexOf('\n', last.from - 1) + 1 : 0;
    if (cut > 0) {
      this.done.push(rest.slice(0, cut));
      this.taken += rest.slice(0, cut);
    }
    this.last = rest.slice(cut);
    return this;
  }
}

/** A single line without Markdown syntax or URLs can be shown as written. */
export const plainProse = (value:string) => /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ,;:!?…-]*$/u.test(value);

/** Cache complete sentences inside a single paragraph. Keep inline delimiters and links together. */
export class LiveParagraph {
  private taken = '';
  readonly pieces:Array<string> = [];

  update(text:string) {
    const multiline = /[\r\n]/u.test(text);
    if (multiline || !text.startsWith(this.taken)) {
      this.taken = '';
      this.pieces.length = 0;
    }
    const tail = text.slice(this.taken.length);
    if (multiline || tail.length <= 1500 || !/[.!?…] /u.test(tail)) {return tail;}
    const block = gfm.parse(tail).topNode.firstChild;
    if (block?.name !== 'Paragraph' || block.nextSibling || repair(tail) !== tail) {return tail;}

    // A piece starts at a letter, so a phrase such as "# heading" cannot become
    // a block of its own. Skip punctuation inside complete Markdown spans.
    let child = block.firstChild;
    let start = 0;
    for (const hit of tail.matchAll(/[.!?…] (?=\p{L})/gu)) {
      if (tail.length - start <= 1500) {break;}
      if (hit.index - start < 750) {continue;}
      while (child && child.to <= hit.index) {child = child.nextSibling;}
      if (child && child.from <= hit.index) {continue;}
      const head = tail.slice(start, hit.index + 1);
      // A still-open delimiter might not yet have a node in the parse tree.
      if (closed(head, '') !== head) {break;}
      this.pieces.push(head);
      start = hit.index + 2;
    }
    this.taken += tail.slice(0, start);
    return tail.slice(start);
  }
}

const ONLY_SYNTAX = /^[ \t]*(?:[#\-*+=_~`>|:\s]+|\d{1,9}[.)]?|(?:[-*+]|\d{1,9}[.)])[ \t]+\[[ xX]?\]?)[ \t]*$/u;
const ITEM = /^[ \t]*(?:>[ \t]?)*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+)?/u;

/**
 * The last block while it is being written: closes what is open, hides what cannot be
 * shown yet, and puts the caret after the last visible word. The result is ordinary
 * Markdown, so the renderer needs no streaming mode of its own.
 */
export function settle(block:string, caret:boolean): string {
  const mark = caret ? CARET : '';
  if (plainProse(block)) {return block.trimEnd() + mark;}
  const top = gfm.parse(block).topNode.lastChild;
  if (!top) {return mark && block.trim() ? block + mark : '';}
  if (top.name === 'FencedCode') {
    if (top.getChildren('CodeMark').length > 1) {return block;}
    const open = block.replace(/\n[ \t]*[`~]+[ \t]*$/u, '\n');
    return open.includes('\n') ? open.trimEnd() + (open.trimEnd().includes('\n') ? mark : '\n' + mark) : '';
  }
  let text = block.trimEnd();
  for (;;) {
    const from = text.lastIndexOf('\n') + 1;
    const written = text.slice(from);
    const marks = /^[ \t]*(?:\u2E28[\uE000-\uF8FE]\u2E29)+/u.exec(written)?.[0] ?? '';
    const line = written.slice(marks.length);
    const table = top.name === 'Table';
    if (marks && !line.trim()) {break;}
    // A marker whose words have not come yet, or a table before its second line.
    if (!line || (ONLY_SYNTAX.test(line) && !(table && DELIMITER.test(line)))
      || (!table && /^[ \t]*\|/u.test(line))) {
      text = text.slice(0, from + marks.length).trimEnd();
      if (!text) {return '';}
      if (marks) {break;}
      continue;
    }
    break;
  }
  if (top.name === 'Table') {
    const from = text.lastIndexOf('\n') + 1;
    const line = text.slice(from);
    if (DELIMITER.test(line)) {return text;}
    const row = line.replace(/[ \t]*\|[ \t]*$/u, '');
    const cell = row.lastIndexOf('|') + 1;
    return text.slice(0, from) + row.slice(0, cell) + closed(row.slice(cell), mark);
  }
  const start = leafStart(text);
  const prefix = ITEM.exec(text.slice(start))?.[0].length ?? 0;
  return text.slice(0, start + prefix) + closed(text.slice(start + prefix), mark);
}

/** Where the paragraph, item or heading that is being written begins. */
function leafStart(text:string) {
  let start = text.lastIndexOf('\n') + 1;
  while (start > 0) {
    if (/^[ \t]*(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)[ \t]/u.test(text.slice(start))) {break;}
    const before = text.lastIndexOf('\n', start - 2) + 1;
    if (!text.slice(before, start).trim()) {break;}
    start = before;
  }
  return start;
}

const SPACE = /\s/u;
const WORD = /[\p{L}\p{N}]/u;

function closed(text:string, mark:string): string {
  const stack:Array<{ run:string; at:number }> = [];
  let out = '';
  let i = 0;
  const finish = (close = '') => {
    let body = out.trimEnd();
    while (stack.at(-1) && body.length <= (stack.at(-1)?.at ?? 0) + (stack.at(-1)?.run.length ?? 0)) {
      body = body.slice(0, stack.pop()?.at).trimEnd();
    }
    return body + mark + close + stack.reverse().map(entry => entry.run).join('');
  };
  while (i < text.length) {
    const c = text[i] ?? '';
    if (c === '\\' && /[([]/u.test(text[i + 1] ?? '')) {
      const end = text.indexOf(text[i + 1] === '(' ? String.raw`\)` : String.raw`\]`, i + 2);
      if (end < 0) {return finish();}
      out += text.slice(i, end + 2); i = end + 2; continue;
    }
    if (c === '\\') {out += text.slice(i, i + 2); i += 2; continue;}
    if (c === '`') {
      const run = /^`+/u.exec(text.slice(i))?.[0] ?? c;
      const end = text.indexOf(run, i + run.length);
      if (end < 0) {
        const code = text.slice(i + run.length);
        if (!code.trim()) {return finish();}
        // The caret comes after the code, where a word would go.
        return out + run + code + run + mark + stack.reverse().map(entry => entry.run).join('');
      }
      out += text.slice(i, end + run.length); i = end + run.length; continue;
    }
    if (c === '$') {
      const run = text[i + 1] === '$' ? '$$' : '$';
      const end = text.indexOf(run, i + run.length);
      if (end < 0) {
        // A formula appears whole. A price does not wait for a second sign.
        if (run === '$' && !/^[\\A-Za-zΑ-ω({|]/u.test(text.slice(i + 1))) {out += c; i++; continue;}
        if (text.length - i < 600) {return finish();}
      }
      const to = end < 0 ? i + run.length : end + run.length;
      out += text.slice(i, to); i = to; continue;
    }
    if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const rest = text.slice(i);
      const whole = /^!?\[[^\]\n]*\]\([^)\n]*\)/u.exec(rest)?.[0];
      if (whole) {out += whole; i += whole.length; continue;}
      const partial = /^!?\[([^\]\n]*)(?:\]\([^)\n]*)?$/u.exec(rest);
      if (partial) {out += partial[1] ?? ''; return finish();}
    }
    if (c === '*' || c === '_' || (c === '~' && text[i + 1] === '~')) {
      let run = (c === '*' ? /^\*+/u : c === '_' ? /^_+/u : /^~+/u).exec(text.slice(i))?.[0] ?? c;
      const before = text[i - 1] ?? ' ';
      const after = text[i + run.length] ?? ' ';
      i += run.length;
      const end = !SPACE.test(before);
      const start = !SPACE.test(after) && !(c === '_' && WORD.test(before)) && !(run === '*' && WORD.test(before));
      while (run) {
        const last = stack.at(-1);
        if (end && last && last.run[0] === c && run.startsWith(last.run)) {
          out += last.run; run = run.slice(last.run.length); stack.pop(); continue;
        }
        // The very last sign may open a bold phrase or be a plain asterisk. It waits for the next word.
        if (i >= text.length) {return finish();}
        const piece = run.length > 1 ? run.slice(0, 2) : run;
        if (start && run.length <= 3) {stack.push({ run:piece, at:out.length });}
        out += piece; run = run.slice(piece.length);
      }
      continue;
    }
    out += c; i++;
  }
  return finish();
}
