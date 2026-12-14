import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';
import type { KbFolder, KbLibrary, KbMaterialSummary } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import type { KbClient } from '../api/client';
import type { PageCursor } from '../ui/cursorPage';

export type Load = 'idle' | 'loading' | 'ready' | 'error';

/** Result of a user action: success, or the backend's reason to show next to the control. */
export type ActionResult<T = void> = { ok: true; value: T } | { ok: false; error: string };

export type CatalogStatus = 'all' | 'processing' | 'attention' | 'failed';

export interface LibraryData {
  catalogStatus: CatalogStatus;
  catalogFolder: string;
  catalogSearch: string;
  /** `/kb/library` — null until the first answer. */
  library: KbLibrary | null;
  libraryLoad: Load;
  libraryError: string | null;
  folders: Array<KbFolder>;
  folderTotal: number;
  materialTotal: number;
  /** Recent summaries only; folder counters give the total, not this window's length. */
  materials: Array<KbMaterialSummary>;
  contentLoad: Load;
  contentError: string | null;
  /** Folder currently opened in the side panel, its materials from `/kb/materials?folder_id=`. */
  openFolderId: string | null;
  folderMaterials: Array<KbMaterialSummary>;
  folderTrail: Array<PageCursor>;
  folderHasNext: boolean;
  folderLoad: Load;
  folderError: string | null;
  /** Bumped whenever the set of materials may have changed (reload, deletion): other lists re-read on it. */
  revision: number;
  /** Materials known to be deleted in this window: lists with their own copy (All materials) hide them at once. */
  gone: Array<string>;
}

export interface LibraryActions {
  loadLibrary: () => Promise<void>;
  loadContent: () => Promise<void>;
  connect: (path: string | null) => Promise<ActionResult<KbLibrary>>;
  retry: () => Promise<ActionResult<KbLibrary>>;
  createFolder: (name: string) => Promise<ActionResult<KbFolder>>;
  renameFolder: (id: string, name: string) => Promise<ActionResult<KbFolder>>;
  deleteFolder: (id: string) => Promise<ActionResult>;
  openFolder: (id: string | null) => Promise<void>;
  moreInFolder: () => Promise<void>;
  previousInFolder: () => Promise<void>;
  refreshFolder: () => Promise<void>;
  /**
   * A material is gone (deleted from any place, or the backend answered "not found"): drop it from
   * every list now, tell the window (`onForget`: close a panel that shows it), then re-read the lists.
   */
  forgetMaterial: (id: string, options?: { keepPanel?: boolean }) => Promise<void>;
}

export interface LibraryOptions {
  /** Called once per forgotten material, before the lists are re-read. */
  onForget?: (id: string, options: { keepPanel: boolean }) => void;
}

export type LibraryStore = StoreApi<LibraryData & LibraryActions>;

/** While the backend rescans the library (`indexing`), re-read its state this often — one read at a time. */
export const INDEXING_POLL_MS = 1500;
const INDEXING_MAX_BACKOFF_MS = 30_000;

const newestFirst = (a: KbMaterialSummary, b: KbMaterialSummary) => b.created_at.localeCompare(a.created_at);

