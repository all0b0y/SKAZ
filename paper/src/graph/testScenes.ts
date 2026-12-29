/** Graphs for the tests of the map and the rules an arrangement has to keep. Test code only. */
import type { Atlas } from './atlas';
import type { LineKind, SheetGraph, SheetNode } from './data';
import { ISLAND_GAP, PAGE_GAP } from './islands';
import type { Ground, Point } from './islands';

export function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d_2b_79_f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The value a test relies on, or a clear failure. */
export function must<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) { throw new Error('The test expected a ' + what); }
  return value;
}
const named = (id: string) => ({ id, name: id.charAt(0).toUpperCase() + id.slice(1) });

export type Draft = Partial<Pick<SheetNode, 'title' | 'kind' | 'folder_ids' | 'material_ids'>> & { id: string };
export type Link = readonly [from: string, to: string, line: LineKind];

/** `topics`: material id → topic id. Names are the ids with a capital letter. */
export function graphOf(pages: ReadonlyArray<Draft>, links: ReadonlyArray<Link> = [], topics: Readonly<Record<string, string>> = {}): SheetGraph {
  const near = new Map(pages.map(page => [page.id, new Set<string>()]));
  for (const [a, b] of links) { near.get(a)?.add(b); near.get(b)?.add(a); }
  const nodes = pages.map<SheetNode>(page => ({
    title: 'Page ' + page.id, kind: 'concept', folder_ids: [], material_ids: [], hub: false, ...page, degree: near.get(page.id)?.size ?? 0,
  }));
  const folders = new Map(nodes.map(node => [node.id, node.folder_ids]));
  return {
    nodes,
    edges: links.map(([source, target, line]) => ({
      source, target, line, kind: line === 'connection' ? 'connection' : 'link', page_id: null, block_id: null,
      cross_folder: !folders.get(source)?.some(folder => folders.get(target)?.includes(folder)),
    })),
    folders: [...new Set(nodes.flatMap(node => node.folder_ids))].map(named),
    materials: [...new Set(nodes.flatMap(node => node.material_ids))].map(id => ({ ...named(id), topic: topics[id] ?? null })),
    topics: [...new Set(Object.values(topics))].map(named),
  };
}

/** A library with folders of different size, pages in two folders and all three kinds of lines. */
export interface Size { folders: number; pages: number; shared?: number; loose?: number; links?: number; themes?: number }
export function library(seed: number, { folders, pages, shared = 0.04, loose = 0.03, links = 2, themes = 0 }: Size): SheetGraph {
  const next = random(seed);
  const pick = (count: number) => Math.floor(next() * count);
  const topics: Record<string, string> = {};
  const drafts = Array.from({ length: pages }, (_, i): Draft => {
    const own = Math.floor(folders * next() ** 1.6);
    const other = (own + 1 + pick(Math.max(1, folders - 1))) % folders;
    const chance = next();
    const theme = Math.floor(themes * next() ** 1.4), material = `m${own}-${theme}`;
    if (themes) { topics[material] = 't' + theme; }
    return {
      id: 'p' + i, material_ids: themes ? [material] : [], kind: next() < 0.2 ? 'note' : 'concept',
      folder_ids: chance < loose ? [] : chance < loose + shared && other !== own ? ['f' + own, 'f' + other] : ['f' + own],
    };
  });
  const lines: Array<Link> = [];
  for (let i = 0; i < pages * links; i += 1) {
    const a = pick(pages);
    const b = next() < 0.8 ? Math.min(pages - 1, a + 1 + pick(6)) : pick(pages);
    if (a !== b) { lines.push(['p' + a, 'p' + b, (['connection', 'text', 'auto'] as const)[pick(3)] ?? 'text']); }
  }
  return graphOf(drafts, lines, topics);
}

const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
const reach = (points: ReadonlyArray<Point>) => 1e-6 * Math.max(1, ...points.map(point => Math.abs(point.x) + Math.abs(point.y)));
const at = <T>(list: ReadonlyArray<T>, i: number) => must(list[i % list.length]);

export function convex(outline: ReadonlyArray<Point>): boolean {
  const slack = reach(outline) * 10;
  const turns = outline.map((point, i) => cross(point, at(outline, i + 1), at(outline, i + 2)));
  return outline.length >= 3 && (turns.every(turn => turn >= -slack) || turns.every(turn => turn <= slack)) && turns.some(turn => Math.abs(turn) > slack);
}

/** For a convex outline, in either direction. */
export function inside(outline: ReadonlyArray<Point>, point: Point): boolean {
  const slack = reach(outline) * 10;
  const sides = outline.map((corner, i) => cross(corner, at(outline, i + 1), point));
  return sides.every(side => side >= -slack) || sides.every(side => side <= slack);
}

function apart(one: ReadonlyArray<Point>, two: ReadonlyArray<Point>): boolean {
  return [one, two].some(shape => shape.some((corner, i) => {
    const next = at(shape, i + 1);
    const nx = corner.y - next.y, ny = next.x - corner.x;
    if (Math.hypot(nx, ny) < 1e-9) { return false; }
    const along = (point: Point) => point.x * nx + point.y * ny;
    const [first, second] = [one, two].map(points => points.map(along));
    return Math.max(...must(first)) <= Math.min(...must(second)) || Math.max(...must(second)) <= Math.min(...must(first));
  }));
}

