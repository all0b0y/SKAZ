import type { KbPublicationDate } from '../types';

const sources: Record<KbPublicationDate['origin'],string> = {
  crossref:'Crossref, by DOI', arxiv:'arXiv', openalex:'OpenAlex', page:'Web page',
  file:'In the file', text:'In the text', user:'You', unknown:'—',
};
const checked = new Intl.DateTimeFormat('en-GB', {day:'numeric', month:'short'});
const added = new Intl.DateTimeFormat('en-GB', {day:'numeric', month:'short', year:'numeric'});
const monthName = new Intl.DateTimeFormat('en-GB',{month:'short', timeZone:'UTC'});

export function publicationDay(raw:string | null | undefined, short=false) {
  if (!raw) {return '—';}
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? (short ? checked : added).format(date) : '—';
}

export function publicationLabel(value: KbPublicationDate) {
  const {year,year_end,guess,origin,checked_at,date} = value;
  const from = sources[origin];
  if (!year) {
    const note = checked_at && origin !== 'user' ? 'checked ' + publicationDay(checked_at,true) : '';
    return {label:'No date',note,published:'No date',from};
  }
  const range = year_end && year_end !== year;
  const label = range ? year + '–' + year_end : (guess ? 'about ' : '') + year;
  const month = value.month ?? (date ? Number(date.slice(5,7)) : null);
  const day = date ? Number(date.slice(8,10)) : null;
  const when = [day,month && monthName.format(Date.UTC(2000,month - 1,1))].filter(Boolean).join(' ');
  const note = guess || range ? (origin === 'text' ? 'from the text' : origin === 'file' ? 'from the file' : '') : when;
  const published = guess || range ? label : [when,label].filter(Boolean).join(' ');
  return {label,note,published,from};
}

export function publicationYear(input:string) {
  const raw = input.trim();
  return /^\d{1,4}$/.test(raw) && Number(raw) > 0 ? Number(raw) : null;
}

export function publicationEvidence({year,year_end,origin,checked_at}: KbPublicationDate, material:boolean) {
  const range = origin === 'text' && year && year_end && year_end > year;
  if (origin === 'user' || (year && !range)) {return null;}
  const local = material && checked_at ? 'nothing' : '—';
  return {file:local,text:range ? 'mentions ' + year + ' and ' + year_end : local};
}

export function publicationPath(materialId?:string,findingId?:string) {
  if (materialId) {return '/kb/materials/' + encodeURIComponent(materialId) + '/publication';}
  return findingId ? '/kb/explore/findings/' + encodeURIComponent(findingId) + '/publication' : null;
}

/** Whether another look for a date makes sense: none is known, the user did not say so, and the last look was a month ago. */
export function canCheck(date: KbPublicationDate, now: number) {
  if (date.year !== null || date.origin === 'user') {return false}
  const last = Date.parse(date.checked_at ?? '')
  return !Number.isFinite(last) || now - last >= 30 * 86_400_000
}
