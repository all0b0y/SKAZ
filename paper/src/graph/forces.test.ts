import { describe, expect, it } from 'vitest';
import { repelTree as before } from '../../../frontend/src/kb/graph/repulsion';
import { repelTree as after } from './repulsion';
describe('flat tree', () => {
  it('gives the forces the old tree gave', () => {
    for (const count of [9, 800, 3000]) {
      let s = 5; const r = () => { s = (s * 16_807) % 2_147_483_647; return s / 2_147_483_647; };
      const a = Array.from({ length: count }, (_, i) => ({ x: i % 50 === 3 ? 12 : (r() - .5) * 900, y: i % 50 === 3 ? 7 : (r() - .5) * 700, vx: 0, vy: 0, links: 1, fixed: i === 5 }));
      const b = a.map((n) => ({ ...n }));
      before(a, 900, 16); after(b, 900, 16);
      const worst = Math.max(...a.map((n, i) => Math.hypot(n.vx - b[i]!.vx, n.vy - b[i]!.vy) / (1e-9 + Math.hypot(n.vx, n.vy) + 1)));
      expect(worst).toBeLessThan(1e-9);
    }
  });
});
