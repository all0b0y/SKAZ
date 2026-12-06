import { useEffect } from 'react';
import { useServices, useUi } from '../state/context';

export function useCitationPair(scope: string | undefined, material: string) {
  const { ui } = useServices();
  const key = scope && JSON.stringify([scope, material]);
  const paired = useUi(s => !!key && (s.focusedCitation === key || s.pointerCitation === key));
  useEffect(() => () => {
    if (!key) { return; }
    const s = ui.getState();
    if (s.pointerCitation === key) { ui.setState({ pointerCitation: null }); }
    if (s.focusedCitation === key) { ui.setState({ focusedCitation: null }); }
  }, [ui, key]);
  const mark = (field: 'pointerCitation' | 'focusedCitation', on: boolean) => {
    if (key && (on || ui.getState()[field] === key)) { ui.setState({ [field]: on ? key : null }); }
  };
  return {
    'data-paired': paired || undefined,
    onPointerEnter: () => mark('pointerCitation', true),
    onPointerLeave: () => mark('pointerCitation', false),
    onFocusCapture: () => mark('focusedCitation', true),
    onBlurCapture: () => mark('focusedCitation', false),
  };
}
