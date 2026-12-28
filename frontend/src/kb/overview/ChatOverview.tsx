import { PaperIcon } from '../paper/Icon';
import { useMemo, useState } from 'react';
import { errorText } from '../api/client';
import { saveChatSearchRules } from '../api/searchRules';
import { useAddWebPage } from '../cite/useAddWebPage';
import { useChats, useServices, useUi } from '../state/context';
import { Icon, IconButton } from '../ui';
import { openSearchPanel, searchRulesChanged, useChatSearchRules } from '../searchRules/ChatSearchPanel';
import { full } from '../searchRules/sites';
import { chatOverview } from './model';
import type { OvItem, OvLink } from './model';

/** Scroll the chat to a message and mark it briefly (it may be far up in a long chat). */
export function jumpToMessage(messageId: string): boolean {
  const el = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
  if (!el) { return false; }
  el.scrollIntoView?.({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  // Q1 n78 L-4: the keyboard follows the jump (the message takes focus without a second scroll).
  if (!el.hasAttribute('tabindex')) { el.setAttribute('tabindex', '-1'); }
  el.focus({ preventScroll: true });
  el.setAttribute('data-flash', 'true');
  window.setTimeout(() => el.removeAttribute('data-flash'), 1200);
  return true;
}


export function ChatOverview({ chatId }: { chatId: string }) {
  const { client } = useServices();
  const chat = useChats((s) => s.chats[chatId]?.chat ?? null);
  const close = useUi((s) => s.closeDoc);
  const [rules] = useChatSearchRules(chatId);
  const active = rules?.active ?? null;
  const data = useMemo(() => chatOverview(chat?.messages ?? [], active), [chat?.messages, active]);

  return (
    <div className="kb-ov" role="region" aria-label="Chat overview">
      <header className="as-head">
        <span className="where">Chat overview</span>
        <span className="kb-head__spacer" />
        <IconButton icon="close" label="Close the overview" onClick={close} />
      </header>
      <div className="as-body">
      <h2 className="t-h3">{chat?.title}</h2>
      <div className="ov-focus"><PaperIcon name="focus" /><span><small>Focus</small>
        {rules?.sources_only ? <b>Only these · {rules.sources.length}</b>
          : rules?.excluded.length ? <b>All sources · {rules.excluded.length} excluded</b>
            : <b>Sources as in Settings</b>}
      </span><button type="button" className="btn line sm" onClick={() => openSearchPanel(chatId)}>Edit</button></div>
      <h4 className="ov-h">Used sources</h4>
        <UsedTab chatId={chatId} cited={data.cited} lookedAt={data.lookedAt} excluded={rules?.excluded.map((s) => s.id) ?? []}
          onExclude={async (item, out) => {
            if (!rules) { return; }
            const ids = rules.excluded.map((s) => s.id);
            const excluded = out ? [...ids, item.id] : ids.filter((id) => id !== item.id);
            await saveChatSearchRules(client, chatId, {
              web: rules.web ? full(rules.web) : null, sources_only: rules.sources_only,
              sources: rules.sources.map((s) => s.id).filter((id) => id !== item.id || !out), excluded,
            });
            searchRulesChanged(chatId);
          }} />
      <h4 className="ov-h">Linked</h4>
      <LinksTab data={data} />
      <h4 className="ov-h">Created here</h4>
        <CreatedTab data={data} />
      </div>
    </div>
  );
}

function LinksTab({ data }: { data: ReturnType<typeof chatOverview> }) {
  if (!data.links && !data.hidden) { return <p className="t-meta">No links in this chat yet.</p>; }
  return (
    <>
      {data.searches.filter((s) => s.links.length || s.hidden).map((search) => (
        <section key={search.id} aria-label={`From search «${search.query}»`}>
          <h3 className="kb-ov__group">From search <span className="kb-muted">· «{search.query}»</span></h3>
          <ul className="ov-list">{search.links.map((link) => <LinkRow key={link.url} link={link} />)}</ul>
          {search.hidden > 0 && <p className="kb-ov__note">{search.hidden} {search.hidden === 1 ? 'link' : 'links'} hidden by your rules</p>}
        </section>
      ))}
      {data.inMessages.length > 0 && (
        <section aria-label="In messages">
          <h3 className="kb-ov__group">In messages</h3>
          <ul className="ov-list">{data.inMessages.map((link) => <LinkRow key={link.url} link={link} />)}</ul>
          {data.inMessagesHidden > 0 && <p className="kb-ov__note">{data.inMessagesHidden} {data.inMessagesHidden === 1 ? 'link' : 'links'} by the agent hidden by your rules</p>}
        </section>
      )}
      {data.inMessages.length === 0 && data.inMessagesHidden > 0 && (
        <section aria-label="In messages">
          <h3 className="kb-ov__group">In messages</h3>
          <p className="kb-ov__note">{data.inMessagesHidden} {data.inMessagesHidden === 1 ? 'link' : 'links'} by the agent hidden by your rules</p>
        </section>
      )}
    </>
  );
}

function LinkRow({ link }: { link: OvLink }) {
  const { state, error, add } = useAddWebPage(link.url);
  return (
    <li className="kb-ov__row">
      <button type="button" className="ref" onClick={() => jumpToMessage(link.messageId)} title={link.url}>
        <Icon name="link" size={14} />
        <span className="t">{link.title}</span>
        <span className="m">· {link.site}</span>
      </button>
      {state === 'added'
        ? <span className="kb-ov__tag is-ok" role="status"><Icon name="check" size={12} />In library</span>
        : <button type="button" className="kb-ov__act" disabled={state === 'busy'} onClick={() => void add()}>{state === 'busy' ? 'Adding…' : 'Add to library'}</button>}
      {link.used && <span className="kb-ov__tag is-used">used in answer</span>}
      {link.by && <span className="kb-ov__tag">by {link.by}</span>}
      {error && <span className="kb-inline-error kb-inline-error--flat" role="alert">{error}</span>}
    </li>
  );
}

function UsedTab({ chatId, cited, lookedAt, excluded, onExclude }: {
  chatId: string; cited: Array<OvItem>; lookedAt: Array<OvItem>; excluded: Array<string>; onExclude: (item: OvItem, out: boolean) => Promise<void>;
}) {
  const openDocument = useUi((s) => s.openDocument);
  void chatId;
  if (!cited.length && !lookedAt.length) { return <p className="t-meta">The agent hasn’t used library materials in this chat yet.</p>; }
  const row = (item: OvItem, muted: boolean) => <UsedRow key={`${item.kind}:${item.id}`} item={item} muted={muted} out={excluded.includes(item.id)}
    onOpen={() => (item.count ? jumpToMessage(item.messageId) : openDocument({ type: item.kind, id: item.id }))} onExclude={onExclude} />;
  return (
    <>
      {cited.length > 0 && (
        <section aria-label="Cited">
          <h3 className="kb-ov__group">Cited</h3>
          <ul className="ov-list">{cited.map((item) => row(item, false))}</ul>
        </section>
      )}
      {lookedAt.length > 0 && (
        <section aria-label="Looked at">
          <h3 className="kb-ov__group">Looked at</h3>
          <ul className="ov-list">{lookedAt.map((item) => row(item, true))}</ul>
        </section>
      )}
    </>
  );
}

function UsedRow({ item, muted, out, onOpen, onExclude }: {
  item: OvItem; muted: boolean; out: boolean; onOpen: () => void; onExclude: (item: OvItem, out: boolean) => Promise<void>;
}) {
  const [error, setError] = useState<string | null>(null);
  const toggle = async () => {
    setError(null);
    try { await onExclude(item, !out); } catch (error_) { setError(errorText(error_)); }
  };
  return (
    <li className={`kb-ov__row${muted ? ' is-muted' : ''}${out ? ' is-out' : ''}`}>
      <button type="button" className="ref" onClick={onOpen}>
        <Icon name={item.kind === 'page' ? 'wiki' : 'text'} size={14} />
        <span className="t">{item.kind === 'page' ? `Wiki · ${item.title}` : item.title}</span>
        {item.count > 0 && <span className="m">· {item.count} {item.count === 1 ? 'citation' : 'citations'}</span>}
      </button>
      {item.byYou && <span className="kb-ov__tag">added by you</span>}
      {out && <span className="kb-ov__tag">excluded</span>}
      <button type="button" className="kb-ov__act" onClick={() => void toggle()}>{out ? 'Bring back' : 'Exclude from this chat'}</button>
      {error && <span className="kb-inline-error kb-inline-error--flat" role="alert">{error}</span>}
    </li>
  );
}

function CreatedTab({ data }: { data: ReturnType<typeof chatOverview> }) {
  if (!data.study.length && !data.wiki.length) { return <p className="t-meta">Nothing created from this chat yet.</p>; }
  return (
    <>
      {data.study.length > 0 && (
        <section aria-label="Study">
          <h3 className="kb-ov__group">Study</h3>
          <ul className="ov-list">
            {data.study.map((s) => (
              <li key={s.id} className="kb-ov__row">
                <button type="button" className="ref" onClick={() => jumpToMessage(s.messageId)}>
                  <Icon name={s.kind === 'deck' ? 'deck' : 'test'} size={14} />
                  <span className="t">{s.kind === 'deck' ? 'Deck' : 'Test'} · {s.title}</span>
                </button>
                <span className="kb-ov__tag">{s.saved ? 'saved to wiki' : 'only in chat'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data.wiki.length > 0 && (
        <section aria-label="Wiki">
          <h3 className="kb-ov__group">Wiki</h3>
          <ul className="ov-list">
            {data.wiki.map((w, i) => (
              <li key={`${w.kind}-${w.id}-${i}`} className="kb-ov__row">
                <button type="button" className="ref" onClick={() => jumpToMessage(w.messageId)}>
                  <Icon name={w.kind === 'analysis' ? 'analysis' : 'pencil'} size={14} />
                  <span className="t">
                    {w.kind === 'analysis' ? `Analysis · ${w.title}` : `Fix in wiki · ${w.title}`}
                    {w.kind === 'fix' && <span className="kb-ov__diff">{w.before} → {w.after}</span>}
                  </span>
                </button>
                <span className="kb-ov__tag">{w.kind === 'analysis' ? 'new page' : 'was → became'}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
