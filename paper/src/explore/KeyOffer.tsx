import { go } from '../core';
import { useScience } from '../shared/science';

/** A free key keeps OpenAlex answering. Offered only while there is none, or while OpenAlex does not know it. */
export function KeyOffer() {
  const { data } = useScience();
  if (!data || (data.openalex_key_configured && data.openalex_key_works !== false)) {return <></>;}
  return <button type="button" className="btn ghost sm" data-act="x-key" onClick={() => go('settings', { tab: 'search', row: 'openalex-key' })}>
    {data.openalex_key_configured ? 'Check the key' : 'Add a free key'}</button>;
}
