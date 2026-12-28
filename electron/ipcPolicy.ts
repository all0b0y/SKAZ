// Pure IPC boundary policy shared by the main-process handlers. Kept free of any
// Electron imports so it can be unit-tested deterministically and reused from
// both main.ts (window-open guard) and ipc.ts (request/upload validation).
//
// Enforces:
//  - external links may only open with http/https, never file:/javascript:/custom schemes;
//  - the renderer may only reach the listed method+path pairs, with no path
//    traversal or absolute URLs smuggled through the `path` field;
//  - JSON request bodies are bounded before they are proxied to the backend.

import { BB_PICKER_ROUTES } from './bbProviderRoutes';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface BridgeRequestShape {
  method: HttpMethod | string;
  path: string;
  body?: unknown;
  deckTag?: unknown;
  graphTag?: unknown;
}

export function isDigestTag(value: unknown): value is string {
  return typeof value === 'string' && /^"[0-9a-f]{64}"$/.test(value);
}

// A JSON body larger than this is almost certainly a bug or abuse; settings
// updates and questions are tiny. Audio never travels through this path.
const removalRoute = /^\/kb\/paper\/materials\/delete-(?:preview|confirm)$/;
const MAX_JSON_BODY_CHARS = 64 * 1024;
/** Every bridge request is answered or abandoned within this time. */
export const REQUEST_TIMEOUT_MS = 120_000;

interface Route {
  method: HttpMethod;
  pattern: RegExp;
  noBody?: boolean;
}

