import { Icon, IconButton } from '../ui';
import { Tooltip } from '../ui/Tooltip';
import { RecordControls } from '../recording/RecordControls';
import { useLibrary, usePrefs, useServices, useUi } from '../state/context';

/**
 * Window title bar (38px, draggable; 80px left for the macOS traffic lights).
 * Holds the panel toggle, the recording control "Record | Folder ▾" (a capsule while recording —
 * the only place that shows a recording is running) and "+ Material".
 */
export function TitleBar({ compactSide }: { compactSide?: { open: boolean; toggle: () => void } }) {
  const { prefs } = useServices();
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
      <div className="kb-titlebar__group">
        <IconButton
          // Static glyph that shows the state (close ⇤ while open, open ⇥ while hidden); it does not animate.
          // 13/A: a Hide/Show command, not an on-state indicator — no aria-pressed and no resting fill;
          // the accessible name, the glyph and the tooltip carry the state, hover/focus still tint.
          icon={sideOpen ? 'sidebarClose' : 'sidebarOpen'}
          label={sideOpen ? 'Hide side panel' : 'Show side panel'}
          className="kb-titlebar__panel-toggle"
          aria-controls="kb-side"
          onClick={compactSide?.toggle ?? (() => prefs.getState().set({ sideOpen: !sideOpen }))}
        />
      </div>
      <div className="kb-titlebar__drag" />
      <button type="button" className="kb-find" aria-label="Search or ask" aria-haspopup="dialog"
        onClick={() => search(true)}><Icon name="search" size={14} /><span>Search or ask</span><kbd>⌘K</kbd></button>
      <div className="kb-titlebar__group">
        <RecordControls />
        <Tooltip text={ready ? 'Add files, links or text' : 'Connect the library first'} describes>
          <button type="button" className="kb-pill" aria-disabled={!ready || undefined} data-testid="add-material"
            aria-haspopup="dialog" onClick={() => { if (ready) { setAddOpen(true, folder ? { folderId: folder, files: [], unreadable: 0 } : undefined); } }}>
            <Icon name="plus" size={14} /><span>Material</span>
          </button>
        </Tooltip>
      </div>
    </header>
  );
}
