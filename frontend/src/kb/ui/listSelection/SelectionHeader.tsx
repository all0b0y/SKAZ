import { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';

interface SelectionSurface {
  host: HTMLElement | null;
  setHost: (element: HTMLElement | null) => void;
}

const Context = createContext<SelectionSurface | null>(null);

export function SelectionHeaderProvider({ children }: { children: ReactNode }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const surface = useMemo(() => ({ host, setHost }), [host]);
  return <Context.Provider value={surface}>{children}</Context.Provider>;
}

export function SelectionHeader({ heading, children, ...props }: ComponentPropsWithoutRef<'header'> & { heading?: ReactNode }) {
  const setHost = useContext(Context)?.setHost;
  const attach = useCallback((el: HTMLElement | null) => setHost?.(el?.parentElement ?? null), [setHost]);
  return <header {...props} ref={attach}>{heading}{children}</header>;
}

export const useSelectionHeader = () => useContext(Context);
