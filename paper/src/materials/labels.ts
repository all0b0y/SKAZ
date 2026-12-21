// Match the renderer's active locale. Dates keep their stored precision.
const russian = () => document.documentElement.lang.toLowerCase().startsWith('ru');
const plurals = new Intl.PluralRules('ru');
const month = (locale:string) => new Intl.DateTimeFormat(locale,{month:'short',timeZone:'UTC'});
const months = {en:month('en-GB'),ru:month('ru')};
export function label(en:string,ru:string) {return russian() ? ru : en;}
export function shortMonth(value:number) {
  return months[russian()?'ru':'en'].format(Date.UTC(2000,value-1,1));
}

const nouns = {
  material: ['material','materials','материал','материала','материалов'],
  slide: ['slide','slides','слайд','слайда','слайдов'],
  page: ['p.','pp.','стр.','стр.','стр.'],
  fragment: ['fragment','fragments','фрагмент','фрагмента','фрагментов'],
} as const;
export function quantity(n:number,kind:keyof typeof nouns) {
  const [one,many,single,few,plural]=nouns[kind];
  const rule=plurals.select(n);
  return n+' '+label(n===1 ? one : many,rule==='one' ? single : rule==='few' ? few : plural);
}
