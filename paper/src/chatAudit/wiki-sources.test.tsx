// Карточка вики говорит, сколько источников снимет правка. Пример адреса подключения — рабочий.
import './env'
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WikiChange } from '../chats/WikiChange'
import { fake } from './fakes'

vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
afterEach(cleanup)
const card = (...changes: Array<object>) => fake<Parameters<typeof WikiChange>[0]['card']>({ action: 'edit', newTitle: null, linkingPages: 0, more: 0, changes })
const change = (before: number | undefined, after: number | undefined, op = 'replace') => ({ op, before: op === 'add' ? null : 'Было написано так.', after: op === 'remove' ? null : 'Стало написано так.',
  ...(before !== undefined && { citationsBefore: before }), ...(after !== undefined && { citationsAfter: after }) })
const shown = (...changes: Array<object>) => { render(<WikiChange card={card(...changes)} title="Энтропия"/>); return document.body.textContent }

it('says at the change itself how many sources go away', () => {
  shown(change(3, 1), change(1, 1), change(1, 0, 'remove'))
  const rows = [...document.querySelectorAll('.wk56__c')].map(row => row.textContent)
  expect(rows).toHaveLength(3)
  expect(rows[0]).toMatch(/2 sources/iu)
  expect(rows[1]).not.toMatch(/source/iu)
  expect(rows[2]).toMatch(/1 source(?!s)/iu)
})

it.each([['the number stays', change(2, 2)], ['a source is added', change(1, 2)], ['new text has no sources', change(0, 0, 'add')], ['an older server sends no numbers', change(undefined, undefined)]])(
  'says nothing about sources when %s', (_name, row) => { expect(shown(row)).not.toMatch(/source/iu) })
