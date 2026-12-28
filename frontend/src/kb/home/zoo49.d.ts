export interface ZooOptions { on: boolean; species: string[]; count: string; size: string }
export const ORDER: string[];
export function thumbs(root: HTMLElement): void;
export function mount(home: HTMLElement, cfg: ZooOptions): { stop(): void; set(cfg: ZooOptions): void } | undefined;