// What the renderer (frontend/src/kb) calls. `[^/]+` is a single id/sequence segment.
const ROUTES: ReadonlyArray<Route> = [
  ...BB_PICKER_ROUTES,
  // Legacy routes the Knowledge Wiki recorder still uses: recording options, the sample clock of
  // the recording's technical session, and its status fallback (audio/nativeWriter.ts). The live
  // text itself comes from GET /kb/recordings/{id}/live.
  { method: 'GET', pattern: /^\/settings$/ },
  { method: 'PUT', pattern: /^\/settings$/ },
  { method: 'GET', pattern: /^\/sessions\/[^/]+\/live$/ },
  { method: 'PATCH', pattern: /^\/sessions\/[^/]+$/ },
  // Settings → Privacy → Activity log (F2): the technical activity log, read-only, no text or keys.
  { method: 'GET', pattern: /^\/logs$/ },
  // Knowledge library (new interface, frontend/src/kb). Only what the renderer uses: library
  // place, folders (create / rename / delete empty), material list + one material, notification
  // count. Ids are one path segment; nothing here reaches a file path chosen by the renderer
  // except POST /kb/library. That path is the folder the user picked in the native chooser and
  // may be anywhere by design: the packaged app sets no documents sandbox
  // (SKAZ_DOCUMENTS_SANDBOX=''), only development and smoke runs confine it to their own
  // Documents folder (electron/backend.ts, knowledge/service.py `_inside_sandbox`).
  { method: 'GET', pattern: /^\/kb\/library$/ },
  { method: 'POST', pattern: /^\/kb\/library$/ },
  { method: 'GET', pattern: /^\/kb\/library\/known$/ },
  { method: 'POST', pattern: /^\/kb\/library\/retry$/ },
  { method: 'GET', pattern: /^\/kb\/folders$/ },
  { method: 'GET', pattern: /^\/kb\/folders\/totals$/ },
  { method: 'POST', pattern: /^\/kb\/folders$/ },
  { method: 'PATCH', pattern: /^\/kb\/folders\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/folders\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/materials$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/display$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/(?:pages\/[1-9]\d*|slides|text-regions|figures)$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/pages\/[1-9]\d*\/read$/, noBody: true },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/figures\/[^/]+\/read$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[A-Za-z0-9_-]+\/figures\/fig-[1-9]\d{0,7}-[1-9]\d{0,3}\/regions\/(?:0|[1-9]\d*)\/read$/, noBody: true },
  // Renderer supplies the approved choice and orientation. All crop data comes from the backend.
  { method: 'POST', pattern: /^\/kb\/materials\/[A-Za-z0-9_-]+\/figures\/fig-[1-9]\d{0,7}-[1-9]\d{0,3}(?:\/regions\/(?:0|[1-9]\d*))?\/diagram$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[A-Za-z0-9_-]+\/figures\/fig-[1-9]\d{0,7}-[1-9]\d{0,3}\/(?:requests\/[a-zA-Z0-9_-]{12,80}|diagrams\/(?:-1|0|[1-9]\d*)\/(?:legacy|[a-f0-9]{64}))$/, noBody: true },
  { method: 'GET', pattern: /^\/kb\/settings\/redraw(?:\/models\/(?:codex|opencode|hermes))?$/, noBody: true },
  { method: 'PUT', pattern: /^\/kb\/settings\/redraw$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[A-Za-z0-9_-]+\/annotations\/batch$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/playback$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/clips$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/clips$/ },
  { method: 'PATCH', pattern: /^\/kb\/materials\/[^/]+\/clips\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+\/clips\/[^/]+$/ },
  { method: 'PUT', pattern: /^\/kb\/materials\/[^/]+\/file$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/passage$/ },
  { method: 'GET', pattern: /^\/kb\/notifications$/ },
  { method: 'POST', pattern: /^\/kb\/notifications\/[^/]+\/read$/ },
  { method: 'GET', pattern: /^\/kb\/paper\/(?:mentions|search|study\/section)$/ },
  { method: 'GET', pattern: /^\/kb\/paper\/language$/ },
  { method: 'PUT', pattern: /^\/kb\/paper\/language$/ },
  { method: 'GET', pattern: /^\/kb\/paper\/notifications$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/notifications\/read-updates$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/notifications\/[^/]+\/(?:undo|keep)$/ },
  { method: 'GET', pattern: /^\/kb\/paper\/explore\/searches$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/paper\/dismiss$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/study\/decks\/[^/]+\/cards$/ },
  { method: 'GET', pattern: /^\/kb\/paper\/materials(?:\/stats|\/[^/]+\/refs)?$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/materials\/duplicate$/ },
  { method: 'POST', pattern: removalRoute },
  { method: 'PATCH', pattern: /^\/kb\/paper\/materials\/[^/]+$/ },
  { method: 'PUT', pattern: /^\/kb\/paper\/materials\/[^/]+\/progress$/ },
  { method: 'DELETE', pattern: /^\/kb\/paper\/materials\/[^/]+\/(?:clips|annotations)\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/materials\/[^/]+\/(?:clips|annotations)\/[^/]+\/restore$/ },
  { method: 'GET', pattern: /^\/kb\/wiki\/paper(?:\/(?:stats|quality|context|selection))?$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/paper\/note$/ },
  { method: 'PUT', pattern: /^\/kb\/wiki\/paper\/note$/ },
  // Package 2, U2 (chat, composer, ⌘K, notifications, settings, first launch). Ids are one segment;
  // engines and key providers are fixed lists. No route here takes a file path except the composer's
  // "+" (POST /kb/materials/file, /kb/imports), whose path comes from the native chooser and is
  // confined by the backend like every other material file.
  { method: 'GET', pattern: /^\/kb\/chats$/ },
  { method: 'POST', pattern: /^\/kb\/chats$/ },
  { method: 'POST', pattern: /^\/kb\/chats\/visual-preflight$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/events$/ },
  { method: 'PUT', pattern: /^\/kb\/chats\/last-choice$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+$/ },
  { method: 'PATCH', pattern: /^\/kb\/chats\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/chats\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/events$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/context-parts$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/answer-frames$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/messages\/[^/]+\/frames\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/chats\/[^/]+\/messages\/[^/]+\/frames\/[^/]+\/pin$/ },
  { method: 'POST', pattern: /^\/kb\/chats\/[^/]+\/messages\/[^/]+\/(?:save|branch)$/ },
  // P2: «Fix in wiki» under an answer — the agent's checked proposal, written as the user's edit.
  { method: 'POST', pattern: /^\/kb\/chats\/[^/]+\/messages\/[^/]+\/wiki-fixes\/[^/]+\/apply$/ },
  { method: 'POST', pattern: /^\/kb\/chats\/[^/]+\/(?:save|read|archive|restore)$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/export$/ },
  { method: 'GET', pattern: /^\/kb\/mentions$/ },
  { method: 'POST', pattern: /^\/kb\/notifications\/[^/]+\/(?:resolve|dismiss)$/ },
  { method: 'POST', pattern: /^\/kb\/notifications\/read$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/corrections$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/bookmarks$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/annotations$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/annotations$/ },
  { method: 'PATCH', pattern: /^\/kb\/materials\/[^/]+\/annotations\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+\/annotations\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/bookmarks$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+\/bookmarks\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/saved-frames$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/saved-frames\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/excluded$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/excluded\/\d+\/restore$/ },
  { method: 'GET', pattern: /^\/kb\/search$/ },
  { method: 'GET', pattern: /^\/kb\/wiki\/pages\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/wiki\/pages\/[^/]+\/history$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/pages\/[^/]+\/history\/[1-9]\d*\/restore$/ },
  { method: 'GET', pattern: /^\/kb\/settings\/(?:health|keys|speech|privacy|about|wiki|recognition|notifications)$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/(?:speech|wiki|recognition|notifications)$/ },
  { method: 'POST', pattern: /^\/kb\/settings\/health\/[^/]+\/[^/]+$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/keys\/(?:openrouter|soniox|openai)$/ },
  { method: 'POST', pattern: /^\/kb\/settings\/keys\/(?:openrouter|soniox|openai)\/check$/ },
  // 0.3.1 H: Settings → Skills — SKAZ's own skills and the switch of one (lowercase id, one segment).
  { method: 'GET', pattern: /^\/kb\/settings\/tools$/ },
  { method: 'PATCH', pattern: /^\/kb\/settings\/tools\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/settings\/tools\/[^/]+\/refresh$/ },
  { method: 'DELETE', pattern: /^\/kb\/settings\/tools\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/paper\/tools\/ext-[a-f0-9]{12}$/ },
  { method: 'POST', pattern: /^\/kb\/paper\/tools\/ext-[a-f0-9]{12}\/undo$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/messages\/[^/]+\/files\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/settings\/skills$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/skills\/[a-z0-9-]+$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/connections\/find$/ },
  { method: 'GET', pattern: /^\/kb\/agents$/ },
  { method: 'GET', pattern: /^\/kb\/accounts$/, noBody: true },
  { method: 'POST', pattern: /^\/kb\/accounts$/ },
  { method: 'PATCH', pattern: /^\/kb\/accounts\/[A-Za-z0-9_-]{1,80}$/ },
  { method: 'DELETE', pattern: /^\/kb\/accounts\/[A-Za-z0-9_-]{1,80}$/, noBody: true },
  { method: 'POST', pattern: /^\/kb\/accounts\/[A-Za-z0-9_-]{1,80}\/check$/, noBody: true },
  { method: 'PUT', pattern: /^\/kb\/agents\/(?:codex|hermes|opencode)\/accounts$/ },
  { method: 'DELETE', pattern: /^\/kb\/agents\/(?:codex|hermes|opencode)\/accounts\/[A-Za-z0-9_-]{1,80}$/, noBody: true },
  { method: 'DELETE', pattern: /^\/kb\/agents\/(?:codex|hermes|opencode)\/accounts\/[A-Za-z0-9_-]{1,80}\/assignment$/, noBody: true },
  { method: 'PUT', pattern: /^\/kb\/accounts\/[A-Za-z0-9_-]{1,80}\/direct$/, noBody: true },
  { method: 'DELETE', pattern: /^\/kb\/accounts\/[A-Za-z0-9_-]{1,80}\/direct$/, noBody: true },
  { method: 'PUT', pattern: /^\/kb\/agents\/default$/ },
  // 0.3.1 K2/K4: show / hide agents, providers and models in the picker; favourites.
  { method: 'PATCH', pattern: /^\/kb\/agents\/models$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/(?:codex|claude_code|hermes|opencode)\/(?:check|install|login)$/ },
  { method: 'GET', pattern: /^\/kb\/agents\/install\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/install\/[^/]+\/cancel$/ },
  // U1: agent updates — what SKAZ's own checks found, the switch, Check for updates, the seen dot;
  // per agent (fixed list): Update (after current work if busy), its Cancel, Skip this version, Roll back.
  { method: 'GET', pattern: /^\/kb\/agents\/updates$/ },
  { method: 'PUT', pattern: /^\/kb\/agents\/updates\/settings$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/updates\/(?:check-now|seen)$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/(?:codex|claude_code|hermes|opencode)\/update(?:\/(?:cancel|skip|rollback))?$/ },
  { method: 'GET', pattern: /^\/kb\/decisions(?:\/cloud-models)?$/ },
  { method: 'PUT', pattern: /^\/kb\/decisions\/(?:provider|local\/model)$/ },
  { method: 'POST', pattern: /^\/kb\/decisions\/(?:test|local\/(?:download|cancel))$/ },
  { method: 'DELETE', pattern: /^\/kb\/decisions\/local$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/(?:file|link|text|web)$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/ingest$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/note-drafts$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/note-drafts\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+\/note-drafts\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/notes$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/notes$/ },
  // H2: queue every material whose wiki job failed or was interrupted again, in one click.
  { method: 'POST', pattern: /^\/kb\/jobs\/retry-failed$/ },
  { method: 'POST', pattern: /^\/kb\/imports$/ },
  { method: 'GET', pattern: /^\/kb\/imports\/(?:active|[a-zA-Z0-9_-]+)$/ },
  // QA E10: a failed or interrupted import says why on its material and starts again from there.
  { method: 'POST', pattern: /^\/kb\/imports\/[^/]+\/(?:retry|cancel)$/ },
  { method: 'POST', pattern: /^\/kb\/links\/classify$/ },
  // U3 (package 2): wiki page list and block edits, rename/move/delete with preview, all recognition
  // fixes, jobs, graph, recordings. Shared routes are listed once, in the U2 block above.
  { method: 'GET', pattern: /^\/kb\/wiki\/catalog(?:\/counts)?$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/pages\/[^/]+\/blocks$/ },
  { method: 'PUT', pattern: /^\/kb\/wiki\/pages\/[^/]+\/blocks\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/wiki\/pages\/[^/]+\/blocks\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/pages\/[^/]+\/blocks\/[^/]+\/recheck$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/pages\/[a-zA-Z0-9_-]{1,128}\/merge$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/merges\/[a-f0-9]{32}\/undo$/, noBody: true },
  { method: 'GET', pattern: /^\/kb\/wiki\/recently-deleted$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/recently-deleted\/[a-f0-9]{32}\/restore$/, noBody: true },
  { method: 'GET', pattern: /^\/kb\/wiki\/check$/ },
  { method: 'POST', pattern: /^\/kb\/wiki\/check\/[a-zA-Z0-9_-]{1,128}$/ },
  // B20: rename and delete a page (with its preview); its file path stays main-only.
  { method: 'PATCH', pattern: /^\/kb\/wiki\/pages\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/wiki\/pages\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/wiki\/pages\/[^/]+\/delete-preview$/ },
  { method: 'PATCH', pattern: /^\/kb\/materials\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/delete-preview$/ },
  { method: 'POST', pattern: /^\/kb\/corrections\/[^/]+\/(?:revert|accept|keep|reapply)$/ },
  { method: 'GET', pattern: /^\/kb\/jobs$/ },
  { method: 'GET', pattern: /^\/kb\/jobs\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/jobs\/[^/]+\/(?:continue|cancel)$/ },
  { method: 'GET', pattern: /^\/kb\/graph$/ },
  { method: 'GET', pattern: /^\/kb\/recordings\/defaults$/ },
  { method: 'POST', pattern: /^\/kb\/recordings$/ },
  { method: 'POST', pattern: /^\/kb\/recordings\/[^/]+\/(?:stop|pause|resume)$/ },
  // F2: a recording's own state, so its material offers "Continue recording" only when it may continue.
  { method: 'GET', pattern: /^\/kb\/recordings\/[^/]+$/ },
  // G: the live panel's text after the material (open monologue + words still being recognised).
  { method: 'GET', pattern: /^\/kb\/recordings\/[^/]+\/live$/ },
  // F2: sign out of SKAZ's own Codex profile; delete the downloaded Whisper model (after a confirmation).
  // Accounts & keys v3: OpenCode signs out of SKAZ's own OpenCode folder too, and (N6 decision 14) Claude
  // Code of SKAZ's own CLAUDE_CONFIG_DIR. Hermes signs out per provider, so it has no sign-out here.
  { method: 'POST', pattern: /^\/kb\/agents\/(?:codex|opencode|claude_code)\/logout$/ },
  { method: 'DELETE', pattern: /^\/kb\/settings\/speech\/local-model$/ },
  // B20: "Check recognition again" of a recording (a backend job on the chosen agent).
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/recognition-check(?:\/[A-Za-z0-9_-]{1,80}\/cancel)?$/ },
  // B20: export into a folder from the native chooser (the backend refuses one inside the library,
  // and a non-empty one without the user's confirmation; development runs keep to their Documents).
  { method: 'GET', pattern: /^\/kb\/export\/target$/ },
  // B20: Wiki/index.md and Wiki/log.md, read-only in the right panel.
  { method: 'GET', pattern: /^\/kb\/wiki\/files\/(?:index|log)$/ },
  { method: 'POST', pattern: /^\/kb\/export$/ },
  // 0.3.1 F5: the chosen chats, pages and materials as .md into a folder (same folder rules as above).
  { method: 'POST', pattern: /^\/kb\/export\/items$/ },
  // 0.3.1 P: the user's answers to agents — Allow / Allow in this chat / Deny, Undo, a question's answer.
  { method: 'POST', pattern: /^\/kb\/permissions\/[^/]+\/(?:decide|undo)$/ },
  { method: 'POST', pattern: /^\/kb\/questions\/[^/]+\/answer$/ },
  // W-2: an agent's web search — Allow once / Allow in this chat / Deny; the chat's grant is read and
  // revoked from the header chip. The query itself is sent by the agent, never by the renderer.
  { method: 'POST', pattern: /^\/kb\/web-searches\/[^/]+\/decide$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/web-search$/ },
  { method: 'DELETE', pattern: /^\/kb\/chats\/[^/]+\/web-search$/ },
  // N7: the user's search rules — Settings → Search, and one chat's changes from the composer panel
  // (Save / Save as global / Reset to Settings, and «Search everywhere once» clicked on a card).
  { method: 'GET', pattern: /^\/kb\/settings\/search$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/search$/ },
  { method: 'GET', pattern: /^\/kb\/chats\/[^/]+\/search-rules$/ },
  { method: 'PUT', pattern: /^\/kb\/chats\/[^/]+\/search-rules$/ },
  { method: 'DELETE', pattern: /^\/kb\/chats\/[^/]+\/search-rules$/ },
  { method: 'POST', pattern: /^\/kb\/chats\/[^/]+\/search-rules\/everywhere-once$/ },
  // 0.4.0 (C0 contract): science, Explore, research tasks, N1 and N3. The OpenAlex key goes one way and
  // never comes back; every id is one path segment.
  { method: 'GET', pattern: /^\/kb\/settings\/science$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/science$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/science\/openalex-key$/ },
  { method: 'POST', pattern: /^\/kb\/science\/search$/ },
  { method: 'GET', pattern: /^\/kb\/science\/works\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/science\/works\/[^/]+\/text$/ },
  { method: 'GET', pattern: /^\/kb\/science\/journal$/ },
  { method: 'POST', pattern: /^\/kb\/settings\/science\/full-text-hint\/dismiss$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/runs$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/runs\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/runs\/[^/]+\/pause$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/runs\/[^/]+\/continue$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/findings$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/findings\/[^/]+$/ },
  { method: 'PUT', pattern: /^\/kb\/explore\/findings\/[a-zA-Z0-9_-]{1,128}\/publication$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/runs\/[^/]+\/cancel$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/jobs$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/map$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/areas$/ },
  { method: 'PATCH', pattern: /^\/kb\/explore\/areas\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/areas\/[^/]+\/materials$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/read-mark$/ },
  { method: 'PUT', pattern: /^\/kb\/materials\/[^/]+\/read-mark$/ },
  { method: 'DELETE', pattern: /^\/kb\/materials\/[^/]+\/read-mark$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/signals$/ },
  { method: 'DELETE', pattern: /^\/kb\/explore\/areas\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/areas\/[^/]+\/opened$/ },
  // EX3 (Explore v2): the searches list (rename, delete) and the state of one finding — seen, dismissed,
  // restored, added to Materials, discussed. Ids are one path segment; the paper's text never passes here.
  { method: 'GET', pattern: /^\/kb\/explore\/searches$/ },
  { method: 'PUT', pattern: /^\/kb\/explore\/searches\/[^/]+\/name$/ },
  { method: 'DELETE', pattern: /^\/kb\/explore\/searches\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/findings\/[^/]+\/(?:seen|dismiss|restore|materials|discuss)$/ },
  // EX2: own topics (sort, merge, move a material), the "Will search" plan and the funnel on view.
  { method: 'POST', pattern: /^\/kb\/explore\/topics\/sort$/ },
  // Explore as an agent with topics: the entrance, one topic with its papers and dossier, and the two kinds of
  // conversation. A conversation is only prepared here; its messages go through the chat service.
  { method: 'GET', pattern: /^\/kb\/explore\/overview$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/topics$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}(?:\/papers)?$/ },
  { method: 'PUT', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}$/ },
  { method: 'DELETE', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/(?:merge|chat|notes|next|sorting|sort|aside\/return)$/ },
  // Watching: what the checks brought, for the window of the agent.
  { method: 'POST', pattern: /^\/kb\/explore\/reports$/ },
  { method: 'PUT', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/notes\/[a-zA-Z0-9_-]{1,128}$/ },
  { method: 'DELETE', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/notes\/[a-zA-Z0-9_-]{1,128}$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/notes\/[a-zA-Z0-9_-]{1,128}\/restore$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/nights\/[a-zA-Z0-9_-]{1,128}\/undo$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/chat$/ },
  // The user's own words for a search that is at work, and the way back.
  { method: 'POST', pattern: /^\/kb\/explore\/runs\/[a-zA-Z0-9_-]{1,128}\/notes$/ },
  { method: 'DELETE', pattern: /^\/kb\/explore\/runs\/[a-zA-Z0-9_-]{1,128}\/notes\/[a-zA-Z0-9_-]{1,128}$/ },
  // Steps of its agent: the cards with Undo, and the notes it writes for the specialists.
  { method: 'GET', pattern: /^\/kb\/explore\/calls$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/calls\/[a-zA-Z0-9_-]{1,128}\/(?:undo|save|run|take)$/ },
  { method: 'PUT', pattern: /^\/kb\/explore\/calls\/[a-zA-Z0-9_-]{1,128}\/note$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/handoffs$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/topics\/[a-zA-Z0-9_-]{1,128}\/handoffs$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/areas\/[^/]+\/merge$/ },
  { method: 'PUT', pattern: /^\/kb\/materials\/[^/]+\/topic$/ },
  { method: 'GET', pattern: /^\/kb\/materials-activity\/explore-unused$/ },
  { method: 'POST', pattern: /^\/kb\/materials-activity\/explore-unused\/keep$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/opened$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/[^/]+\/new-topic$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/plan$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/runs\/[^/]+\/candidates$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/runs\/[^/]+\/candidates\/[^/]+\/fits$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/publication$/ },
  { method: 'PUT', pattern: /^\/kb\/materials\/[a-zA-Z0-9_-]{1,128}\/publication$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/by-publication$/ },
  { method: 'POST', pattern: /^\/kb\/materials\/publication-index$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/publication-counts$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/link-checks$/ },
  { method: 'GET', pattern: /^\/kb\/freshness\/link-checks\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/link-checks\/[^/]+\/pause$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/link-checks\/[^/]+\/continue$/ },
  { method: 'GET', pattern: /^\/kb\/settings\/weekly-check$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/weekly-check$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/weekly-checks$/ },
  { method: 'GET', pattern: /^\/kb\/freshness\/weekly-checks\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/weekly-checks\/[^/]+\/pause$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/weekly-checks\/[^/]+\/continue$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/freshness$/ },
  { method: 'POST', pattern: /^\/kb\/freshness\/marks\/[^/]+\/act$/ },
  { method: 'GET', pattern: /^\/kb\/wiki\/pages\/[^/]+\/freshness$/ },
  { method: 'GET', pattern: /^\/kb\/materials\/[^/]+\/repeats$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/repeat-checks$/ },
  { method: 'GET', pattern: /^\/kb\/explore\/repeat-checks\/[^/]+$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/repeat-checks\/[^/]+\/pause$/ },
  { method: 'POST', pattern: /^\/kb\/explore\/repeat-checks\/[^/]+\/continue$/ },
  // 0.3.1 K1/K3: Hermes' providers in SKAZ's folder. Adding and signing in again open Hermes' own
  // command in Terminal (no key passes through SKAZ); remove / priority carry no secret.
  { method: 'GET', pattern: /^\/kb\/agents\/hermes\/providers$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/hermes\/providers\/(?:add|other|order)$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/hermes\/providers\/[a-z0-9][a-z0-9._-]{0,62}\/credentials\/[A-Za-z0-9_-]{1,64}\/(?:sign-in|priority)$/ },
  { method: 'DELETE', pattern: /^\/kb\/agents\/hermes\/providers\/[a-z0-9][a-z0-9._-]{0,62}\/credentials\/[A-Za-z0-9_-]{1,64}$/ },
  // Accounts & keys v3: a sign-in started here is followed until it ends (no agent command runs);
  // another named Hermes API key (only its name — Hermes asks for the key in Terminal); a whole
  // provider removed from Hermes.
  { method: 'GET', pattern: /^\/kb\/agents\/(?:codex|claude_code|hermes|opencode)\/sign-in$/ },
  { method: 'POST', pattern: /^\/kb\/agents\/hermes\/providers\/[a-z0-9][a-z0-9._-]{0,62}\/keys$/ },
  { method: 'DELETE', pattern: /^\/kb\/agents\/hermes\/providers\/[a-z0-9][a-z0-9._-]{0,62}$/ },
  // 0.3.1 S: decks and tests — a block's view and place, grades, answers, Save to wiki (one id segment);
  // the deck page (its marks, "Study"); the daily limit of new cards.
  { method: 'GET', pattern: /^\/kb\/study-library$/ },
  { method: 'GET', pattern: /^\/kb\/study-library\/(?:counts|section)$/ },
  { method: 'POST', pattern: /^\/kb\/study-library\/[^/]+\/(?:opened|archive|unarchive|keep)$/ },
  { method: 'GET', pattern: /^\/kb\/study-library\/[^/]+\/delete-warning$/ },
  { method: 'GET', pattern: /^\/kb\/study\/(?:settings|overview)$/ },
  { method: 'POST', pattern: /^\/kb\/study\/review$/ },
  { method: 'PATCH', pattern: /^\/kb\/study\/settings$/ },
  { method: 'POST', pattern: /^\/kb\/study\/decks(?:\/(?:plan|preview))?$/ },
  { method: 'GET', pattern: /^\/kb\/study\/decks\/[^/]+$/ },
  { method: 'GET', pattern: /^\/kb\/study\/unclear$/ },
  { method: 'POST', pattern: /^\/kb\/study\/unclear\/clear$/ },
  { method: 'POST', pattern: /^\/kb\/study\/decks\/[^/]+\/(?:marks|study)$/ },
  { method: 'GET', pattern: /^\/kb\/study\/st-[A-Za-z0-9_-]+$/ },
  { method: 'PATCH', pattern: /^\/kb\/study\/st-[A-Za-z0-9_-]+$/ },
  { method: 'POST', pattern: /^\/kb\/study\/st-[A-Za-z0-9_-]+\/(?:grade|pass|mark|answer|check-open|recheck|count|finish|retake|save|rename)$/ },
  // N6 «Я» (Me, N6-ME-API.md): the master switch; one skill read / edited / deleted / created; its
  // versions and a restore; Undo of an agent's edit from its chat chip. Skill ids are one lowercase
  // segment, a version is digits, an edit id `[a-z0-9_-]{1,64}`. No route here lists «Я» for an agent.
  { method: 'GET', pattern: /^\/kb\/me$/ },
  { method: 'PUT', pattern: /^\/kb\/me$/ },
  { method: 'POST', pattern: /^\/kb\/me\/skills$/ },
  { method: 'GET', pattern: /^\/kb\/me\/skills\/[a-z0-9-]{1,48}$/ },
  { method: 'PUT', pattern: /^\/kb\/me\/skills\/[a-z0-9-]{1,48}$/ },
  { method: 'DELETE', pattern: /^\/kb\/me\/skills\/[a-z0-9-]{1,48}$/ },
  { method: 'GET', pattern: /^\/kb\/me\/skills\/[a-z0-9-]{1,48}\/versions$/ },
  { method: 'POST', pattern: /^\/kb\/me\/skills\/[a-z0-9-]{1,48}\/versions\/\d{1,9}\/restore$/ },
  { method: 'POST', pattern: /^\/kb\/me\/edits\/[a-z0-9_-]{1,64}\/undo$/ },
  { method: 'GET', pattern: /^\/kb\/me\/entries(?:\/[a-z0-9-]{1,64}(?:\/history)?)?$/ },
  { method: 'POST', pattern: /^\/kb\/me\/entries(?:\/[a-z0-9-]{1,64}\/restore)?$/ },
  { method: 'PATCH', pattern: /^\/kb\/me\/entries\/[a-z0-9-]{1,64}$/ },
  { method: 'DELETE', pattern: /^\/kb\/me\/(?:data|entries\/[a-z0-9-]{1,64})$/ },
  { method: 'PUT', pattern: /^\/kb\/me\/learning$/ },
  { method: 'POST', pattern: /^\/kb\/me\/retry$/ },
  { method: 'POST', pattern: /^\/kb\/me\/recovery\/reset$/ },
  // Earlier chats: the search over them, and what SKAZ noted from them (facts, one night's undo).
  { method: 'GET', pattern: /^\/kb\/settings\/chat-history$/ },
  { method: 'PUT', pattern: /^\/kb\/settings\/chat-history$/ },
  { method: 'GET', pattern: /^\/kb\/memory$/ },
  { method: 'PATCH', pattern: /^\/kb\/memory$/ },
  { method: 'DELETE', pattern: /^\/kb\/memory\/facts\/\d{1,12}$/ },
  { method: 'POST', pattern: /^\/kb\/memory\/nights\/\d{1,12}\/undo$/ },
];

