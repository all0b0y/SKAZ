export function watchFiles(folder: () => string, land: (target: 'chat' | 'lib', files: File[], origin: DOMRectReadOnly) => void): () => void;
