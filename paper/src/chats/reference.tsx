// Extracted from the supplied r053-paper/src. Keep the approved objects and
// templates here. Attribute spelling and event bindings are for React. No
// review switches, example conversations, sample files, or scripted runs.
import { Icon } from '../core'

// js/chat53.js, decision cards, result file kinds and sidebar state marks
export const KIND = {
    command: { eyebrow: 'Needs your decision', acts: [['deny', 'Deny', 'ghost', 'N'], ['once', 'Allow once', 'fill', '↵']] },
    file: { eyebrow: 'Needs your decision', acts: [['deny', 'Deny', 'ghost', 'N'], ['once', 'Allow once', 'fill', '↵']] },
    plan: { eyebrow: 'Needs your decision', acts: [['deny', 'Keep planning', 'ghost', 'N'], ['once', 'Start', 'fill', '↵']] },
    tool: { eyebrow: 'Needs your decision', acts: [['deny', 'Deny', 'ghost', 'N'], ['chat', 'Allow in this chat', 'line'], ['once', 'Allow once', 'fill', '↵']] },
    grant: { eyebrow: 'Needs your decision', acts: [['deny', 'Deny', 'ghost', 'N'], ['chat', 'Allow in this chat', 'fill', '↵']] },
  } as const;
export const RF_KIND = { csv: 'Table', png: 'Chart', ics: 'Calendar', md: 'Text', json: 'Data' } as const;
export const WORD = { answering: 'Working', waiting: 'Needs you', new: 'New answer' } as const;
export const clock = (n: number) => (n < 60 ? `${n} s` : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`);
export const TAGS = { once: ['Allowed once', 'ok'], chat: ['Allowed in this chat', 'ok'], deny: ['Denied', 'danger'] } as const;

// js/chat.js, chatMain()
export function ChatActions({find, overview, exportChat}: {
  find: () => void; overview: () => void; exportChat: () => void
}) {
  return <>
    <button type="button" onClick={find} className="ib" data-act="find" data-tip="Find in chat" data-tip-pos="below" aria-label="Find in chat"><Icon name="search" /></button>
    <button type="button" onClick={overview} className="ib" data-act="overview" data-tip="Chat overview" data-tip-pos="below" aria-label="Chat overview"><Icon name="align-left" /></button>
    <button type="button" onClick={exportChat} className="ib" data-act="export" data-tip="Export" data-tip-pos="below" aria-label="Export"><Icon name="share" /></button>
  </>
}

// js/chat.js, answerActsHTML(), with the Save to wiki action from r054 J1.
export function AnswerActions({i, copy, retry, wiki}: {
  i: number; copy: () => void; retry?: () => void; wiki?: (anchor: HTMLElement) => void
}) {
  return <div className="msg__row">
    <button type="button" onClick={copy} className="ib sm" data-act="copy-a" data-i={i} data-tip="Copy" aria-label="Copy answer"><Icon name="copy" /></button>
    {retry && <button type="button" onClick={retry} className="ib sm" data-act="retry" data-i={i} data-tip="Retry" aria-label="Retry"><Icon name="rotate-ccw" /></button>}
    {wiki && <button type="button" onClick={event => wiki(event.currentTarget)} className="ib sm" data-act="save-answer" data-tip="Save to wiki" aria-label="Save to wiki"><Icon name="bookmark-plus" /></button>}
  </div>
}

// js/focus.js, select → pin
export function PinActions({choose}: {choose: (action?: "explain" | "where") => void}) {
  return <>
    <button type="button" onClick={() => choose()} data-sel="pin"><Icon name="focus" />Focus on this</button><i></i>
    <button type="button" onClick={() => choose('explain')} data-sel="explain"><Icon name="circle-help" />Explain</button>
    <button type="button" onClick={() => choose('where')} data-sel="where"><Icon name="quote" />Where from?</button>
  </>
}

// Clean Google/Material progress ring during active work and quiet dot when waiting.
export function WorkMark({ small, waiting }: { small?: boolean; waiting?: boolean }) {
  if (waiting) {
    return <span className={'w54-wait' + (small ? ' sm' : '')} aria-hidden="true"><i /></span>
  }
  return <span className={'g-work' + (small ? ' sm' : '')} aria-hidden="true"><Icon name="loader-circle" className="spin" /></span>
}
