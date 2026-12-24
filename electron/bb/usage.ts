import type { BbTokenCounts, BbUsage } from '../../frontend/src/api/bbCapabilities';
import { count, record } from './capabilityValues';
import type { CapabilityValue } from './capabilityValues';
import { isCompaction } from './chatReceipts';

type UsageEvent = 'thread/tokenUsage/updated' | 'thread/contextWindowUsage/updated' | 'thread/compacted' | 'client/turn/requested';

interface UsageThreads {
  context(input: { threadId: string }): Promise<CapabilityValue>;
  events: { list(input: { threadId: string; limit: number; order: 'desc'; types: Array<UsageEvent> }): Promise<CapabilityValue> };
}

function tokenCounts(value: unknown): BbTokenCounts | null {
  const counts = record(value);
  if (!counts) {return null;}
  const result = {
    input: count(counts.inputTokens),
    output: count(counts.outputTokens),
    cachedInput: count(counts.cachedInputTokens),
    cacheReadInput: count(counts.cacheReadInputTokens),
    cacheWriteInput: count(counts.cacheWriteInputTokens),
    reasoningOutput: count(counts.reasoningOutputTokens),
  };
  return Object.values(result).some((field) => field !== null) ? result : null;
}

const eventRows = (page: CapabilityValue) => {
  const events = Array.isArray(page) ? page : record(page)?.events;
  return Array.isArray(events) ? events.map(event => record(event)) : [];
};

export async function readBbUsage(threads: UsageThreads, threadId: string): Promise<BbUsage> {
  const [contextResult, page, marks] = await Promise.all([
    threads.context({ threadId }),
    threads.events.list({ threadId, limit: 1, order: 'desc', types: ['thread/tokenUsage/updated'] }),
    threads.events.list({ threadId, limit: 20, order: 'desc', types: ['thread/contextWindowUsage/updated', 'thread/compacted', 'client/turn/requested'] }),
  ]);
  // The last reported size counts messages which the agent has dropped since. The next answer brings a new one.
  const last = eventRows(marks).find(row => row?.type === 'thread/contextWindowUsage/updated' || row?.type === 'thread/compacted'
    || (row?.type === 'client/turn/requested' && isCompaction(record(row.data)?.input)));
  const compacted = last !== undefined && last?.type !== 'thread/contextWindowUsage/updated';
  const usage = record(record(contextResult)?.usage);
  const usedTokens = count(usage?.usedTokens);
  const windowTokens = count(usage?.modelContextWindow);
  // Some routes send a zero instead of a size. A chat is never empty once an agent has answered in it.
  const exact = !compacted && usage?.estimated === false && usedTokens && windowTokens !== null && windowTokens > 0;
  const [event] = eventRows(page);
  const data = event?.type === 'thread/tokenUsage/updated' ? record(event.data) : null;
  const tokens = record(data?.tokenUsage);
  return {
    total: tokenCounts(tokens?.total),
    last: tokenCounts(tokens?.last),
    context: exact ? { usedTokens, windowTokens } : null,
    ...(compacted && { compacted }),
  };
}
