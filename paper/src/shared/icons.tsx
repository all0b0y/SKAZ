import type {CSSProperties} from 'react';
import {useLook} from './state';
import marks from './providers.json';

type IconProps = {name: string; className?: string; size?: number};
export function Icon({name, className = '', size}: IconProps) {
  return <svg className={('i ' + className).trim()} style={size ? {width:size,height:size} : undefined}
    aria-hidden="true"><use href={'#i-' + name}/></svg>;
}
const providerMarks = new Map<string,string>(Object.entries(marks));
const brandNames = new Set(Array.from(document.querySelectorAll('symbol[id^="b-"]'), node => node.id.slice(2)));
export function Brand({name, className = ''}: IconProps) {
  const {provIcons} = useLook();
  const svg = providerMarks.get(name) ?? providerMarks.get(name+'-color');
  if (brandNames.has(name) && !className.includes('pi--')) {
    return <svg className={('mark ' + className).trim()} aria-hidden="true"><use href={'#b-' + name}/></svg>;
  }
  if (!svg) {return <i className={'pi pi--none '+className} aria-hidden="true"/>;}
  if (provIcons === 'colour') {
    // All SVG markup comes from the fixed, local provider sprite. Never render remote markup.
    return <span className={'pi '+className} aria-hidden="true" dangerouslySetInnerHTML={{__html:svg}}/>;
  }
  const style:CSSProperties & {'--pi':string} = {'--pi':'url("data:image/svg+xml,'+encodeURIComponent(svg)+'")'};
  return <i className={'pi pi--m '+className} aria-hidden="true" style={style}/>;
}
