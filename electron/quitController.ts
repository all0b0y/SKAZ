// Centralized quit/close authorization for the main process. Pure and free of
// Electron imports so the actual event orchestration can be unit-tested.
//
// The bugs this fixes (docs/FRONTEND-FIX-REPORT.md reviews):
//  - before-quit stopped the backend BEFORE the user confirmed, so cancelling
//    Cmd+Q left a live recording UI talking to a dead backend;
//  - quit was allowed the instant a shutdown *started*, so a repeated Cmd+Q
//    during the drain could quit the app before the backend actually stopped;
//  - a rejected stopBackend left an unhandled rejection and a stuck state where
//    the app would never quit.
//
// Guarantees now: the warning dialog always runs BEFORE any shutdown; a cancel
// preserves the running backend; quit reentry is blocked until the shutdown has
// actually SETTLED (resolved or rejected); a rejected stop is handled explicitly
// (reported, then the app still quits) with no unhandled rejection.
//
// Tray (decision 3f′): closing the window may only hide it, so a quit can start while the window is hidden. The
// warning is therefore always preceded by showWindow: a dialog attached to a hidden window is invisible AND
// blocks the main process, which would hang SKAZ unseen.

export interface QuitDeps {
  /** Stop capture and await durable renderer/backend ACKs before shutdown. */
  saveBeforeQuit?: () => Promise<boolean>;
  /** Is there audio worth protecting (recording/draining/failed)? */
  hasUnsentAudio: () => boolean;
  /** Show the blocking warning. Returns true if the user chose to discard + quit. */
  confirmDiscard: () => boolean;
  /** Tear the backend down. Called at most once, only after authorization. */
  stopBackend: () => Promise<void>;
  /** Re-issue the real application quit once shutdown has settled. */
  quit: () => void;
  /** Report a shutdown failure (optional). The app still quits afterwards. */
  onShutdownError?: (error: unknown) => void;
  /** Take the window off the screen at once (the user's 200 ms rule); only when no audio is at risk. */
  hideWindow?: () => void;
  /** Bring the window back, e.g. before the warning about a failed save. */
  showWindow?: () => void;
  /** Start a fresh SKAZ once this process has exited (Electron's app.relaunch). */
  relaunch?: () => void;
  /** Offer an idle window close to the tray. True when it was taken: the window hid and nothing quits. */
  closeToTray?: () => boolean;
}

type Phase = 'idle' | 'saving' | 'draining' | 'settled';

export class QuitController {
  private phase: Phase = 'idle';
  private authorized = false;
  private deciding = false;
  private pending: Promise<void> | null = null;
  private relaunchWanted = false;
  private relaunched = false;

  constructor(private readonly deps: QuitDeps) {}

  get isShuttingDown(): boolean {
    return this.phase === 'saving' || this.phase === 'draining';
  }

  /**
   * A launch arrived (Dock click, a second launch) — wire to 'activate' and 'second-instance'. While running
   * it is not consumed (false: show the window as before). While shutting down the window is already off
   * the screen, so the launch must not be lost: a fresh SKAZ starts only after THIS process — backend
   * included — has exited, because a second backend can't open the database and queue while the old one
   * still holds them. Returns true when consumed.
   */
  onLaunchRequest(): boolean {
    if (this.phase === 'settled') { this.doRelaunch(); return true; }
    if (this.isShuttingDown) { this.relaunchWanted = true; return true; }
    return false;
  }

  /** Wire to app 'before-quit'. Returns true when the caller must preventDefault. */
  onBeforeQuit(): boolean {
    if (this.phase === 'settled') { return false; } // shutdown finished → let the real quit proceed
    if (this.phase === 'saving' || this.phase === 'draining') { return true; }
    if (this.deps.saveBeforeQuit) { this.beginSave(); return true; }
    if (!this.decide()) { return true; } // cancelled or a dialog is open → block, stay alive
    this.beginShutdown();
    return true; // block this quit; we re-issue it once the shutdown settles
  }

  /** Wire to the main window 'close'. Returns true when the caller must preventDefault. */
  onWindowClose(): boolean {
    if (this.phase === 'settled') { return false; }
    if (this.phase === 'saving' || (this.phase === 'draining' && this.deps.saveBeforeQuit)) { return true; }
    if (this.phase === 'draining') { return false; }
    // Only now: a close during a quit above is that quit's own, and must never become a hide.
    if (this.deps.closeToTray?.()) { return true; }
    if (this.deps.saveBeforeQuit) { this.beginSave(); return true; }
    if (!this.deps.hasUnsentAudio()) { return false; } // nothing to protect → allow
    if (!this.decide()) { return true; } // cancelled → block, backend preserved
    this.beginShutdown();
    return true;
  }

  /** Resolves once any in-flight shutdown finishes (test + teardown helper). */
  settled(): Promise<void> {
    return this.pending ?? Promise.resolve();
  }

  // Synchronous authorization gate. Returns true only when quit is allowed.
  private decide(): boolean {
    if (this.authorized) { return true; }
    if (this.deps.hasUnsentAudio()) {
      if (this.deciding) { return false; } // a decision is already in progress → no duplicate dialog
      this.deciding = true;
      this.deps.showWindow?.();
      let discard: boolean;
      try {
        discard = this.deps.confirmDiscard();
      } finally {
        this.deciding = false;
      }
      if (!discard) { return false; } // user kept recording → backend stays running
    }
    this.authorized = true;
    return true;
  }

  private beginSave(): void {
    if (this.phase !== 'idle') { return; }
    this.phase = 'saving';
    // Nothing at risk: the window leaves now; saving and stopping the backend finish unseen.
    const hidden = !this.deps.hasUnsentAudio();
    // At risk it stays on screen as ever, or comes back from the tray for the same reason.
    if (hidden) { this.deps.hideWindow?.(); } else { this.deps.showWindow?.(); }
    this.pending = (async () => {
      let saved = false;
      try { saved = await this.deps.saveBeforeQuit?.() ?? false; } catch { /* explicit discard gate below */ }
      if (!saved) { this.deps.showWindow?.(); }
      if (!saved && !this.deps.confirmDiscard()) {
        this.phase = 'idle';
        this.authorized = false;
        this.relaunchWanted = false; // the user stays: the window is back, nothing to relaunch
        return;
      }
      this.authorized = true;
      this.phase = 'idle';
      this.beginShutdown();
      await this.pending;
    })();
  }

  private beginShutdown(): void {
    if (this.phase !== 'idle') { return; }
    this.phase = 'draining';
    // Invoke stopBackend synchronously (so the drain truly starts now), but wrap
    // it so a synchronous throw becomes a rejection. The chained handler ensures
    // a rejected stop never escapes as an unhandled rejection and never leaves
    // the app stuck mid-drain: report it, then still quit.
    let stopPromise: Promise<void>;
    try {
      stopPromise = Promise.resolve(this.deps.stopBackend());
    } catch (error) {
      stopPromise = Promise.reject(error);
    }
    this.pending = stopPromise.then(
      () => this.finishAndQuit(),
      (error: unknown) => {
        this.deps.onShutdownError?.(error);
        this.finishAndQuit();
      },
    );
  }

  private finishAndQuit(): void {
    this.phase = 'settled';
    // stopBackend has settled: the backend has exited (or was killed after its grace).
    if (this.relaunchWanted) { this.doRelaunch(); }
    this.deps.quit();
  }

  private doRelaunch(): void {
    if (this.relaunched) { return; }
    this.relaunched = true;
    this.deps.relaunch?.();
  }
}
