import type { ElectronApplication } from 'playwright'
import { CHANNELS } from '../../electron/channels'
import type { PaperQuestion } from '../../electron/paperContract'
import type { BbCapabilityRequest } from '../src/types'

// Only the provider boundary is simulated. The last two messages are from the
// disposable Reading notes chat, and a normal follow-up still uses its send API.
export async function closedQuestions(app: ElectronApplication) {
  const part: PaperQuestion = {
    type: 'question', id: 'later', messageId: 'notes-4', question: 'Which topic?', allow_other: true,
    options: [{ label: 'Plants', description: 'Botany', recommended: false },
      { label: 'Books', description: 'Reading list', recommended: true }],
    answer: null, status: 'superseded',
  }
  const questions: Array<PaperQuestion> = [
    { ...part, id: 'earlier', messageId: 'notes-2', question: 'Format?', status: 'answered', answer: 'Cards', options: [] },
    { ...part, id: 'closed', messageId: 'notes-2', question: 'Level?', status: 'cancelled', options: [] },
    part,
  ]
  await app.evaluate(({ ipcMain }, seed) => {
    const probe = globalThis.paperChatHarness
    if (!probe) {throw new Error('Expected the disposable chat fixture')}
    ipcMain.removeHandler(seed.channel)
    ipcMain.handle(seed.channel, (_, input: BbCapabilityRequest) => {
      probe.paperBB.push(input)
      if (input.op === 'interactions.list') {
        return { kind: 'interactions', interactions: [], questions: input.chatId === 'notes' ? seed.questions : [] }
      }
      if (input.op === 'product.list') {return { kind: 'product', interactions: [] }}
      throw new Error('A closed question cannot be resolved twice.')
    })
  }, { channel: CHANNELS.bbCapability, questions })
}
