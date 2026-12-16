import type { BbChatSnapshot, KbTextSelection } from '../types'

// Only the action goes into the user's instruction. The selected words travel
// separately so the server can verify them and mark them as quoted context.
const prompts = {
  en: ['Explain this in more detail.', 'That’s wrong. Check it against the sources.'],
  ru: ['Объясни подробнее.', 'Это неверно. Проверь по источникам.'],
  uk: ['Поясни докладніше.', 'Це неправильно. Перевір за джерелами.'],
  de: ['Erkläre das genauer.', 'Das stimmt nicht. Prüfe es anhand der Quellen.'],
  es: ['Explícalo con más detalle.', 'Eso es incorrecto. Compruébalo con las fuentes.'],
  fr: ['Explique plus en détail.', 'C’est faux. Vérifie les sources.'],
  it: ['Spiegalo più in dettaglio.', 'È sbagliato. Verifica le fonti.'],
  pt: ['Explica com mais detalhes.', 'Isso está errado. Confere as fontes.'],
  pl: ['Wyjaśnij to dokładniej.', 'To błąd. Sprawdź źródła.'],
  tr: ['Daha ayrıntılı açıkla.', 'Bu yanlış. Kaynaklardan doğrula.'],
  ja: ['もっと詳しく説明してください。', 'それは誤りです。出典を確認してください。'],
  zh: ['请详细解释。', '这不对。请核对来源。'],
  ko: ['더 자세히 설명해 주세요.', '틀렸습니다. 출처를 확인해 주세요.'],
  ar: ['اشرح ذلك بالتفصيل.', 'هذا غير صحيح. تحقّق من المصادر.'],
} as const

function knownLanguage(value: string): value is keyof typeof prompts {
  return Object.hasOwn(prompts, value)
}

function questionLanguage(chat: BbChatSnapshot, selection: KbTextSelection) {
  const at = chat.messages.findIndex(message => message.id === selection.message_id)
  const question = chat.messages.slice(0, Math.max(at, 0)).reverse().find(message => message.role === 'user')
  const words = question?.input?.text || selection.text
  if (/[іїєґ]/iu.test(words)) {return 'uk'}
  if (/\p{Script=Cyrillic}/u.test(words)) {return 'ru'}
  if (/\p{Script=Arabic}/u.test(words)) {return 'ar'}
  if (/\p{Script=Hangul}/u.test(words)) {return 'ko'}
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(words)) {return 'ja'}
  if (/\p{Script=Han}/u.test(words)) {return 'zh'}
  return 'en'
}

export function selectionPrompt(chat: BbChatSnapshot, selection: KbTextSelection, preference?: string) {
  const language = preference && preference !== 'same' ? preference : questionLanguage(chat, selection)
  return prompts[knownLanguage(language) ? language : 'en'][selection.intent === 'wrong' ? 1 : 0]
}
