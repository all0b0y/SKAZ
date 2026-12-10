import type { BbTokenCounts, BbUsage } from '../../frontend/src/api/bbCapabilities';
import { count, record } from './capabilityValues';
import type { CapabilityValue } from './capabilityValues';

interface UsageThreads {
  context(input: { threadId: string }): Promise<CapabilityValue>;
  events: { list(input: { threadId: string; limit: number; order: 'desc'; types: ['thread/tokenUsage/updated'] }): Promise<CapabilityValue> };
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

export async function readBbUsage(threads: UsageThreads, threadId: string): Promise<BbUsage> {
  const [contextResult, page] = await Promise.all([
    threads.context({ threadId }),
    threads.events.list({ threadId, limit: 1, order: 'desc', types: ['thread/tokenUsage/updated'] }),
  ]);
  const usage = record(record(contextResult)?.usage);
  const usedTokens = count(usage?.usedTokens);
  const windowTokens = count(usage?.modelContextWindow);
  const exact = usage?.estimated === false && usedTokens !== null && windowTokens !== null && windowTokens > 0;
  const events = Array.isArray(page) ? page : record(page)?.events;
  const event = Array.isArray(events) ? record(events[0]) : null;
  const data = event?.type === 'thread/tokenUsage/updated' ? record(event.data) : null;
  const tokens = record(data?.tokenUsage);
  return {
    total: tokenCounts(tokens?.total),
    last: tokenCounts(tokens?.last),
    context: exact ? { usedTokens, windowTokens } : null,
  };
}
