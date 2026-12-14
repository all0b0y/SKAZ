import { Dropdown } from '../paper/Dropdown';
import { PaperIcon } from '../paper/Icon';
import { useFolderDirectory, useFolderById } from '../library/folderDirectory';
import { PageControls } from '../ui/cursorPage';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { listInputDevices, browserDiscovery } from '../../audio/devices';
import { Button, Icon, Popover, Segmented, Spinner, Switch, useIconPlayHold } from '../ui';
import { Tooltip } from '../ui/Tooltip';
import { formatTime } from '../library/materialMeta';
import { NameField } from '../library/NameField';
import { languageName } from '../material/MaterialView';
import { useLibrary, useRecording, useServices, useSettings, useUi } from '../state/context';
import { isLive } from './recordingStore';
import type { LiveView, RecErrorWhen, RecOptions } from './recordingStore';
import { speechServiceName } from './connection';
import { PaperControls } from '../ui/Controls';
import { StippleRing } from '../fx/stipple/StippleWork';
import { useMotionLevel } from '../ui/motionLevel';
import { useVoicePill } from './voicePill';
import type { PillShape } from './voicePill';

const TARGETS = ['en', 'ru', 'de', 'fr', 'es', 'it', 'pt', 'uk', 'zh', 'ja'];
const VIEW_OPTIONS: ReadonlyArray<{ value: LiveView; label: string }> = [
  { value: 'original', label: 'Original' },
  { value: 'translation', label: 'Translation' },
  { value: 'both', label: 'Both' },
];

const COLS = 13, ROWS = 4;

