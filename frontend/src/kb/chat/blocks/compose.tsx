import { Fragment } from 'react';
import type { KbAnswerBlockPart } from '../../../api/kb/types.gen';
import { AnswerBlock } from './AnswerBlock';
import type { AnyMessagePart } from '../../api/permissions';
import { ArrowDown } from './glyphs';

/**
 * P1 decision 2: blocks of one answer composed — side by side (`beside`, up to 3 in a row) or under
 * each other with a labelled arrow (`link`). Only blocks that follow each other directly (nothing
 * but blank text between) are composed; anything else is drawn as before. The honest subset: an
 * arrow joins two stacked blocks (a row starts after it); a `link` inside a row is not drawn.
 */
export interface AnswerRun { kind: 'answers'; parts: Array<KbAnswerBlockPart> }

const MAX_BESIDE = 3;

type Composable = { kind: string; part?: AnyMessagePart; parts?: never; pieces?: ReadonlyArray<string | number>; slots?: ReadonlyArray<unknown> };

function blank(block: Composable | AnswerRun): boolean {
  return block.kind === 'inline' && 'pieces' in block && (block.slots?.length ?? 0) === 0
    && (block.pieces ?? []).every((piece) => typeof piece === 'string' && !piece.trim());
}

function answerOf(block: Composable | AnswerRun): KbAnswerBlockPart | null {
  return block.kind === 'answer' && 'part' in block && block.part?.type === 'answer_block' ? block.part : null;
}

/** `blocks` with each composed run of answer blocks folded into one {@link AnswerRun}. */
export function composeBlocks<B extends Composable>(blocks: ReadonlyArray<B>): Array<B | AnswerRun> {
  const out: Array<B | AnswerRun> = [];
  for (const block of blocks) {
    const part = answerOf(block);
    if (part && (part.beside || part.link)) {
      let at = out.length - 1;
      for (let candidate = out[at]; candidate && blank(candidate); candidate = out[--at]) { /* skip blank text */ }
      const before = out[at];
      const previousAnswer = before && answerOf(before);
      const prev = before?.kind === 'answers' && before.parts !== undefined ? before
        : previousAnswer ? { kind: 'answers' as const, parts: [previousAnswer] } : null;
      if (prev) {
        out.length = at; // the blank text between goes
        out.push({ kind: 'answers', parts: [...prev.parts, part] });
        continue;
      }
    }
    out.push(block);
  }
  return out;
}

/** The rows of a run: a `beside` block joins the row before it (up to 3), any other starts a row. */
export function blockRows(parts: ReadonlyArray<KbAnswerBlockPart>): Array<Array<KbAnswerBlockPart>> {
  const rows: Array<Array<KbAnswerBlockPart>> = [];
  for (const part of parts) {
    const last = rows.at(-1);
    if (part.beside && last && last.length < MAX_BESIDE) { last.push(part); }
    else { rows.push([part]); }
  }
  return rows;
}

export function AnswerBlocks({ parts }: { parts: ReadonlyArray<KbAnswerBlockPart> }) {
  return (
    <div className="kb-blk-run">
      {blockRows(parts).map((row, i) => {
        const [first] = row;
        if (!first) { return null; }
        return (
          <Fragment key={first.id}>
            {i > 0 && first.link && (
              <div className="kb-blk-link" data-from={rowEnd(parts, first)} data-to={first.id}>
                <ArrowDown />{first.link}
              </div>
            )}
            {row.length === 1 ? <AnswerBlock part={first} /> : (
              <div className="kb-blk-row" data-count={row.length}>
                {row.map((part) => <AnswerBlock key={part.id} part={part} />)}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/** The block an arrow comes from: the one right before `part`. */
function rowEnd(parts: ReadonlyArray<KbAnswerBlockPart>, part: KbAnswerBlockPart): string | undefined {
  const at = parts.indexOf(part);
  return at > 0 ? parts[at - 1]?.id : undefined;
}
