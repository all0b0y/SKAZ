import { useState } from 'react';
import type { KbMessagePart } from '../../api/kb/types.gen';
import { rendererOf } from './blocks/registry';

/** A declaration or a validated item's explicit basis, never a guess from missing citations. */
export function usesGeneralKnowledge(parts: ReadonlyArray<KbMessagePart>): boolean {
  return parts.some((part) => part.type === 'knowledge' || (part.type === 'answer_block'
    && part.state === 'ready' && part.block && rendererOf(part.block).items(part.block).some((item) => item.agent)));
}

export function KnowledgeNotice() {
  const [open, setOpen] = useState(false);
  return (
    <div className="x-note kn53" data-open={open} role="note" aria-label="Using general knowledge">
      <div className="x-note__l">
        <span className="x-note__k">Basis</span>
        <span>Part of this answer is the model’s general knowledge, not your materials.</span>
        <button type="button" className="x-note__a" aria-label="Using general knowledge"
          aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? 'Hide' : 'Why'}</button>
      </div>
      <p className="kn53__more" hidden={!open}>Sentences with a number come from your materials; web results keep their own links. The rest has no source in your library.</p>
    </div>
  );
}
