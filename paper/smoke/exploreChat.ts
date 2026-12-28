import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ElectronApplication, Page } from 'playwright';
import { CHANNELS } from '../../electron/channels';
import type { BbChatMessage, BbChatRequest, BbChatResponse, BbChatSnapshot, KbChatSummary, KbMaterialAdded } from '../src/types';
import { installChatBridge } from './chatBridge';
import { environment, python, root } from './desktop';

type Said = { chatId: string; text: string };
declare global {
  var exploreChats: { said: Array<Said>; ask(text: string, at: number, tool?: string): void; finish(text: string): void; step(tool: string, status: 'running' | 'done'): void };
}

/** Steps of the agent go into the disposable library by the service's own code, not through the window. */
export const seedCalls = (dir: string, what: 'steps' | 'own' | 'asking' | 'answered' | 'go', chatId: string, when: number) =>
  promisify(execFile)(python, [join(root, 'paper', 'smoke', 'calls_seed.py'), dir, what, chatId, String(when)], { cwd: root, env: environment(dir) });

/** A search in rounds in the topic «Blue light»: with its papers, still at work, with a pile of papers, or made by watching. */
export const seedSearch = (dir: string, what: 'found' | 'arxiv' | 'working' | 'piled' | 'watched') =>
  promisify(execFile)(python, [join(root, 'paper', 'smoke', 'search_seed.py'), dir, what], { cwd: root, env: environment(dir) });

/** A night has tidied the dossier of «Blue light»: a repeat went over to the fuller line, a question has its answer. */
export const seedNight = (dir: string) => promisify(execFile)(python, [join(root, 'paper', 'smoke', 'night_seed.py'), dir], { cwd: root, env: environment(dir) });

/** The conversations of Explore without an agent: the window sends and reads, this process keeps the words. Everything else is the real local service. */
export async function installExploreChats(app: ElectronApplication, page: Page) {
  const main = await page.evaluate(async () => {
    const material = await window.skaz.request<KbMaterialAdded>({ method: 'POST', path: '/kb/materials/text',
      body: { folder_id: 'fld-inbox', title: 'Seminar notes', text: 'Reference passage for the reading seminar.', to_wiki: false } });
    const chats = await window.skaz.request<Array<KbChatSummary>>({ method: 'GET', path: '/kb/chats', query: { limit: 20 } });
    const like = chats.ok && chats.data.find(row => row.title === 'Early observations');
    if (!material.ok || !like) {throw new Error('Expected the Explore seed');}
    // Any conversation of the library will do. The service keeps its own empty one for a clean window.
    localStorage.setItem('paper.exploreChat', like.id);
    return { id: like.id, like };
  });
  await installChatBridge(app, page);
  await app.evaluate(({ BrowserWindow, ipcMain }, { channels, main }) => {
    const chats = new Map<string, BbChatSnapshot>();
    const chatOf = (id: string) => {
      const known = chats.get(id) ?? { ...main.like, id, title: '', cursor: 0, state: 'idle' as const, messages: [] };
      chats.set(id, known);
      return known;
    };
    const add = (id: string, role: 'user' | 'assistant', text: string, at: number) => {
      const chat = chatOf(id);
      const message: BbChatMessage = { id: chat.id + '-' + (chat.cursor + 1), role, seq: ++chat.cursor, created_at: new Date(at).toISOString(),
        engine: 'codex', model: 'paper-demo', parts: text ? [{ type: 'text', text }] : [], state: 'done', failure: null, saved_page_id: null,
        input: role === 'user' ? { text, mentions: [], attachments: [], quotes: [] } : null };
      chat.messages.push(message);
      return message;
    };
    const tell = (id: string) => BrowserWindow.getAllWindows().forEach(window => window.webContents.send(channels.bbChanged, id, undefined, ['steps', 'state']));
    const said: Array<Said> = [];
    const talk = chatOf(main.id);
    globalThis.exploreChats = {
      said,
      ask(text, at, tool) {
        add(main.id, 'user', text, at);
        const answer = add(main.id, 'assistant', tool ? '' : 'One short sentence.', at + 5000);
        if (tool) {
          talk.state = 'answering';
          answer.state = 'streaming';
          this.step(tool, 'running');
        }
        tell(talk.id);
      },
      step(tool, status) {
        const answer = talk.messages.at(-1);
        const last = answer?.parts.at(-1);
        if (last?.type === 'tool' && last.name === tool) {last.status = status;}
        else {answer?.parts.push({ type: 'tool', name: tool, label: tool, status, duration_ms: null });}
        talk.cursor++;
        tell(talk.id);
      },
      finish(text) {
        const answer = talk.messages.at(-1);
        if (answer) {answer.parts.push({ type: 'text', text }); answer.state = 'done';}
        talk.state = 'idle';
        talk.cursor++;
        tell(talk.id);
      },
    };
    ipcMain.removeHandler(channels.bbChat);
    ipcMain.handle(channels.bbChat, (_event, request: BbChatRequest): BbChatResponse => {
      switch (request.op) {
        case 'list': return { kind: 'list', chats: [], boundChatIds: [] };
        case 'snapshot': return { kind: 'snapshot', source: 'bb', archived: false, older: null, chat: chatOf(request.chatId) };
        case 'queue': return { kind: 'queue', items: [] };
        case 'previewSources': return { kind: 'sources', requires_visual: false, can_text_only: false, sources: [] };
        case 'send': {
          const chat = chatOf(request.chatId ?? '');
          said.push({ chatId: chat.id, text: request.input.text });
          add(chat.id, 'user', request.input.text, Date.now());
          add(chat.id, 'assistant', 'A reply to ' + request.input.text, Date.now());
          return { kind: 'sent', chatId: chat.id, requestId: request.requestId, delivery: 'sent' };
        }
        default: return { kind: 'done' };
      }
    });
  }, { channels: CHANNELS, main });
  await page.reload();
  await page.locator('.kb-app[data-ready=true]').waitFor();
  return main.id;
}
