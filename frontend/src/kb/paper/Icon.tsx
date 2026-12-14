import icons from './icons.svg?raw';

export function PaperSymbols() {
  return <div hidden aria-hidden="true" dangerouslySetInnerHTML={{ __html: icons }} />;
}

export function PaperIcon({ name, className = '' }: { name: string; className?: string }) {
  return <svg className={`i ${className}`} aria-hidden="true"><use href={`#i-${name}`} /></svg>;
}
