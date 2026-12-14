import { useState } from 'react';
import { useChats, useServices } from '../state/context';
import { Icon, IconButton } from '../ui';

interface QueuedItem { id: string; text: string; error?: string }

export function QueuedMessages({ items, send, remove, busy }: {
  items: ReadonlyArray<QueuedItem>; send: (id: string) => void; remove: (id: string) => void; busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const first = items[0];
  if (!first) { return null; }
  return <section className="kb-chat-queue" aria-label="Queued messages">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <b>{items.length}</b> Queued <span>{first.text}</span><Icon name={open ? 'chevronUp' : 'chevronDown'} size={14} />
    </button>
    {open && <ol>{items.map((item, i) => (
      <li key={item.id}>
        <small>{i + 1}</small><span>{item.text}</span>
        <IconButton size="sm" icon="send" label="Send now" disabled={busy} onClick={() => send(item.id)} />
        <IconButton size="sm" icon="close" label="Remove" disabled={busy} onClick={() => remove(item.id)} />
      </li>
    ))}</ol>}
    {items.map((item) => item.error && <p key={item.id} role="alert">{item.error}</p>)}
  </section>;
}

export function MessageQueue({ chatId }: { chatId: string }) {
  const { chats } = useServices();
  const pending = useChats((state) => state.pendingTurns[chatId]);
  if (!pending?.length) { return null; }
  return <QueuedMessages busy={pending.some((turn) => turn.busy)}
    items={pending.map(({ id, input, error }) => ({ id, error,
      text: input.text || input.mentions[0]?.title || input.quotes[0]?.text || 'Attachment' }))}
    send={(id) => chats.getState().sendNow(chatId, id)} remove={(id) => chats.getState().withdraw(chatId, id)} />;
}
