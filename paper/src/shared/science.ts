import { get, useData } from '../core';
import type { KbScienceSettings } from '../types';

/** Whether the scientific catalogues may be asked, and whether OpenAlex has a key. */
export const useScience = () => useData('settings:science', () => get<KbScienceSettings>('/kb/settings/science'));
