// Ported from r053-paper/src/js/explore.js, radarHTML and main. Keep the original SVG geometry.
import { memo } from 'react';
import { send, useData } from '../core';
import type { KbDatedMaterials, KbFinding } from '../types';

import { X0, X1, X2, xOf } from './reference';

type Props = { findings: Array<KbFinding>; sel?: string; added: ReadonlySet<string>; select: (id:string) => void };
const W = 640, H = 230, P = 18;
// Keep the original axis, even when the publication predates it.
const yearX = (year:number) => P + xOf(Math.min(X2, Math.max(X0, year)), W - 2 * P);
const grid = Array.from({ length: 33 }, (_, i) => Array.from({ length: 9 }, (_, j) => <circle key={i*10+j} cx={P + i * ((W - 2 * P) / 32)} cy={P + j * ((H - 2 * P - 6) / 8)} r=".8" className="rd-grid"/>));
const ticks = ([[1885, '1885'], [1990, '1990'], [2006, '2006'], [2016, '2016'], [2026, '2026']] as const).map(([y, l]) => <text key={y} x={(P + xOf(y, W - 2 * P)).toFixed(1)} y={H - 2} textAnchor="middle">{l}</text>);

function Radar({findings, added, sel, select}: Props) {
    const {data} = useData('materials:explore:radar', () =>
      send<KbDatedMaterials>('POST', '/kb/materials/by-publication', {dates:{unknown:'exclude'}, limit:100}));
    const papers = data?.materials ?? [];
    const peak = Math.max(1, ...papers.map(p => p.wiki_pages));
    const radarLib = papers.flatMap(p => typeof p.publication.year !== 'number' ? [] : [{
      id: p.material_id, title: p.title, year: p.publication.year, w: p.wiki_pages / peak,
    }]);
    const lib = radarLib.map((m) => <circle key={m.id} cx={yearX(m.year).toFixed(1)} cy={(H - P - m.w * (H - 2 * P) * 0.78).toFixed(1)} r={(2.4 + m.w * 2.4).toFixed(1)} className="rd-lib"><title>{m.title} · {m.year}</title></circle>);
    const finds = findings.map(item => {
      if (typeof item.work.publication.year !== 'number') {return null;}
      const x = { id:item.id, title:item.work.title, year:item.work.publication.year,
        rel:item.relevance ?? 0, reason:item.origin.kind };
      const cx = yearX(x.year), cy = H - P - x.rel * (H - 2 * P);
      return <g className={'rd-find' + (x.reason === 'search' ? ' is-search' : '') + (added.has(x.id) ? ' is-added' : '') + (sel === x.id ? ' is-sel' : '')} role="button" tabIndex={0} aria-label={x.title} key={x.id} onClick={() => select(x.id)} onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(x.id); } }} data-id={x.id}><circle cx={cx.toFixed(1)} cy={cy.toFixed(1)} r="7"/><circle cx={cx.toFixed(1)} cy={cy.toFixed(1)} r="2.2" className="core"/><title>{x.title} · {x.year}</title></g>;
    });
    return <svg className="rd-svg" viewBox="0 0 640 230" role="group" aria-label="Your library and the results by year">{grid}
      <line x1={P + xOf(X1, W - 2 * P)} x2={P + xOf(X1, W - 2 * P)} y1={P} y2={H - P} className="rd-cut"/>{lib}{finds}{ticks}</svg>;

}

export const Chart = memo(function Chart(props: Props) {
  return (
      <section className="x-chart">
        <div className="x-chart__h"><h2>Where the results sit</h2><span className="x-legend"><i className="lg-lib"></i>You have it<i className="lg-find"></i>You don’t</span></div>
        <div className="x-chart__body"><Radar {...props}/>
          <p className="x-chart__how">Each dot is a material in your library, placed by its year. The higher it sits, the more of your wiki it touches. Rings are papers you don’t have: a ring far from the dots is new ground, a ring among them fills in what you know. Click one to open it below.</p></div>
      </section>
  );
});
