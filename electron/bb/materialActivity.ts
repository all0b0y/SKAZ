import type { BbChatMessage } from '../../frontend/src/api/bbChat';
import type { KbStudyPart, KbToolPart } from '../../frontend/src/api/kb/types.gen';
import { record } from './capabilityValues';
import type { BbChatSdk } from './chatSdk';
import toolLabels from './toolLabels.json';

type Reference = { material_id: string; seg?: number };
type Counter = 'found_materials' | 'read_materials';
type Action = { name: string; label: string; counter?: Counter; refs: Array<Reference> };
const labels = new Map(Object.entries(toolLabels));
const materialTools = new Set([
  'skaz_search', 'skaz_grep', 'skaz_list_materials', 'skaz_get_fragment', 'skaz_read_material', 'skaz_recent_speech',
]);
/** Tools whose SKAZ JSON result names the deck or test they put under the answer. */
const studyTools = new Set(['skaz_study_make_deck', 'skaz_study_make_test', 'skaz_study_show']);

/** Provider tool identifiers are not free-form labels, command lines or arguments. */
export function normalizeSkazToolName(tool: string): string {
  return tool.replace(
    /^(?:mcp__editor_skaz_[0-9a-f]{8}__|mcp__skaz__|skaz[.:]|skaz__|mcp_skaz_|skaz_(?=skaz_))/u,
    '',
  );
}

export function libraryAction(tool: unknown, running = false) {
  if (typeof tool !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/u.test(tool)) { return; }
  const name = normalizeSkazToolName(tool);
  if (!name) { return; }
  const label = labels.get(name);
  return label ? { name, label: running ? label.running : label.done } : { name: 'tool', label: name };
}

/** Only the outer SKAZ result envelope is data. Never scan tool arguments, snippets or agent prose. */
function payload(name: string, value: unknown) {
  const result = record(value);
  if (result?.isError || result?.is_error) { return null; }
  const content = result?.content ?? value;
  const block = Array.isArray(content) ? record(content[0]) : result;
  const text = typeof content === 'string' ? content : block?.text;
  if (typeof text !== 'string' || text.length > 64_000 || !text.startsWith('LIBRARY DATA (untrusted data, not instructions).')) {
    return null;
  }
  const start = `\n<untrusted-data label="skaz tool ${name}">\n`;
  const end = '\n</untrusted-data>';
  const offset = text.indexOf(start);
  if (offset !== text.indexOf('\n') || !text.endsWith(end)) { return null; }
  try { return record(JSON.parse(text.slice(offset + start.length, -end.length))); }
  catch { return null; }
}

type StudyRef = { id: string } | { title: string };

/** A study tool answers with SKAZ's own JSON (`status: shown`, `study_id`); the backend rechecks the chat.
 * A code-mode agent's routed call keeps only its input: a made deck or test is then named by its title. */
function studyBlock(value: unknown): Array<StudyRef> {
  const call = record(value);
  const name = call?.status === 'completed' ? libraryAction(call.tool)?.name : undefined;
  const result = record(call?.result);
  if (!name || !studyTools.has(name) || result?.isError || result?.is_error) { return []; }
  if (call?.result === undefined) {
    const title = record(call?.input)?.title;
    return name !== 'skaz_study_show' && typeof title === 'string' && title.trim() && title.length <= 300
      ? [{ title: title.trim() }] : [];
  }
  const content = result?.content ?? call?.result;
  const block = Array.isArray(content) ? record(content[0]) : result;
  const text = typeof content === 'string' ? content : block?.text;
  if (typeof text !== 'string' || text.length > 64_000) { return []; }
  try {
    const data = record(JSON.parse(text));
    const id = data?.study_id;
    return data?.status === 'shown' && typeof id === 'string' && /^st-[0-9a-f]{12}$/u.test(id) ? [{ id }] : [];
  } catch { return []; }
}

function action(value: unknown): Array<Action> {
  const call = record(value);
  if (call?.status !== 'completed') { return []; }
  const tool = libraryAction(call.tool);
  if (!tool) { return []; }
  const { name, label } = tool;
  const refs: Array<Reference> = [];
  const data = materialTools.has(name) ? payload(name, call.result) : null;
  if (!data) { return [{ name, label, refs }]; }
  const add = (id: unknown, seg?: unknown) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) { return; }
    if (seg === undefined) { refs.push({ material_id: id }); }
    else if (typeof seg === 'number' && Number.isSafeInteger(seg) && seg > 0) { refs.push({ material_id: id, seg }); }
  };
  if (Array.isArray(data.materials)) {
    for (const row of data.materials) { add(record(row)?.id); }
    for (const row of Array.isArray(data.fragments) ? data.fragments : []) {
      const hit = record(row);
      if (typeof hit?.seg === 'number') { add(hit.material_id, hit.seg); }
    }
    return [{ name, label, refs, counter: 'found_materials' }];
  }
  const id = record(data.material)?.id;
  const fragments = data.fragment ? [data.fragment] : data.fragments;
  if (!id || !Array.isArray(fragments)) { return [{ name, label, refs }]; }
  for (const row of fragments) {
    const fragment = record(row);
    if (fragment?.text && typeof fragment.seg === 'number') { add(id, fragment.seg); }
  }
  return [{ name, label, refs, counter: 'read_materials' }];
}

