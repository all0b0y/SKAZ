import { useId } from 'react';
import type { KbPartialWiki } from '../../api/kb/types.gen';
import { SourceMarks, SourcesProvider } from '../cite/SourceMarks';
import { indexSources } from '../cite/sources';
import { ClaimLabel } from '../wiki/ClaimLabel';

/** A stopped run's verified blocks, not a Wiki page and not a place to edit or save one. */
export function PartialWikiResult({ blocks }: KbPartialWiki) {
  const titleId = useId();
  const sources = indexSources(blocks.flatMap((block) => block.citations));
  return (
    <section className="kb-partial-wiki" aria-labelledby={titleId}>
      <h3 id={titleId}>Incomplete Wiki result</h3>
      <p className="kb-muted">Only verified blocks are shown. Other parts of the material may not have been processed. Any previously finished Wiki is unchanged.</p>
      <SourcesProvider index={sources}>
        {blocks.map((block) => (
          <div className="kb-partial-wiki__block" key={block.id}>
            <ClaimLabel kind={block.kind} />
            {block.section && <h4>{block.section}</h4>}
            <p>{block.text}<SourceMarks citations={block.citations} /></p>
          </div>
        ))}
      </SourcesProvider>
    </section>
  );
}
