// Пример адреса MCP ведёт к виду подключения, который SKAZ умеет: Streamable HTTP, а не /sse.
import { fireEvent, screen, within } from '@testing-library/react'
import { beforeEach, expect, it } from 'vitest'
import { bridge, shell, sleep } from './harness'
import Tools from '../settings/Tools'
import { go } from '../shared/state'
import { invalidate } from '../shared/network'

const { request } = bridge
beforeEach(() => {
  document.body.innerHTML = ''; invalidate('')
  bridge.request = async a => a.path === '/kb/settings/tools' ? { ok: true, data: { skills: [], mcp: [], items: [], humanizer: { enabled: false } } } : request(a)
})

it('gives a working example of an address', async () => {
  go('settings', { tab: 'skills', tt: 'mcp' })
  const view = shell()
  view.rerender(<Tools/>)
  await sleep(300)
  fireEvent.click(screen.getAllByRole('button', { name: /add/iu })[0]!)
  await sleep(50)
  const dialog = screen.getByRole('dialog')
  const field = within(dialog).getByLabelText<HTMLInputElement>(/command or url/iu)
  expect(field.placeholder).toMatch(/https:\/\//u)
  expect(field.placeholder).not.toMatch(/sse/iu)
  expect(dialog.textContent).toMatch(/Streamable HTTP/u)
})
