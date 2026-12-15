import { api } from '../core';

export async function openVault(restart = false) {
  const result = await api.openInObsidian?.({kind:'library'}, {restart});
  if (!result) {throw new Error('Obsidian is unavailable.');}
  if (result.ok) {return true;}
  if (result.reason === 'obsidian_running' && !restart) {return false;}
  throw new Error(result.reason === 'not_installed' ? 'Install Obsidian to open this vault.' : 'Could not open this library in Obsidian.');
}
