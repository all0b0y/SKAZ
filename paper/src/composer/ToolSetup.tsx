import { go } from '../core'

/** Match the same explicit actions as knowledge/extensions/intent.py. Never route a supplied address or path. */
const action = /^(?:(?:please|пожалуйста)[, ]+)?(turn (?:on|off)|enable|disable|switch (?:on|off)|включи|выключи|отключи|активируй|деактивируй|установи|добавь|подключи|удали|install|add|connect|remove)(?![\p{L}\d_])/iu
const adding = /^(установи|добавь|подключи|install|add|connect)$/iu

export function toolSetup(text: string) {
  const verb = action.exec(text.trim())?.[1]
  if (!verb) {return null}
  const humanizer = /\bhumanizer\b/i.test(text)
  const mcp = !humanizer && /\bmcp\b/i.test(text)
  if (!humanizer && !mcp && !/(?:^|[^\p{L}\d_])(?:skills?\b|навык|скилл?)/iu.test(text)) {return null}
  const add = !humanizer && adding.test(verb)
  const label = humanizer ? 'Humanizer settings' : mcp ? add ? 'Add MCP' : 'Connections' : add ? 'Add skill' : 'Installed skills'
  return {label, route:{tab:'skills', tt:mcp ? 'mcp' : 'skills', row:humanizer ? 'humanizer' : mcp ? 'connections' : 'installed',
    ...(add && {setup:mcp ? 'mcp' : 'skill'})}}
}

export function ToolSetup({text}: {text:string}) {
  const target = toolSetup(text)
  if (!target) {return null}
  return <div className="t-meta" role="status">Review this change in Settings.
    <button type="button" className="btn sm ghost" onClick={() => go('settings', target.route)}>{target.label}</button>
  </div>
}
