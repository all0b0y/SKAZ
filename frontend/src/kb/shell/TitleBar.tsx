import { createContext, type Ref } from 'react';
import { PaperIcon } from '../paper/Icon';
import { transition } from '../paper/transition';
import { Tooltip } from '../ui/Tooltip';
import { RecordControls } from '../recording/RecordControls';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';

export const TabsHost = createContext<HTMLDivElement | null>(null);

export function TitleBar({ compactSide, tabRef }: {
  compactSide?: { open: boolean; toggle: () => void }; tabRef?: Ref<HTMLDivElement>;
} = {}) {
  const { prefs, chats, ui } = useServices();
  const showChats = usePrefs((s) => s.section === 'chats');
  const settings = useUi((s) => s.settingsOpen);
  const savedOpen = usePrefs((s) => s.sideOpen);
  const sideOpen = compactSide?.open ?? savedOpen;
  const ready = useLibrary((s) => s.library?.state === 'ready');
  const materials = usePrefs((s) => s.section === 'materials');
  const catalog = useUi((s) => s.center === 'materials');
  const folder = useLibrary((s) => materials ? catalog ? s.catalogFolder : s.openFolderId : null);
  const setAddOpen = useUi((s) => s.setAddMaterialOpen);
  const search = useUi((s) => s.setSearchOpen);
  return (
    <header className="kb-titlebar" data-testid="titlebar">
      <div className="kb-lights" aria-hidden="true"><i /><i /><i /></div>
      <button className="ib" aria-label={sideOpen ? 'Hide side panel' : 'Show side panel'} aria-controls="kb-side"
        onClick={compactSide?.toggle ?? (() => prefs.getState().set({ sideOpen: !sideOpen }))}>
        <PaperIcon name="panel-left" />
      </button>
      <div className="kb-titlebar__mid" id="tb-mid">
        {showChats && !settings && <>
          <div ref={tabRef} className="kb-tabs" />
          <button className="ib sm" aria-label="New chat" onClick={() => void transition(() => {
            ui.getState().showCenter('chat');
            chats.getState().open(null);
          })}><PaperIcon name="plus" /></button>
        </>}
      </div>
      <div className="kb-titlebar__right">
        <button type="button" className="kb-find" aria-label="Search or ask" aria-haspopup="dialog"
          onClick={() => search(true)}><PaperIcon name="search" /><span>Search or ask</span><kbd>⌘K</kbd></button>
        <RecordControls />
        <Tooltip text={ready ? 'Add files, links or text' : 'Connect the library first'} describes>
          <button type="button" className="btn sm pill kb-addmat" aria-disabled={!ready || undefined} data-testid="add-material"
            aria-haspopup="dialog" onClick={() => { if (ready) { setAddOpen(true, folder ? { folderId: folder, files: [], unreadable: 0 } : undefined); } }}>
            <PaperIcon name="plus" />Material
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
