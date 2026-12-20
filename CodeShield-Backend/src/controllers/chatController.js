import { z } from 'zod';
import { ragConfig } from '../config/ragConfig.js';
import { hybridSearch } from '../services/rag/hybridSearchService.js';
import {
  buildSourceContext,
  boundConversationHistory,
} from '../services/rag/contextBuilder.js';
import {
  completeAssistantMessage,
  toTrustedCitation,
  validateCitationReferences,
} from '../services/rag/citationService.js';
import {
  createChatMessage,
  createChatSession,
  deleteChatSession,
  failAssistantMessage,
  getChatMessages,
  getChatSession,
  getRecentConversationHistory,
  listChatSessions,
  renameChatSession,
} from '../services/rag/conversationService.js';
import { rewriteFollowUpQuery } from '../services/rag/queryRewriteService.js';
import { generateRepositoryAnswerStream } from '../services/rag/chatService.js';
import { AppError } from '../utils/AppError.js';

const createSessionSchema = z.object({
  repositoryId: z.string().uuid(),
  indexId: z.string().uuid().optional(),
}).strict();
const renameSchema = z.object({ title: z.string().trim().min(1).max(100) }).strict();
const messageSchema = z.object({ content: z.string().trim().min(1).max(4_000) }).strict();

function ensureEnabled() {
  if (!ragConfig.enabled) throw new AppError('Repository chat is disabled. Set RAG_ENABLED=true after local services are ready.', 503, 'RAG_DISABLED');
}

export async function createChatSessionController(req, res, next) {
  try {
    ensureEnabled();
    const parsed = createSessionSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError('A valid repository is required to start a chat.', 400, 'INVALID_CHAT_SESSION');
    const session = await createChatSession({ ...parsed.data, ownerId: req.auth.ownerId });
    return res.status(201).json({ success: true, data: session });
  } catch (error) {
    return next(error);
  }
}

export async function listChatSessionsController(req, res, next) {
  try {
    ensureEnabled();
    const repositoryId = req.query.repositoryId || null;
    if (repositoryId && !z.string().uuid().safeParse(repositoryId).success) {
      throw new AppError('A valid repository ID is required.', 400, 'INVALID_REPOSITORY_ID');
    }
    const sessions = await listChatSessions({ ownerId: req.auth.ownerId, repositoryId });
    return res.status(200).json({ success: true, data: sessions });
  } catch (error) {
    return next(error);
  }
}

export async function getChatMessagesController(req, res, next) {
  try {
    ensureEnabled();
    const messages = await getChatMessages({ chatSessionId: req.params.sessionId, ownerId: req.auth.ownerId });
    return res.status(200).json({ success: true, data: messages });
  } catch (error) {
    return next(error);
  }
}

export async function renameChatSessionController(req, res, next) {
  try {
    const parsed = renameSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError('A title from 1 to 100 characters is required.', 400, 'INVALID_CHAT_TITLE');
    const session = await renameChatSession({ chatSessionId: req.params.sessionId, ownerId: req.auth.ownerId, ...parsed.data });
    return res.status(200).json({ success: true, data: session });
  } catch (error) {
    return next(error);
  }
}

export async function deleteChatSessionController(req, res, next) {
  try {
    const result = await deleteChatSession({ chatSessionId: req.params.sessionId, ownerId: req.auth.ownerId });
    return res.status(200).json({ success: true, data: result });
  } catch (error) {
    return next(error);
  }
}

function sendEvent(response, event, data) {
  if (response.destroyed || response.writableEnded) return false;
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}

