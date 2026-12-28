import type { BbChatMessage, BbLocalEvidence } from '../../frontend/src/api/bbChat';
import type { KbStudyPart, KbToolPart } from '../../frontend/src/api/kb/types.gen';
import { count, record } from './capabilityValues';
import type { BbChatSdk } from './chatSdk';
import toolLabels from './toolLabels.json';

const evidencePrefix = 'SKAZ local evidence v1 ';
const evidenceFields = new Set(['matched', 'read', 'verified', 'partial', 'failed', 'aggregate', 'independent']);

/** The receipt owner binds the requested input to a reply. Never project the
 * calculator payload, underlying text, visible input or a second marker. */
export function localEvidence(input: unknown): BbLocalEvidence | undefined {
  if (!Array.isArray(input)) {return;}
  let found: BbLocalEvidence | undefined;
  for (const raw of input) {
    const part = record(raw);
    if (part?.type !== 'text' || part.visibility !== 'agent-only' ||
      typeof part.text !== 'string' || !part.text.startsWith(evidencePrefix)) {continue;}
    if (found || part.text.length > 128_000) {return;}
    try {
      const data = record(JSON.parse(part.text.slice(evidencePrefix.length)));
      if (!data || Object.keys(data).some(key => !evidenceFields.has(key)) ||
        ('independent' in data && data.independent !== true) ||
        ('aggregate' in data && !record(data.aggregate))) {return;}
      const {matched, read, verified, partial, failed} = data;
      if (typeof matched !== 'number' || count(matched) === null || typeof read !== 'number' || count(read) === null ||
        typeof verified !== 'boolean' || typeof partial !== 'boolean' || typeof failed !== 'boolean') {return;}
      found = {matched, read, verified, partial, failed};
    } catch {return;}
  }
  return found;
}

type Reference = { material_id: string; seg?: number };
type Counter = 'found_materials' | 'read_materials';
type Action = { name: string; label: string; skillKey?: string; counter?: Counter; refs: Array<Reference>; error?: boolean };
const labels = new Map(Object.entries(toolLabels));
const internalLabels = new Map<string, { name: string; running: string; done: string }>([
  ['execute', { name: 'tool', running: 'Running tools', done: 'Agent activity' }],
  ['search', { name: 'tool-search', running: 'Selecting tools', done: 'Selected tools' }],
  ['codemode', { name: 'tool', running: 'Running tools', done: 'Agent activity' }],
  ['bash', { name: 'command', running: 'Running a step', done: 'Completed a step' }],
  ['skaz_plan', { name: 'skaz_plan', running: 'Updating plan', done: 'Update plan' }],
]);
const materialAttempts = new Map([
  ['skaz_search', 'Searched the library'], ['skaz_grep', 'Searched the library'],
  ['skaz_list_materials', 'Requested materials'], ['skaz_get_fragment', 'Requested a source passage'],
  ['skaz_read_material', 'Requested material text'], ['skaz_recent_speech', 'Requested recent speech'],
  ['skaz_read_file', 'Requested an attached file'],
]);
/** Tools whose SKAZ JSON result names the deck or test they put under the answer. */
const studyTools = new Set(['skaz_study_make_deck', 'skaz_study_make_test', 'skaz_study_show']);

/** Provider tool identifiers are not free-form labels, command lines or arguments. */
export function normalizeSkazToolName(tool: string): string {
  return tool.replace(
    /^(?:mcp__editor_skaz_[0-9a-f]{8}__|mcp__skaz__|mcp__[a-z0-9_-]+__(?=skaz_)|skaz[.:]|skaz__|mcp_skaz_|skaz_(?=skaz_))/u,
    '',
  );
}

export function libraryAction(tool: unknown, running = false) {
  if (typeof tool !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,127}$/u.test(tool)) { return; }
  const name = normalizeSkazToolName(tool);
  if (!name) { return; }
  const label = labels.get(name);
  if (label) { return { name, label: running ? label.running : label.done }; }
  const internal = internalLabels.get(name);
  // A syntactically valid identifier can still be a filename or private operation.
  return internal ? { name: internal.name, label: running ? internal.running : internal.done } : { name: 'tool', label: 'Agent activity' };
}

function failedCall(value: unknown) {
  const call = record(value);
  const result = record(call?.result);
  return call?.status === 'error' || call?.status === 'failed' ||
    Boolean(call?.error || result?.isError || result?.is_error);
}

