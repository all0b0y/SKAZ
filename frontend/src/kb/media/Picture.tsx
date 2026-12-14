import { useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { Button } from '../ui';
import { ClipArea, useRegions } from './ClipArea';
import './picture.css';

export function Picture({ material, src }: { material: { id: string; title: string }; src: string }) {
  const [zoom, scale] = useState(100);
  const [angle, turn] = useState(0);
  const [ratio, setRatio] = useState(1);
  const [text, showText] = useState(false);
  const [focus, highlight] = useState<number>();
  const drag = useRef<{ x: number; y: number } | null>(null);
  const { state, reload } = useRegions(material.id, text);
  const quarter = angle % 180 !== 0;
  const aspect = quarter ? 1 / ratio : ratio;
  const canvas: CSSProperties & { '--picture-width': string } = {
    '--picture-width': 'min(' + zoom + '%, ' + zoom * .62 * aspect + 'vh)',
  };
  return <>
    <div className="r50p__tb m52__tb">
      <Button size="sm" aria-label="Zoom out" disabled={zoom <= 25} onClick={() => scale(zoom - 25)}>−</Button>
      <output>{zoom}%</output>
      <Button size="sm" aria-label="Zoom in" disabled={zoom >= 400} onClick={() => scale(zoom + 25)}>+</Button>
      <Button size="sm" onClick={() => scale(100)}>Fit</Button>
      <Button size="sm" onClick={() => turn((angle + 90) % 360)}>Rotate</Button>
      <Button size="sm" aria-pressed={text} onClick={() => showText(!text)}>Text</Button>
    </div>
    <div className="kb-picture">
      <div className="kb-picture__canvas m52i__view" style={canvas}>
        <ClipArea material={material} rotation={angle} regions={state.value?.regions}>
          <div style={{ aspectRatio: String(aspect) }} className="kb-picture__frame"
            onPointerDown={(e) => {
              if (e.button !== 0) { return; }
              e.currentTarget.setPointerCapture?.(e.pointerId);
              drag.current = { x: e.clientX, y: e.clientY };
            }}
            onPointerMove={(e) => {
              if (!drag.current) { return; }
              const view = e.currentTarget.closest('.kb-picture__canvas');
              view?.scrollBy?.(drag.current.x - e.clientX, drag.current.y - e.clientY);
              drag.current = { x: e.clientX, y: e.clientY };
            }} onLostPointerCapture={() => { drag.current = null; }} onPointerUp={() => { drag.current = null; }}>
            <div className="kb-picture__plane" style={{ width: (quarter ? ratio : 1) * 100 + '%',
              height: (quarter ? 1 / ratio : 1) * 100 + '%', transform: 'translate(-50%, -50%) rotate(' + angle + 'deg)' }}>
              <img alt={material.title} src={src} draggable={false}
                onLoad={({ currentTarget }) => setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)} />
              {text && state.value?.regions.map(({ rect: r }, i) =>
                <span key={i} className={focus === i ? 'is-focused' : ''} style={{ left: r.x * 100 + '%', top: r.y * 100 + '%',
                  width: r.w * 100 + '%', height: r.h * 100 + '%' }} />)}
            </div>
          </div>
        </ClipArea>
      </div>
      {text && <section className="m52__side" aria-label="Found in the picture"><h3>Found in the picture</h3>
        {state.load === 'loading' && <p role="status">Reading the picture…</p>}
        {state.load === 'error' && <p role="alert">{state.error} <Button onClick={reload}>Try again</Button></p>}
        {state.value?.regions.length === 0 && <p>No text found.</p>}
        {state.value?.regions.map((word, i) => <span key={i} onMouseEnter={() => highlight(i)}
          onMouseLeave={() => highlight(undefined)}>{word.text} </span>)}
      </section>}
    </div>
  </>;
}
