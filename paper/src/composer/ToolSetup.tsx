import { go } from '../core'

/** Only an explicit request about the tool itself. Never route a supplied address or path. */
const requestPrefixes = [
  /^(?:please|пожалуйста|мне|нам)[,\s]+/iu,
  /^(?:(?:can|could|would) you|help (?:me|us)(?: to)?)[,\s]+/iu,
  /^(?:i|we)(?: (?:want|need)(?: you)? to|(?: would|['’]d) (?:like|love) to)[,\s]+/iu,
  /^(?:(?:ты|вы) )?(?:можешь|можете|(?:не )?мог(?:ла|ли)? бы)(?: ли)?(?: (?:ты|вы))?[,\s]+/iu,
  /^(?:(?:я|мы) )?(?:хочу|хотим|хотел(?:а|и|ось)? бы|прошу|просим)[,\s]+/iu,
  /^(?:помо(?:ги(?:те)?|чь)|нужно|надо|можно)[,\s]+/iu,
]
const adding = /^(?:install|add|connect|set up|(?:установи|подключи)(?:те|ть)?|(?:добав|постав)(?:ь(?:те)?|ить))[,\s]+/iu
const changing = /^(?:(?:turn|switch) (?:on|off)|enable|disable|remove|uninstall|disconnect|(?:включи|выключи|отключи|удали)(?:те|ть)?|(?:де)?активир(?:уй(?:те)?|овать)|уб(?:ери(?:те)?|рать))[,\s]+/iu
const object = /^(?:humanizer|mcp|skills?|навык(?:и|а|ов)?|скилл?(?:ы|а|ов)?|connectors?|connections?|коннектор(?:ы)?|подключени[ея])(?=$|[^\p{L}\p{N}_])/iu
const modifiers = /^(?:(?:a|an|the|this|that|my|our|your|new|installed|local|all|please|пожалуйста|мне|нам|себе|этот|это|эти|мой|моё|мои|все|нов(?:ый|ое|ые)|локальн(?:ый|ое|ые)|установленн(?:ый|ое|ые))[\s,]+)+/iu

const name = /^(?:["“«][^"”»\n]+["”»]|[\p{L}\d][\p{L}\d._-]*)(?:\s+|[.!?]?$)/u
const namedTool = /^(?:["“«]|[\p{Lu}\d]|[\p{L}\d]+[-_.]|[a-z]+\s+(?:skills?|connectors?)\b|(?:сервер|server)\s+MCP\b)/u
const preposition = /^(?:в|во|на|о|об|про|для|по|к|из|с|to|into|in|from|on|about|for|of|with|by)\s+/iu
const documentPart = /^(?:guide|manual|tutorial|article|chapter|section|paragraph|list|examples?|documentation|instructions?|описани[ея]|инструкци[яюи]|раздел|глав[ау]|стать[яю]|пример|абзац|текст|термин|слово|заголовок)(?=$|[^\p{L}])/iu
const textAboutTool = /^(?:skills?|mcp)(?:[- ](?:server|connector|connection))?(?:-related)? (?:as (?:an? )?)?(?:text|note|summary|overview|description|definition|glossary|acronym|heading|term)(?=$|[^\p{L}])/iu

function toolObject(words: string, add: boolean) {
  const phrase = words.replace(modifiers, '')
  // Only a name may precede the object. Never cross into a topic or destination.
  if (preposition.test(phrase) || documentPart.test(phrase)) {return}
  const direct = object.exec(phrase) ?? (namedTool.test(phrase) && object.exec(phrase.replace(name, '')))
  if (!direct || textAboutTool.test(direct.input)) {return}
  const rest = direct.input.slice(direct[0].length).trimStart().replace(/^-?(?:server|connection|connector|подключение|сервер|коннектор)\s+/iu, '')
  if (documentPart.test(rest.replace(/^как /iu, ''))) {return}
  const tail = preposition.test(rest) ? rest : rest.replace(name, '')
  // A destination can follow a longer description. Stop at the tool's purpose.
  for (const part of tail.matchAll(/(?:^| )(?:в|во|на|из|с|to|into|in|from|on|для|for) /giu)) {
    const relation = part[0].trim()
    if (/^(?:для|for)$/iu.test(relation)) {break}
    if (add && /^(?:из|с|from)$/iu.test(relation)) {continue}
    const destination = tail.slice(part.index + part[0].length)
    if (!/^(?:skaz\b|settings\b|настройк|codex\b|hermes\b|opencode\b)/iu.test(destination)) {return}
    break
  }
  return direct[0]
}

export function toolSetup(text: string) {
  let words = text.trim().replaceAll(/\s+/gu,' ')
  // Strip only leading requests. The action must still take the tool as its object.
  for (;;) {
    const prefix = requestPrefixes.find(pattern => pattern.test(words))
    if (!prefix) {break}
    words = words.replace(prefix, '')
  }
  const installation = adding.exec(words)
  const action = installation ?? changing.exec(words)
  if (!action) {return null}
  const target = toolObject(words.slice(action[0].length), !!installation)
  if (!target) {return null}
  const humanizer = /^humanizer$/iu.test(target)
  const mcp = /^(?:mcp|connect|коннектор|подключени)/iu.test(target)
  const add = !humanizer && !!installation
  const label = humanizer ? 'Humanizer settings' : mcp ? add ? 'Add MCP' : 'Connections' : add ? 'Add skill' : 'Installed skills'
  return {label, route:{tab:'skills', tt:mcp ? 'mcp' : 'skills', row:humanizer ? 'humanizer' : mcp ? 'connections' : 'installed',
    ...(add && {setup:mcp ? 'mcp' : 'skill'})}}
}

/** The agent can add a skill or a connection in the chat. Everything else changes only in Settings. */
export function ToolSetup({text, sent = false}: {text:string; sent?:boolean}) {
  const target = toolSetup(text)
  const add = !!target && 'setup' in target.route
  if (!target || (sent && add)) {return null}
  return <div className="t-meta" role="status">{add ? 'The agent can add it from a link you send.' : 'Review this change in Settings.'}
    <button type="button" className="btn sm ghost" onClick={() => go('settings', target.route)}>{target.label}</button>
  </div>
}
