import { expect, test } from '@playwright/test'
import { createTimedAssistantText, releasingChatInput, setChatTimingSink, stoppingChat } from '../../electron/bb/chatWatch'

// Synthetic BB events exercise only the local timing boundaries. They provide
// no evidence about the speed or quality of a live provider.
test('time the first authorized top-level assistant fragment once [perf:P09] [perf:P10] [perf:P11] [perf:P14]', () => {
  const sink: Array<{ metric: string; ms: number }> = []
  const threadId = 'private-thread'
  const providerId = 'acp-opencode'
  const turn = { threadId, scope: { kind: 'turn', turnId: 'private-turn' } }
  const client = { threads: { get: async () => ({ id: threadId }) } }
  setChatTimingSink(batch => sink.push(...batch))
  try {
    const actionAt = Date.now() - 7000
    releasingChatInput(client, threadId, performance.now(), true, actionAt)
    const feed = createTimedAssistantText(client, threadId, providerId)
    const createdAt = Date.now()
    const rows = [
      { ...turn, createdAt, seq: 1, type: 'turn/started', data: {} },
      { ...turn, createdAt, seq: 2, type: 'item/started', data: { item: { type: 'agentMessage', id: 'm' } } },
      { ...turn, createdAt, seq: 3, type: 'item/agentMessage/delta', data: { parentToolCallId: 'inner', itemId: 'm', delta: 'Hidden' } },
      { ...turn, createdAt, seq: 4, type: 'item/agentMessage/delta', data: { itemId: 'm', delta: 'Visible' } },
      { ...turn, createdAt, seq: 5, type: 'item/agentMessage/delta', data: { itemId: 'm', delta: ' answer' } },
    ]
    for (const event of rows) { feed.accept(event) }
    expect(feed.snapshot()).toMatchObject({
      items: [{ text: 'Visible answer' }], actionAt, dispatchedAt: expect.any(Number), contextMs: sink[0]?.ms, eventAt: expect.any(Number),
    })
    expect(feed.snapshot()).not.toHaveProperty('contextMs')
    const finish = stoppingChat(client, threadId, providerId)
    finish?.('stopping')
    expect(sink).toHaveLength(4)
    finish?.('idle')
    finish?.('idle')
    expect(sink.map(row => row.metric)).toEqual(['P09', 'P10.opencode', 'P38.opencode', 'P11.opencode', 'P14.opencode'])
    for (const row of sink) {
      expect(Object.keys(row).sort()).toEqual(['metric', 'ms'])
      expect(Number.isFinite(row.ms)).toBe(true)
      expect(row.ms).toBeGreaterThanOrEqual(0)
    }
    expect(JSON.stringify(sink)).not.toContain('private')
    expect(JSON.stringify(sink)).not.toContain('Visible')
  } finally {
    setChatTimingSink()
  }
})
