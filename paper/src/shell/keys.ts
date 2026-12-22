export const isMac = navigator.userAgent.includes('Mac OS X');
/** A shortcut as this computer writes it. */
export const keys = (key: string) => (isMac ? '⌘ ' : 'Ctrl ') + key;
