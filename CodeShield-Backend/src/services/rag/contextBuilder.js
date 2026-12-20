import { ragConfig } from '../../config/ragConfig.js';
import { countTokens, takeTokenWindow } from '../../utils/tokenCounter.js';

const ANSWER_RESERVE_TOKENS = 2_048;
const HISTORY_RESERVE_TOKENS = 2_000;

export function boundConversationHistory(history, tokenBudget = HISTORY_RESERVE_TOKENS) {
  const selected = [];
  let used = 0;
  for (const message of [...(history || [])].reverse()) {
    const messageTokens = countTokens(message.content || '');
    if (used + messageTokens <= tokenBudget) {
      selected.unshift(message);
      used += messageTokens;
      continue;
    }
    const remaining = tokenBudget - used;
    if (remaining > 0) {
      const clipped = takeTokenWindow(message.content || '', remaining).text;
      selected.unshift({ ...message, content: clipped });
    }
    break;
  }
  return selected;
}

export function buildSourceContext({ results, repositoryName, commitSha, history = [] }) {
  const fixed = countTokens(`${repositoryName || ''} ${commitSha || ''} ${history.map((item) => item.content).join(' ')}`);
  let remaining = Math.max(0, ragConfig.maxContextTokens - ANSWER_RESERVE_TOKENS - HISTORY_RESERVE_TOKENS - fixed);
  const sources = [];
  for (const result of results || []) {
    const number = sources.length + 1;
    const source = {
      citationId: `S${number}`,
      chunkId: result.chunkId,
      filePath: result.filePath,
      symbolName: result.symbolName,
      className: result.className,
      startLine: result.startLine,
      endLine: result.endLine,
      content: result.content,
      commitSha: result.commitSha || commitSha,
      similarity: result.similarity,
    };
    const block = `[${source.citationId}] File: ${source.filePath}\nSymbol: ${source.symbolName || 'none'}\nLines: ${source.startLine}-${source.endLine}\n${source.content}`;
    const tokens = countTokens(block);
    if (tokens > remaining) continue;
    remaining -= tokens;
    source.block = block;
    sources.push(source);
  }
  return {
    sources,
    tokenCount: sources.reduce((sum, source) => sum + countTokens(source.block), 0),
    remainingTokens: remaining,
    promptContext: [
      `Repository: ${repositoryName || 'unknown'}`,
      `Commit: ${commitSha || 'unknown'}`,
      ...sources.map((source) => source.block),
    ].join('\n\n'),
  };
}