function joinActionLabels(items: ReadonlyArray<string>): string {
  return items.map((text, idx) => idx === 0 ? text : text.charAt(0).toLowerCase() + text.slice(1)).join(', ');
}

/** Only the outer SKAZ result envelope is data. Never scan tool arguments, snippets or agent prose. */
function payload(name: string, value: unknown) {
  const result = record(value);
  if (result?.isError || result?.is_error) { return null; }
  const content = result?.content ?? value;
  const block = Array.isArray(content) ? record(content[0]) : result;
  const text = typeof content === 'string' ? content : block?.text;
  const source = name === 'skaz_mcp_call' ? 'WEB' : 'LIBRARY';
  if (typeof text !== 'string' || text.length > 64_000 || !text.startsWith(source + ' DATA (untrusted data, not instructions).')) {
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
    const data = payload(name, call?.result) ?? record(JSON.parse(text));
    const id = data?.study_id;
    return data?.status === 'shown' && typeof id === 'string' && /^st-[0-9a-f]{12}$/u.test(id) ? [{ id }] : [];
  } catch { return []; }
}

function action(value: unknown, routed = false): Array<Action> {
  const call = record(value);
  if (!call || (call.status !== 'completed' && call.status !== 'error' && call.status !== 'failed')) { return []; }
  const failed = failedCall(call);
  const tool = libraryAction(call.tool, failed);
  if (!tool) { return []; }
  const { name, label } = tool;
  const refs: Array<Reference> = [];
  // A failed child is a real attempt, never evidence of results or visible sources.
  if (failed) { return [{name, label, refs}]; }
  if (name === 'skaz_mcp_call' && !routed && call.server === 'skaz' && call.tool === name) {
    // BB also completes the request when SKAZ denies permission. Only the
    // outer SKAZ result can attest to a successful remote call.
    const data = payload(name, call.result);
    if (data?.status === 'ok' && (Array.isArray(data.content) || (data.completed === true && data.truncated === true))) {
      return [{name,label:'Contacted a connected app',refs}];
    }
  }
  if (name === 'skaz_skill_read' && !routed) {
    const skill = payload(name, call.result);
    if (skill?.status === 'ok') {
      if (Array.isArray(skill.skills)) {return [{name, label:'Checked available skills', refs}];}
      if (typeof skill.skill_id === 'string' && typeof skill.name === 'string' &&
          /^[\p{L}\p{M}\p{N} ._()+-]{1,96}$/u.test(skill.name) && skill.name.trim()) {
        return [{name, label:label + ' · ' + skill.name.trim(), skillKey:skill.skill_id, refs}];
      }
    }
  }
  const attempt = materialAttempts.get(name);
  if (!attempt) {return [{name,label,refs}];}
  const data = payload(name, call.result);
  if (!data) { return [{name,label:attempt,refs}]; }
  const add = (id: unknown, seg?: unknown) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) { return; }
    if (seg === undefined) { refs.push({ material_id: id }); }
    else if (typeof seg === 'number' && Number.isSafeInteger(seg) && seg > 0) { refs.push({ material_id: id, seg }); }
  };
  const incomplete = data.incomplete === true || data.partial === true || data.has_more === true ||
    data.truncated === true || Boolean(data.next_cursor);
  const timedGrep = name === 'skaz_grep' && data.timed_out === true;
  if (data.status === 'error' || data.failed === true || (data.timed_out === true && !timedGrep)) {
    return [{name, label:data.timed_out === true ? 'Search timed out' : 'Library unavailable', error:true, refs}];
  }
  if (Array.isArray(data.materials) || timedGrep) {
    for (const row of Array.isArray(data.materials) ? data.materials : []) { add(record(row)?.id); }
    for (const row of Array.isArray(data.fragments) ? data.fragments : []) {
      const hit = record(row);
      if (typeof hit?.seg === 'number') { add(hit.material_id, hit.seg); }
    }
    if (timedGrep) {return [{name, label:'Search timed out', error:true, refs, counter:'found_materials'}];}
    if (refs.length) {return [{ name, label, refs, counter: 'found_materials' }];}
    const wiki = [data.pages, data.blocks].some(rows => Array.isArray(rows) && rows.length);
    if (wiki) {return [{name,label:'Searched the library',refs}];}
    if (incomplete) {return [{name,label:'Incomplete search',refs}];}
    const empty = [data.materials, data.fragments, data.pages, data.blocks]
      .every(rows => rows === undefined || (Array.isArray(rows) && !rows.length));
    if (!empty) {return [{name,label:'Search result unavailable',refs}];}
    return [{name,label:data.has_more === false ? 'No matches' : 'Searched the library',refs}];
  }
  const id = record(data.material)?.id;
  const fragments = data.fragment ? [data.fragment] : data.fragments;
  if (name === 'skaz_recent_speech' && Array.isArray(fragments) && !fragments.length) {
    return [{name,label:'No transcript available',refs}];
  }
  if (!id || !Array.isArray(fragments)) { return [{name,label:attempt,refs}]; }
  for (const row of fragments) {
    const fragment = record(row);
    if (typeof fragment?.text === 'string' && fragment.text.trim() && typeof fragment.seg === 'number') {
      add(id, fragment.seg);
    }
  }
  if (!refs.length) {
    const unavailable = incomplete || (Array.isArray(data.excluded_segs) && data.excluded_segs.length > 0);
    return [{name,label:unavailable ? 'Source unavailable' : 'No text in this range',refs}];
  }
  return [{ name, label, refs, counter: 'read_materials' }];
}

