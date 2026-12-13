/**
 * Work the r052 interface needs that the backend and the bridge do not offer yet.
 *
 * Each route below is a contract: it must appear in `types.gen.ts` (generated from the backend's OpenAPI) with this
 * shape. Once it does, `closedGaps` stops compiling: point the features at `{ route }` and delete the gap.
 * Behaviour that types cannot show lives in tests tagged `[gap:Gnn]` (backend/tests/spec/test_ui_gaps.py and others).
 */
import type { KbChat, KbChatSummary, KbEndpoints, KbJob, KbPage, KbRoute } from '../api/kb/types.gen';
import type { BridgeApi } from '../api/bridge';

type None = Record<string, never>;
type Endpoint<P, Q, B, R, S extends number = 200> = { path: P; query: Q; body: B; response: R; status: S };
type Mat = { material_id: string };
type MatAnd<K extends string> = Mat & Record<K, string>;

/** Fractions of the page, slide, image or video frame: 0 ≤ x, y, w, h ≤ 1. */
export interface SpecRect { x: number; y: number; w: number; h: number }

// G01 · reader annotations ---------------------------------------------------------------------------------------
/** Offsets inside one fragment; `quote` re-anchors the mark when the material is read again. */
export interface SpecAnchor { fragment_id: string; start: number; end: number; quote: string; page: number | null }
export type SpecMarkColor = 'blue' | 'green' | 'violet' | 'rose' | 'grey';
export interface SpecAnnotation {
  id: string; material_id: string; anchor: SpecAnchor; style: 'highlight' | 'underline'; color: SpecMarkColor;
  comment: string | null; created_at: string; updated_at: string;
}
export interface SpecAnnotationCreate { anchor: SpecAnchor; style: 'highlight' | 'underline'; color: SpecMarkColor; comment?: string | null }
export interface SpecAnnotationPatch { style?: 'highlight' | 'underline'; color?: SpecMarkColor; comment?: string | null }

// G02 · saved clips: video moments, areas, slides, figures ------------------------------------------------------
export type SpecClipTarget =
  | { kind: 'moment'; start_ms: number; end_ms: number }
  | { kind: 'area'; page: number | null; slide: number | null; rect: SpecRect }
  | { kind: 'slide'; slide: number }
  | { kind: 'figure'; figure_id: string };
export interface SpecClip {
  id: string; material_id: string; target: SpecClipTarget; title: string; note: string | null;
  /** Words inside an area or the transcript of a moment, as found; null when there are none. */
  text: string | null;
  /** A kept still (existing saved-frames store); null when not asked for or the source does not allow it. */
  still_frame_id: string | null;
  created_at: string;
}
export interface SpecClipCreate { target: SpecClipTarget; title: string; note?: string | null; keep_still?: boolean }
export interface SpecClipPatch { title?: string; note?: string | null }

// G03 · playback: nothing is copied; a link plays in the source's own player, a file from where it lies ----------
export interface SpecPlayback {
  kind: 'embed' | 'file' | 'none';
  /** The source's embeddable player URL, or the main process's media URL for a local file. */
  url: string | null;
  file_state: 'found' | 'moved' | null;
  path: string | null;
  stills: 'allowed' | 'not_allowed';
  duration_ms: number | null;
  chapters: Array<{ start_ms: number; title: string }>;
}

// G04 · slides and page images ---------------------------------------------------------------------------------
export interface SpecPageImage { page: number; width: number; height: number; image: string }
export interface SpecSlide { n: number; title: string | null; text: string; notes: string | null; image: string }

// G05 · text found in pictures, with where it is ---------------------------------------------------------------
export interface SpecTextRegion { text: string; rect: SpecRect; page: number | null; confidence: number | null }

// G06 · figures in documents ----------------------------------------------------------------------------------
export interface SpecAxis {
  label: string | null; scale: 'linear' | 'log' | 'category'; min: number | null; max: number | null;
  ticks: Array<{ value: number | string; label: string }>;
}
/** How a value is known: read from the PDF's own drawing, printed on the chart, or measured from pixels (± error). */
export interface SpecPoint { x: number | string; y: number; how: 'drawing' | 'printed' | 'measured'; error: number | null }
/** Redrawn marks laid over the original; the interface draws "Redrawn" only when `passed`. */
export interface SpecCheck { passed: boolean; max_offset: number; unit: 'pt' | 'px'; marks: number }
export interface SpecChartData {
  chart: 'line' | 'bar' | 'scatter'; x: SpecAxis; y: SpecAxis;
  series: Array<{ name: string; points: Array<SpecPoint> }>; check: SpecCheck;
}
export interface SpecPageRegion { kind: 'chart' | 'table' | 'picture' | 'text'; rect: SpecRect; label: string | null }
export interface SpecFigure {
  id: string; page: number; rect: SpecRect; caption: string | null;
  /** `page`: the whole page was kept as one picture; `regions` then says what was found on it. */
  source: 'vector' | 'raster' | 'page';
  regions: Array<SpecPageRegion>;
  data: SpecChartData | null;
}