/** Inbox first, then by name — the order of the side panel. */
export function sortFolders(folders: Array<KbFolder>): Array<KbFolder> {
  return [...folders].sort((a, b) => {
    if (a.system !== b.system) { return a.system ? -1 : 1; }
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

export function createLibraryStore(client: KbClient, options: LibraryOptions = {}): LibraryStore {
  let indexingTimer: ReturnType<typeof setTimeout> | null = null;
  let folderGeneration = 0;
  let contentGeneration = 0;
  return createStore<LibraryData & LibraryActions>()((set, get) => {
    const fetchFolder = async (id: string, trail: Array<PageCursor>) => {
      const gen = ++folderGeneration;
      set({ folderLoad: 'loading', folderError: null });
      try {
        const batch = await client.materialPage({ folder_id: id, limit: 51, ...trail.at(-1) });
        if (gen !== folderGeneration || get().openFolderId !== id) { return; }
        if (trail.length && !batch.length) { await fetchFolder(id, trail.slice(0, -1)); return; }
        set({ folderMaterials: batch.slice(0, 50), folderHasNext: batch.length > 50, folderTrail: trail, folderLoad: 'ready' });
      } catch (error) {
        if (gen === folderGeneration && get().openFolderId === id) { set({ folderLoad: 'error', folderError: errorText(error) }); }
      }
    };
    /**
     * Follow a running scan: the next read starts after the previous answered; content reloads at the
     * end. A failed read waits twice as long each time (up to 30 s), so a backend that is down isn't
     * asked every 1.5 s forever (L4); an answer brings the pace back.
     */
    const followIndexing = (library: KbLibrary, delay = INDEXING_POLL_MS) => {
      if (!library.indexing || indexingTimer) { return; }
      indexingTimer = setTimeout(() => {
        void (async () => {
          let next: KbLibrary;
          try {
            next = await client.library();
          } catch {
            indexingTimer = null;
            followIndexing(library, Math.min(INDEXING_MAX_BACKOFF_MS, delay * 2));
            return;
          }
          indexingTimer = null;
          set({ library: next });
          if (!next.indexing && next.state === 'ready') { await get().loadContent(); }
          followIndexing(next);
        })();
      }, delay);
    };
    return {
      library: null,
      libraryLoad: 'idle',
      libraryError: null,
      folders: [],
      folderTotal: 0, materialTotal: 0,
      catalogStatus: 'all', catalogFolder: '', catalogSearch: '',
      materials: [],
      contentLoad: 'idle',
      contentError: null,
      openFolderId: null,
      folderMaterials: [],
      folderTrail: [],
      folderHasNext: false,
      folderLoad: 'idle',
      folderError: null,
      revision: 0,
      gone: [],

      loadLibrary: async () => {
        set({ libraryLoad: 'loading', libraryError: null });
        try {
          const library = await client.library();
          set({ library, libraryLoad: 'ready' });
          followIndexing(library);
          if (library.state === 'ready') { await get().loadContent(); }
        } catch (error) {
          set({ libraryLoad: 'error', libraryError: errorText(error) });
        }
      },

      loadContent: async () => {
        const gen = ++contentGeneration, root = get().library?.root;
        set({ contentLoad: 'loading', contentError: null });
        try {
          const [folders, materials, totals] = await Promise.all([
            client.folders({ limit: 50 }), client.materialPage({ limit: 50 }), client.call('GET /kb/folders/totals'), get().refreshFolder(),
          ]);
          if (gen !== contentGeneration || root !== get().library?.root) { return; }
          set((s) => ({
            folders, folderTotal: totals.folders ?? 0, materialTotal: totals.materials ?? 0,
            materials: [...materials].sort(newestFirst),
            contentLoad: 'ready',
            revision: s.revision + 1,
          }));
        } catch (error) {
          if (gen !== contentGeneration || root !== get().library?.root) { return; }
          set({ contentLoad: 'error', contentError: errorText(error) });
        }
      },

      forgetMaterial: async (id, { keepPanel = false } = {}) => {
        const gone = [...get().materials, ...get().folderMaterials].find((m) => m.id === id);
        set((s) => ({
          materials: s.materials.filter((m) => m.id !== id),
          folderMaterials: s.folderMaterials.filter((m) => m.id !== id),
          folders: gone ? s.folders.map((f) => (f.id === gone.folder_id ? { ...f, material_count: Math.max(0, f.material_count - 1) } : f)) : s.folders,
          revision: s.revision + 1,
          gone: s.gone.includes(id) ? s.gone : [...s.gone, id],
        }));
        options.onForget?.(id, { keepPanel });
        await get().loadContent();
      },

      connect: async (path) => {
        try {
          const library = await client.connectLibrary(path);
          set({ library, libraryLoad: 'ready', libraryError: null });
          followIndexing(library);
          if (library.state === 'ready') { await get().loadContent(); }
          return { ok: true, value: library };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      retry: async () => {
        try {
          const library = await client.retryLibrary();
          set({ library, libraryLoad: 'ready', libraryError: null });
          followIndexing(library);
          if (library.state === 'ready') { await get().loadContent(); }
          return { ok: true, value: library };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      createFolder: async (name) => {
        try {
          const folder = await client.createFolder(name.trim());
          await get().loadContent();
          return { ok: true, value: folder };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      renameFolder: async (id, name) => {
        try {
          const folder = await client.renameFolder(id, name.trim());
          await get().loadContent();
          return { ok: true, value: folder };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      deleteFolder: async (id) => {
        try {
          await client.deleteFolder(id);
          set({
            folders: get().folders.filter((f) => f.id !== id),
            ...(get().catalogFolder === id && { catalogFolder: '' }),
            ...(get().openFolderId === id && { openFolderId: null, folderMaterials: [] }),
          });
          await get().loadContent();
          return { ok: true, value: undefined };
        } catch (error) {
          return { ok: false, error: errorText(error) };
        }
      },

      openFolder: async (id) => {
        ++folderGeneration;
        set({ openFolderId: id, folderMaterials: [], folderTrail: [], folderHasNext: false, folderLoad: 'idle', folderError: null });
        if (id) { await fetchFolder(id, []); }
      },
      moreInFolder: async () => {
        const s = get(), last = s.folderMaterials.at(-1);
        if (s.openFolderId && s.folderHasNext && last && s.folderLoad !== 'loading') {
          await fetchFolder(s.openFolderId, [...s.folderTrail, { after_key: last.created_at, after_id: last.id }]);
        }
      },
      previousInFolder: async () => {
        const s = get();
        if (s.openFolderId && s.folderTrail.length) { await fetchFolder(s.openFolderId, s.folderTrail.slice(0, -1)); }
      },
      refreshFolder: async () => {
        const s = get();
        if (s.openFolderId) { await fetchFolder(s.openFolderId, s.folderTrail); }
      },
    };
  });
}
