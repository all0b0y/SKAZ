import type { KbGraph } from '../types';

// G3 uses the page and its direct links. These positions belong to the small view only.
export function connectionsFor(id: string, graph: KbGraph) {
  const ids = new Set(graph.nodes.map(node => node.id));
  const near = new Set<string>();
  if (ids.has(id)) {
    near.add(id);
    for (const {source, target} of graph.edges) {
      if (source === id && ids.has(target)) {near.add(target);}
      if (target === id && ids.has(source)) {near.add(source);}
    }
  }
  const nodes = graph.nodes.filter(node => near.has(node.id));
  const edges = graph.edges.filter(edge => near.has(edge.source) && near.has(edge.target));
  const places = new Map([...near].map((key, i) => {
    if (!i) {return [key, {x: 0, y: 0}] as const;}
    const a = (i - 1) / (near.size - 1) * Math.PI * 2 - Math.PI / 2;
    return [key, {x: Math.cos(a) * 122, y: Math.sin(a) * 74}] as const;
  }));
  return {graph: {nodes, edges}, places};
}
