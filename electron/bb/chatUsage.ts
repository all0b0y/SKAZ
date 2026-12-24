import { count, record } from './capabilityValues';
import { normalizeSkazToolName } from './materialActivity';

/** How much of SKAZ's own guides reached the conversation: the block catalog and the skills. */
const guides = new Map([['skaz_answer_blocks', 'blocks'], ['skaz_skill_read', 'skills']]);

export type ChatUsageSink = (items: Array<{ metric: string; count: number }>) => void;

/** Provider-reported usage only. Never infer token counts from character counts
 * or record arguments, raw results, message identifiers or subscription data. */
export function recordChatUsage(event: unknown, provider: string, sink: ChatUsageSink) {
  const row = record(event);
  const data = record(row?.data);
  if (!row || !data || row.parentToolCallId || data.parentToolCallId) { return; }
  const batch: Array<{ metric: string; count: number }> = [];
  function add(key: string, value: unknown) {
    const n = count(value);
    if (n !== null && n >= 0 && n <= 86_400_000) { batch.push({ metric: 'Q02.' + provider + '.' + key, count: n }); }
  }
  if (row.type === 'thread/tokenUsage/updated') {
    const usage = record(data.tokenUsage);
    const last = record(usage?.last);
    add('input', last?.inputTokens);
    add('cached', last?.cachedInputTokens);
    add('output', last?.outputTokens);
    add('window', usage?.modelContextWindow);
  } else if (row.type === 'thread/contextWindowUsage/updated') {
    const usage = record(data.contextWindowUsage);
    const window = count(usage?.modelContextWindow);
    const used = count(usage?.usedTokens);
    if (typeof usage?.estimated !== 'boolean') { return; }
    add('window', window);
    add(usage.estimated ? 'estused' : 'used', used);
    if (window !== null && used !== null) { add(usage.estimated ? 'estleft' : 'left', Math.max(0, window - used)); }
  } else if (row.type === 'item/completed') {
    const item = record(data.item);
    if (item?.type !== 'toolCall' || item.parentToolCallId || item.status !== 'completed' || item.error) { return; }
    const routed = record(record(item.result)?.metadata)?.toolCalls;
    for (const raw of Array.isArray(routed) ? routed : [item]) {
      const call = record(raw);
      const guide = typeof call?.tool === 'string' ? guides.get(normalizeSkazToolName(call.tool)) : undefined;
      if (call?.status !== 'completed' || !guide) { continue; }
      const result = record(call.result);
      if (result?.isError || result?.is_error) { continue; }
      const content = result?.content ?? call.result;
      const body = Array.isArray(content) ? content.map(block => record(block)?.text) : [result?.text ?? content];
      let characters = 0;
      for (const text of body) { if (typeof text === 'string') { characters += text.length; } }
      if (characters) { add(guide, characters); }
    }
  }
  if (batch.length) { sink(batch); }
}
