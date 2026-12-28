import type { BbChatMessage } from '../../frontend/src/api/bbChat';

/** During a checked answer, keep only the user's decisions and tool history.
 * Rebase each retained range so the completed SDK call still owns its counts. */
export function retainActions(message: BbChatMessage): void {
  const turn = message.bbAssistant;
  if (!turn || message.role !== 'assistant') {return;}
  const offsets = [0];
  let size = 0;
  message.parts = message.parts.filter(part => {
    const keep = part.type === 'tool' || part.type === 'permission' || part.type === 'question';
    if (keep) {size += 1;}
    offsets.push(size);
    return keep;
  });
  turn.fragments = turn.fragments.flatMap(fragment => {
    const partStart = offsets[fragment.partStart];
    const partEnd = offsets[fragment.partEnd];
    if (partStart === undefined || partEnd === undefined || partEnd <= partStart) {return [];}
    const action = {...fragment, partStart, partEnd};
    delete action.phase;
    return [action];
  });
  turn.replaced = true;
}
