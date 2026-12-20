import { GoogleGenAI } from '@google/genai';
import { config } from '../../config/index.js';
import { ragConfig } from '../../config/ragConfig.js';

const AMBIGUOUS_REFERENCE = /\b(it|this|that|those|these|there|they|the function|the service|the file|same one)\b/i;
let client;

/** Avoid an extra model call for standalone questions. */
export function needsQueryRewrite(question, history) {
  return Array.isArray(history) && history.length > 0 && AMBIGUOUS_REFERENCE.test(question);
}

export async function rewriteFollowUpQuery({ question, history, signal, modelClient }) {
  if (!needsQueryRewrite(question, history)) return question;
  const ai = modelClient || (client ||= new GoogleGenAI({ apiKey: config.geminiApiKey }));
  const turns = history.slice(-6).map(({ role, content }) => `${role}: ${String(content).slice(0, 1_500)}`).join('\n');
  try {
    const response = await ai.models.generateContent({
      model: ragConfig.chatModel,
      contents: `Conversation:\n${turns}\n\nFollow-up question: ${question}\n\nRewrite this as one standalone repository code-search question. Return only that question.`,
      config: {
        temperature: 0,
        maxOutputTokens: 128,
        abortSignal: signal,
        httpOptions: { timeout: 20_000 },
      },
    });
    const rewritten = String(response.text || '').trim().replace(/^['"]|['"]$/g, '');
    return rewritten && rewritten.length <= 1_000 ? rewritten : question;
  } catch (error) {
    if (signal?.aborted || error.name === 'AbortError') throw error;
    console.warn('[chat] Query rewrite unavailable; using the original question', {
      code: error.code || error.statusCode || error.status || 'UNKNOWN',
      statusCode: error.statusCode || error.status || undefined,
    });
    return question;
  }
}