export async function streamChatMessageController(req, res, next) {
  let assistantMessage;
  let chatSession;
  let accumulated = '';
  let headersSent = false;
  let failureStage = 'validation';
  const controller = new AbortController();
  const abortOnDisconnect = () => {
    if (!res.writableEnded && !res.destroyed) controller.abort();
  };
  req.once('aborted', abortOnDisconnect);
  res.once('close', abortOnDisconnect);

  try {
    ensureEnabled();
    const parsed = messageSchema.safeParse(req.body);
    if (!parsed.success) throw new AppError('A message from 1 to 4,000 characters is required.', 400, 'INVALID_CHAT_MESSAGE');
    chatSession = await getChatSession(req.params.sessionId, req.auth.ownerId);
    if (chatSession.index_status !== 'ready') throw new AppError('This chat is attached to a repository index that is not ready.', 409, 'REPOSITORY_NOT_INDEXED');
    const history = boundConversationHistory(await getRecentConversationHistory(chatSession.id));
    const userMessage = await createChatMessage({ chatSessionId: chatSession.id, role: 'user', content: parsed.data.content });
    if (chatSession.title === 'New conversation') {
      await renameChatSession({
        chatSessionId: chatSession.id,
        ownerId: req.auth.ownerId,
        title: parsed.data.content.slice(0, 96),
      });
    }
    assistantMessage = await createChatMessage({ chatSessionId: chatSession.id, role: 'assistant', content: '', status: 'streaming' });
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    headersSent = true;
    sendEvent(res, 'message-start', { sessionId: chatSession.id, userMessageId: userMessage.id, messageId: assistantMessage.id });

    failureStage = 'query-rewrite';
    const rewrittenQuery = await rewriteFollowUpQuery({ question: parsed.data.content, history, signal: controller.signal });
    failureStage = 'retrieval';
    const retrieval = await hybridSearch({
      repositoryId: chatSession.repository_id,
      indexId: chatSession.repository_index_id,
      query: rewrittenQuery,
      mode: 'hybrid',
      authorizationScope: { ownerId: req.auth.ownerId },
    });
    const builtContext = buildSourceContext({
      results: retrieval.results,
      repositoryName: `${chatSession.github_owner}/${chatSession.repository_name}`,
      commitSha: chatSession.commit_sha,
      history,
    });
    const startedAt = Date.now();
    failureStage = 'answer-generation';
    const stream = await generateRepositoryAnswerStream({
      question: parsed.data.content,
      rewrittenQuery,
      context: builtContext.promptContext,
      history,
      signal: controller.signal,
    });
    let tokenUsage = {};
    failureStage = 'answer-stream';
    for await (const chunk of stream) {
      if (controller.signal.aborted) throw Object.assign(new Error('The client disconnected.'), { name: 'AbortError' });
      if (typeof chunk.text === 'string' && chunk.text) {
        accumulated += chunk.text;
        sendEvent(res, 'message-delta', { messageId: assistantMessage.id, delta: chunk.text });
      }
      if (chunk.usageMetadata) tokenUsage = chunk.usageMetadata;
    }
    if (controller.signal.aborted) throw Object.assign(new Error('The client disconnected.'), { name: 'AbortError' });
    failureStage = 'citation-validation';
    const validated = validateCitationReferences(accumulated, builtContext.sources);
    const citations = validated.citations.map((source) => toTrustedCitation(source, chatSession.github_url));
    failureStage = 'message-finalization';
    await completeAssistantMessage({
      messageId: assistantMessage.id,
      chatSessionId: chatSession.id,
      content: validated.answer,
      tokenUsage,
      responseTimeMs: Date.now() - startedAt,
      citations: validated.citations,
      repositoryIndexId: chatSession.repository_index_id,
    });
    sendEvent(res, 'message-citations', { messageId: assistantMessage.id, citations });
    sendEvent(res, 'message-complete', {
      messageId: assistantMessage.id,
      content: validated.answer,
      tokenUsage,
      responseTimeMs: Date.now() - startedAt,
      retrieval: { mode: retrieval.mode, resultCount: retrieval.results.length },
    });
    res.end();
  } catch (error) {
    if (error.name !== 'AbortError' && !controller.signal.aborted) {
      console.error('[chat] Response failed', {
        stage: failureStage,
        code: error.code || error.statusCode || error.status || 'UNKNOWN',
        statusCode: error.statusCode || error.status || undefined,
      });
    }
    if (assistantMessage && chatSession) {
      await failAssistantMessage({ messageId: assistantMessage.id, chatSessionId: chatSession.id, partialContent: accumulated }).catch(() => {});
    }
    if (!headersSent) return next(error);
    if (error.name !== 'AbortError' && !controller.signal.aborted) {
      sendEvent(res, 'message-error', { message: 'The assistant could not complete this response. You can retry your message.' });
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  } finally {
    req.off('aborted', abortOnDisconnect);
    res.off('close', abortOnDisconnect);
  }
}
