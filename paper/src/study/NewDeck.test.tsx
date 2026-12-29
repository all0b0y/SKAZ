import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { api, get, toast } from '../core';
import NewDeck from './NewDeck';

vi.mock('../core', async () => {
  const network = await vi.importActual<object>('../shared/network');
  return { ...network, api:{ request:vi.fn() }, get:vi.fn(), go:vi.fn(), invalidate:vi.fn(), report:vi.fn(), toast:vi.fn(), Icon:() => null,
    Dialog:({children}: {children:React.ReactNode}) => <div role="dialog">{children}</div> };
});
vi.mock('../shared/AnimalLoader', () => ({ AnimalLoader:({label}: {label?:string}) => <span>{label}</span> }));
afterEach(() => vi.clearAllMocks());

const plan = { about:'Whether you can use units.', topics:['The volt', 'Kilovolts'], count:6, types:['choice', 'short'] };

type Reply = Awaited<ReturnType<typeof api.request>>;

function serve(material: string, write: () => Promise<Reply>) {
  const asked: Array<[string, unknown]> = [];
  vi.mocked(get).mockImplementation(async path => path === '/kb/paper/materials'
    ? { items:[{title:'Units ' + material, kind:'text'}] } : { pages:[], materials:[], chats:[] });
  vi.mocked(api.request).mockImplementation(async request => {
    asked.push([request.path, request.body]);
    if (request.path.endsWith('/plan')) {return { ok:true, status:200, data:{ title:'Units', plan } };}
    if (request.path.endsWith('/preview')) {return write();}
    return { ok:true, status:202, deckPageId:'pg-000000000001',
      data:{ id:'job', state:'done', error:null, material_id:null, progress:{ blocks_written:5 } } };
  });
  return asked;
}

it('shows what a test will be about and writes it only by the changed plan', async () => {
  const asked = serve('a', () => Promise.resolve({ ok:true, status:200, data:{ title:'Units', cards:[] }, deckTag:'"tag"' }));
  const close = vi.fn();
  render(<NewDeck make="test" materialId="mat-a" onClose={close}/>);
  const about = await screen.findByLabelText<HTMLTextAreaElement>('What the test is about', undefined, { timeout:3000 });
  expect(about.value).toBe(plan.about);
  expect(screen.queryByRole('radiogroup', { name:'How many' })).toBeNull();
  expect(asked.map(([path]) => path)).toEqual(['/kb/study/decks/plan']);

  fireEvent.change(screen.getByLabelText('Topic 2'), { target:{ value:'Prefixes' } });
  fireEvent.change(screen.getByLabelText('Questions'), { target:{ value:'5' } });
  fireEvent.click(screen.getByRole('button', { name:'Make 5 questions' }));

  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  const changed = { ...plan, topics:['The volt', 'Prefixes'], count:5 };
  expect(asked.slice(1)).toEqual([
    ['/kb/study/decks/preview', expect.objectContaining({ plan:changed })],
    ['/kb/study/decks', expect.objectContaining({ plan:changed })],
  ]);
  expect(toast).toHaveBeenCalledWith('«Units a» is ready · 5 questions', 'ok', expect.objectContaining({ label:'Open' }));
});

it('keeps the plan when writing fails and says why', async () => {
  serve('b', () => Promise.resolve({ ok:false, status:503, detail:'The agent could not finish the test.' }));
  const close = vi.fn();
  render(<NewDeck make="test" materialId="mat-b" onClose={close}/>);
  fireEvent.click(await screen.findByRole('button', { name:'Remove Kilovolts' }, { timeout:3000 }));
  fireEvent.click(screen.getByRole('button', { name:'Make 6 questions' }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'The agent could not finish the test.');
  expect(screen.queryByLabelText('Topic 2')).toBeNull();
  expect(screen.getByRole('button', { name:'Make 6 questions' }).hasAttribute('disabled')).toBe(false);
  expect(close).not.toHaveBeenCalled();
});

it('can be closed while the test is written and still tells when it is ready', async () => {
  let finish!: (reply: Reply) => void;
  serve('c', () => new Promise(resolve => { finish = resolve; }));
  const close = vi.fn();
  const { unmount } = render(<NewDeck make="test" materialId="mat-c" onClose={close}/>);
  fireEvent.click(await screen.findByRole('button', { name:'Make 6 questions' }, { timeout:3000 }));
  fireEvent.click(screen.getAllByRole('button', { name:'Close' }).at(-1)!);
  expect(close).toHaveBeenCalledOnce();
  unmount();
  finish({ ok:true, status:200, data:{ title:'Units', cards:[] }, deckTag:'"tag"' });
  await waitFor(() => expect(toast).toHaveBeenCalledOnce());
  // One question did not pass the check: the plan promised six.
  expect(toast).toHaveBeenCalledWith('«Units c» is ready · 5 of 6 questions', 'ok', expect.anything());
  expect(close).toHaveBeenCalledOnce();
});

it('starts from several pages at once', async () => {
  const asked = serve('d', () => Promise.resolve({ ok:true, status:200, data:{ title:'Units', cards:[] }, deckTag:'"tag"' }));
  render(<NewDeck pages={[{ id:'pg-1', title:'Volt', kind:'concept' }, { id:'pg-2', title:'Seminar', kind:'note' }]} onClose={vi.fn()}/>);
  await waitFor(() => expect(asked).toEqual([['/kb/study/decks/preview', expect.objectContaining({ sources:['pg-1', 'pg-2'] })]]), { timeout:3000 });
  expect(screen.getByText('Volt')).toBeTruthy();
  expect(screen.getByText('Seminar')).toBeTruthy();
  expect(vi.mocked(get).mock.calls.some(([path]) => path === '/kb/wiki/catalog')).toBe(false);
});
