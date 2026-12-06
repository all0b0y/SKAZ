import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { useStore } from 'zustand';
import { DiagramSelectProvider } from '../../ui/markdown/Diagram';
import type { DiagramSelect } from '../../ui/markdown/Diagram';
import type { AnswerOrigin } from '../answerOrigin';
import { attachSelection } from './items';
import type { Attached } from './items';
import { markDiagram } from './mermaid';
import { diagramId } from './model';
import { createSelectionStore } from './store';
import type { SelectionState, SelectionStore } from './store';

/**
 * P2: one selection per open chat (ChatView provides it; the composer and the answers share it).
 * Elsewhere (a wiki page, the viewer) there is no provider and nothing is selectable.
 */
const StoreContext = createContext<SelectionStore | null>(null);

export function SelectionProvider({ chatId, children }: { chatId: string | null; children: ReactNode }) {
  const [store] = useState(createSelectionStore);
  // Another chat: what was picked in the previous one is gone. A layout effect, so it runs before the
  // composer takes a hand-off that opened this chat (P3-c: «Ask the agent» brings its chip along).
  useLayoutEffect(() => { store.getState().clear(); }, [store, chatId]);
  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}

export function useSelectionStore(): SelectionStore | null {
  return useContext(StoreContext);
}

const NONE: SelectionState = { selection: null, toggle: () => {}, clear: () => {}, set: () => {} };
const noStore = { getState: () => NONE, getInitialState: () => NONE, subscribe: () => () => {} } satisfies Pick<SelectionStore, 'getState' | 'getInitialState' | 'subscribe'>;

/** The current selection (null without a provider). */
export function useSelection() {
  const store = useSelectionStore();
  const selection = useStore(store ?? noStore, (s) => s.selection);
  return { selection, clear: (store ?? noStore).getState().clear };
}

interface AnswerScope { messageId: string; store: SelectionStore }
const AnswerContext = createContext<AnswerScope | null>(null);
/** The answer a part is drawn in (the «Fix in wiki» card needs it for its route). */
const OriginContext = createContext<AnswerOrigin | null>(null);
export const useAnswerId = (): string | null => useContext(OriginContext)?.messageId ?? null;
export function useWritableAnswer(): AnswerOrigin | null {
  const origin = useContext(OriginContext);
  return origin?.clientManaged ? null : origin;
}

/**
 * Wraps one answer's parts: its blocks and diagrams become selectable, addressed by this message's
 * id. Diagrams are drawn by the shared Markdown renderer, so they get the hook through
 * `DiagramSelectProvider` (ui/markdown/Diagram.tsx) rather than knowing about chats.
 */
export function AnswerSelectScope({ origin, children }: { origin: AnswerOrigin; children: ReactNode }) {
  const { messageId } = origin;
  const store = useSelectionStore();
  const scope = useMemo(() => (store ? { messageId, store } : null), [messageId, store]);
  const diagram = useMemo<DiagramSelect | null>(() => (scope ? (host, source) => {
    const svg = host.querySelector('svg');
    if (!svg || !markDiagram(svg, source)) { return () => {}; }
    const blockId = diagramId(source);
    host.setAttribute('data-block-id', blockId); // like every block root: the chip finds it
    const { detach } = attachSelection(host, { message_id: scope.messageId, block_id: blockId, kind: 'diagram', title: null },
      scope.store);
    return () => { detach(); host.removeAttribute('data-block-id'); };
  } : null), [scope]);
  if (!scope) { return <OriginContext.Provider value={origin}>{children}</OriginContext.Provider>; }
  return (
    <OriginContext.Provider value={origin}>
      <AnswerContext.Provider value={scope}>
        <DiagramSelectProvider value={diagram}>{children}</DiagramSelectProvider>
      </AnswerContext.Provider>
    </OriginContext.Provider>
  );
}

/**
 * An answer block's items become selectable (generic: by `data-item-id` under the block's root).
 * Call from the block's root component with its element.
 */
export function useSelectableBlock(ref: RefObject<HTMLElement | null>, blockId: string, title: string | null | undefined): void {
  const scope = useContext(AnswerContext);
  const attached = useRef<Attached | null>(null);
  useEffect(() => {
    const root = ref.current;
    if (!scope || !root) { return undefined; }
    const handle = attachSelection(root, { message_id: scope.messageId, block_id: blockId, kind: 'block', title: title ?? null },
      scope.store);
    attached.current = handle;
    return () => { handle.detach(); attached.current = null; };
  }, [scope, ref, blockId, title]);
  // After every render: items a re-render added get their attributes too.
  useLayoutEffect(() => { attached.current?.sync(); });
}
