import type { BbChatMessage } from './bbChat';

/** Preserve all persisted content outside commentary, including Study notes
 * appended after BB built its fragment ranges. Rebase the remaining ranges. */
export function finalMessage(message: BbChatMessage): BbChatMessage {
  const meta = message.bbAssistant;
  if (!meta?.fragments.some(f => f.phase === 'commentary')) {return message;}
  const hidden = new Set<number>();
  for (const f of meta.fragments) {
    if (f.phase !== 'commentary') {continue;}
    for (let i = f.partStart; i < f.partEnd; i++) {hidden.add(i);}
  }
  const offsets = [0];
  const parts = message.parts.filter((_, i) => {
    offsets.push((offsets[i] ?? 0) + (hidden.has(i) ? 0 : 1));
    return !hidden.has(i);
  });
  const fragments = meta.fragments.filter(f => f.phase !== 'commentary').map(f => ({
    ...f, partStart: offsets[f.partStart] ?? f.partStart, partEnd: offsets[f.partEnd] ?? f.partEnd,
  }));
  return {...message, parts, bbAssistant: {...meta, fragments}};
}