function Meter({ paused }: { paused: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const bars = useRecording((s) => s.bars);
  const motion = useMotionLevel();
  const history = useRef(new Float32Array(COLS));
  const levels = useRef(new Float32Array(COLS));
  const last = useRef(-Infinity);
  useLayoutEffect(() => {
    const cv = canvas.current;
    const now = performance.now();
    if (!cv || document.hidden) { return; }
    if (!paused && bars[2] && now - last.current <= (motion === 'full' ? 60 : 400)) { return; }
    last.current = bars[2] ? now : -Infinity;
    const ctx = cv.getContext('2d');
    if (!ctx) { return; }
    // Use the last thirteen microphone samples in place of the demo oscillator.
    const samples = history.current;
    if (paused || !bars[2]) {
      samples.fill(0);
      levels.current.fill(0);
    } else {
      samples.copyWithin(0, 1);
      samples[COLS - 1] = bars[2];
    }
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.fillStyle = getComputedStyle(cv).color;
    for (let c = 0; c < COLS; c++) {
      levels.current[c] = (levels.current[c] ?? 0) * 0.7 + (samples[c] ?? 0) * 0.3;
      const lit = Math.round(levels.current[c]! * ROWS);
      for (let r = 0; r < ROWS; r++) {
        ctx.globalAlpha = ROWS - 1 - r < lit ? 1 : 0.22;
        ctx.beginPath();
        ctx.arc(c * 5 + 2.5, r * 5 + 2.5, 1.35, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }, [bars, motion, paused]);
  return <canvas ref={canvas} className="rec-meter" width={COLS * 5} height={ROWS * 5}
    data-levels={bars.join(',')} aria-hidden="true" />;
}

function RecordMenu({ onStart, close, children }: {
  onStart?: () => void; close: () => void; children?: React.ReactNode;
}) {
  const { recording, library, bridge, ui } = useServices();
  const [moving, setMoving] = useState(false);
  const active = !onStart;
  const directory = useFolderDirectory();
  const folders = directory.rows;
  const options = useRecording((s) => s.options);
  const [devices, setDevices] = useState<Array<MediaDeviceInfo> | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const supported = bridge.systemAudioSupported === true;
  const savedFolder = useFolderById(options.folderId);
  const languages = useSettings((s) => s.speech.value?.languages);

  useEffect(() => {
    if (active) { return; }
    let live = true;
    const devices = typeof navigator.mediaDevices?.enumerateDevices === 'function'
      ? listInputDevices(browserDiscovery) : Promise.resolve([]);
    devices.then((list) => { if (live) { setDevices(list); } }, () => { if (live) { setDevices([]); } });
    return () => { live = false; };
  }, [active]);

  const set = async (patch: Partial<RecOptions>) => {
    setMoving(true);
    try {
      const message = await recording.getState().setOptions(patch);
      setError(message);
      const folder = folders.find((f) => f.id === patch.folderId);
      if (active && !message && folder) {
        close();
        ui.getState().showToast({ text: `This recording now goes to «${folder.name}»` });
      }
    } finally { setMoving(false); }
  };

  return (
    <PaperControls.Provider value={true}>
    <div className="recp">
      <div className="pop__sec">{active ? 'This recording goes to' : 'Save recordings to'}</div>
      <div role="radiogroup" aria-label="Folder for the recording" className="recp__folders">
        {folders.map((f) => (
          <button key={f.id} type="button" role="radio" aria-checked={options.folderId === f.id}
            className="recp__f" disabled={moving}
            onClick={() => void set({ folderId: f.id })}>
            <i className="recp__radio" aria-hidden="true" />
            <span className="t">{f.name}</span>
            <small className="tnum" aria-hidden="true">{f.material_count}</small>
          </button>
        ))}
        {creating ? (
          <NameField label="New folder name" placeholder="Folder name"
            onSubmit={async (name) => {
              const result = await library.getState().createFolder(name);
              if (result.ok) { void set({ folderId: result.value.id }); }
              return result;
            }}
            onDone={() => setCreating(false)} />
        ) : (
          <button type="button" className="recp__f recp__new" onClick={() => setCreating(true)}>
            <PaperIcon name="plus" /><span className="t">New folder…</span>
          </button>
        )}
      </div>
      <PageControls label="Recording folders" page={directory} />
      {error && <p className="kb-inline-error" role="alert">{error}</p>}
      {children}
      {onStart && <>
        <div className="pop__sec">Sound</div>
        <div className="recp__row">
          <PaperIcon name="mic" />
          <span className="t">Microphone
            <Dropdown label="Microphone" value={options.deviceId} onChange={(deviceId) => void set({ deviceId })}
              options={[{ value: '', label: 'System default microphone' }, ...(devices ?? []).map((d, i) =>
                ({ value: d.deviceId, label: d.label || `Microphone ${i + 1}` }))]} />
          </span>
        </div>
        <div className="recp__row">
          <PaperIcon name="volume-2" />
          <span className="t">Computer audio
            <small>{supported ? 'Zoom, videos, lectures in the browser' : 'Not available on this device'}</small>
          </span>
          {supported && <Switch label="Computer sound" checked={options.systemAudio} onChange={(v) => void set({ systemAudio: v })} />}
        </div>
        <div className="recp__row">
          <PaperIcon name="globe" />
          <span className="t">Live translation
            {options.mode === 'transcription' && <small>Off — the transcript stays in the spoken language</small>}
          </span>
          <Switch label="Live translation" checked={options.mode === 'translation'}
            onChange={(v) => void set({ mode: v ? 'translation' : 'transcription' })} />
        </div>
        {options.mode === 'translation' && (
          <div className="recp__row">
            <span className="t">Translate into</span>
            <Dropdown label="Translate into" value={options.target} onChange={(target) => void set({ target })}
              options={TARGETS.map((value) => ({ value, label: languageName(value) }))} />
          </div>
        )}
        <div className="recp__row">
          <PaperIcon name="audio-lines" />
          <span className="t">Speech language<small>Auto{languages?.length ? ' · ' + languages.map(languageName).join(', ') : ''}</small></span>
        </div>
        <div className="recp__foot">
          {savedFolder && <span>Into <b className="recp__into">{savedFolder.name}</b></span>}
          <button className="btn fill sm" type="button" aria-label="Start recording" disabled={moving}
            onClick={() => { close(); onStart(); }}><PaperIcon name="mic" />Record</button>
        </div>
      </>}
    </div>
    </PaperControls.Provider>
  );
}

/** The error window's title: what didn't happen, in this situation. */
const ERROR_TITLE: Record<RecErrorWhen, string> = {
  start: 'Recording didn’t start',
  resume: 'Recording didn’t resume',
  continue: 'Recording didn’t continue',
  'stop-unsaved': 'Some audio isn’t saved yet',
  'stop-unconfirmed': 'The end of the recording isn’t confirmed',
};

/**
 * Why Record / Resume / Continue didn't work, or what a Stop couldn't confirm. A capture permission
 * problem offers the fixed System Settings pane that fixes it (macOS; the old "Open System Settings").
 */
function StartErrorPopover({ anchorRef }: { anchorRef: RefObject<HTMLButtonElement | null> }) {
  const { recording, bridge } = useServices();
  const startError = useRecording((s) => s.startError);
  const when = useRecording((s) => s.startErrorWhen);
  const permission = useRecording((s) => s.startPermission);
  const [settings, setSettings] = useState<{ error: string | null; opened: boolean | null }>({ error: startError, opened: null });
  if (settings.error !== startError) { setSettings({ error: startError, opened: null }); }
  const openSettings = bridge.openSystemAudioSettings;
  const close = () => recording.getState().clearStartError();
  const title = ERROR_TITLE[when ?? 'start'];
  return (
    <Popover open={startError !== null} onClose={close} anchorRef={anchorRef}
      label={title} placement="bottom-end" autoFocus={false} width={300}>
      <div className="kb-recerr" role="alert">
        <Icon name="warning" size={16} />
        <div className="kb-recerr__body">
          <p className="kb-recerr__title">{title}</p>
          <p>{startError}</p>
        </div>
        <div className="kb-recerr__actions">
          {permission && openSettings && (
            <Button size="sm" variant="outline" icon="settings"
              onClick={() => void openSettings.call(bridge, permission).catch(() => false).then((opened) => {
                setSettings((current) => current.error === startError ? { error: startError, opened } : current);
              })}>
              Open System Settings
            </Button>
          )}
          <Button size="sm" variant="quiet" onClick={close}>OK</Button>
        </div>
        {settings.opened === false && <p className="kb-inline-error kb-inline-error--flat">System Settings couldn’t be opened. Open it from the Apple menu.</p>}
      </div>
    </Popover>
  );
}

/**
 * Title-bar recording control: "Record | Folder ▾" → capsule "▮▮▮ 12:41 | Folder" (decisions 26–28).
 * One slot holds every phase, so the pill can swell into the capsule and back (VoicePill, stage 6).
 */
export function RecordControls() {
  const phase = useRecording((s) => s.phase);
  const level = useMotionLevel();
  const slot = useRef<HTMLSpanElement | null>(null);
  const shape: PillShape = phase === 'finishing' ? 'finishing' : isLive(phase) ? 'live' : 'idle';
  useVoicePill(slot, shape, level);
  return <span className="kb-voicepill" ref={slot}><RecordBody /></span>;
}

function RecordBody() {
  const { recording } = useServices();
  const phase = useRecording((s) => s.phase);
  const elapsed = useRecording((s) => s.elapsedMs);
  const options = useRecording((s) => s.options);
  const loaded = useRecording((s) => s.optionsLoaded);
  const view = useRecording((s) => s.view);
  const materialId = useRecording((s) => s.materialId);
  const stream = useRecording((s) => s.stream);
  const provider = useRecording((s) => s.provider);
  const folders = useLibrary((s) => s.folders);
  const library = useLibrary((s) => s.library);
  const openLive = useUi((s) => s.openLive);
  const right = useUi((s) => s.right);
  const [menuOpen, setMenuOpen] = useState(false);
  const [row, setRowState] = useState({ open: false, autoFocus: false });
  const rowOpen = row.open;
  // Feedback motion (animated-icons spec): the mic moves when a recording starts; the spinner waits for it.
  const mic = useIconPlayHold();
  // The control row's truth for event handlers: a hover and a click can arrive before React
  // re-renders, so handlers read these refs, never the `rowOpen` of their render.
  const rowOpenNow = useRef(false);
  const rowByHover = useRef(false);
  const hoverTimer = useRef<number | undefined>(undefined);
  const setRow = (open: boolean, byHover = false) => {
    rowOpenNow.current = open;
    rowByHover.current = open && byHover;
    setRowState({ open, autoFocus: open && !byHover });
  };
  const recordRef = useRef<HTMLButtonElement | null>(null);
  const folderRef = useRef<HTMLButtonElement | null>(null);
  const capsuleRef = useRef<HTMLButtonElement | null>(null);
  const ready = library?.state === 'ready';

  useEffect(() => { if (ready && !loaded) { void recording.getState().loadOptions(); } }, [ready, loaded, recording]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  const selectedFolder = useFolderById(options.folderId);
  const folderName = selectedFolder?.name ?? (options.folderId ? 'Folder' : folders.find((f) => f.system)?.name ?? 'Inbox');
  const start = () => { void recording.getState().start(); };
  const startFromButton = () => { mic.replay(); start(); };

  const live = isLive(phase);
  const paused = phase === 'paused' || phase === 'pausing';
  const reconnecting = phase === 'recording' && stream === 'reconnecting';
  // A recording that ends (Stop, failure) leaves no row behind for the next one.
  if (!live && rowOpen) { setRowState({ open: false, autoFocus: false }); }
  useLayoutEffect(() => {
    if (!live) { window.clearTimeout(hoverTimer.current); rowOpenNow.current = false; rowByHover.current = false; }
  }, [live]);

  if (phase === 'finishing') {
    return (
      <span className="kb-pill kb-pill--status" role="status" data-testid="record-capsule">
        <Spinner label="Finishing transcript" size="sm" />Finishing transcript…
      </span>
    );
  }

  if (live) {
    const hoverOpen = () => { window.clearTimeout(hoverTimer.current); if (!rowOpenNow.current) { setRow(true, true); } };
    const hoverClose = () => {
      window.clearTimeout(hoverTimer.current);
      if (rowByHover.current) { hoverTimer.current = window.setTimeout(() => { if (rowByHover.current) { setRow(false); } }, 350); }
    };
    return (
      <span className="kb-rec" id="kb-rec" data-state={paused ? 'paused' : 'on'} data-testid="record-capsule">
        <span className="rec-live" role="group" aria-label="Recording">
          <i className="rec-dot" aria-hidden="true" />
          <Meter paused={paused} />
          <span className="rec-clock tnum" role="timer" aria-live="off">{formatTime(elapsed)}</span>
          <button ref={capsuleRef} type="button" className="rec-to" onMouseEnter={hoverOpen} onMouseLeave={hoverClose}
          aria-haspopup="dialog"
          aria-expanded={rowOpen}
          aria-label={`${paused ? 'Paused' : 'Recording'} ${formatTime(elapsed)}, folder ${folderName}${reconnecting ? `, reconnecting to ${speechServiceName(provider)}` : ''}. Recording controls`}
          onClick={() => {
            window.clearTimeout(hoverTimer.current);
            // Opened by hovering: a click pins it open instead of closing it under the pointer.
            if (rowOpenNow.current && rowByHover.current) { setRow(true); return; }
            setRow(!rowOpenNow.current);
          }}
        >
          <span className="t">{reconnecting ? 'Reconnecting…' : folderName}</span>
          <PaperIcon name="chevron-down" />
          </button>
          <Tooltip text={paused ? 'Resume' : 'Pause'}>
            <button type="button" className="rec-ib" aria-label={paused ? 'Resume' : 'Pause recording'}
              disabled={paused ? phase !== 'paused' : phase !== 'recording'}
              onClick={() => void (paused ? recording.getState().resume() : recording.getState().pause())}>
              <PaperIcon name={paused ? 'play' : 'pause'} />
            </button>
          </Tooltip>
          <Tooltip text="Stop and save">
            <button type="button" className="rec-ib rec-stop" aria-label="Stop recording"
              onClick={() => { setRow(false); void recording.getState().stop(); }}><PaperIcon name="square" /></button>
          </Tooltip>
        </span>
        <StartErrorPopover anchorRef={capsuleRef} />
        <Popover open={rowOpen} onClose={() => setRow(false)} anchorRef={capsuleRef} label="Recording controls"
          placement="bottom-end" className="recw" width={330} autoFocus={row.autoFocus}>
          <div onMouseEnter={hoverOpen} onMouseLeave={hoverClose}>
            <RecordMenu close={() => setRow(false)}>
              <div className="recp__row">
                <Segmented label="Show" size="sm" value={view} options={VIEW_OPTIONS} onChange={(v) => recording.getState().setView(v)} />
                {materialId && right?.kind !== 'live' && (
                  <button className="rec-ib" type="button" aria-label="Show live transcript" onClick={() => openLive(materialId)}>
                    <PaperIcon name="file-text" />
                  </button>
                )}
              </div>
            </RecordMenu>
          </div>
        </Popover>
      </span>
    );
  }

  const disabledReason = !ready ? 'Connect the library first' : null;
  return (
    <span className="kb-rec" id="kb-rec" data-state="idle" data-testid="record-capsule">
      <Tooltip text={disabledReason ?? `Record into ${folderName}`} describes>
        <button ref={recordRef} type="button" className="rec-go" aria-label="Start recording" aria-disabled={!ready || phase === 'starting' || undefined}
          onClick={() => { if (ready && phase === 'idle') { startFromButton(); } }}>
          {phase === 'starting' && !mic.held
            ? <StippleRing className="kb-spinner kb-spinner--inline kb-spinner--onfill" />
            : <span className="rec-wave" aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <i key={i} style={{ "--k": i } as React.CSSProperties} />)}</span>}
          <span>Record</span>
        </button>
      </Tooltip>
      <button ref={folderRef} type="button" className="rec-opt" aria-haspopup="dialog" aria-expanded={menuOpen}
        aria-label={`Recording folder and sound: ${folderName}`} aria-disabled={!ready || undefined}
        onClick={() => { if (ready) { setMenuOpen((v) => !v); } }}>
        <span className="t">{folderName}</span>
        <PaperIcon name="chevron-down" />
      </button>
      <Popover open={menuOpen} onClose={() => setMenuOpen(false)} anchorRef={folderRef} label="Recording settings"
        placement="bottom-end" className="recw" width={330}>
        <RecordMenu onStart={start} close={() => setMenuOpen(false)} />
      </Popover>
      <StartErrorPopover anchorRef={recordRef} />
    </span>
  );
}
