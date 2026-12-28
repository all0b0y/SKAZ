import { get, useData } from '../core';

import type { RedrawSettings } from '../types';

export const REDRAW_KEY = 'settings:redraw';
export const REDRAW_PATH = '/kb/settings/redraw';

export function useRedrawSettings(enabled = true) {
  return useData(enabled ? REDRAW_KEY : null, () => get<RedrawSettings>(REDRAW_PATH));
}
