import { SelectionHeader, SelectionHeaderProvider } from '../ui/listSelection';
import { LibraryPanel } from '../library/LibraryPanel';
import { ChatList } from '../chat/ChatList';
import { IconButton } from '../ui';
import { useServices, useUi } from '../state/context';
import { NotificationRules } from '../notifications/Rules';
import { StudyShelf } from '../study/StudyShelf';
import { GraphSide, WikiSide } from '../wiki/WikiSide';
import { PaperIcon } from '../paper/Icon';
import { transition } from '../paper/transition';
import { useLibrary, usePrefs } from '../state/context';
import type { Section } from '../state/prefs';
import { GUTTER } from './layout';
import { ExploreSide } from '../explore/ExploreSide';

/** A rail section switch crossfades the panel body (opacity only; nothing at calm or off). */
export const SECTION_FADE_MS = 140;

const TITLES: Record<Section, string> = {
  chats: 'Chats',
  materials: 'Materials',
  wiki: 'Wiki',
  explore: 'Explore',
  study: 'Study',
  graph: 'Graph',
  notifications: 'Notifications',
};

/**
 * Expandable left panel. Its header keeps one height for every section. `width` is the column; the
 * pane's box also takes the gutter to its right (FIX1 S1), where the side resizer sits and the open
 * chat's bridge runs to the centre sheet. The graph has no rail
 * item (v39): it opens from the Wiki section; `graph` stays a section only for a saved choice.
 */
export function SidePanel({ width, onNavigate }: { width: number; onNavigate?: () => void }) {
  const { chats, ui } = useServices();
  const section = usePrefs((s) => s.section);
  const libraryReady = useLibrary((s) => s.library?.state === 'ready');
  const catalog = useUi((s) => s.center === 'materials');
  const folderId = useLibrary((s) => catalog ? s.catalogFolder : s.openFolderId);
  return (
    <SelectionHeaderProvider>
    <section id="kb-side" className="kb-side" data-selection-surface="" data-pane="side"
      aria-label={section === 'notifications' ? 'Notification options' : TITLES[section]} style={{ width: width + GUTTER }}>
      <div className="kb-side__in">
      <SelectionHeader className="sd-head" heading={<h2>{TITLES[section]}</h2>}>
        {section === 'materials' && <IconButton icon="plus" label="Add material" size="sm"
          aria-haspopup="dialog" disabled={!libraryReady}
          onClick={() => ui.getState().setAddMaterialOpen(true, folderId ? { folderId, files: [], unreadable: 0 } : undefined)} />}
        {section === 'chats' && <button className="ib" aria-label="New chat" onClick={() => void transition(() => {
          ui.getState().showCenter('chat'); chats.getState().open(null); onNavigate?.();
        })}><PaperIcon name="square-pen" /></button>}
      </SelectionHeader>
      {section === 'chats' ? <ChatList onNavigate={onNavigate} /> :
      <div className="kb-side__body" data-section={section}>
        {section === 'materials' && <LibraryPanel />}
        {section === 'wiki' && <WikiSide />}
        {section === 'explore' && <ExploreSide />}
        {section === 'study' && <StudyShelf />}
        {section === 'graph' && <GraphSide />}
        {section === 'notifications' && <NotificationRules onNavigate={onNavigate} />}
      </div>}
      </div>
    </section>
    </SelectionHeaderProvider>
  );
}
