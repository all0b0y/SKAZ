// Supplied R053 src/js/study.js, study50.js and wiki51.js. Chart inputs are numeric
// history/forecast series. Adjust the visible range for real scores and missing weeks.
export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DIR = { again: [-1, 0], hard: [-0.6, 0.6], good: [1, 0], easy: [0, -1] };
export const LABEL = { choice: 'Choose one', multi: 'Choose all that apply', short: 'Short answer', open: 'Open answer · checked by the agent' };
export const KEY = (i) => String.fromCharCode(65 + i);
export const word = { right: 'Right', wrong: 'Missed', partly: 'Almost', skipped: 'Skipped' };
export const meter = (v, n = 10) => `<span class="sm-meter" aria-label="${Math.round(v * 100)}%">${Array.from({ length: n }, (_, k) => `<i${k < Math.round(v * n) ? ' class="on"' : ''}></i>`).join('')}</span>`;
export const counts = [[10, '10'], [20, '20'], [0, 'As many as it needs']];
export const kinds = [['qa', 'Question'], ['cloze', 'Fill the gap'], ['mix', 'Both']];
// From data-r045.js gradeIntervals with durations supplied by the actual schedule.
export const grades = [['again', 'Again', '1'], ['hard', 'Hard', '2'], ['good', 'Good', '3'], ['easy', 'Easy', '4']];
export function forecastHTML(ST, days) {
    const max = Math.max(1, ...ST.forecast);
    return `<div class="sm-fc" role="img" aria-label="Cards due over the next 14 days">${ST.forecast.map((n, i) => {
      const dots = n ? Math.max(1, Math.round((n / max) * 8)) : 0;
      return `<span class="sm-fc__c${i === 0 ? ' is-today' : ''}" title="${n} cards"><span class="sm-fc__d">${Array.from({ length: 8 }, (_, k) => `<i${k < dots ? ' class="on"' : ''}></i>`).join('')}</span><small>${i === 0 ? 'Today' : days[i % 7]}</small></span>`;
    }).join('')}</div>`;
  }
export function sparkHTML(ST) {
    const W = 180, H = 46, min = Math.min(0.82, ...ST.recall.filter(Number.isFinite)), max = Math.max(0.96, ...ST.recall.filter(Number.isFinite));
    const pts = ST.recall.map((v, i) => [6 + (i * (W - 12)) / Math.max(1, ST.recall.length - 1), H - 6 - ((v - min) / (max - min)) * (H - 12)]);
    const ty = H - 6 - ((ST.target - min) / (max - min)) * (H - 12);
    return `<svg class="sm-spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><line x1="0" x2="${W}" y1="${ty}" y2="${ty}" class="tg"/>
      ${pts.map(([x, y], i) => typeof ST.recall[i] !== 'number' ? '' : `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${i === pts.length - 1 ? 3.6 : 2.2}"${i === pts.length - 1 ? ' class="last"' : ''}/>`).join('')}</svg>`;
  }