const square = (point: Point) => [Math.floor(point.x / ISLAND_GAP), Math.floor(point.y / ISLAND_GAP)] as const;

/** Every broken rule in words, a few of each kind. An empty list means the arrangement is right. */
export function problems(atlas: Atlas, { places, circles, outlines }: Ground): Array<string> {
  const found: Array<string> = [];
  const counts = new Map<string, number>();
  const say = (rule: string, detail: string) => {
    const count = (counts.get(rule) ?? 0) + 1;
    counts.set(rule, count);
    if (count <= 3) { found.push(rule + ': ' + detail); }
  };
  const all = atlas.graph.nodes.map(node => node.id);
  if (places.size !== all.length) { say('one place for each page', places.size + ' places for ' + all.length + ' pages'); }
  const points = all.flatMap(id => {
    const point = places.get(id);
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) { say('a finite place', id); return []; }
    return [{ id, ...point }];
  });
  const groups = atlas.areas.flatMap(area => area.groups);
  const area = new Map(groups.flatMap(group => group.pages.map(page => [page, group.area] as const)));
  const own = new Map(groups.flatMap(group => group.pages.map(page => [page, group.id] as const)));
  // Neighbours by squares of the sheet: ten thousand pages are compared only with those near them.
  const squares = new Map<string, Array<(typeof points)[number]>>();
  for (const a of points) {
    const [column, row] = square(a);
    for (let x = column - 1; x <= column + 1; x += 1) {
      for (let y = row - 1; y <= row + 1; y += 1) {
        for (const b of squares.get(x + ':' + y) ?? []) {
          const d = Math.hypot(a.x - b.x, a.y - b.y), one = area.get(a.id), two = area.get(b.id);
          if (d < PAGE_GAP - 1e-3) { say('pages keep their distance', `${a.id} and ${b.id} are ${d.toFixed(1)} apart`); }
          else if (one !== undefined && two !== undefined && one !== two && d < ISLAND_GAP - 1e-3) {
            say('folders keep their distance', `${a.id} and ${b.id} are ${d.toFixed(1)} apart`);
          }
        }
      }
    }
    const key = column + ':' + row;
    squares.set(key, [...squares.get(key) ?? [], a]);
  }
  if (circles.size !== groups.length) { say('one circle for each group', circles.size + ' for ' + groups.length); }
  for (const [i, group] of groups.entries()) {
    const circle = circles.get(group.id);
    if (!circle) { say('a circle', group.id); continue; }
    for (const point of points) {
      const holds = Math.hypot(point.x - circle.x, point.y - circle.y) <= circle.r;
      if (holds !== (own.get(point.id) === group.id)) { say(holds ? 'a circle holds no other page' : 'a circle holds its pages', group.id + ', ' + point.id); }
    }
    for (const other of groups.slice(i + 1)) {
      const second = circles.get(other.id);
      if (second && Math.hypot(second.x - circle.x, second.y - circle.y) < second.r + circle.r - 1e-6) { say('circles do not cross', group.id + ' and ' + other.id); }
    }
  }
  if (outlines.size !== atlas.areas.length) { say('one outline for each folder', outlines.size + ' for ' + atlas.areas.length); }
  for (const [i, { id }] of atlas.areas.entries()) {
    const outline = outlines.get(id);
    if (!outline || !convex(outline)) { say('a convex outline', id); continue; }
    for (const point of points) {
      const holds = inside(outline, point);
      if (holds !== (area.get(point.id) === id)) { say(holds ? 'an outline holds no other page' : 'an outline holds its pages', id + ', ' + point.id); }
    }
    for (const other of atlas.areas.slice(i + 1)) {
      const second = outlines.get(other.id);
      if (second && !apart(outline, second)) { say('outlines do not cross', id + ' and ' + other.id); }
    }
  }
  return found;
}

export function middle(pages: ReadonlyArray<string>, places: ReadonlyMap<string, Point>): Point {
  const points = pages.map(page => must(places.get(page), 'place for ' + page));
  return { x: points.reduce((sum, point) => sum + point.x, 0) / points.length, y: points.reduce((sum, point) => sum + point.y, 0) / points.length };
}
export const between = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
export const mean = (list: ReadonlyArray<number>) => list.reduce((sum, value) => sum + value, 0) / list.length;
const span = (values: ReadonlyArray<number>) => values.reduce((a, b) => Math.max(a, b)) - values.reduce((a, b) => Math.min(a, b));
export function proportion(places: ReadonlyMap<string, Point>): number {
  const points = [...places.values()];
  return span(points.map(point => point.x)) / Math.max(1, span(points.map(point => point.y)));
}
/** How far each of these pages has moved, `together`: apart from the way their group itself went. */
export function shifts(pages: ReadonlyArray<string>, before: ReadonlyMap<string, Point>, after: ReadonlyMap<string, Point>, together = false): Array<number> {
  const known = pages.filter(page => before.has(page) && after.has(page));
  const zero = { x: 0, y: 0 }, a = together ? middle(known, before) : zero, b = together ? middle(known, after) : zero;
  return known.map(page => {
    const from = must(before.get(page)), to = must(after.get(page));
    return Math.hypot(to.x - b.x - from.x + a.x, to.y - b.y - from.y + a.y);
  });
}
