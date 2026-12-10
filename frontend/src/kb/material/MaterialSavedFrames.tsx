import { SavedFramePreview } from '../chat/videoFrames041/SavedFramePreview';
import { useLoad } from '../document/useLoad';
import { useServices } from '../state/context';

export function MaterialSavedFrames({ materialId, title }: { materialId: string; title: string }) {
  const { client } = useServices();
  const { state } = useLoad(materialId, () => client.call('GET /kb/materials/{material_id}/saved-frames', {
    path: { material_id: materialId },
  }));
  if (!state.value?.length) { return null; }

  return (
    <section aria-label="Saved video frames">
      {state.value.map((frame) => (
        <SavedFramePreview key={frame.frame_id} frameId={frame.frame_id} timestampMs={frame.timestamp_ms}
          title={title} caption={frame.pinned ? 'Pinned frame' : 'Saved frame'}
          load={() => client.call('GET /kb/materials/{material_id}/saved-frames/{frame_id}', {
            path: { material_id: materialId, frame_id: frame.frame_id },
          })} />
      ))}
    </section>
  );
}
