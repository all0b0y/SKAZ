import { useEffect, useRef, useState } from 'react';
import type { BbCapabilityRequest, BbCapabilityResponse } from '../../api/bbCapabilities';
import { Button, Modal } from '../ui';

const russian = () => document.documentElement.lang.toLowerCase().startsWith('ru');
export const toolPermissionsTitle = () => russian() ? 'Разрешения инструментов' : 'Tool permissions';
type Counts = Extract<BbCapabilityResponse, {kind:'toolGrants'}>;
interface Props {
  chatId: string;
  call: (request: BbCapabilityRequest) => Promise<BbCapabilityResponse>;
  onClose: () => void;
}

/** Read the active grants on demand. Old decision rows are history, not current authority. */
export function ToolGrants({chatId, call, onClose}: Props) {
  const ru = russian();
  const [counts, setCounts] = useState<Counts | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const clearing = useRef(false);
  useEffect(() => {
    let current = true;
    void call({op:'toolGrants.list', chatId}).then(result => {
      if (!current) {return;}
      if (result.kind === 'toolGrants' &&
          [result.nativeCount,result.productCount].every(n => Number.isSafeInteger(n) && n >= 0)) {
        setCounts(result);
      } else {setError(true);}
    }).catch(() => {if (current) {setError(true);}});
    return () => {current = false;};
  }, [chatId, call, revision]);

  const reload = () => {
    setError(false);
    setRevision(value => value + 1);
  };
  const clear = async () => {
    if (clearing.current || !counts) {return;}
    clearing.current = true;
    setCounts(null);
    try {
      const result = await call({op:'toolGrants.clear', chatId});
      if (result.kind === 'ok') {reload();}
      else {setError(true);}
    } catch {setError(true);}
    finally {clearing.current = false;}
  };
  const saved = counts && (counts.nativeCount > 0 || counts.productCount > 0);
  return <Modal open title={toolPermissionsTitle()} className="kb-confirm" onClose={onClose}>
    <div className="kb-confirm__body">
      {error ? <p role="alert">{ru ? 'Не удалось проверить разрешения. Обновите список.' : 'Could not verify permissions. Reload to check.'}</p>
        : !counts ? <p role="status">{ru ? 'Проверяю разрешения…' : 'Checking permissions…'}</p>
          : saved ? <>
            <p><span>{ru ? 'Агент' : 'Agent'} · {counts.nativeCount}</span>{' · '}<span>SKAZ · {counts.productCount}</span></p>
            <p>{ru ? 'Сброс отменит сохранённые разрешения инструментов только в этом чате. История решений сохранится.'
              : 'Reset saved tool permissions for this chat only. Earlier decisions stay in the history.'}</p>
          </> : <p role="status">{ru ? 'В этом чате нет сохранённых разрешений инструментов.' : 'No saved tool permissions in this chat.'}</p>}
    </div>
    <footer className="kb-confirm__foot">
      <Button variant="quiet" onClick={onClose}>{ru ? 'Готово' : 'Done'}</Button>
      {error ? <Button onClick={reload}>{ru ? 'Обновить' : 'Reload'}</Button> :
        saved && <Button onClick={() => void clear()}>{ru ? 'Сбросить разрешения' : 'Reset permissions'}</Button>}
    </footer>
  </Modal>;
}
