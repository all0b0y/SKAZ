import type { CSSProperties } from 'react';
import { FileDrop } from '../paper/FileDrop';
import { Perches } from '../home/Animals';
import { PaperSymbols } from '../paper/Icon';
import { SettingsModal } from '../settings/SettingsModal';
import { useMotionLevel } from '../ui/motionLevel';
import { TabsHost } from './TitleBar';
import '../paper/effects.js';
import { useEffect, useRef, useState } from 'react';
import { usePrefs, useServices, useUi } from '../state/context';
import { RIGHT_MIN, SIDE_MIN } from '../state/prefs';
import { AllMaterials } from '../materials/AllMaterials';
import { ExploreSection } from '../explore';
import { ChatCenter } from './ChatCenter';
import { NotificationsFeed } from '../notifications/Feed';
import { DocPanel } from './DocPanel';
import { computeLayout, resizeLimits } from './layout';
import { Rail } from './Rail';
import { Resizer } from './Resizer';
import { SidePanel } from './SidePanel';
import { TitleBar } from './TitleBar';
import { useStartList } from '../fx/listEntrance';
import { useReaderCloseFocus } from '../document/readerSurface041/useReaderFocus';
import '../document/readerSurface041/readerOverlays.css';

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setWidth(window.innerWidth);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, []);
  return width;
}

/** Preferred width of the graph panel. */
const GRAPH_W = 560;

/**
 * Window shell (decision 13): title bar, icon rail, collapsible left panel, chat in the centre,
 * document panel on the right only when something is open. Title bar, rail and side panel are one
 * ground; the centre and the document panel are inset sheets with gutters between them, where the
 * resizers live (DESIGN-SYSTEM.md decision 24 «Windows»). Header heights are fixed; the rail
 * and the composer do not move when sections or panels change. "All materials" takes the centre
 * instead of the chat (decision 25); the right panel shows a page, a material, the graph or the
 * live recording (see state/document.ts).
 */
export function Shell() {
  const { prefs } = useServices();
  const [tabHost, setTabHost] = useState<HTMLDivElement | null>(null);
  const settings = useUi((s) => s.settingsOpen);
  const motion = useMotionLevel();
  const sideOpen = usePrefs((s) => s.sideOpen);
  const section = usePrefs((s) => s.section);
  const sideWidth = usePrefs((s) => s.sideWidth);
  const rightWidth = usePrefs((s) => s.rightWidth);
  const right = useUi((s) => s.right);
  const center = useUi((s) => s.center);
  const docExpanded = useUi((s) => s.docExpanded);
  useEffect(() => {
    const root = document.documentElement;
    let timer: number | undefined;
    let lastMove = performance.now();
    const sync = () => {
      window.clearTimeout(timer);
      timer = undefined;
      const remaining = lastMove + 45_000 - performance.now();
      const idle = document.hidden || !document.hasFocus() || remaining <= 0;
      root.toggleAttribute('data-idle', idle);
      if (!idle) { timer = window.setTimeout(sync, remaining); }
    };
    const move = () => {
      lastMove = performance.now();
      if (timer === undefined) { sync(); }
    };
    sync();
    document.addEventListener('pointermove', move, { passive: true });
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('blur', sync);
    window.addEventListener('focus', sync);
    return () => {
      window.clearTimeout(timer);
      root.removeAttribute('data-idle');
      document.removeEventListener('pointermove', move);
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('blur', sync);
      window.removeEventListener('focus', sync);
    };
  }, []);
  const windowWidth = useWindowWidth();
  const compact = windowWidth <= 680;
  const [navigation, setNavigation] = useState({ compact, right, center, open: false });
  const currentNavigation = navigation.compact === compact && navigation.right === right && navigation.center === center;
  if (!currentNavigation) { setNavigation({ compact, right, center, open: false }); }
  const navigationOpen = currentNavigation && navigation.open;
  const setNavigationOpen = (open: boolean) => setNavigation({ compact, right, center, open });
  const mobileSide = compact && navigationOpen;
  const appRef = useRef<HTMLDivElement>(null);
  useReaderCloseFocus(appRef, right);

  const isExplore = section === 'explore';
  const inbox = section === 'notifications';
  // The graph asks for a wide panel (v4/v5); it still yields to the centre minimum.
  const wanted = right?.kind === 'graph' ? Math.max(rightWidth, GRAPH_W) : rightWidth;
  const wikiSheet = section === 'wiki' && (right?.kind === 'wikifile' || right?.kind === 'graph' ||
    (right?.kind === 'doc' && right.target.type === 'page'));
  const layout = computeLayout({
    windowWidth, sideOpen: !compact && sideOpen, sideWidth, docOpen: right !== null, docExpanded: docExpanded || compact || wikiSheet, rightWidth: wanted,
  });
  const { sideMax, rightMax } = resizeLimits(windowWidth, layout);
  // AnimatedList (FIX2 S-H1): only the side list shown when the app opens may stagger in.
  useStartList(layout.side > 0 ? section : null);

  return (
    <div className="kb-app kb-reader-finish" ref={appRef} data-motion={motion}
      data-section={settings ? 'settings' : section} data-side={mobileSide || layout.side || settings ? 'open' : 'closed'}
      data-aside={!settings && !mobileSide && right && layout.centerVisible ? 'open' : 'closed'}
      style={{ '--side-w': mobileSide ? 'calc(100vw - 60px)' : `${(layout.side || sideWidth) + 8}px`,
        '--aside-w': `${(layout.right ?? 0) + 8}px` } as CSSProperties}>
      <PaperSymbols />
      <Perches />
      <FileDrop />
      <TitleBar tabRef={setTabHost} compactSide={compact ? { open: mobileSide, toggle: () => setNavigationOpen(!mobileSide) } : undefined} />
      <div className="kb-body">
        <Rail onSection={compact ? () => setNavigationOpen(true) : undefined} />
        {settings && <SettingsModal />}
        {!settings && <>
        {mobileSide && <SidePanel width={windowWidth - 68} onNavigate={() => setNavigationOpen(false)} />}
        {layout.side > 0 && (
          <>
            <SidePanel width={layout.side} />
            <Resizer
              label="Resize side panel"
              controls="kb-side"
              value={layout.side}
              min={SIDE_MIN}
              max={sideMax}
              direction={1}
              onChange={(px) => prefs.getState().setSideWidth(px)}
            />
          </>
        )}
        </>}
        <main className="kb-main" hidden={settings || mobileSide || !layout.centerVisible}>
          <div className="view">
          <TabsHost.Provider value={tabHost}>
        <ChatCenter hidden={settings || mobileSide || !layout.centerVisible || center === 'materials' || isExplore || inbox} />
        {inbox && !mobileSide && layout.centerVisible && <section className="pg kb-inbox" aria-label="Notifications">
          <NotificationsFeed />
        </section>}
        {!isExplore && !inbox && center === 'materials' && <AllMaterials hidden={mobileSide || !layout.centerVisible} />}
        {isExplore && <ExploreSection hidden={mobileSide || !layout.centerVisible} />}
          </TabsHost.Provider>
          </div>
        </main>
        {right !== null && !settings && !mobileSide && (
          <>
            {layout.right !== null && (
              <Resizer
                label="Resize document panel"
                controls="kb-doc"
                value={layout.right}
                min={RIGHT_MIN}
                max={rightMax}
                direction={-1}
                onChange={(px) => prefs.getState().setRightWidth(px)}
              />
            )}
            <DocPanel view={right} expanded={docExpanded || compact || wikiSheet} width={layout.right ?? 0} />
          </>
        )}
      </div>
    </div>
  );
}