// G07 · history of wiki pages and notes ------------------------------------------------------------------------
export interface SpecPageVersion { version: number; at: string; by: 'agent' | 'user'; summary: string; added: Array<string>; removed: Array<string> }

// G08 · a deck from chosen sources -----------------------------------------------------------------------------
export interface SpecDeckRequest { sources: Array<string>; count: number; kind: 'qa' | 'cloze' | 'mix'; title?: string | null }
export interface SpecDeckPreview { title: string; cards: Array<{ front: string; back: string; kind: 'qa' | 'cloze'; source: string }> }

// G12 · page bookmarks -----------------------------------------------------------------------------------------
export interface SpecBookmark { id: string; material_id: string; page: number | null; fragment_id: string | null; created_at: string }

// G11 · which events notify ------------------------------------------------------------------------------------
export type SpecNotifyKind = 'decisions' | 'materials_ready' | 'connections' | 'exports';
export interface SpecNotifyRules { rules: Array<{ kind: SpecNotifyKind; on: boolean }> }

export interface SpecGapEndpoints {
  'GET /kb/materials/{material_id}/annotations': Endpoint<Mat, None, never, { annotations: Array<SpecAnnotation> }>;
  'POST /kb/materials/{material_id}/annotations': Endpoint<Mat, None, SpecAnnotationCreate, SpecAnnotation, 201>;
  'PATCH /kb/materials/{material_id}/annotations/{annotation_id}': Endpoint<MatAnd<'annotation_id'>, None, SpecAnnotationPatch, SpecAnnotation>;
  'DELETE /kb/materials/{material_id}/annotations/{annotation_id}': Endpoint<MatAnd<'annotation_id'>, None, never, SpecAnnotation>;

  'GET /kb/materials/{material_id}/clips': Endpoint<Mat, None, never, { clips: Array<SpecClip> }>;
  'POST /kb/materials/{material_id}/clips': Endpoint<Mat, None, SpecClipCreate, SpecClip, 201>;
  'PATCH /kb/materials/{material_id}/clips/{clip_id}': Endpoint<MatAnd<'clip_id'>, None, SpecClipPatch, SpecClip>;
  'DELETE /kb/materials/{material_id}/clips/{clip_id}': Endpoint<MatAnd<'clip_id'>, None, never, SpecClip>;

  'GET /kb/materials/{material_id}/playback': Endpoint<Mat, None, never, SpecPlayback>;
  'PUT /kb/materials/{material_id}/file': Endpoint<Mat, None, { path: string }, SpecPlayback>;

  'GET /kb/materials/{material_id}/pages/{page}': Endpoint<Mat & { page: number }, { width?: number }, never, SpecPageImage>;
  'GET /kb/materials/{material_id}/slides': Endpoint<Mat, None, never, { slides: Array<SpecSlide>; source: 'pptx' | 'key' }>;

  'GET /kb/materials/{material_id}/text-regions': Endpoint<Mat, { page?: number }, never, { regions: Array<SpecTextRegion>; engine: 'pdf' | 'vision' | 'tesseract' }>;

  'GET /kb/materials/{material_id}/figures': Endpoint<Mat, None, never, { figures: Array<SpecFigure> }>;
  'POST /kb/materials/{material_id}/figures/{figure_id}/read': Endpoint<MatAnd<'figure_id'>, None, never, SpecFigure>;

  'GET /kb/wiki/pages/{page_id}/history': Endpoint<{ page_id: string }, None, never, { versions: Array<SpecPageVersion> }>;
  'POST /kb/wiki/pages/{page_id}/history/{version}/restore': Endpoint<{ page_id: string; version: number }, None, never, KbPage>;

  'POST /kb/study/decks/preview': Endpoint<None, None, SpecDeckRequest, SpecDeckPreview>;
  'POST /kb/study/decks': Endpoint<None, None, SpecDeckRequest, KbJob, 202>;

  'GET /kb/chats/archived': Endpoint<None, { limit?: number }, never, { chats: Array<KbChatSummary> }>;
  'POST /kb/chats/{chat_id}/archive': Endpoint<{ chat_id: string }, None, never, KbChatSummary>;
  'POST /kb/chats/{chat_id}/restore': Endpoint<{ chat_id: string }, None, never, KbChatSummary>;

  'POST /kb/chats/{chat_id}/messages/{message_id}/branch': Endpoint<{ chat_id: string; message_id: string }, None, { text?: string | null }, KbChat, 201>;

  'GET /kb/materials/{material_id}/bookmarks': Endpoint<Mat, None, never, { bookmarks: Array<SpecBookmark> }>;
  'POST /kb/materials/{material_id}/bookmarks': Endpoint<Mat, None, { page: number | null; fragment_id: string | null }, SpecBookmark, 201>;
  'DELETE /kb/materials/{material_id}/bookmarks/{bookmark_id}': Endpoint<MatAnd<'bookmark_id'>, None, never, SpecBookmark>;

