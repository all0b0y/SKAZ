import type { KbFinding } from '../../api/kb/types.gen';
import type { ExploreClient } from '../api/explore';

export async function openDiscussion(
  explore: Pick<ExploreClient, 'discuss'>,
  finding: KbFinding,
) {
  const discussion = await explore.discuss(finding.id);
  if (discussion.finding_id !== finding.id) { throw new Error('Couldn’t open the chat for this paper.'); }
  const id = discussion.material_id;
  return {
    chatId: discussion.chat_id,
    material: id ? { id, title: finding.work.title } : null,
  };
}
