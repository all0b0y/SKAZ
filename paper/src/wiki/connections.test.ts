import { describe, expect, it } from 'vitest';
import type { KbGraph } from '../types';
import { connectionsFor } from './connections';

const graph: KbGraph = {
  nodes: ['outside', 'first', 'center', 'second'].map(id => ({
    id, title: id, kind: 'concept', folder_ids: [], hub: false, degree: 2,
  })),
  edges: ([
    ['first', 'center'], ['center', 'second'], ['first', 'second'], ['outside', 'first'],
  ] as const).map(([source, target]) => ({
    source, target, kind: 'link', cross_folder: false, page_id: null, block_id: null,
  })),
};

describe('Wiki connections (G3)', () => {
  it('shows incoming and outgoing neighbours and links between them, excluding second hops', () => {
    const { graph: local, places } = connectionsFor('center', graph);
    expect(local.nodes.map(n => n.id)).toEqual(['first', 'center', 'second']);
    expect(local.edges).toEqual(graph.edges.slice(0, 3));
    expect(places.size).toBe(3);
    expect(places.get('center')).toEqual({ x: 0, y: 0 });
    expect(places.get('first')?.y).toBeCloseTo(-74);
    expect(places.get('second')?.y).toBeCloseTo(74);
  });

  it('keeps the page centered in isolation and never substitutes an unrelated graph', () => {
    const single = connectionsFor('center', { ...graph, edges: [] });
    expect([...single.places]).toEqual([['center', { x: 0, y: 0 }]]);
    expect(single.graph.nodes).toHaveLength(1);
    expect(connectionsFor('missing', graph).graph).toEqual({ nodes: [], edges: [] });
  });
});