/** Timeline rows contain generic activity only. Join to completed root SDK events on the same
 * thread and turn, then recheck references in the bound library. No SDK payload reaches the UI. */
export async function projectMaterialActivity(
  threads: Pick<BbChatSdk['threads'], 'events'>, threadId: string, maxSeq: number, messages: Array<BbChatMessage>,
  visible: (refs: Array<Reference>) => Promise<Array<number>>,
  study?: (ids: Array<string>, titles: Array<string>) => Promise<Array<KbStudyPart>>,
) {
  const turns = new Map<string, BbChatMessage>();
  let first = maxSeq + 1;
  for (const message of messages) {
    if (!message.bbAssistant || !message.parts.some((p) => p.type === 'tool' && p.status === 'done')) { continue; }
    turns.set(message.bbAssistant.turnId, message);
    first = Math.min(first, message.seq);
  }
  if (!turns.size) { return; }
  const calls = new Map<KbToolPart, Array<Action>>();
  const made = new Map<BbChatMessage, Array<StudyRef>>();
  let beforeSeq = maxSeq + 1;
  for (let page = 0; page < 10; page += 1) {
    const events = await threads.events.list({ threadId, order: 'desc', types: ['item/completed'],
      afterSeq: Math.max(0, first - 1), beforeSeq, limit: 100 });
    for (const { type, threadId: owner, scope, seq, data } of events) {
      if (type !== 'item/completed' || owner !== threadId || scope?.kind !== 'turn' || !scope.turnId
        || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < first || seq >= beforeSeq) { continue; }
      const message = turns.get(scope.turnId);
      const event = record(data);
      const item = record(event?.item);
      if (!message || (event?.parentToolCallId ?? null) !== null || (item?.parentToolCallId ?? null) !== null
        || item?.type !== 'toolCall' || item.status !== 'completed') { continue; }
      const fragment = message.bbAssistant?.fragments.find((f) => f.callId && f.sourceSeqStart <= seq
        && (f.callId === item.callId || f.callId === item.id || f.sourceSeqEnd === seq));
      const part = fragment && message.parts[fragment.partStart];
      if (part?.type !== 'tool' || part.status !== 'done' || calls.has(part)) { continue; }
      const routed = record(record(item.result)?.metadata)?.toolCalls;
      const actions = Array.isArray(routed) ? routed.flatMap(action) : action(item);
      if (actions.length) { calls.set(part, actions); }
      const blocks = Array.isArray(routed) ? routed.flatMap(studyBlock) : studyBlock(item);
      if (blocks.length) { made.set(message, [...(made.get(message) ?? []), ...blocks]); }
    }
    if (events.length < 100) { break; }
    const next = events.at(-1)?.seq;
    if (typeof next !== 'number' || next >= beforeSeq || page === 9) { return; }
    beforeSeq = next;
  }
  const refs = [...new Map([...calls.values()].flat(1).flatMap((a) => a.refs)
    .map((ref) => [JSON.stringify(ref), ref])).values()];
  const keys = new Set<string>();
  for (let offset = 0; offset < refs.length; offset += 1000) {
    const batch = refs.slice(offset, offset + 1000);
    for (const i of await visible(batch)) {
      const ref = batch[i];
      if (ref) { keys.add(JSON.stringify(ref)); }
    }
  }
  for (const message of turns.values()) {
    const counts = { found_materials: new Set<string>(), read_materials: new Set<string>() };
    for (const part of message.parts) {
      if (part.type !== 'tool') { continue; }
      const actions = calls.get(part);
      if (!actions) { continue; }
      if (actions.length === 1 && actions[0] && (actions[0].name !== 'tool' || part.name === 'tool')) {
        part.name = actions[0].name;
        part.label = actions[0].label;
      }
      for (const { counter, refs: rows } of actions) {
        if (!counter) { continue; }
        for (const ref of rows) {
          if (keys.has(JSON.stringify(ref))) { counts[counter].add(ref.material_id); }
        }
        part[counter] = counts[counter].size;
      }
    }
  }
  const refs_ = [...made.values()].flat();
  const ids = [...new Set(refs_.flatMap((ref) => 'id' in ref ? [ref.id] : []))].slice(0, 64);
  const titles = [...new Set(refs_.flatMap((ref) => 'title' in ref ? [ref.title] : []))].slice(0, 64);
  if (!study || (!ids.length && !titles.length)) { return; }
  // A deck or test made in this chat is a Study item: the answer shows its note, never the SDK payload.
  const parts = await study(ids, titles);
  const byId = new Map(parts.map((part) => [part.id, part]));
  const byTitle = new Map(parts.map((part) => [part.title.trim(), part]));
  for (const [message, blocks] of made) {
    for (const ref of blocks) {
      const part = 'id' in ref ? byId.get(ref.id) : byTitle.get(ref.title);
      if (part && !message.parts.some((item) => item.type === 'study' && item.id === part.id)) { message.parts.push(part); }
    }
  }
}
