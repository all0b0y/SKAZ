import { useData } from '../core';
import { get } from '../shared/network';
import type { KbTopic } from '../types';

export const QUESTIONS = [['gist', 'The gist'], ['use', 'What I can use'], ['not', 'What it doesn’t prove'], ['against', 'What it disagrees with']] as const;
type Question = (typeof QUESTIONS)[number][0] | 'full' | 'unclear' | 'asked';

// The question is written into the conversation, so it is in the language the answers are in. % is the paper's name.
const texts = {
  en: { gist: 'What is the gist of “%”?', use: 'What can I use from “%”?', not: 'What does “%” not prove?', against: 'What does “%” disagree with, here and in my wiki?', full: 'Read “%” in full and tell me what the abstract leaves out.', unclear: 'What is still unclear in this topic?', asked: 'The question was: “%”. Go on from it here.' },
  ru: { gist: 'В чём суть «%»?', use: 'Что мне применить из «%»?', not: 'Чего не следует из «%»?', against: 'С чем спорит «%»: в этой теме и в моей вики?', full: 'Прочитай «%» целиком и скажи, чего нет в аннотации.', unclear: 'Что в этой теме осталось неясным?', asked: 'Вопрос был такой: «%». Продолжаем его здесь.' },
  uk: { gist: 'У чому суть «%»?', use: 'Що мені застосувати з «%»?', not: 'Чого не випливає з «%»?', against: 'З чим сперечається «%»: у цій темі та в моїй вікі?', full: 'Прочитай «%» повністю і скажи, чого немає в анотації.', unclear: 'Що в цій темі лишилося незрозумілим?', asked: 'Питання було таке: «%». Продовжуємо його тут.' },
  de: { gist: 'Worum geht es in „%“ im Kern?', use: 'Was kann ich aus „%“ verwenden?', not: 'Was beweist „%“ nicht?', against: 'Wem widerspricht „%“, hier und in meinem Wiki?', full: 'Lies „%“ vollständig und sag mir, was im Abstract fehlt.', unclear: 'Was ist in diesem Thema noch unklar?', asked: 'Die Frage war: „%“. Hier geht es damit weiter.' },
  es: { gist: '¿Cuál es la idea central de «%»?', use: '¿Qué puedo aplicar de «%»?', not: '¿Qué no demuestra «%»?', against: '¿Con qué discrepa «%», aquí y en mi wiki?', full: 'Lee «%» completo y dime qué no dice el resumen.', unclear: '¿Qué sigue sin estar claro en este tema?', asked: 'La pregunta era: «%». Seguimos con ella aquí.' },
  fr: { gist: 'Quelle est l’idée centrale de « % » ?', use: 'Que puis-je appliquer de « % » ?', not: 'Que ne prouve pas « % » ?', against: 'Avec quoi « % » est-il en désaccord, ici et dans mon wiki ?', full: 'Lis « % » en entier et dis-moi ce que le résumé omet.', unclear: 'Qu’est-ce qui reste flou dans ce sujet ?', asked: 'La question était : « % ». On la poursuit ici.' },
  it: { gist: 'Qual è il nocciolo di «%»?', use: 'Cosa posso usare di «%»?', not: 'Cosa non dimostra «%»?', against: 'Con cosa è in disaccordo «%», qui e nel mio wiki?', full: 'Leggi «%» per intero e dimmi cosa manca nell’abstract.', unclear: 'Cosa resta poco chiaro in questo argomento?', asked: 'La domanda era: «%». Continuiamo qui.' },
  pt: { gist: 'Qual é a ideia central de «%»?', use: 'O que posso aplicar de «%»?', not: 'O que «%» não prova?', against: 'De que «%» discorda, aqui e no meu wiki?', full: 'Lê «%» na íntegra e diz-me o que falta no resumo.', unclear: 'O que continua pouco claro neste tema?', asked: 'A pergunta era: «%». Continuamos aqui.' },
  pl: { gist: 'Jaki jest sens „%”?', use: 'Co mogę zastosować z „%”?', not: 'Czego „%” nie dowodzi?', against: 'Z czym „%” się nie zgadza, tutaj i w mojej wiki?', full: 'Przeczytaj „%” w całości i powiedz, czego nie ma w streszczeniu.', unclear: 'Co w tym temacie jest nadal niejasne?', asked: 'Pytanie brzmiało: „%”. Kontynuujemy je tutaj.' },
  tr: { gist: '“%” özünde ne anlatıyor?', use: '“%” içinden neyi kullanabilirim?', not: '“%” neyi kanıtlamıyor?', against: '“%” burada ve vikimde neye karşı çıkıyor?', full: '“%” metnini tamamen oku ve özette olmayanları söyle.', unclear: 'Bu konuda hâlâ ne belirsiz?', asked: 'Soru şuydu: “%”. Buradan devam edelim.' },
  ja: { gist: '「%」の要点は何ですか。', use: '「%」から何を活用できますか。', not: '「%」が証明していないことは何ですか。', against: '「%」は、ここや私のウィキの何と食い違いますか。', full: '「%」を全文読んで、要旨にないことを教えてください。', unclear: 'このテーマでまだはっきりしないことは何ですか。', asked: '質問は「%」でした。ここで続けます。' },
  zh: { gist: '《%》的核心是什么？', use: '我能从《%》中用到什么？', not: '《%》没有证明什么？', against: '《%》与这里和我的维基中的哪些内容相矛盾？', full: '请通读《%》全文，告诉我摘要里没有的内容。', unclear: '这个主题还有什么不清楚？', asked: '问题是：“%”。我们在这里继续。' },
  ko: { gist: '「%」의 핵심은 무엇인가요?', use: '「%」에서 무엇을 활용할 수 있나요?', not: '「%」가 증명하지 못하는 것은 무엇인가요?', against: '「%」는 여기와 제 위키의 무엇과 어긋나나요?', full: '「%」를 전문으로 읽고 초록에 없는 내용을 알려 주세요.', unclear: '이 주제에서 아직 불분명한 것은 무엇인가요?', asked: '질문은 「%」였습니다. 여기서 이어 갑니다.' },
  ar: { gist: 'ما خلاصة «%»؟', use: 'ما الذي يمكنني تطبيقه من «%»؟', not: 'ما الذي لا يثبته «%»؟', against: 'مع ماذا يختلف «%» هنا وفي الويكي الخاص بي؟', full: 'اقرأ «%» كاملاً وأخبرني بما لا يذكره الملخص.', unclear: 'ما الذي لا يزال غير واضح في هذا الموضوع؟', asked: 'كان السؤال: «%». نواصله هنا.' },
} satisfies Record<string, Record<Question, string>>;
type Language = keyof typeof texts;
const known = (value: string | undefined): value is Language => !!value && Object.hasOwn(texts, value);

/** The language of the user's own words. */
export function languageOf(words: string): Language {
  if (/[іїєґ]/iu.test(words)) {return 'uk';}
  if (/\p{Script=Cyrillic}/u.test(words)) {return 'ru';}
  if (/\p{Script=Arabic}/u.test(words)) {return 'ar';}
  if (/\p{Script=Hangul}/u.test(words)) {return 'ko';}
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(words)) {return 'ja';}
  return /\p{Script=Han}/u.test(words) ? 'zh' : 'en';
}
export const question = (kind: Question, language: Language, paper = '') => texts[language][kind].replace('%', () => paper);

/** The chosen language of answers, else the one the topic was asked in. */
export function useQuestion(topic: Pick<KbTopic, 'ask' | 'title'>) {
  const answers = useData('settings:answers', async () => (await get<{ output_language: string }>('/kb/paper/language')).output_language, true);
  const language = known(answers.data) ? answers.data : languageOf(topic.ask || topic.title);
  return (kind: Question, paper?: string) => question(kind, language, paper);
}
