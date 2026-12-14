import { AllChats } from '../chat/ChatList';
import { ChatView } from '../chat/ChatView';
import { WikiOverview } from '../wiki/WikiCatalogue';
import { StudyOverview } from '../study/StudyOverview';
import { useUi } from '../state/context';
import './sectionOverview.css';

/**
 * Centre column: the open chat or "All chats" over the whole centre (v16).
 * The chat is hidden, not unmounted, while a list or an expanded document takes the centre, so the
 * message field keeps its text.
 */
export function ChatCenter({ hidden }: { hidden: boolean }) {
  const view = useUi((s) => s.center);
  return (
    <>
      {view === 'allChats' && !hidden && <AllChats />}
      {view === 'wiki' && !hidden && <WikiOverview />}
      {view === 'study' && !hidden && <StudyOverview />}
      <ChatView hidden={hidden || view !== 'chat'} />
    </>
  );
}