/**
 * The legacy `PUT /settings` takes every app setting, consent and provider choice included. The
 * renderer only sets recording options here. Consent,
 * keys and providers have their own routes and dialogs. Anything else in the body is refused here,
 * in the main process (final review M5).
 */
export const RENDERER_SETTINGS_FIELDS: ReadonlySet<string> = new Set([
  'native_recording_mode', 'translation_target_language', 'input_device_id', 'capture_system_audio',
]);

function settingsBodyError(body: unknown): string | null {
  if (body === undefined) { return null; }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) { return 'settings body must be an object'; }
  const refused = Object.keys(body).filter((key) => !RENDERER_SETTINGS_FIELDS.has(key));
  return refused.length ? `settings field not allowed from the window: ${refused.join(', ')}` : null;
}

/** The knowledge-library (/kb) rules, for the test that checks them against the backend's routes. */
export function kbRouteRules(): ReadonlyArray<{ method: HttpMethod; pattern: RegExp }> {
  return ROUTES.filter((r) => r.pattern.source.startsWith(String.raw`^\/kb\/`));
}

/** True only for links safe to hand to the OS browser via shell.openExternal. */
export function isAllowedExternalUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

function hasControlChar(path: string): boolean {
  for (let i = 0; i < path.length; i += 1) {
    if (path.charCodeAt(i) < 0x20) { return true; }
  }
  return false;
}