type ToolOwner = { message: BbChatMessage; part: KbToolPart };

const withheld = (message: BbChatMessage) => message.bbInputUnavailable || message.bbAssistant?.withheld ||
  (message.state === 'interrupted' && !message.parts.length);

function splitTurn(replies: ReadonlyArray<BbChatMessage> | undefined): boolean {
  return Boolean(replies && (replies.length > 1 || replies[0]?.bbAssistant?.inputSeq !== undefined));
}

/** Providers may reuse a call ID after Send now. An ambiguous event updates neither reply. */
function toolOwner(replies: ReadonlyArray<BbChatMessage>, seq: number, callId: unknown, itemId: unknown) {
  const matches: Array<ToolOwner> = [];
  const endings: Array<ToolOwner> = [];
  const split = splitTurn(replies);
  let identified = false;
  for (const message of replies) {
    for (const fragment of message.bbAssistant?.fragments ?? []) {
      if (!fragment.callId) { continue; }
      const sameId = fragment.callId === callId || fragment.callId === itemId || fragment.id === itemId;
      identified ||= sameId;
      if (fragment.sourceSeqStart > seq) { continue; }
      const part = message.parts[fragment.partStart];
      if (part?.type !== 'tool') { continue; }
      if (sameId && (!split || seq <= fragment.sourceSeqEnd)) {
        matches.push({message,part});
      }
      // Some provider events have only an item ID, unrelated to the invocation ID.
      if (fragment.sourceSeqEnd === seq) { endings.push({message,part}); }
    }
  }
  const candidates = matches.length || (split && (identified || typeof callId === 'string')) ? matches : endings;
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** Timeline rows contain generic activity only. Join to completed root SDK events on the same
 * thread and turn, then recheck references in the bound library. No SDK payload reaches the UI. */
export async function projectMaterialActivity(
  threads: Pick<BbChatSdk['threads'], 'events'>, threadId: string, maxSeq: number, messages: Array<BbChatMessage>,
  visible: (refs: Array<Reference>) => Promise<Array<number>>,
  study?: (ids: Array<string>, titles: Array<string>) => Promise<Array<KbStudyPart>>,
  studyByTurn?: ReadonlyMap<string,ReadonlyArray<string>>,
) {
  // Send now can append a question to the same native turn. Include even tool-free
  // replies when deciding whether a turn-wide Study key uniquely names an answer.
  const turns = new Map<string, Array<BbChatMessage>>();
  let first = maxSeq + 1;
  for (const message of messages) {
    if (!message.bbAssistant) { continue; }
    const id = message.bbAssistant.turnId;
    const replies = turns.get(id) ?? [];
    replies.push(message);
    turns.set(id, replies);
    if (!withheld(message) && message.parts.some(p => p.type === 'tool' && (p.status === 'done' ||
        (p.status === 'error' && (p.name === 'tool' || (message.engine === 'codex' && p.name === 'skaz_mcp_call')))))) {
      first = Math.min(first, message.seq);
    }
  }
  const verified = new Map<BbChatMessage,Array<StudyRef>>();
  const assigned = new Set<string>();
  for (const message of messages) {
    const turnId = message.bbAssistant?.turnId;
    if (!turnId || withheld(message)) { continue; }
    const ids = studyByTurn?.get(message.id) ?? (splitTurn(turns.get(turnId)) ? undefined : studyByTurn?.get(turnId));
    if (ids) {
      verified.set(message, [...new Set(ids)].map(id => ({id})));
      for (const id of ids) { assigned.add(id); }
    }
  }
  if (first > maxSeq && !verified.size) { return; }
  const calls = new Map<KbToolPart, Array<Action>>();
  const made = new Map(verified);
  let beforeSeq = maxSeq + 1;
  for (let page = 0; first <= maxSeq && page < 10; page += 1) {
    // The receipt index is independently verified. A missing activity page for
    // another question must not hide its associated Study result.
    const events = await threads.events.list({ threadId, order: 'desc', types: ['item/completed'],
      afterSeq: Math.max(0, first - 1), beforeSeq, limit: 100 }).catch(() => []);
    for (const { type, threadId: owner, scope, seq, data, parentToolCallId } of events) {
      if (type !== 'item/completed' || owner !== threadId || (parentToolCallId ?? null) !== null || scope?.kind !== 'turn' || !scope.turnId
        || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < first || seq >= beforeSeq) { continue; }
      const replies = turns.get(scope.turnId);
      const event = record(data);
      const item = record(event?.item);
      if (!replies || (event?.parentToolCallId ?? null) !== null || (item?.parentToolCallId ?? null) !== null
        || item?.type !== 'toolCall' || (item.status !== 'completed' && item.status !== 'failed' && item.status !== 'error')) { continue; }
      const matched = toolOwner(replies, seq, item.callId, item.id);
      if (!matched || withheld(matched.message) || (matched.part.status !== 'done' && matched.part.status !== 'error')
        || calls.has(matched.part)) { continue; }
      const { message, part } = matched;
      // Stored Codex request_answer events can omit the decision entirely.
      // A direct terminal adapter refusal is a fact about this call only.
      if (message.engine === 'codex' && item.server === 'skaz' && item.tool === 'skaz_mcp_call'
        && item.status === 'failed' && item.error === 'user rejected MCP tool call'
        && (part.name === 'skaz_mcp_call' || part.name === 'tool')) {
        Object.assign(part, {name:'skaz_mcp_call', label:toolLabels.skaz_mcp_call.done,
          status:'stopped', denied:true, deniedByUser:true});
        delete part.duration_ms;
        continue;
      }
      if (typeof item.durationMs === 'number' && Number.isSafeInteger(item.durationMs) && item.durationMs >= 0) {
        part.duration_ms = item.durationMs;
      }
      const result = record(item.result);
      // A connected app's own result may also contain a field named toolCalls.
      // Only a code-mode envelope (or an older unnamed generic row) routes calls.
      const wrapper = item.tool === 'execute' || item.tool === 'codemode' ||
        (item.tool === undefined && part.name === 'tool');
      const nested = wrapper ? record(result?.metadata)?.toolCalls : undefined;
      const routed = Array.isArray(nested) && nested.length ? nested : null;
      // OpenCode reports a completed execute even when an inner call failed.
      // The outer timeline row owns the elapsed time, including parallel children.
      const failed = failedCall(item) || part.status === 'error';
      if (failed || routed?.some(failedCall)) {part.status = 'error';}
      const actions = routed ? routed.flatMap(child => action(child, true)) : action(item);
      if (actions.some(child => child.error)) {part.status = 'error';}
      if (actions.length) { calls.set(part, actions); }
      if (!failed && !verified.has(message)) {
        const blocks = (routed ? routed.flatMap(child => failedCall(child) ? [] : studyBlock(child)) : studyBlock(item))
          .filter(ref => 'id' in ref ? !assigned.has(ref.id) : !splitTurn(replies));
        if (blocks.length) { made.set(message, [...(made.get(message) ?? []), ...blocks]); }
      }
    }
    if (events.length < 100) { break; }
    const next = events.at(-1)?.seq;
    if (typeof next !== 'number' || next >= beforeSeq) { break; }
    beforeSeq = next;
  }
  const refs = [...new Map([...calls.values()].flat(1).flatMap((a) => a.refs)
    .map((ref) => [JSON.stringify(ref), ref])).values()];
  const keys = new Set<string>();
  let countsAvailable = true;
  for (let offset = 0; offset < refs.length; offset += 1000) {
    const batch = refs.slice(offset, offset + 1000);
    const accepted = await visible(batch).catch(() => null);
    if (!accepted) { countsAvailable = false; break; }
    for (const i of accepted) {
      const ref = batch[i];
      if (ref) { keys.add(JSON.stringify(ref)); }
    }
  }
  for (const message of messages) {
    if (!message.bbAssistant || withheld(message)) { continue; }
    // Keep equal names distinguishable without passing internal identifiers or
    // the instructions to the view. Number by first appearance in this answer.
    const skills = new Map<string, Map<string, number>>();
    for (const part of message.parts) {
      if (part.type !== 'tool') {continue;}
      for (const action of calls.get(part) ?? []) {
        if (!action.skillKey) {continue;}
        const ids = skills.get(action.label) ?? new Map<string,number>();
        if (!ids.has(action.skillKey)) {ids.set(action.skillKey, ids.size + 1);}
        skills.set(action.label, ids);
      }
    }
    for (const part of message.parts) {
      const counts = { found_materials: new Set<string>(), read_materials: new Set<string>() };
      if (part.type !== 'tool') { continue; }
      const actions = calls.get(part);
      if (!actions) {
        if (part.status === 'done') {part.label = materialAttempts.get(part.name) ?? part.label;}
        continue;
      }
      delete part.found_materials;
      delete part.read_materials;
      const concrete: Array<Action & { repeats: number }> = [];
      for (const item of actions) {
        const counter = item.counter;
        if (counter) {
          const available = countsAvailable ? item.refs.filter(ref => keys.has(JSON.stringify(ref))) : [];
          if (!available.length) {
            if (!item.error) {item.label = countsAvailable ? 'Source unavailable' : 'Access check unavailable';}
            if ('note' in part) {delete part.note;}
          }
          for (const ref of available) {counts[counter].add(ref.material_id);}
        }
        if (item.name === 'tool') {continue;}
        const previous = concrete.find(c => c.name === item.name && c.skillKey === item.skillKey && c.label === item.label);
        if (previous) {previous.repeats += 1; continue;}
        const ids = item.skillKey && skills.get(item.label);
        if (ids && item.skillKey && ids.size > 1) {
          concrete.push({...item, repeats:1, label:item.label + ' (' + ids.get(item.skillKey) + ')'});
        } else {concrete.push({...item, repeats:1});}
      }
      const firstAction = concrete[0];
      if (firstAction) {
        part.name = concrete.find((c) => c.name === 'skaz_answer_blocks')?.name ?? firstAction.name;
        part.label = joinActionLabels(concrete.map(c => c.repeats === 1 ? c.label : c.label + ' ×' + c.repeats));
      } else if (actions.length === 1 && actions[0] && part.name === 'tool') {
        part.name = actions[0].name;
        part.label = actions[0].label;
      }
      // BB wall time spans both the native prompt and the SKAZ permission dialog.
      if (part.status === 'done' && actions.some(item => item.name === 'skaz_mcp_call')) { delete part.duration_ms; }
      if (counts.found_materials.size) {part.found_materials = counts.found_materials.size;}
      if (counts.read_materials.size) {part.read_materials = counts.read_materials.size;}
    }
  }
  const refs_ = [...made.values()].flat();
  const ids = [...new Set(refs_.flatMap((ref) => 'id' in ref ? [ref.id] : []))];
  const titles = [...new Set(refs_.flatMap((ref) => 'title' in ref ? [ref.title] : []))];
  if (!study || (!ids.length && !titles.length)) { return; }
  // A deck or test made in this chat is a Study item: the answer shows its note, never the SDK payload.
  const parts: Array<KbStudyPart> = [];
  for (let offset = 0; offset < Math.max(ids.length, titles.length); offset += 64) {
    parts.push(...await study(ids.slice(offset, offset + 64), titles.slice(offset, offset + 64)));
  }
  const byId = new Map(parts.map((part) => [part.id, part]));
  const byTitle = new Map<string,KbStudyPart>();
  for (const part of parts) {
    if (!assigned.has(part.id)) { byTitle.set(part.title.trim(),part); }
  }
  for (const [message, blocks] of made) {
    const assistant = message.bbAssistant;
    const expected = assistant && splitTurn(turns.get(assistant.turnId)) ? assistant.requestId : undefined;
    for (const ref of blocks) {
      const part = 'id' in ref ? byId.get(ref.id) : byTitle.get(ref.title);
      if (part && expected && part.message_id.toLowerCase() !== expected.toLowerCase()) { continue; }
      if (part && !message.parts.some((item) => item.type === 'study' && item.id === part.id)) { message.parts.push(part); }
    }
  }
}
