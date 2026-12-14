/**
 * Every user action of the r052 mockup, grouped into features, with what each needs from the backend or the bridge.
 *
 * `acts` are the mockup's `data-act` names (skaz-chat-results/r052-paper/src/js); `mockup` is the hash that opens the
 * reference state. `needs` is checked by the compiler: a route must exist in the generated contract, a gap must be
 * declared in gaps.ts, a bridge call must exist on `window.skaz`. `local` means the renderer alone; `pref` must also
 * survive a restart.
 */
import type { KbRoute } from '../api/kb/types.gen';
import type { BridgeApi } from '../api/bridge';
import type { BbCapabilityRequest } from '../api/bbCapabilities';
import type { GapId } from './gaps';

export type Need =
  | { route: KbRoute }
  | { gap: GapId }
  | { bridge: keyof BridgeApi; op?: BbCapabilityRequest['op'] }
  | { local: 'view' | 'pref' | 'clipboard' };

export type Screen = 'shell' | 'home' | 'chat' | 'materials' | 'reader' | 'media' | 'wiki' | 'study' | 'explore'
  | 'notifications' | 'settings' | 'onboarding';

export interface Feature {
  id: string;
  screen: Screen;
  does: string;
  acts: ReadonlyArray<string>;
  mockup: string;
  needs: ReadonlyArray<Need>;
}

const r = (route: KbRoute): Need => ({ route });
const VIEW: Need = { local: 'view' };
const PREF: Need = { local: 'pref' };
const CLIP: Need = { local: 'clipboard' };
const SAVED_CLIPS = [
  r('GET /kb/materials/{material_id}/clips'), r('POST /kb/materials/{material_id}/clips'),
  r('PATCH /kb/materials/{material_id}/clips/{clip_id}'), r('DELETE /kb/materials/{material_id}/clips/{clip_id}'),
];

