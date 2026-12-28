import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DropZone } from '../materials/DropZone';

const keys: Array<string> = [];
vi.mock('../core', () => ({ addMaterial: vi.fn(), report: vi.fn(), useRoute: () => ({ s: 'explore', p: {} }) }));
vi.mock('../composer/files', () => ({ addFiles: vi.fn(async () => {}) }));
vi.mock('../composer/drafts', () => ({ draftStore: (key: string) => { keys.push(key); return {}; } }));
vi.mock('../materials/reference', () => ({ box: () => '' }));
vi.mock('../materials/ingestion', () => ({ attach: vi.fn(), native: vi.fn() }));

describe('a file chosen in a chat that stands beside something', () => {
  it('goes into the draft of the field it was chosen in', () => {
    render(<DropZone />);
    // Explore: the composer on screen keeps its draft under the main agent's chat id (or "beside"), never "new".
    window.dispatchEvent(new CustomEvent('paper:attach-files', { detail: { files: [new File(['x'], 'a.txt')] } }));
    expect(keys).not.toContain('new');
  });
});
