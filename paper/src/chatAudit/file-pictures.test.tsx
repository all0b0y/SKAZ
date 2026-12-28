import { act } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { bridge, count, h, makeChat, question, shell, sleep } from './harness'
import Chats from '../chats/index'
import { go } from '../shared/state'
import { filePicture } from '../composer/files'

const picture = vi.fn<(id: string) => Promise<Uint8Array | null>>()
const id = (n: number) => 'file-' + n.toString(16).padStart(32, '0')
beforeEach(() => {
  picture.mockReset().mockResolvedValue(null)
  Object.assign(bridge, { chatFiles: { picture, add: vi.fn(), save: vi.fn() } })
  URL.createObjectURL = () => 'blob:picture'
})

it('asks for a small picture of a photo and not of a document', async () => {
  const files = ['Договор.pdf', 'Notes.docx', 'IMG_2041.HEIC', 'схема.png']
  h.chat = makeChat(1)
  h.chat.messages[0] = { ...question('q0', 1, 'Сравни', { text: 'Сравни', mentions: [], quotes: [], attachments: files.map((_, i) => id(i)) }),
    bbFiles: files.map((name, i) => ({ id: id(i), name })) }
  h.chat.id = 'chat-pictures'
  go('chats', { c: h.chat.id })
  const view = shell()
  await act(async () => { view.rerender(<Chats/>) })
  await sleep(400)
  expect(count('bbChat', 'snapshot')).toBeGreaterThan(0)
  expect(document.body.textContent).toContain('Договор.pdf')
  expect(picture.mock.calls.map(([file]) => file).sort()).toEqual([id(2), id(3)])
})

it('asks for a picture again after a failed read', async () => {
  picture.mockRejectedValueOnce(new Error('busy')).mockResolvedValue(new Uint8Array([1]))
  expect(await filePicture(id(9))).toBeNull()
  expect(await filePicture(id(9))).toBe('blob:picture')
  await filePicture(id(9))
  expect(picture).toHaveBeenCalledTimes(2)
})