function validatePath(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0) { return 'invalid path'; }
  if (!path.startsWith('/')) { return 'path must start with "/" (absolute URLs are rejected)'; }
  // Reject traversal in raw and percent-encoded forms, plus backslashes. An encoded slash would be
  // decoded by the backend into another route (`/kb/materials/%2F` answered with the list — QA E3).
  if (path.includes('..') || /%2e|%2f|%5c/i.test(path) || path.includes('\\')) {
    return 'path contains traversal or unsafe characters';
  }
  if (hasControlChar(path)) { return 'path contains control characters'; }
  return null;
}

/**
 * Validate a JSON bridge request before it is proxied. Returns an error string
 * when the request must be rejected, or null when it is allowed.
 */
export function validateBridgeRequest(req: BridgeRequestShape): string | null {
  const pathError = validatePath(req.path);
  if (pathError) { return pathError; }

  const allowed = ROUTES.find((r) => r.method === req.method && r.pattern.test(req.path));
  if (!allowed) { return `method/path not allowed: ${req.method} ${req.path}`; }
  if (allowed.noBody && req.body !== undefined) { return 'This request takes no body.'; }
  if (req.path === '/kb/me/recovery/reset') {
    const body = req.body;
    if (!body || typeof body !== 'object' || !('token' in body) || typeof body.token !== 'string'
      || !/^[a-f0-9]{32}$/.test(body.token) || Object.keys(body).length !== 1) {
      return 'Invalid Me recovery confirmation.';
    }
  }
  if (req.method === 'POST' && req.path.endsWith('/diagram')) {
    const body = req.body;
    if (!body || typeof body !== 'object' || !('choice' in body) || !body.choice || typeof body.choice !== 'object'
      || !('engine' in body.choice) || typeof body.choice.engine !== 'string' || !['codex','hermes','opencode'].includes(body.choice.engine)
      || !('model' in body.choice) || typeof body.choice.model !== 'string' || !body.choice.model || body.choice.model.length > 1024
      || ('effort' in body.choice && body.choice.effort !== null && typeof body.choice.effort !== 'string')
      || Object.keys(body.choice).some(key => !['engine','model','effort'].includes(key))
      || !('operation' in body) || typeof body.operation !== 'string' || !/^[A-Za-z0-9_-]{12,80}$/.test(body.operation)
      || ('orientation' in body && (typeof body.orientation !== 'string' || !/^(?:0|90|180|270)x?y?$/.test(body.orientation)))
      || ('retry' in body && typeof body.retry !== 'boolean')
      || Object.keys(body).some(key => !['choice','operation','orientation','retry'].includes(key))) {
      return 'Invalid redraw request body.';
    }
  }
  if (req.deckTag !== undefined &&
      (req.method !== 'POST' || req.path !== '/kb/study/decks' || !isDigestTag(req.deckTag))) {
    return 'Invalid deck preview tag';
  }
  if (req.graphTag !== undefined &&
      (req.method !== 'GET' || req.path !== '/kb/graph' || !isDigestTag(req.graphTag))) {
    return 'Invalid graph tag';
  }

  const removal = req.method === 'POST' && removalRoute.test(req.path);
  if (removal) {
    const body = req.body;
    const confirm = req.path.endsWith('delete-confirm');
    if (!body || typeof body !== 'object' || !('ids' in body) || !Array.isArray(body.ids)
      || !body.ids.length || body.ids.length > 5000
      || body.ids.some(id => typeof id !== 'string' || !id.length || id.length > 128)
      || Object.keys(body).length !== (confirm ? 2 : 1)
      || (confirm && (!('revision' in body) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)))) {
      return 'Invalid material removal request';
    }
  }
  if (req.body !== undefined) {
    let serialized: string;
    try {
      serialized = JSON.stringify(req.body);
    } catch {
      return 'request body is not JSON-serializable';
    }
    // Pasted materials have no product length cap. Chats and notes accept 100,000 characters;
    // JSON may escape each of them to six characters. Keep other routes bounded.
    const chatInput = req.method === 'POST' && req.path === '/kb/chats/visual-preflight';
    const noteInput = ((req.method === 'POST' || req.method === 'PUT') && req.path === '/kb/wiki/paper/note')
      || (req.method === 'POST' && req.path === '/kb/wiki/notes');
    const maxChars = req.method === 'POST' && req.path === '/kb/materials/text'
      ? Infinity
      : chatInput || noteInput || removal
        ? 1_000_000
        : MAX_JSON_BODY_CHARS;
    if (serialized.length > maxChars) {
      return `request body too large (${serialized.length} > ${maxChars} chars)`;
    }
  }
  if (req.method === 'PUT' && req.path === '/settings') { return settingsBodyError(req.body); }
  return null;
}
