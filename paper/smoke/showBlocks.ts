import { readFileSync } from 'node:fs'
import type { ElectronApplication, Page } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { BbChatRequest, KbAnswerBlockPart, KbMessagePart } from '../src/types'

type Block = NonNullable<KbAnswerBlockPart['block']>
type Examples = { [K in Block['kind']]: KbAnswerBlockPart & { block: Extract<Block, { kind: K }> } }

// Render the checked parts emitted by the backend, including source indexes
// and the Markdown used by the Copy and Ask actions.
function isReadySet(value: unknown): value is Examples {
  if (!value || typeof value !== 'object') {return false}
  const entries: Array<[string, unknown]> = Object.entries(value)
  return entries.length === 15 && entries.every(([kind, part]) => !!part && typeof part === 'object'
    && 'type' in part && part.type === 'answer_block' && 'state' in part && part.state === 'ready'
    && 'block' in part && !!part.block && typeof part.block === 'object' && 'kind' in part.block && part.block.kind === kind)
}

const samples: unknown = JSON.parse(readFileSync('paper/smoke/blockExamples.json', 'utf8'))
if (!isReadySet(samples)) {throw new Error('Expected fifteen ready answer blocks')}
export const blockExamples = samples

// Resize the surrounding column only. The actual figures keep their own
// layout rules and the viewport stays identical for both container sizes.
export async function setBlockWidth(page: Page, width: number) {
  await page.locator('.turn.is-last .msg--asst > .kb-md').last().evaluate((column, size) => {
    column.style.maxWidth = 'none'
    column.style.width = size + 'px'
  }, width)
}

export async function showBlocks(app: ElectronApplication, page: Page,
  parts: ReadonlyArray<KbMessagePart> = Object.values(blockExamples)) {
  await page.locator('.sd-list').getByText('Reading notes', { exact: true }).click()
  const original = page.locator('.turn.is-last').filter({ hasText: 'A comparison' })
  await original.waitFor()
  const snapshot = await page.evaluate(() => window.skaz.bbChat?.({ op: 'snapshot', chatId: 'notes' }))
  if (snapshot?.kind !== 'snapshot') {throw new Error('No test conversation')}
  const answer = snapshot.chat.messages.at(-1)
  if (!answer || answer.role !== 'assistant') {throw new Error('No test answer')}

  const publish = async (next: ReadonlyArray<KbMessagePart>) => {
    answer.parts = [...next]
    snapshot.chat.cursor++
    await app.evaluate(({ BrowserWindow, ipcMain }, { payload, channels, chatId }) => {
      const current: unknown = JSON.parse(payload)
      const probe = globalThis.paperChatHarness
      if (!probe) {throw new Error('Expected an isolated chat fixture')}
      ipcMain.removeHandler(channels.bbChat)
      ipcMain.handle(channels.bbChat, (_event, request: BbChatRequest) => {
        probe.paperBB.push({ op: request.op })
        if (request.op === 'snapshot') {return current}
        if (request.op === 'queue') {return { kind: 'queue', items: [] }}
        return { kind: 'done' }
      })
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.send(channels.bbChanged, chatId, undefined, ['steps'])
      }
    }, { payload: JSON.stringify(snapshot), channels: CHANNELS, chatId: snapshot.chat.id })
  }
  await publish(parts)
  await original.waitFor({ state: 'detached' })
  return publish
}
