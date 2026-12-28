import { render, screen } from '@testing-library/react';
import { Fragment } from 'react';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { titleHead, paperNames, shortName, withPapers } from './names';
import { languageOf, question } from './questions';

vi.mock('../core', () => ({ get: vi.fn(), useData: vi.fn() }));
const finding = (id: string, title: string) => ({ work: { id, title } });

it('takes a short name only when it looks like one', () => {
  expect(shortName('MemGPT: Towards LLMs as Operating Systems')).toBe('MemGPT');
  expect(shortName('Mem0: Building Production-Ready AI Agents')).toBe('Mem0');
  expect(shortName('Memory: a review')).toBeUndefined();
  expect(shortName('Attention Is All You Need')).toBeUndefined();
});

it('puts the title up to its colon on a button', () => {
  expect(titleHead('Lantern: Routing Queries Between Small and Large Models')).toBe('Lantern');
  expect(titleHead('When Routers Fail: Drift in Model Selection')).toBe('When Routers Fail');
  expect(titleHead('Attention Is All You Need')).toBe('Attention Is All You Need');
});

it('turns every named paper into a button and leaves other words alone', () => {
  const marks: Array<ReactNode> = [];
  const names = paperNames([finding('a', 'MemGPT: Towards LLMs as Operating Systems'), finding('b', 'Attention Is All You Need')]);
  const open = vi.fn();
  const text = withPapers('MemGPT and MemGPTs, memgpt; «attention is all you need».', marks, { names, open });
  expect(marks).toHaveLength(2);
  expect(text).toContain('and MemGPTs, memgpt;');
  render(<>{marks.map((mark, i) => <Fragment key={i}>{mark}</Fragment>)}</>);
  screen.getByText('MemGPT').click();
  expect(open).toHaveBeenCalledWith('a');
});

it('asks in the language of the topic', () => {
  expect(languageOf('Память агентов')).toBe('ru');
  expect(languageOf('Пам’ять агентів')).toBe('uk');
  expect(languageOf('agent memory')).toBe('en');
  expect(question('gist', 'ru', 'A$& B')).toBe('В чём суть «A$& B»?');
});
