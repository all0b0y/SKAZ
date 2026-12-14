/**
 * Work the r052 interface needs that the backend and the bridge do not offer yet.
 *
 * Each route below is a contract: it must appear in `types.gen.ts` (generated from the backend's OpenAPI) with this
 * shape. Once it does, `closedGaps` stops compiling: point the features at `{ route }` and delete the gap.
 * Behaviour that types cannot show lives in tests tagged `[gap:Gnn]` (backend/tests/spec/test_ui_gaps.py and others).
 */
import type { KbEndpoints, KbRoute } from '../api/kb/types.gen';
import type { BridgeApi } from '../api/bridge';

export type SpecGapEndpoints = Record<never, never>;
export type GapRoute = keyof SpecGapEndpoints;

/** Main-process work the renderer calls through `window.skaz`. */
export type SpecGapBridge = Record<never, never>;
export type GapBridge = keyof SpecGapBridge;

export interface Gap {
  title: string;
  routes: ReadonlyArray<GapRoute>;
  bridge?: ReadonlyArray<GapBridge>;
  /** Main process: what must exist besides bridge calls (protocols, file watching). */
  main?: string;
}

export const GAPS = {} as const satisfies Record<string, Gap>;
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
