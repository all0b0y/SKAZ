import { useState } from 'react';
import { errorText } from '../api/client';
import { addWebPage } from '../api/webSearch';
import { useServices } from '../state/context';

/** Only an explicit click saves a page. A citation preview uses the stored passage. */
export function useAddWebPage(url: string) {
  const { client } = useServices();
  const [state, setState] = useState<'idle' | 'busy' | 'added'>('idle');
  const [error, setError] = useState<string | null>(null);
  const add = async () => {
    if (state !== 'idle') { return; }
    setState('busy');
    setError(null);
    try {
      await addWebPage(client, url);
      setState('added');
    } catch (error_) {
      setError(errorText(error_));
      setState('idle');
    }
  };
  return { state, error, add };
}