export const FEATURES: ReadonlyArray<Feature> = [
  // shell ------------------------------------------------------------------------------------------------------
  { id: 'shell.nav', screen: 'shell', does: 'Move between screens, open and close panels, menus and dialogs',
    acts: ['go', 'open-item', 'side-toggle', 'aside-close', 'dialog-close', 'pop-close', 'noop', 'toast', 'dd50', 'dd50-pick'],
    mockup: 's=materials', needs: [VIEW] },
  { id: 'shell.palette', screen: 'shell', does: 'Search everything from the command palette',
    acts: ['palette'], mockup: 's=chats', needs: [r('GET /kb/search'), r('GET /kb/mentions')] },

  // home -------------------------------------------------------------------------------------------------------
  { id: 'home.start', screen: 'home', does: 'Start a chat from the home sheet, scoped to a folder or topic',
    acts: ['h8-ask', 'h8-scope', 'h8-topic', 'hm-mode'], mockup: 's=chats',
    needs: [r('POST /kb/chats'), r('GET /kb/folders'), r('GET /kb/folders/totals'), r('PUT /kb/chats/{chat_id}/search-rules')] },
  { id: 'home.animals', screen: 'home', does: 'Animals on the sheet: on or off, pick one kind',
    acts: ['z9-on', 'z9-open', 'z9-sp'], mockup: 's=chats&zpop=1', needs: [PREF] },

  // chat -------------------------------------------------------------------------------------------------------
  { id: 'chat.send', screen: 'chat', does: 'Write and send a message with chips, slash commands and attachments',
    acts: ['send', 'chip', 'slash-pick', 'more', 'attach', 'a9-add', 'a9-pick', 'a9-ref', 'a9-rm', 'a9-tab'],
    mockup: 's=chats&c=c-spacing&plus=lib',
    needs: [r('POST /kb/chats/{chat_id}/messages'), r('GET /kb/chats/{chat_id}'), r('POST /kb/materials/file'), { bridge: 'chooseMaterialFiles' },
      r('GET /kb/chats/{chat_id}/events'), r('POST /kb/chats/{chat_id}/messages/{message_id}/resume'),
      r('POST /kb/chats/visual-preflight'), r('POST /kb/materials/clipboard-image'),
      r('POST /kb/materials/image-preview'), r('GET /kb/chats/{chat_id}/messages/{message_id}/files/{file_id}'),
      r('GET /kb/chats/{chat_id}/answer-frames'),
      r('GET /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}')] },
  { id: 'chat.mention', screen: 'chat', does: 'Mention materials, pages and folders with @',
    acts: ['mention-pick', 'mention-del', 'm50-scope'], mockup: 's=chats&c=c-spacing&at=1', needs: [r('GET /kb/mentions')] },
  { id: 'chat.queue', screen: 'chat', does: 'Queue messages while the agent answers',
    acts: ['queue-toggle', 'q-send', 'q-del'], mockup: 's=chats&c=c-spacing', needs: [VIEW, r('POST /kb/chats/{chat_id}/messages')] },
  { id: 'chat.edit', screen: 'chat', does: 'Edit a question, retry or stop an answer',
    acts: ['edit-q', 'edit-send', 'edit-cancel', 'retry'], mockup: 's=chats&c=c-spacing',
    needs: [r('POST /kb/chats/{chat_id}/messages/{message_id}/edit'), r('POST /kb/chats/{chat_id}/messages/{message_id}/regenerate'),
      r('POST /kb/chats/{chat_id}/messages/{message_id}/stop')] },
  { id: 'chat.branch', screen: 'chat', does: 'Branch a chat from a message into a new tab',
    acts: ['branch', 'branch-at'], mockup: 's=chats&c=c-spacing', needs: [r('POST /kb/chats/{chat_id}/messages/{message_id}/branch')] },
  { id: 'chat.copy', screen: 'chat', does: 'Copy a question, an answer or a quote; ask about a source',
    acts: ['copy-a', 'copy-q', 'copy-quote', 'cite', 'ask-src'], mockup: 's=chats&c=c-spacing',
    needs: [CLIP, r('POST /kb/chats/{chat_id}/messages')] },
  { id: 'chat.find', screen: 'chat', does: 'Find text in a chat',
    acts: ['find', 'find2', 'find-next', 'find-prev'], mockup: 's=chats&c=c-spacing', needs: [VIEW] },
  { id: 'chat.export', screen: 'chat', does: 'Copy or download a chat as Markdown with linked citations and sources, plain text or linked quotes',
    acts: ['export', 'export-copy', 'export-dl'], mockup: 's=chats&c=c-spacing',
    needs: [r('GET /kb/chats/{chat_id}/export'), CLIP, { bridge: 'saveTextFile' }] },
  { id: 'chat.archive', screen: 'chat', does: 'Archive a chat and bring it back', acts: ['archive-toggle', 'restore'],
    mockup: 's=chats&c=c-spacing', needs: [r('GET /kb/chats/archived'), r('POST /kb/chats/{chat_id}/archive'), r('POST /kb/chats/{chat_id}/restore')] },
  { id: 'chat.delete', screen: 'chat', does: 'Delete a chat after confirming', acts: ['del', 'del-yes'],
    mockup: 's=chats&c=c-spacing', needs: [r('DELETE /kb/chats/{chat_id}')] },
  { id: 'chat.tabs', screen: 'chat', does: 'Tabs, overview, jump to a message, thinking and reading steps',
    acts: ['tab-close', 'overview', 'ov-focus', 'jump', 'rail-go', 'pin-show', 'thought', 'reader-step'],
    mockup: 's=chats&c=c-spacing', needs: [VIEW, r('GET /kb/chats'), r('GET /kb/chats/{chat_id}'), r('POST /kb/chats/{chat_id}/read'),
      r('GET /kb/chats/count'), r('GET /kb/chats/events')] },
  { id: 'chat.wikifix', screen: 'chat', does: 'Apply or dismiss a wiki fix proposed in an answer', acts: ['fix-apply', 'fix-dismiss'],
    mockup: 's=chats&c=c-spacing', needs: [r('POST /kb/chats/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply')] },
  { id: 'chat.permission', screen: 'chat', does: 'Allow or refuse what the agent asks for', acts: ['perm'],
    mockup: 's=chats&c=c-spacing', needs: [r('POST /kb/permissions/{permission_id}/decide'), r('POST /kb/permissions/{permission_id}/undo'),
      r('POST /kb/web-searches/{search_id}/decide'), r('POST /kb/questions/{question_id}/answer')] },
  { id: 'chat.usage', screen: 'chat', does: 'See how much of the context a chat uses', acts: ['usage', 'usage-more'],
    mockup: 's=chats&c=c-spacing&usage=1', needs: [{ bridge: 'bbCapability', op: 'usage.get' }] },
  { id: 'chat.skills', screen: 'chat', does: 'Turn skills on for a chat and read them',
    acts: ['skills', 'skills-back', 'skill-toggle', 'skill-use', 'skill-view', 's9-back', 's9-open'],
    mockup: 's=chats&c=c-spacing&skills=1',
    needs: [{ bridge: 'bbCapability', op: 'skills.list' }, { bridge: 'bbCapability', op: 'skills.get' }, { bridge: 'bbCapability', op: 'skills.setEnabled' }] },
  { id: 'chat.focus', screen: 'chat', does: 'Choose what a chat searches: sources, time, the web; make it the default',
    acts: ['focus', 'focus-add', 'focus-default', 'focus-del', 'focus-mode', 'focus-reset', 'focus-time', 'focus-web', 'pin-q', 'pin-clear'],
    mockup: 's=chats&c=c-spacing',
    needs: [r('GET /kb/chats/{chat_id}/search-rules'), r('PUT /kb/chats/{chat_id}/search-rules'), r('DELETE /kb/chats/{chat_id}/search-rules'),
      r('POST /kb/chats/{chat_id}/search-rules/everywhere-once'), r('GET /kb/chats/{chat_id}/web-search'),
      r('DELETE /kb/chats/{chat_id}/web-search'), r('GET /kb/science/journal'), r('POST /kb/science/search'),
      r('GET /kb/science/works/{work_id}'), r('POST /kb/science/works/{work_id}/text'),
      r('POST /kb/settings/science/full-text-hint/dismiss')] },
  { id: 'chat.picker', screen: 'chat', does: 'Pick the agent, model and effort; favourites; update from the picker',
    acts: ['picker', 'pk-agent', 'pk-effort', 'pk-fav', 'pk-model', 'pk-more', 'pk-state'],
    mockup: 's=chats&c=c-spacing&pksheet=hermes',
    needs: [r('GET /kb/agents'), r('GET /kb/agents/prefs'), r('PATCH /kb/agents/prefs/models'), r('PATCH /kb/chats/{chat_id}'),
      r('PUT /kb/chats/last-choice'), r('GET /kb/agents/updates'), r('POST /kb/agents/{engine}/update'),
      r('POST /kb/agents/updates/seen')] },

  // materials --------------------------------------------------------------------------------------------------
  { id: 'materials.list', screen: 'materials', does: 'Browse materials by folder as a table or a shelf',
    acts: ['mt-open', 'mt-status', 'mt-folder', 'm50-view'], mockup: 's=materials&sel=m-ebb',
    needs: [r('GET /kb/materials'), r('GET /kb/folders'), r('GET /kb/folders/totals'), r('GET /kb/library'), PREF,
      r('GET /kb/jobs'), r('POST /kb/library/retry')] },
  { id: 'materials.actions', screen: 'materials', does: 'Ask about, open the original of, re-read, retry or remove a material',
    acts: ['mt-ask', 'mt-open-source', 'mt-ocr', 'mt-retry', 'mt-remove'], mockup: 's=materials&sel=m-ebb',
    needs: [r('POST /kb/chats'), r('POST /kb/materials/{material_id}/recognition-check'), r('POST /kb/imports/{material_id}/retry'),
      r('GET /kb/materials/{material_id}/delete-preview'), r('DELETE /kb/materials/{material_id}'), { bridge: 'showInFinder' },
      r('GET /kb/materials/{material_id}/playback'), { bridge: 'showMaterialFile' },
      r('GET /kb/imports/{material_id}'), r('POST /kb/imports/{material_id}/cancel'),
      r('POST /kb/jobs/retry-failed'), r('POST /kb/jobs/{job_id}/cancel'), r('POST /kb/jobs/{job_id}/continue'),
      r('GET /kb/materials/{material_id}/share-file')] },
  { id: 'materials.cards', screen: 'materials', does: 'Make cards from one material', acts: ['m50-ask', 'm50-cards', 'm50-kind', 'm50-pick'],
    mockup: 's=materials&sel=m-ebb', needs: [r('POST /kb/study/decks/preview'), r('POST /kb/study/decks'), r('GET /kb/jobs/{job_id}'), r('GET /kb/study-library')] },
  { id: 'materials.add', screen: 'materials', does: 'Add files, links, pages and text; see duplicates; choose what to keep',
    acts: ['add-material', 'ai-add', 'ai-files', 'ai-open-dup', 'ai-record', 'ai-rm', 'ai-take', 'ai-wiki', 'it-close', 'it-min', 'it-open'],
    mockup: 's=materials&add=1',
    needs: [r('POST /kb/materials/file'), r('POST /kb/materials/link'), r('POST /kb/materials/web'), r('POST /kb/materials/text'),
      r('POST /kb/links/classify'), r('GET /kb/imports/active'), { bridge: 'chooseMaterialFiles' },
      r('POST /kb/imports'), r('POST /kb/materials/{material_id}/ingest')] },
  { id: 'materials.record', screen: 'materials', does: 'Record, pause and stop; choose the folder and system audio',
    acts: ['rec-start', 'rec-pause', 'rec-stop', 'rec-folder', 'rec-newfolder', 'rec-opts', 'rec-sys'], mockup: 's=materials',
    needs: [r('POST /kb/recordings'), r('GET /kb/recordings/defaults'), r('POST /kb/recordings/{material_id}/pause'),
      r('POST /kb/recordings/{material_id}/resume'), r('POST /kb/recordings/{material_id}/stop'), r('POST /kb/folders'),
      r('PATCH /kb/materials/{material_id}'), r('GET /kb/recordings/{material_id}'),
      r('GET /kb/recordings/{material_id}/live')] },

  // reader -----------------------------------------------------------------------------------------------------
  { id: 'reader.view', screen: 'reader', does: 'Read as a book spread or as paper pages; font, size, zoom, outline, page turns',
    acts: ['rdr-view', 'rdr-font', 'rdr-size', 'rdr-measure', 'rdr-jump', 'rdr-pop', 'rdr-back', 'r50-page', 'r50-turn', 'r50-zoom',
      'r50-tab', 'r50-side', 'r50-pside', 'r50-ptab', 'r50-pctx', 'r50-go', 'r50-tool'],
    mockup: 's=materials&m=m-ebb&rd=paper',
    needs: [r('GET /kb/materials/{material_id}'), r('GET /kb/materials/{material_id}/display'), r('POST /kb/materials/{material_id}/opened'),
      r('GET /kb/materials/{material_id}/pages/{page}'), PREF] },
  { id: 'reader.annotate', screen: 'reader', does: 'Highlight or underline in colour, comment, keep or drop a draft, delete with undo, filter',
    acts: ['r50-hl', 'r50-ul', 'r50-color', 'r50-setc', 'r50-note', 'r50-filter', 'r50-go-hl', 'r51-keep', 'r51-drop', 'r51-dc', 'r51-cmt',
      'r51-recolor', 'r51-del'],
    mockup: 's=materials&m=m-ebb&rd=paper&rsel=draft', needs: [r('GET /kb/materials/{material_id}/annotations'),
      r('POST /kb/materials/{material_id}/annotations'), r('PATCH /kb/materials/{material_id}/annotations/{annotation_id}'),
      r('DELETE /kb/materials/{material_id}/annotations/{annotation_id}')] },
  { id: 'reader.bookmark', screen: 'reader', does: 'Bookmark a page and find it under Bookmarks', acts: ['r50-mark'],
    mockup: 's=materials&m=m-ebb&rd=book', needs: [r('GET /kb/materials/{material_id}/bookmarks'),
      r('POST /kb/materials/{material_id}/bookmarks'), r('DELETE /kb/materials/{material_id}/bookmarks/{bookmark_id}')] },
  { id: 'reader.ask', screen: 'reader', does: 'Ask about a selection or a highlight; copy with the page number',
    acts: ['rdr-ask', 'r50-ask', 'r50-ask-sel', 'r51-ask-hl', 'r50-copy'], mockup: 's=materials&m=m-ebb&rd=paper&rsel=1',
    needs: [r('POST /kb/chats'), r('POST /kb/chats/{chat_id}/messages'), CLIP] },
  { id: 'reader.note', screen: 'reader', does: 'SKAZ drafts a note from the whole material; you edit; Save note keeps it',
    acts: ['r51-mknote', 'r51-note-save'], mockup: 's=materials&m=m-ebb&rd=paper&rnote=1',
    needs: [r('POST /kb/materials/{material_id}/notes'), r('GET /kb/jobs/{job_id}'), r('POST /kb/wiki/pages/{page_id}/blocks')] },
  { id: 'reader.ocr', screen: 'reader', does: 'Recognise pages that have no text', acts: ['rdr-ocr'], mockup: 's=materials&m=m-bjork',
    needs: [r('POST /kb/materials/{material_id}/recognition-check')] },

  // media ------------------------------------------------------------------------------------------------------
  { id: 'media.video', screen: 'media', does: 'Play a video in the window: chapters, speed, captions, fill, transcript that follows',
    acts: ['m52-play', 'm52-seek', 'm52-skip', 'm52-rate', 'm52-setrate', 'm52-cc', 'm52-fill', 'm52-follow', 'm52-tab', 'm52-side'],
    mockup: 's=materials&m=m-talk&vplay=1', needs: [r('GET /kb/materials/{material_id}/playback'), r('GET /kb/materials/{material_id}'),
      { bridge: 'showMaterialFile' }] },
  { id: 'media.moments', screen: 'media', does: 'Save a moment with its span, title, still and note; replay moments in a row',
    acts: ['m52-moment', 'm52-mo-save', 'm52-mo-step', 'm52-mo-still', 'm52-mo-x', 'm52-tr-save', 'm52-tr-ask', 'm52-replay', 'm52-q-next',
      'm52-q-stop', 'm52-fr-go', 'm52-fr-del'],
    mockup: 's=materials&m=m-talk&vmo=1', needs: [...SAVED_CLIPS, r('GET /kb/materials/{material_id}/saved-frames'), r('POST /kb/chats'),
      r('POST /kb/chats/{chat_id}/messages/{message_id}/frames/{frame_id}/pin'),
      r('GET /kb/materials/{material_id}/saved-frames/{frame_id}')] },
  { id: 'media.file', screen: 'media', does: 'A local video file that moved: find it again', acts: ['m52-find'],
    mockup: 's=materials&m=m-sleep&vgone=1', needs: [r('GET /kb/materials/{material_id}/playback'), r('PUT /kb/materials/{material_id}/file'),
      { bridge: 'chooseMovedFile' }] },
  { id: 'media.slides', screen: 'media', does: 'Slides with thumbnails, selectable text and speaker notes; save a slide',
    acts: ['m52-slide', 'm52-save-slide'], mockup: 's=materials&m=m-slides', needs: [r('GET /kb/materials/{material_id}/slides'), ...SAVED_CLIPS] },
  { id: 'media.area', screen: 'media', does: 'Select an area on a slide, picture or page: save, ask, copy its text',
    acts: ['m52-tool', 'm52-am-save', 'm52-am-ask', 'm52-am-copy', 'm52-am-x'], mockup: 's=materials&m=m-slides&sarea=1',
    needs: [...SAVED_CLIPS, r('GET /kb/materials/{material_id}/text-regions'), r('POST /kb/chats'), CLIP] },
  { id: 'media.image', screen: 'media', does: 'Zoom, pan, rotate and fit a picture; show the text found in it',
    acts: ['m52-zoom', 'm52-fit', 'm52-rot', 'm52-ocr'], mockup: 's=materials&m=m-scan&ocr=1',
    needs: [r('GET /kb/materials/{material_id}/display'), r('GET /kb/materials/{material_id}/text-regions')] },
  { id: 'media.figures', screen: 'media', does: 'Figures: original, redrawn or compared; data with provenance; save; whole-page regions',
    acts: ['f52-view', 'f52-data', 'f52-csv', 'f52-save', 'f52-ask', 'f52-hits', 'f52-wsave', 'f52-wtext'],
    mockup: 's=materials&m=m-murre&rd=paper&fig=fig2&fdata=1', needs: [r('GET /kb/materials/{material_id}/figures'), r('POST /kb/materials/{material_id}/figures/{figure_id}/read'),
      r('GET /kb/materials/{material_id}/text-regions'), ...SAVED_CLIPS, r('GET /kb/materials/{material_id}/pages/{page}'), CLIP] },

  // wiki -------------------------------------------------------------------------------------------------------
  { id: 'wiki.page', screen: 'wiki', does: 'Browse the wiki catalogue and read a page with its sources',
    acts: ['wk-open', 'wk-index', 'wk-kind', 'wk-cite'], mockup: 's=wiki&p=w-forgetting',
    needs: [r('GET /kb/wiki/catalog'), r('GET /kb/wiki/catalog/counts'), r('GET /kb/wiki/pages/{page_id}'), r('GET /kb/materials/{material_id}/passage'),
      r('GET /kb/wiki/files/{name}'), r('GET /kb/wiki/pages/{page_id}/file')] },
  { id: 'wiki.fix', screen: 'wiki', does: 'Apply or hide a proposed fix on a page', acts: ['wk-apply', 'wk-dismiss', 'wk-fix-toggle'],
    mockup: 's=wiki&p=w-forgetting', needs: [r('PUT /kb/wiki/pages/{page_id}/blocks/{block_id}'), r('POST /kb/wiki/pages/{page_id}/blocks/{block_id}/recheck'),
      r('POST /kb/chats/{chat_id}/messages/{message_id}/wiki-fixes/{fix_id}/apply')] },
  { id: 'wiki.note', screen: 'wiki', does: 'Write my note under a page; the agent page stays as it is',
    acts: ['w51-edit', 'w51-save', 'w51-cancel', 'wk-edit'], mockup: 's=wiki&p=w-forgetting&wedit=1',
    needs: [r('POST /kb/wiki/pages/{page_id}/blocks'), r('PUT /kb/wiki/pages/{page_id}/blocks/{block_id}'),
      r('DELETE /kb/wiki/pages/{page_id}/blocks/{block_id}')] },
  { id: 'wiki.delete', screen: 'wiki', does: 'Delete a page after seeing what goes and which links break', acts: ['w51-del', 'w51-del-yes'],
    mockup: 's=wiki&p=w-forgetting&wdel=1', needs: [r('GET /kb/wiki/pages/{page_id}/delete-preview'), r('DELETE /kb/wiki/pages/{page_id}'),
      r('GET /kb/study-library/{page_id}/delete-warning')] },
  { id: 'wiki.history', screen: 'wiki', does: 'See who changed a page or note and what; restore a version',
    acts: ['w51-hv', 'w51-hf', 'w51-restore', 'wk-history'], mockup: 's=wiki&p=w-forgetting&whist=1', needs: [r('GET /kb/wiki/pages/{page_id}/history'), r('POST /kb/wiki/pages/{page_id}/history/{version}/restore')] },
  { id: 'wiki.deck', screen: 'wiki', does: 'New deck: sources by @, how many and which kind of cards, preview',
    acts: ['w51-deck', 'w51-nd-add', 'w51-nd-go', 'w51-nd-k', 'w51-nd-n', 'w51-nd-rm'], mockup: 's=study&deck=1',
    needs: [r('POST /kb/study/decks/preview'), r('POST /kb/study/decks'), r('GET /kb/jobs/{job_id}'), r('GET /kb/study-library'), r('GET /kb/mentions')] },

  // study ------------------------------------------------------------------------------------------------------
  { id: 'study.cards', screen: 'study', does: 'Review cards: flip, grade, hint, just five, ask about a card',
    acts: ['sm-show', 'sm-grade', 'sm-deck', 'sm-review', 'sm-src', 'sm-close', 'sm-ask', 'sm-ask-card', 's50-flip', 's50-grade', 's50-hint', 's50-five'],
    mockup: 's=study&rvflip=1',
    needs: [r('GET /kb/study-library'), r('GET /kb/study/decks/{page_id}'), r('POST /kb/study/decks/{page_id}/study'),
      r('POST /kb/study/{block_id}/grade'), r('POST /kb/chats'),
      r('GET /kb/study-library/counts'), r('GET /kb/study-library/section'),
      r('POST /kb/study-library/{page_id}/archive'), r('POST /kb/study-library/{page_id}/unarchive'),
      r('POST /kb/study-library/{page_id}/keep'), r('POST /kb/study-library/{page_id}/opened'),
      r('POST /kb/study/decks/{page_id}/marks'), r('GET /kb/study/unclear'), r('POST /kb/study/unclear/clear')] },
  { id: 'study.test', screen: 'study', does: 'Take a test: answer, skip, check open answers, finish, cards from missed questions',
    acts: ['sm-test', 'tst-go', 'tst-pick', 'tst-next', 'tst-skip', 'tst-check', 'tst-finish', 'tst-cards', 'tst-close', 'tst-ask'],
    mockup: 's=study',
    needs: [r('POST /kb/study/decks/preview'), r('POST /kb/study/decks'), r('GET /kb/jobs/{job_id}'), r('GET /kb/study-library'),
      r('POST /kb/study/{block_id}/answer'), r('POST /kb/study/{block_id}/check-open'), r('POST /kb/study/{block_id}/finish'),
      r('POST /kb/study/{block_id}/mark'),
      r('GET /kb/study/{block_id}'), r('PATCH /kb/study/{block_id}'), r('POST /kb/study/{block_id}/count'),
      r('POST /kb/study/{block_id}/pass'), r('POST /kb/study/{block_id}/recheck'),
      r('POST /kb/study/{block_id}/rename'), r('POST /kb/study/{block_id}/retake'),
      r('POST /kb/study/{block_id}/save')] },

  // explore ----------------------------------------------------------------------------------------------------
  { id: 'explore.search', screen: 'explore', does: 'Search beyond the library, keep what fits, skip, ask about a finding',
    acts: ['x-run', 'x-try', 'x-sel', 'x-show', 'x-add', 'x-skip', 'x-ask', 'x-external'], mockup: 's=explore',
    needs: [r('POST /kb/explore/runs'), r('GET /kb/explore/runs/{run_id}'), r('GET /kb/explore/runs/{run_id}/candidates'),
      r('POST /kb/explore/runs/{run_id}/candidates/{candidate_id}/fits'), r('GET /kb/explore/findings'),
      r('POST /kb/explore/findings/{finding_id}/materials'), r('POST /kb/explore/findings/{finding_id}/dismiss'),
      r('POST /kb/explore/findings/{finding_id}/discuss'),
      r('GET /kb/explore/jobs'), r('POST /kb/explore/runs/{run_id}/cancel'),
      r('POST /kb/explore/runs/{run_id}/pause'), r('POST /kb/explore/runs/{run_id}/continue')] },

  // notifications ----------------------------------------------------------------------------------------------
  { id: 'notifications.feed', screen: 'notifications', does: 'Read, resolve and dismiss notifications; open what they are about',
    acts: ['nb-filter', 'nb-expand', 'nb-open', 'nb-open-mat', 'nb-read-all', 'nb-resolve', 'nb-fix', 'nb-corr', 'nb-play'],
    mockup: 's=notifications',
    needs: [r('GET /kb/notifications'), r('POST /kb/notifications/read'), r('POST /kb/notifications/{notification_id}/read'),
      r('POST /kb/notifications/{notification_id}/resolve'), r('POST /kb/notifications/{notification_id}/dismiss'),
      r('POST /kb/corrections/{correction_id}/accept'), r('GET /kb/materials/{material_id}/playback'),
      r('GET /kb/materials/{material_id}/corrections'), r('POST /kb/corrections/{correction_id}/keep'),
      r('POST /kb/corrections/{correction_id}/reapply'), r('POST /kb/corrections/{correction_id}/revert'),
      r('GET /kb/materials/{material_id}/excluded'), r('POST /kb/materials/{material_id}/excluded/{seg}/restore'),
      r('POST /kb/freshness/marks/{mark_id}/act')] },
  { id: 'notifications.rules', screen: 'notifications', does: 'Choose which events notify', acts: ['nb-rule'], mockup: 's=notifications',
    needs: [r('GET /kb/settings/notifications'), r('PUT /kb/settings/notifications')] },

  // settings ---------------------------------------------------------------------------------------------------
  { id: 'settings.general', screen: 'settings', does: 'Listening, language, wiki budget, cards per day, look',
    acts: ['set-sec', 'set-seg', 'set-sw', 'set-go', 'set-pick', 'set-look', 'set-cards', 'set-budget', 'set-chip-del', 'set-me-del'],
    mockup: 's=settings&sec=look',
    needs: [r('GET /kb/settings/speech'), r('PUT /kb/settings/speech'), r('GET /kb/settings/recognition'), r('PUT /kb/settings/recognition'),
      r('GET /kb/settings/wiki'), r('PUT /kb/settings/wiki'), r('GET /kb/study/settings'), r('PATCH /kb/study/settings'), PREF,
      r('PUT /kb/agents/updates/settings'), r('PUT /kb/agents/prefs/default'), r('GET /kb/decisions'),
      r('PUT /kb/decisions/provider'), r('POST /kb/decisions/local/download'), r('POST /kb/decisions/local/cancel'),
      r('DELETE /kb/decisions/local'), r('DELETE /kb/settings/speech/local-model'), r('GET /kb/settings/about'),
      r('GET /kb/settings/privacy'), r('GET /kb/settings/search'), r('PUT /kb/settings/search'),
      r('GET /kb/settings/science'), r('PUT /kb/settings/science'), r('PUT /kb/settings/science/openalex-key'),
      r('POST /kb/export'), r('GET /kb/export/target'), r('POST /kb/wiki/connections/find')] },
  { id: 'settings.providers', screen: 'settings', does: 'Agents and models: providers, keys, hide, remove, own OpenAI-compatible server',
    acts: ['s51-open', 's51-menu', 's51-model', 's51-models', 's51-show', 's51-hidden', 's51-rm', 's51-rm-hide', 's51-rm-yes', 's51-by', 's51-tick',
      's51-connect', 's51-connect-q', 's51-connect-yes', 's51-custom', 's51-cu-check', 's51-cu-yes', 's51-tt'],
    mockup: 's=settings&sec=ai',
    needs: [r('GET /kb/agents/hermes/providers'), r('POST /kb/agents/hermes/providers/add'), r('POST /kb/agents/hermes/providers/other'),
      r('POST /kb/agents/hermes/providers/{provider}/keys'), r('DELETE /kb/agents/hermes/providers/{provider}'),
      r('GET /kb/agents/prefs'), r('PATCH /kb/agents/prefs/models'),
      r('POST /kb/agents/hermes/providers/order'),
      r('DELETE /kb/agents/hermes/providers/{provider}/credentials/{credential_id}'),
      r('POST /kb/agents/hermes/providers/{provider}/credentials/{credential_id}/priority'),
      r('POST /kb/agents/hermes/providers/{provider}/credentials/{credential_id}/sign-in'),
      r('PATCH /kb/agents/models'), r('GET /kb/settings/keys')] },
  { id: 'settings.tools', screen: 'settings', does: 'Tools: connect, switch on, open and remove MCP servers and skills',
    acts: ['s51-tool-add', 's51-tool-on', 's51-tool-open', 's51-tool-rm'], mockup: 's=settings&sec=skills',
    needs: [r('GET /kb/settings/tools'), r('POST /kb/settings/tools'), r('POST /kb/settings/tools/check'), r('PATCH /kb/settings/tools/{item_id}'),
      r('DELETE /kb/settings/tools/{item_id}'),
      r('GET /kb/settings/skills'), r('PUT /kb/settings/skills/{skill_id}'),
      r('POST /kb/settings/tools/{item_id}/refresh'), r('POST /kb/me/skills'), r('GET /kb/me/skills/{skill_id}'),
      r('PUT /kb/me/skills/{skill_id}'), r('DELETE /kb/me/skills/{skill_id}'),
      r('GET /kb/me/skills/{skill_id}/versions'), r('POST /kb/me/skills/{skill_id}/versions/{version}/restore')] },
  { id: 'settings.me', screen: 'settings', does: 'ME Graph: why, edit, history, forget, add, erase everything, learning on or off',
    acts: ['s51-me', 's51-me-add', 's51-me-add-yes', 's51-me-save', 's51-me-forget', 's51-me-erase', 's51-me-erase-yes', 's51-me-learn'],
    mockup: 's=settings&sec=me&meo=why',
    needs: [r('GET /kb/me/entries'), r('POST /kb/me/entries'), r('PATCH /kb/me/entries/{entry_id}'), r('DELETE /kb/me/entries/{entry_id}'),
      r('GET /kb/me/entries/{entry_id}/history'), r('DELETE /kb/me/data'), r('PUT /kb/me/learning'),
      r('GET /kb/me'), r('PUT /kb/me'), r('POST /kb/me/edits/{edit_id}/undo'), r('GET /kb/me/entries/{entry_id}'),
      r('POST /kb/me/entries/{entry_id}/restore'), r('POST /kb/me/retry')] },
  { id: 'settings.agents', screen: 'settings', does: 'Install, sign in, check and test agents and providers',
    acts: ['a50-back', 'a50-go', 'a50-open', 'a50-row', 'p50-open', 'p50-method', 'p50-model', 'p50-sign', 'p50-test'],
    mockup: 's=settings&sec=agents&a50=hermes',
    needs: [r('GET /kb/agents'), r('POST /kb/agents/{engine}/install'), r('POST /kb/agents/{engine}/login'), r('GET /kb/agents/{engine}/sign-in'),
      r('POST /kb/agents/{engine}/check'), r('PUT /kb/settings/keys/{provider}'), r('POST /kb/settings/keys/{provider}/check'),
      r('GET /kb/agents/install/{task_id}'), r('POST /kb/agents/install/{task_id}/cancel'),
      r('POST /kb/agents/{engine}/logout'), r('POST /kb/agents/updates/check-now'),
      r('POST /kb/agents/{engine}/update/cancel'), r('POST /kb/agents/{engine}/update/rollback'),
      r('POST /kb/agents/{engine}/update/skip')] },

  // onboarding -------------------------------------------------------------------------------------------------
  { id: 'onboarding.flow', screen: 'onboarding', does: 'First run: where to keep the library, who answers, keys, listening, cards, tour',
    acts: ['o50-go', 'o50-to', 'o50-agent', 'o50-asr', 'o50-cards', 'o50-short', 'o50-sw', 'o50-tour', 'o50-done', 'o51-key', 'o51-key-x'],
    mockup: 's=chats&ob=1',
    needs: [r('GET /kb/library'), r('POST /kb/library'), r('GET /kb/agents'), r('PUT /kb/agents/default'), r('PUT /kb/settings/keys/{provider}'),
      r('PUT /kb/settings/speech'), r('PATCH /kb/study/settings'), { bridge: 'chooseStorageRoot' }] },
];
