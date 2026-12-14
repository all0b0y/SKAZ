import { PaperIcon } from '../paper/Icon';
import { FolderDropdown } from '../library/folderDirectory';
import { useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import { errorText } from '../api/client';
import { FailureFeedback } from '../ui/FailureFeedback';
import { Banner, Button, Icon, IconButton, Modal, Segmented, Switch, TextField } from '../ui';
import { languageName } from '../material/MaterialView';
import { ImportTray } from './ImportTray';
import type { ImportTask } from './ImportTray';
import { useAgents, useLibrary, useRecording, useServices, useSettings, useUi } from '../state/context';
import { agentOf } from '../state/agents';
import type { EngineId } from '../api/names';
import { addedNote, fileItem, isLocalVideo, isSpeech, itemMeta, itemTitle, LOCAL_VIDEO_AUDIO_ONLY_NOTICE, pasteItem, speechBlock, submitItem, wikiDefault } from './addItems';
import type { AddItem, AddOptions, LinkItem } from './addItems';
import type { KbKeys, KbSpeechSettings } from '../../api/kb/types.gen';

const SPOKEN = ['en', 'ru', 'de', 'fr', 'es', 'it', 'pt', 'uk', 'zh', 'ja'];
const NO_LANGUAGES: ReadonlyArray<string> = [];

interface WikiAuto { files: boolean; text: boolean }
const broken = (i: AddItem) => i.type === 'link' && i.error !== null;

/** "+ Material" (v11): drop files, paste a link or any text, choose the folder, add. */
export function AddMaterialModal() {
  const { client, bridge, library, ui, recording } = useServices();
  const phase = useRecording((s) => s.phase);
  const [documents, setDocuments] = useState<Array<ImportTask>>([]);
  const open = useUi((s) => s.addMaterialOpen);
  const setOpen = useUi((s) => s.setAddMaterialOpen);
  const folders = useLibrary((s) => s.folders);
  // The languages the user hears (Settings → Recording & speech) come first in the spoken list.
  const languages = useSettings((s) => s.speech.value?.languages) ?? NO_LANGUAGES;
  const [items, setItems] = useState<Array<AddItem>>([]);
  const [paste, setPaste] = useState('');
  const [folderId, setFolderId] = useState<string>('');
  const [creating, setCreating] = useState(false);
  // 0.3.1 F1: a typed new folder name is made by Add itself — no separate Enter step to forget.
  const [newName, setNewName] = useState('');
  const [folderError, setFolderError] = useState<string | null>(null);
  const [auto, setAuto] = useState<WikiAuto>({ files: true, text: false });
  const [wikiEngine, setWikiEngine] = useState<EngineId | null>(null);
  const [speechSettings, setSpeechSettings] = useState<KbSpeechSettings | null>(null);
  const [keys, setKeys] = useState<KbKeys | null>(null);
  const agents = useAgents((s) => s.agents);
  const openSettings = useUi((s) => s.openSettings);
  const [toWiki, setToWiki] = useState<boolean | null>(null);
  const [language, setLanguage] = useState('');
  const [translate, setTranslate] = useState(false);
  const [imageOcr, setImageOcr] = useState(false);
  const [target, setTarget] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // N2: items whose file / address / DOI is already in the library — answered with that material, not added again;
  // in mode "both" the line tells each part (article, video) as it is (Q1 n2 M1).
  const [already, setAlready] = useState<Record<string, { openId: string; text: string }>>({});
  const [noneAdded, setNoneAdded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dropError, setDropError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const pasteRef = useRef<HTMLTextAreaElement | null>(null);

  const [previousOpen, setPreviousOpen] = useState(open);
  if (previousOpen !== open) {
    setPreviousOpen(open);
    if (open) {
      setItems([]); setPaste(''); setErrors({}); setAlready({}); setNoneAdded(false); setToWiki(null); setDropError(null);
      setLanguage(''); setTranslate(false); setCreating(false); setNewName(''); setFolderError(null);
      setSpeechSettings(null); setKeys(null); setImageOcr(false);
    }
  }

  // Defaults each time it opens: last used folder (decision 16), wiki auto-add (decision 15).
  useEffect(() => {
    if (!open) { return undefined; }
    let active = true;
    queueMicrotask(() => {
      if (!active) { return; }
      // Files dropped on a folder row (0.3.1 F3) come with that folder; otherwise the last used one.
      const preset = ui.getState().addMaterialPreset;
      if (preset) {
        setFolderId(preset.folderId);
        if (preset.files.length) {
          setItems(preset.files.map((f) => fileItem(f.path, f.name, f.size, { selectionId: f.selectionId, sha256: f.sha256 })));
        }
        if (preset.rejected?.length) { setDropError(preset.rejected.join(' ')); }
        else if (preset.unreadable) { setDropError('Some files couldn’t be read from the drop. Choose them on the computer instead.'); }
      } else {
        void client.call('GET /kb/recordings/defaults').then(
          (d) => { if (active) { setFolderId(d.folder_id); } },
          () => { if (active) { setFolderId(library.getState().folders.find((f) => f.system)?.id ?? ''); } },
        );
      }
      void client.call('GET /kb/settings/wiki').then((w) => {
        if (active) { setAuto({ files: w.auto_add_files_links, text: w.auto_add_text }); setWikiEngine(w.wiki_engine); }
      }, () => undefined);
      // QA B6: what audio and video need is checked now, not after Add (one failure at a time).
      void client.call('GET /kb/settings/speech').then((value) => { if (active) { setSpeechSettings(value); } }, () => undefined);
      void client.call('GET /kb/settings/keys').then((value) => { if (active) { setKeys(value); } }, () => undefined);
      void bridge.request<{ translation_target_language?: string }>({ method: 'GET', path: '/settings' })
        .then((r) => { if (active) { setTarget(r.ok ? r.data.translation_target_language ?? null : null); } },
          () => { if (active) { setTarget(null); } });
    });
    return () => { active = false; };
  }, [open, client, bridge, library, ui]);

  // Decision 15: Settings → Wiki give the default; the switch is the user's either way and travels
  // with each add request (the backend adds the material once it is ready, or keeps it out).
  // QA B4 / B19: without a ready wiki agent the default is off, with the reason next to the switch.
  const engine = wikiEngine ?? agents?.default ?? null;
  const agentReady = engine !== null && agentOf(agents, engine)?.state === 'ready';
  const noAgent = agents !== null && !agentReady;
  const wikiOn = toWiki ?? (agentReady && wikiDefault(items, auto));
  const speech = items.some(isSpeech);
  const blocked = speech ? speechBlock(speechSettings, keys) : null;
  const openPlace = () => { if (!blocked) { return; } setOpen(false); openSettings(blocked.section); };
  const firstSpeech = items.find(isSpeech)?.id;

  const classify = (item: LinkItem) => {
    client.call('POST /kb/links/classify', { body: { url: item.url, probe: true } }).then(
      (info) => setItems((list) => list.map((i) => (i.id === item.id ? { ...item, info, classifying: false } : i))),
      (error: unknown) => setItems((list) => list.map((i) => (i.id === item.id ? { ...item, classifying: false, error: errorText(error) } : i))),
    );
  };
  const addPaste = (raw = paste) => {
    const lines = /^https?:\/\//i.test(raw.trim()) ? raw.trim().split(/\s+/) : [raw];
    const added = lines.map(value => pasteItem(value)).filter(item => item !== null);
    if (!added.length) { return; }
    setItems(list => [...list, ...added]);
    setPaste('');
    if (pasteRef.current) { pasteRef.current.style.height = ''; }
    for (const item of added) {
      if (item.type === 'link' && item.classifying) { classify(item); }
    }
  };
  const addFiles = (list: Array<{ path: string; name: string; size: number | null; selectionId?: string; sha256?: string }>) => {
    if (list.length === 0) { return; }
    const replacedIds = items
      .filter((i) => i.type === 'file' && list.some((f) => f.selectionId && f.path === i.path))
      .map((i) => i.id);
    setItems((cur) => {
      const next = [...cur];
      for (const f of list) {
        const existingIndex = next.findIndex((i) => i.type === 'file' && i.path === f.path);
        if (existingIndex >= 0) {
          if (f.selectionId) {
            next[existingIndex] = fileItem(f.path, f.name, f.size, { selectionId: f.selectionId, sha256: f.sha256 });
          }
          continue;
        }
        next.push(fileItem(f.path, f.name, f.size, { selectionId: f.selectionId, sha256: f.sha256 }));
      }
      return next;
    });
    if (replacedIds.length > 0) {
      setErrors((cur) => {
        const next = { ...cur };
        for (const id of replacedIds) { delete next[id]; }
        return next;
      });
      setAlready((cur) => {
        const next = { ...cur };
        for (const id of replacedIds) { delete next[id]; }
        return next;
      });
    }
  };
  const choose = async () => {
    setDropError(null);
    if (bridge.nativeIntake) {
      const batch = await bridge.nativeIntake.chooseMaterialFiles();
      addFiles(batch.accepted.map((a) => ({
        path: a.path,
        name: a.name,
        size: a.size,
        selectionId: a.selectionId,
        sha256: a.sha256,
      })));
      if (batch.rejected.length > 0) {
        setDropError(batch.rejected.map((r) => `${r.name}: ${r.reason}`).join(' '));
      }
      return;
    }
    if (bridge.chooseMaterialFiles) { addFiles(await bridge.chooseMaterialFiles()); return; }
    if (bridge.chooseAudioFile) {
      const one = await bridge.chooseAudioFile();
      if (one) { addFiles([{ path: one.path, name: one.name, size: null }]); }
      return;
    }
    setDropError('Choosing files works in the SKAZ window.');
  };
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    setDropError(null);
    const files = Array.from(e.dataTransfer.files);
    const text = e.dataTransfer.getData('text/plain');
    if (!files.length && text) { setPaste(text); return; }
    if (bridge.nativeIntake) {
      void bridge.nativeIntake.droppedMaterialFiles(files).then((batch) => {
        addFiles(batch.accepted.map((a) => ({
          path: a.path,
          name: a.name,
          size: a.size,
          selectionId: a.selectionId,
          sha256: a.sha256,
        })));
        const unreadable = files.length - batch.accepted.length - batch.rejected.length;
        if (batch.rejected.length > 0) {
          setDropError(batch.rejected.map((r) => `${r.name}: ${r.reason}`).join(' '));
        } else if (unreadable > 0) {
          setDropError('Some files couldn’t be read from the drop. Choose them on the computer instead.');
        }
      });
      return;
    }
    if (!bridge.droppedMediaFile) { setDropError('Dropping files works in the SKAZ window.'); return; }
    const picked = files.map((f) => ({ choice: bridge.droppedMediaFile?.(f) ?? null, size: f.size }))
      .filter((x): x is { choice: NonNullable<typeof x.choice>; size: number } => x.choice !== null)
      .map((x) => ({ path: x.choice.path, name: x.choice.name, size: x.size }));
    if (picked.length < files.length) { setDropError('Some files couldn’t be read from the drop. Choose them on the computer instead.'); }
    addFiles(picked);
  };

  // A link that failed its check stays on the list with its reason; Add neither counts nor sends it (QA B23).
  const sendable = items.filter((i) => !broken(i) && !already[i.id]);
  const localVideo = sendable.some(isLocalVideo);
  const images = sendable.some((item) => item.type === 'file' && item.kind === 'image');
  const wikiEligible = sendable.some((item) => item.type !== 'file' || item.kind !== 'image');
  const typed = creating ? newName.trim() : '';
  const taken = typed ? folders.find((f) => sameName(f.name, typed)) ?? null : null;
  const pendingNew = typed !== '' && taken === null;
  const leaveNew = () => { setCreating(false); setNewName(''); setFolderError(null); };
  // Enter confirms the name alone (the list then shows the new folder); Add would make it too.
  const makeFolder = async () => {
    if (!pendingNew || busy) { return; }
    setBusy(true);
    const made = await library.getState().createFolder(typed);
    setBusy(false);
    if (!made.ok) { setFolderError(made.error); return; }
    setFolderId(made.value.id);
    leaveNew();
  };
  const submit = async () => {
    if (!sendable.length || (creating ? !pendingNew : !folderId)) { return; }
    setBusy(true);
    let target = folderId;
    if (creating) {
      const made = await library.getState().createFolder(typed);
      // The backend's refusal (a name taken meanwhile, an invalid name) stays next to the field; nothing is sent.
      if (!made.ok) { setFolderError(made.error); setBusy(false); return; }
      target = made.value.id;
      setFolderId(target);
      leaveNew();
    }
    const failed: Record<string, string> = {};
    const known = { ...already };
    const left: Array<AddItem> = items.filter((i) => broken(i) || already[i.id]);
    let added = 0;
    const background = sendable.filter((item) => item.type === 'file' && /\.pdf$/i.test(item.name)
      || item.type === 'link' && item.info?.kind === 'pdf');
    const intake = bridge.nativeIntake;
    const options: AddOptions = { folderId: target, language: language || null, translate, imageOcr, toWiki: wikiOn,
      importSelection: intake ? (selection) => intake.importSelection(selection) : undefined };
    if (background.length) {
      setDocuments((prev) => [...prev, ...background.map((item) => ({ id: item.id, title: itemTitle(item), state: 'Reading' }))]);
      ui.getState().showToast({ text: 'Importing PDF in the background…' });
      void (async () => {
        const results: Array<string> = [];
        let problem = false;
        let openId: string | undefined;
        for (const item of background) {
          try {
            const made = await submitItem(client, item, options);
            const materialId = made[0]?.materialId;
            openId = materialId;
            setDocuments((prev) => prev.map((task) => task.id === item.id
              ? { ...task, state: made[0]?.existing ? 'Already in your library' : 'Ready', materialId, done: true } : task));
            results.push(addedNote(made)?.text ?? `Added ${itemTitle(item)}`);
            void library.getState().loadContent();
          } catch (error) {
            problem = true;
            setDocuments((prev) => prev.map((task) => task.id === item.id
              ? { ...task, state: errorText(error), done: true, failed: true } : task));
            results.push(`${itemTitle(item)}: ${errorText(error)}`);
          }
        }
        const id = openId;
        ui.getState().showToast({ text: results.join(' · '), tone: problem ? 'problem' : 'done',
          action: id && !problem && background.length === 1
            ? { label: 'Open it', run: () => ui.getState().openDocument({ type: 'material', id }) } : undefined });
      })();
    }
    for (const item of sendable.filter((item) => !background.includes(item))) {
      try {
        const made = await submitItem(client, item, options);
        const note = addedNote(made);
        if (made.some((m) => !m.existing)) { added += 1; }
        if (note) {
          // Stays on the list with what happened and "Open it"; nothing already there was added again.
          known[item.id] = note;
          left.push(item);
        }
      } catch (error) {
        failed[item.id] = errorText(error);
        left.push(item);
      }
    }
    setBusy(false);
    void library.getState().loadContent();
    setErrors(failed);
    setAlready(known);
    setNoneAdded(added === 0);
    setItems(left);
    if (left.length === 0) { setOpen(false); }
  };

  const ready = sendable.length > 0 && items.every((i) => (i.type !== 'link' || !i.classifying) && (i.type !== 'file' || i.kind !== 'unsupported'))
    && !blocked && (creating ? pendingNew : folderId !== '');
  const spokenOptions = [...new Set([...languages, ...SPOKEN])];

  return (
    <>
    <ImportTray documents={documents} onDismiss={() => setDocuments([])} />
    <Modal bare open={open} onClose={() => setOpen(false)} title="Add material" className="dlg-intake" testId="add-material-dialog" pane="add-material"
      initialFocusRef={pasteRef} followThrough>
      <header className="ai-head">
        <h3>Add material</h3>
        <button className="ai-rec" disabled={busy || phase !== 'idle'}
          onClick={() => { setOpen(false); void recording.getState().start(); }}><PaperIcon name="mic" />Record instead</button>
      </header>
      <div className="intake-body">
        <div
          className="ai-drop" data-over={dragging} data-r49="1"
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
          data-testid="drop-zone"
        >
        <span className="a9-drop__grid" aria-hidden="true" />
          <label className="kb-visually-hidden" htmlFor="kb-add-paste">Link or any text</label>
          <textarea id="kb-add-paste" ref={pasteRef} className="ai-paste" rows={1} placeholder="Paste a link or any text…" value={paste}
            onChange={e => {
              const el = e.currentTarget;
              el.style.height = 'auto';
              el.style.height = Math.min(160, el.scrollHeight) + 'px';
              setPaste(el.value);
            }}
            onPaste={e => {
              const raw = e.clipboardData.getData('text');
              if (!paste && /^https?:\/\/\S+$/i.test(raw.trim())) { e.preventDefault(); addPaste(raw); }
            }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addPaste(); } }} />
        <div className="ai-drop__row">
          <span>or drop files · PDF, books, DOCX, photos, audio, video, .md, .txt</span>
          {paste.trim() && <button className="btn ghost sm" onClick={() => addPaste()}>Add to list</button>}
          <button className="btn line sm" aria-label="choose on the computer" onClick={() => void choose()}>Choose files…</button>
        </div>
        </div>
        {dropError && <p className="kb-inline-error" role="alert">{dropError}</p>}
        {sendable.some(isSpeech) && <p className="t-meta">SKAZ keeps transcripts and permitted stills. Audio and video play from the original source.</p>}
        {items.length > 0 && (
          <ul className="ai-list" aria-label="To add">
            {items.map((item) => {
              const duplicate = already[item.id];
              return (
                <li key={item.id} className="ai-it" data-bad={errors[item.id] ? "" : undefined}>
                  <span className="ai-tag">{item.type === 'file' ? item.kind : item.type}</span>
                  <span className="ai-t">
                    <b>{itemTitle(item)}</b>
                    {errors[item.id] ? (
                      <span className="kb-aqi__meta is-error" role="alert">{errors[item.id]}</span>
                    ) : duplicate ? (
                      <span className="kb-aqi__meta" data-testid="already-in-library">
                        {duplicate.text} ·{' '}
                        <button type="button" className="kb-linkbtn" onClick={() => {
                          setOpen(false);
                          ui.getState().openDocument({ type: 'material', id: duplicate.openId });
                        }}>Open it</button>
                      </span>
                    ) : (
                      <span className={`kb-aqi__meta${(item.type === 'link' && item.error) || (item.type === 'file' && item.kind === 'unsupported') ? ' is-error' : ''}`}>{itemMeta(item)}</span>
                    )}
                    {blocked && isSpeech(item) && !errors[item.id] && (
                      <span className="kb-aqi__meta is-error" data-testid="speech-block">{blocked.reason}</span>
                    )}
                  </span>
                  {blocked && item.id === firstSpeech && (
                    <Button size="sm" variant="outline" icon="settings" onClick={openPlace}>{blocked.action}</Button>
                  )}
                  {item.type === 'link' && item.info?.embedded_video && (
                    <Segmented label="Take from the article" size="sm" value={item.mode}
                      options={[{ value: 'text', label: 'Text' }, { value: 'video', label: 'Video' }, { value: 'both', label: 'Both' }]}
                      onChange={(mode) => setItems((list) => list.map((i) => (i.id === item.id ? { ...item, mode } : i)))} />
                  )}
                  {item.type === 'link' && item.info?.kind === 'site' && !item.info.embedded_video && (
                    <Segmented label="Save from the page" size="sm" value={item.page ? 'page' : 'article'}
                      options={[{ value: 'article', label: 'Article' }, { value: 'page', label: 'Whole page' }]}
                      onChange={(v) => setItems((list) => list.map((i) => (i.id === item.id ? { ...item, page: v === 'page' } : i)))} />
                  )}
                  <IconButton icon="close" size="sm" label={`Remove ${itemTitle(item)}`} onClick={() => setItems((list) => list.filter((i) => i.id !== item.id))} />
                </li>
              );
            })}
          </ul>
        )}
        {items.length > 0 && (
          <div className="ai-opts">
            <div className="ai-opt">
              <span className="kb-arow__label" id="kb-add-folder">Folder</span>
              {creating ? (
                <span className="kb-afolder">
                  <TextField label="New folder name" hideLabel placeholder="Folder name" leading="folder" maxLength={120}
                    autoFocus value={newName} error={folderError} disabled={busy}
                    onChange={(e) => { setNewName(e.target.value); setFolderError(null); }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') { e.preventDefault(); void makeFolder(); }
                      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); leaveNew(); }
                    }} />
                  <IconButton icon="close" size="sm" label="Back to the folder list" onClick={leaveNew} />
                </span>
              ) : (
                <FolderDropdown label="Folder" value={folderId} create
                    onValue={(id) => { if (id === '__new') { setCreating(true); setNewName(''); setFolderError(null); } else { setFolderId(id); } }} />

              )}
            </div>
            {creating && taken && (
              <p className="kb-arow__hint" data-testid="add-folder-taken">
                <span className="kb-inline-error">A folder with this name exists.</span>{' '}
                <button type="button" className="kb-linkbtn" onClick={() => { setFolderId(taken.id); leaveNew(); }}>{`Add to «${taken.name}»`}</button>
              </p>
            )}
            {creating && pendingNew && !folderError && (
              <p className="kb-arow__hint kb-muted">New folder — made when you press Add.</p>
            )}
            {images && (
              <>
                <div className="ai-opt">
                  <span className="kb-arow__label">Images</span>
                  <Switch label="Recognize image text for search" checked={imageOcr} onChange={setImageOcr} disabled={busy} />
                  <span>Recognize image text for search</span>
                </div>
                <p className="kb-arow__hint kb-muted">SKAZ reads new images on this computer and keeps them out of the wiki.</p>
              </>
            )}
            {wikiEligible && <div className="ai-opt">
              <span className="kb-arow__label">Wiki</span>
              <Switch label="Add to wiki after processing" checked={wikiOn} onChange={setToWiki} />
              <span>Add to wiki after processing</span>
            </div>}
            {wikiEligible && noAgent && (
              <p className="kb-arow__hint kb-muted" data-testid="add-wiki-no-agent">
                Connect an agent in Settings → Agents &amp; models to add materials to the wiki.{' '}
                <button type="button" className="kb-linkbtn" onClick={() => { setOpen(false); openSettings('conn'); }}>Open Agents &amp; models</button>
              </p>
            )}
            {speech && (
              <div className="ai-opt">
                <span className="kb-arow__label">Audio and video</span>
                <span className="kb-select">
                  <select aria-label="Spoken language" value={language} onChange={(e) => setLanguage(e.target.value)}>
                    <option value="">Language: detect</option>
                    {spokenOptions.map((l) => <option key={l} value={l}>{`Language: ${languageName(l)}`}</option>)}
                  </select>
                  <Icon name="chevronDown" size={12} className="kb-select__chev" />
                </span>
                <Switch label="Translate" checked={translate} onChange={setTranslate} />
                <span>{target ? `Translate into ${languageName(target)}` : 'Translate'}</span>
              </div>
            )}
          </div>
        )}
        <p id="kb-add-video-notice" role="status" aria-live="polite"
          className={localVideo ? 'kb-arow__hint kb-muted' : 'kb-visually-hidden'}
          data-testid={localVideo ? 'local-video-audio-only' : undefined}>
          {localVideo && LOCAL_VIDEO_AUDIO_ONLY_NOTICE}
        </p>
        {Object.keys(errors).length > 0 && <FailureFeedback attempt={errors}>{noneAdded
          ? <Banner tone="error" title="None of these were added.">Fix or remove them and try again.</Banner>
          : <Banner tone="error" title="Some materials weren’t added.">The others were. Fix or remove these and try again.</Banner>
        }</FailureFeedback>}
      </div>
      <div className="dialog__foot ai-foot">
        <span className="ai-sum">{sendable.length ? 'The originals stay where they are' : 'Nothing to add yet'}</span>
        <Button variant="quiet" onClick={() => setOpen(false)}>Cancel</Button>
        <Button feedback variant="fill" busy={busy} disabled={!ready} aria-describedby={localVideo ? 'kb-add-video-notice' : undefined}
          onClick={() => void submit()}>
          {creating && pendingNew ? `Create «${typed}» and add ${sendable.length}` : sendable.length ? `Add ${sendable.length}` : 'Add'}
        </Button>
      </div>
    </Modal>
    </>
  );
}

const key = (s: string) => s.normalize('NFC').toLocaleLowerCase();

/** Folder names compare like the backend does: Unicode-normalised, case-insensitive. */
function sameName(a: string, b: string): boolean {
  return key(a.trim()) === key(b.trim());
}
