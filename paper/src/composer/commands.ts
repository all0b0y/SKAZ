/** What SKAZ itself does in a chat. Skills come from the agent and only fill in the field. */
export const chatCommands = [
  {command:'/compact', icon:'shrink', note:'Free up the context'},
  {command:'/context', icon:'gauge', note:'See what takes up room'},
  {command:'/new', icon:'square-pen', note:'Start with a clean window'},
] as const
export type ChatCommand = typeof chatCommands[number]['command']
