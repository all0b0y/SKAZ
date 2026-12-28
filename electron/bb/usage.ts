import type { BbTokenCounts, BbUsage } from '../../frontend/src/api/bbCapabilities';
import { count, record } from './capabilityValues';
import type { CapabilityValue } from './capabilityValues';
import { changedContext, firstRoot, rootEvents } from './chatCompaction';
import type { BbChatSdk } from './chatSdk';
import { isCompaction } from './chatReceipts';

type Events = BbChatSdk['threads']['events'];
interface UsageThreads {
  context(input: { threadId: string }): Promise<CapabilityValue>;
  events: { list(input: Parameters<Events['list']>[0]): Promise<CapabilityValue> };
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

interface UsageReader { events: Events }
function usageReader(threads: UsageThreads): UsageReader {
  return { events: { async list(query) {
    const page = await threads.events.list(query);
    const rows = Array.isArray(page) ? page : record(page)?.events;
    return Array.isArray(rows) ? rows.flatMap(value => {
      const row = record(value);
      return row && typeof row.type === 'string' ? [{ type:row.type, data:row.data, seq:count(row.seq) ?? undefined,
        parentToolCallId: row.parentToolCallId ? 'nested' : undefined,
        threadId: typeof row.threadId === 'string' ? row.threadId : undefined }] : [];
    }) : [];
  } } };
}

async function windowReport(reader: UsageReader, threadId: string) {
  for await (const event of rootEvents(reader, threadId, ['thread/contextWindowUsage/updated', 'thread/compacted', 'client/turn/requested'])) {
    if (event.type === 'thread/contextWindowUsage/updated') {return { exact:record(record(event.data)?.contextWindowUsage) };}
    if (event.type === 'thread/compacted' || (event.type === 'client/turn/requested' && isCompaction(record(event.data)?.input)
      && event.seq !== undefined && await changedContext(reader, threadId, event.seq))) {return {compacted:true};}
  }
  return {};
}

export async function readBbUsage(threads: UsageThreads, threadId: string): Promise<BbUsage> {
  const reader = usageReader(threads);
  const [contextResult, event, report] = await Promise.all([
    threads.context({ threadId }),
    firstRoot(reader, threadId, ['thread/tokenUsage/updated']),
    windowReport(reader, threadId),
  ]);
  const compacted = report.compacted;
  const usage = report.exact ?? record(record(contextResult)?.usage);
  const usedTokens = count(usage?.usedTokens);
  const windowTokens = count(usage?.modelContextWindow);
  // Some routes send a zero instead of a size. A chat is never empty once an agent has answered in it.
  const exact = !compacted && usage?.estimated === false && usedTokens && windowTokens !== null && windowTokens > 0;
  const data = event?.type === 'thread/tokenUsage/updated' ? record(event.data) : null;
  const tokens = record(data?.tokenUsage);
  return {
    total: tokenCounts(tokens?.total),
    last: tokenCounts(tokens?.last),
    context: exact ? { usedTokens, windowTokens } : null,
    ...(compacted && { compacted }),
  };
}
