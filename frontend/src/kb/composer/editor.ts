import { isDom } from '../../lib/isDom';
// The message field's editing model: a contenteditable box with atomic tokens for @-mentions and
// quotes (decision 23: quotes are tokens inside the text, like mentions; full text on hover; the
// field grows like text and scrolls after five lines). Pure DOM helpers, tested in jsdom.

import type { KbQuote, KbRef } from '../../api/kb/types.gen';

import { addressRuns, draftLink, inlineLinkMatches, linkMarkdown, webAddress } from './inlineLinks';

export type Token = { kind: 'mention'; ref: KbRef } | { kind: 'quote'; quote: KbQuote };

export interface EditorValue {
  text: string;
  mentions: Array<KbRef>;
  quotes: Array<KbQuote>;
}

const QUOTE_LABEL = 28;

/** Short visible text of a quote token; the full text is in its tooltip. */
export function quoteLabel(text: string): string {
  const flat = text.replaceAll(/\s+/g, ' ').trim();
  if (flat.length <= QUOTE_LABEL) { return flat; }
  // Cut at a word boundary when there is one near the end.
  const head = flat.slice(0, QUOTE_LABEL);
  const space = head.lastIndexOf(' ');
  return `${(space > QUOTE_LABEL / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** What a token stands for inside the message text sent to the agent. */
export function tokenText(token: Token): string {
  return token.kind === 'mention' ? token.ref.title : `“${quoteLabel(token.quote.text)}”`;
}

function iconFor(token: Token): string {
  if (token.kind === 'quote') { return 'quote'; }
  if (token.ref.type === 'chat') { return 'chat'; }
  if (token.ref.type === 'material') { return 'material'; }
  return 'page';
}

export function tokenElement(token: Token, doc: Document = document): HTMLSpanElement {
  const span = doc.createElement('span');
  span.className = `kb-token kb-token--${token.kind}`;
  span.setAttribute('contenteditable', 'false');
  span.dataset.token = JSON.stringify(token);
  span.dataset.icon = iconFor(token);
  if (token.kind === 'quote') {
    const from = token.quote.source === 'chat' ? 'AI answer (context, not a source)' : 'Quote';
    span.setAttribute('aria-label', `${from}: ${token.quote.text}`);
    span.dataset.full = token.quote.text;
    span.textContent = quoteLabel(token.quote.text);
  } else {
    span.setAttribute('aria-label', `Reference: ${token.ref.title}`);
    span.textContent = token.ref.title;
    const remove = doc.createElement('button');
    remove.type = 'button';
    remove.className = 'kb-token__remove';
    remove.setAttribute('aria-label', 'Remove ' + token.ref.title);
    remove.onmousedown = (event) => event.preventDefault();
    remove.onclick = (event) => {
      event.stopPropagation();
      const root = span.closest<HTMLElement>('[contenteditable="true"]');
      if (!root) { return; }
      let space = span.nextSibling;
      while (space && isTextNode(space) && !space.length) { space = space.nextSibling; }
      if (space && isTextNode(space) && space.data.startsWith('\u00a0')) { space.deleteData(0, 1); }
      span.remove();
      root.focus();
      root.dispatchEvent(new Event('input', { bubbles: true }));
    };
    span.append(remove);
  }
  return span;
}

function isKbReference(value: unknown): value is KbRef['type'] {
  return value === 'page' || value === 'material' || value === 'chat';
}

function readToken(el: HTMLElement): Token | null {
  try {
    const token: unknown = JSON.parse(el.dataset.token ?? '');
    if (!token || typeof token !== 'object' || !('kind' in token)) { return null; }
    if (token.kind === 'mention' && 'ref' in token) {
      const ref = token.ref;
      if (!ref || typeof ref !== 'object' || !('id' in ref) || typeof ref.id !== 'string'
        || !('title' in ref) || typeof ref.title !== 'string' || !('type' in ref) || !isKbReference(ref.type)) { return null; }
      return { kind: 'mention', ref: { id: ref.id, title: ref.title, type: ref.type } };
    }
    if (token.kind === 'quote' && 'quote' in token) {
      const quote = token.quote;
      if (!quote || typeof quote !== 'object' || !('id' in quote) || typeof quote.id !== 'string'
        || !('text' in quote) || typeof quote.text !== 'string' || !('source' in quote) || !isKbReference(quote.source)) { return null; }
      const result: KbQuote = { id: quote.id, text: quote.text, source: quote.source };
      if ('block_id' in quote && (quote.block_id === null || typeof quote.block_id === 'string')) { result.block_id = quote.block_id; }
      if ('seg' in quote && (quote.seg === null || typeof quote.seg === 'number')) { result.seg = quote.seg; }
      if ('message_id' in quote && (quote.message_id === null || typeof quote.message_id === 'string')) { result.message_id = quote.message_id; }
      return { kind: 'quote', quote: result };
    }
    return null;
  } catch {
    return null;
  }
}

const BLOCKS = new Set(['DIV', 'P']);

/** Text (tokens written as `Title` / `“quote…”`) and the referenced items, in order, deduplicated. */
export function serialize(root: HTMLElement): EditorValue {
  let text = '';
  const mentions: Array<KbRef> = [];
  const quotes: Array<KbQuote> = [];
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        text += (child.nodeValue ?? '').replaceAll('\u00a0', ' ').replaceAll('\u200b', '');
      } else if (isDom(child, HTMLElement)) {
        if (child.dataset.url && webAddress(child.dataset.url)) {
          text += linkMarkdown({ label: child.textContent ?? '', url: child.dataset.url });
        } else if (child.dataset.token) {
          const token = readToken(child);
          if (!token) { continue; }
          text += tokenText(token);
          if (token.kind === 'mention' && !mentions.some((m) => m.type === token.ref.type && m.id === token.ref.id)) { mentions.push(token.ref); }
          if (token.kind === 'quote') { quotes.push(token.quote); }
        } else if (child.tagName === 'BR') {
          text += '\n';
        } else {
          if (BLOCKS.has(child.tagName) && text && !text.endsWith('\n')) { text += '\n'; }
          walk(child);
        }
      }
    }
  };
  walk(root);
  return { text: text.replace(/\n+$/, ''), mentions, quotes };
}

/**
 * Tokens that point at a material deleted since they were put in the field (QA B8): marked as
 * deleted (struck out, labelled) so the message can't go with them. Returns their titles.
 */
export function markGone(root: HTMLElement, gone: ReadonlySet<string>): Array<string> {
  const titles: Array<string> = [];
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[data-token]'))) {
    const token = readToken(el);
    if (!token) { continue; }
    const id = token.kind === 'mention' ? (token.ref.type === 'material' ? token.ref.id : null)
      : token.quote.source === 'material' ? token.quote.id : null;
    const isGone = id !== null && gone.has(id);
    if (isGone === el.classList.contains('is-gone')) {
      if (isGone) { titles.push(token.kind === 'mention' ? token.ref.title : quoteLabel(token.quote.text)); }
      continue;
    }
    el.classList.toggle('is-gone', isGone);
    const base = token.kind === 'mention' ? `Reference: ${token.ref.title}` : el.getAttribute('aria-label')?.replace(/ \(deleted\)$/, '') ?? '';
    el.setAttribute('aria-label', isGone ? `${base} (deleted)` : base);
    if (isGone) {
      el.title = 'This material was deleted';
      titles.push(token.kind === 'mention' ? token.ref.title : quoteLabel(token.quote.text));
    } else { el.removeAttribute('title'); }
  }
  return titles;
}

export function isEmpty(root: HTMLElement): boolean {
  const v = serialize(root);
  return !v.text.trim() && v.mentions.length === 0 && v.quotes.length === 0;
}

export interface MentionMatch {
  node: Text;
  start: number;
  end: number;
  query: string;
}

export function isTextNode(node: Node): node is Text {
  return node.nodeType === Node.TEXT_NODE;
}

/** The `@query` right before the caret, if the caret is in this editor's text. */
export function mentionAtCaret(root: HTMLElement, selection: Selection | null = window.getSelection()): MentionMatch | null {
  if (!selection || !selection.isCollapsed || !selection.anchorNode) { return null; }
  const node = selection.anchorNode;
  if (!isTextNode(node) || !root.contains(node)) { return null; }
  const before = (node.nodeValue ?? '').slice(0, selection.anchorOffset);
  // The query may have several words (QA D8: "@B5 qual"), single spaces between them, up to 40
  // characters; a double space or a line break ends it.
  const match = /(^|[\s(\u00a0])@((?:[^\s@]+[ \u00a0]?){0,8})$/.exec(before);
  const query = match?.[2];
  if (query === undefined || query.length > 40) { return null; }
  const start = before.length - query.length - 1;
  return { node, start, end: selection.anchorOffset, query: query.replaceAll('\u00a0', ' ') };
}

function placeCaretAfter(node: Node): void {
  const selection = window.getSelection();
  if (!selection) { return; }
  const range = document.createRange();
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

/** A range at the caret if it is inside `root`, else at the end of `root`. */
function caretRange(root: HTMLElement): Range {
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const r = selection.getRangeAt(0);
    if (root.contains(r.startContainer)) { return r; }
  }
  const range = document.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  return range;
}

/** Insert a token (replacing an `@query` when given) followed by a space; the caret goes after it. */
export function insertToken(root: HTMLElement, token: Token, replace?: MentionMatch | null): HTMLElement {
  const el = tokenElement(token);
  const space = document.createTextNode('\u00a0');
  if (replace && root.contains(replace.node)) {
    const range = document.createRange();
    range.setStart(replace.node, replace.start);
    range.setEnd(replace.node, replace.end);
    range.deleteContents();
    range.insertNode(space);
    range.insertNode(el);
  } else {
    const range = caretRange(root);
    range.deleteContents();
    range.insertNode(space);
    range.insertNode(el);
  }
  placeCaretAfter(space);
  return el;
}

export function pasteLink(root: HTMLElement, text: string): boolean {
  const runs = addressRuns(text);
  if (runs.every((run) => typeof run === 'string')) { return false; }
  const range = caretRange(root);
  if (!root.contains(range.endContainer)) { return false; }
  const selected = range.toString();
  const single = runs.length === 1 && typeof runs[0] !== 'string' && !range.cloneContents().querySelector('[data-token]');
  const nodes = runs.map((run) => typeof run === 'string' ? document.createTextNode(run)
    : draftLink({ ...run, label: single && selected.trim() ? selected : run.label }));
  const last = nodes.at(-1);
  if (!last) { return false; }
  const fragment = document.createDocumentFragment();
  fragment.append(...nodes);
  range.deleteContents();
  range.insertNode(fragment);
  placeCaretAfter(last);
  return true;
}

/** Insert plain text at the caret (dictation, a pasted question). */
export function insertText(root: HTMLElement, value: string): Text | undefined {
  if (!value) { return; }
  const range = caretRange(root);
  range.deleteContents();
  const before = range.startContainer.nodeType === Node.TEXT_NODE
    ? (range.startContainer.nodeValue ?? '').slice(0, range.startOffset) : root.textContent ?? '';
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const node = document.createTextNode(`${lead}${value}`);
  range.insertNode(node);
  range.setStart(node, node.length);
  range.collapse(true);
  const selection = root.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return node;
}

export function clearEditor(root: HTMLElement): void {
  root.replaceChildren();
}

/**
 * A sent message's text cut into plain runs and its tokens, in order: each mention/quote is found
 * where it stands in the text (`Title`, legacy `@Title`, or `“quote…”`), once. The bubble draws it; Edit refills a field.
 */
export function inputPieces(input: { text: string; mentions: ReadonlyArray<KbRef>; quotes: ReadonlyArray<KbQuote> }): Array<string | Token> {
  const marks: Array<{ at: number; len: number; token: Token }> = [];
  const used = new Set<number>();
  const links = [...inlineLinkMatches(input.text)];

  const find = (token: Token) => {
    const label = tokenText(token);
    if (!label) { return; }
    // Existing messages used the command prefix for mentions.
    const needle = token.kind === 'mention' && input.text.includes(`@${label}`) ? `@${label}` : label;
    let from = 0;
    for (;;) {
      const at = input.text.indexOf(needle, from);
      if (at < 0) { return; }
      if (!links.some((link) => link.start < at + needle.length && link.end > at)
        && ![...used].some((u) => u >= at && u < at + needle.length)) {
        for (let i = at; i < at + needle.length; i += 1) { used.add(i); }
        marks.push({ at, len: needle.length, token });
        return;
      }
      from = at + 1;
    }
  };
  input.mentions.forEach((ref) => find({ kind: 'mention', ref }));
  input.quotes.forEach((quote) => find({ kind: 'quote', quote }));
  marks.sort((a, b) => a.at - b.at);
  const out: Array<string | Token> = [];
  let pos = 0;
  for (const mk of marks) {
    if (mk.at > pos) { out.push(input.text.slice(pos, mk.at)); }
    out.push(mk.token);
    pos = mk.at + mk.len;
  }
  if (pos < input.text.length) { out.push(input.text.slice(pos)); }
  return out;
}

/** Put a sent message back into an editor: its text with its mentions and quotes as tokens. */
export function fillEditor(root: HTMLElement, input: Parameters<typeof inputPieces>[0]): void {
  const doc = root.ownerDocument;
  root.replaceChildren(...inputPieces(input).map((piece) =>
    typeof piece === 'string' ? doc.createTextNode(piece) : tokenElement(piece, doc)));
}

/** The caret at the end of an editor's content (Edit opens with it after the last word). */
export function caretToEnd(root: HTMLElement): void {
  const selection = root.ownerDocument.getSelection();
  if (!selection) { return; }
  const range = root.ownerDocument.createRange();
  range.selectNodeContents(root);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}