  'GET /kb/settings/notifications': Endpoint<None, None, never, SpecNotifyRules>;
  'PUT /kb/settings/notifications': Endpoint<None, None, { kind: SpecNotifyKind; on: boolean }, SpecNotifyRules>;
}
export type GapRoute = keyof SpecGapEndpoints;

/** Main-process work the renderer calls through `window.skaz`. */
export interface SpecGapBridge {
  /** File dialog for a moved local file; returns the new path, which `PUT …/file` then records. */
  chooseMovedFile(materialId: string): Promise<string | null>;
  /** Reveal the material's original file in Finder or Explorer. */
  showMaterialFile(materialId: string): Promise<boolean>;
}
export type GapBridge = keyof SpecGapBridge;

export interface Gap {
  title: string;
  routes: ReadonlyArray<GapRoute>;
  bridge?: ReadonlyArray<GapBridge>;
  /** Main process: what must exist besides bridge calls (protocols, file watching). */
  main?: string;
}

export const GAPS = {
  G01: { title: 'Reader annotations: highlight, underline, colour, comment, delete', routes: [
    'GET /kb/materials/{material_id}/annotations', 'POST /kb/materials/{material_id}/annotations',
    'PATCH /kb/materials/{material_id}/annotations/{annotation_id}', 'DELETE /kb/materials/{material_id}/annotations/{annotation_id}'] },
  G02: { title: 'Saved clips: video moments, areas on pages, slides and pictures, figures', routes: [
    'GET /kb/materials/{material_id}/clips', 'POST /kb/materials/{material_id}/clips',
    'PATCH /kb/materials/{material_id}/clips/{clip_id}', 'DELETE /kb/materials/{material_id}/clips/{clip_id}'] },
  G03: { title: 'Video plays in the window from its source; a moved file can be found again',
    routes: ['GET /kb/materials/{material_id}/playback', 'PUT /kb/materials/{material_id}/file'],
    bridge: ['chooseMovedFile', 'showMaterialFile'],
    main: 'A media protocol that streams a local file with range requests, read-only, only for files the library knows.' },
  G04: { title: 'Pages and slides as pictures, with slide text and speaker notes',
    routes: ['GET /kb/materials/{material_id}/pages/{page}', 'GET /kb/materials/{material_id}/slides'] },
  G05: { title: 'Text found in pictures and scanned pages, with its place', routes: ['GET /kb/materials/{material_id}/text-regions'] },
  G06: { title: 'Figures in documents: boxes, whole-page regions, numbers with provenance and an overlay check',
    routes: ['GET /kb/materials/{material_id}/figures', 'POST /kb/materials/{material_id}/figures/{figure_id}/read'] },
  G07: { title: 'History of wiki pages and notes, restore a version',
    routes: ['GET /kb/wiki/pages/{page_id}/history', 'POST /kb/wiki/pages/{page_id}/history/{version}/restore'] },
  G08: { title: 'New deck from chosen sources, with a preview', routes: ['POST /kb/study/decks/preview', 'POST /kb/study/decks'] },
  G09: { title: 'Archive and restore chats', routes: ['GET /kb/chats/archived', 'POST /kb/chats/{chat_id}/archive', 'POST /kb/chats/{chat_id}/restore'] },
  G10: { title: 'Branch a chat from a message', routes: ['POST /kb/chats/{chat_id}/messages/{message_id}/branch'] },
  G11: { title: 'Choose which events notify', routes: ['GET /kb/settings/notifications', 'PUT /kb/settings/notifications'] },
  G12: { title: 'Bookmark pages in the readers', routes: ['GET /kb/materials/{material_id}/bookmarks',
    'POST /kb/materials/{material_id}/bookmarks', 'DELETE /kb/materials/{material_id}/bookmarks/{bookmark_id}'] },
} as const satisfies Record<string, Gap>;
export type GapId = keyof typeof GAPS;

// Every contract route belongs to exactly one gap.
type Listed = (typeof GAPS)[GapId]['routes'][number];
export const unlistedRoutes: [Exclude<GapRoute, Listed>] extends [never] ? 'none' : Exclude<GapRoute, Listed> = 'none';

// Ratchets: these stop compiling when the product catches up, so the spec cannot go stale.
type Closed = Extract<GapRoute, KbRoute>;
type SameShape<R extends Closed> = [KbEndpoints[R]['response'], KbEndpoints[R]['body']] extends [SpecGapEndpoints[R]['response'], SpecGapEndpoints[R]['body']] ? 'same' : 'differs';
export const closedGaps: [Closed] extends [never] ? 'none' : { implemented: Closed; shape: SameShape<Closed> } = 'none';
type BridgeClosed = Extract<GapBridge, keyof BridgeApi>;
export const closedBridge: [BridgeClosed] extends [never] ? 'none' : { implemented: BridgeClosed } = 'none';
