import { useState } from 'react';
import type { KbClip, KbClipCreate, KbClipPatch, KbMaterial } from '../../api/kb/types.gen';
import { errorText } from '../api/client';
import { clipApi } from '../api/clips';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';

const LABEL = { moment: 'Moment', figure: 'Figure', slide: 'Slide', area: 'Area' };

export function useClips(materialId: string) {
  const { client, ui } = useServices();
  const api = clipApi(client, materialId);
  const { state, reload } = useLoad(materialId, api.list);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const toast = ui.getState().showToast;

  async function change(action: () => Promise<KbClip>) {
    setBusy(true);
    setError('');
    try {
      const clip = await action();
      reload();
      return clip;
    } catch (error_) {
      const text = errorText(error_);
      setError(text);
      toast({ text, tone: 'problem' });
      return null;
    } finally { setBusy(false); }
  }

  async function save(request: KbClipCreate) {
    const result = await change(() => api.save(request));
    if (result) {
      toast({ text: LABEL[result.target.kind] + ' saved to this material',
        action: { label: 'Undo', run: () => void change(() => api.remove(result.id)) } });
    }
    return result;
  }
  async function remove(clip: KbClip) {
    const result = await change(() => api.remove(clip.id));
    if (result) {
      const { title, note, target, still_frame_id } = result;
      toast({ text: LABEL[target.kind] + ' deleted', action: {
        label: 'Undo', run: () => void change(() => api.save({ title, note, target, keep_still: !!still_frame_id })),
      } });
    }
    return result;
  }
  return {
    items: state.value?.clips ?? [], busy, error: error || (state.load === 'error' ? state.error : ''),
    loading: state.load === 'loading', reload, save, remove,
    edit: (id: string, patch: KbClipPatch) => change(() => api.edit(id, patch)),
  };
}

export type Clips = ReturnType<typeof useClips>;

export function useAskClip(material: Pick<KbMaterial, 'id' | 'title'>) {
  const { ui, composer, chats } = useServices();
  return (text: string, seg?: number, location?: string) => {
    const view = ui.getState();
    if (view.docExpanded) { view.toggleDocExpanded(); }
    chats.getState().open(null);
    view.showCenter('chat');
    composer.getState().push([
      { kind: 'mention', ref: { type: 'material', id: material.id, title: material.title } },
      ...(location ? [{ kind: 'text' as const, text: ' ' + location + ' ' }] : []),
      ...(text ? [{ kind: 'quote' as const,
        quote: { source: 'material' as const, id: material.id, seg: seg ?? null, text: text.slice(0, 4000) } }] : []),
    ], { focus: true });
  };
}
