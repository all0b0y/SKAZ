// study.js recommends another attempt three days after finishing a test.
export const RETAKE_DAYS = 3;

// Compare local calendar dates across daylight-saving changes.
const calendarDay = (date:Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;

export function retakeHint(finished:string | null, today = new Date()) {
  if (!finished) {return '';}
  const elapsed = calendarDay(today) - calendarDay(new Date(finished));
  if (!Number.isFinite(elapsed) || elapsed < 0) {return '';}
  const days = RETAKE_DAYS - elapsed;
  if (days <= 0) {return 'Retake today';}
  return days === 1 ? 'Retake tomorrow' : 'Retake in ' + days + ' days';
}
