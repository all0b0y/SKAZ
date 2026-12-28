/** What SKAZ itself does in a chat. Skills come from the agent and only fill in the field. */
export const chatCommands = [
  {command:'/compact', icon:'shrink', note:'Free up the context'},
  {command:'/context', icon:'gauge', note:'See what takes up room'},
  {command:'/new', icon:'square-pen', note:'Start with a clean window'},
  {command:'/find', icon:'search', note:'Find papers: /find and what to look for'},
  {command:'/dossier', icon:'book-open', note:'What this topic has established'},
  {command:'/sort', icon:'list-checks', note:'Go through the papers that wait'},
  {command:'/watch', icon:'bell-ring', note:'Look for new papers by itself, or stop'},
] as const
/** Takes the words after it, so choosing it leaves the field open for them. */
export const FIND = '/find'
/** What the user changes in a search that is at work: a remark, not a new request. */
export const LONGEST_NOTE = 300
export type ChatCommand = typeof chatCommands[number]['command']
