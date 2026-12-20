import { useEffect, useRef, useState } from 'react';
import api from '../services/api.js';
import './ChatPage.css';
import './RecentChats.css';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3000';
const CHAT_RESPONSE_TIMEOUT_MS = 60_000;

async function ensureGuestSession() {
  try {
    await api.get('/api/session/me');
  } catch (error) {
    if (error.status !== 401) throw error;
    await api.post('/api/session/guest');
  }
}

function renderAnswer(content, citations = []) {
  const citationsById = new Map(citations.map((item) => [item.citationId, item]));
  return String(content || '').split(/(\[S\d+\])/g).map((part, index) => {
    const citation = citationsById.get(part.slice(1, -1));
    if (!citation) return <span key={index}>{part}</span>;
    return citation.githubUrl
      ? <a key={index} className="chat-citation" href={citation.githubUrl} target="_blank" rel="noreferrer" title={`${citation.filePath}:${citation.startLine}-${citation.endLine}`}>{part}</a>
      : <span key={index} className="chat-citation" title={`${citation.filePath}:${citation.startLine}-${citation.endLine}`}>{part}</span>;
  });
}

function parseEventBlock(block) {
  const event = block.match(/^event:\s*(.+)$/m)?.[1]?.trim();
  const data = block.match(/^data:\s*(.+)$/m)?.[1];
  if (!event || !data) return null;
  try { return { event, data: JSON.parse(data) }; } catch { return null; }
}

function splitEventBlocks(buffer) {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n\n');
  return { blocks: parts.slice(0, -1), remainder: parts.at(-1) || '' };
}

export default function ChatPage() {
  const [repoUrl, setRepoUrl] = useState('');
  const [repo, setRepo] = useState(null);
  const [session, setSession] = useState(null);
  const [recentSessions, setRecentSessions] = useState([]);
  const [repositoryIndexes, setRepositoryIndexes] = useState([]);
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [deletingSessionId, setDeletingSessionId] = useState(null);
  const [deletingIndexId, setDeletingIndexId] = useState(null);
  const [libraryLoading, setLibraryLoading] = useState(true);
  const [statusText, setStatusText] = useState('Enter a public GitHub repository to index its code.');
  const [error, setError] = useState('');
  const scrollRef = useRef(null);
  const sendingRef = useRef(false);
  const messageSequenceRef = useRef(0);
  const abortRef = useRef(null);

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
  }, [messages]);
  useEffect(() => () => abortRef.current?.abort(), []);
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        await ensureGuestSession();
        const [sessionsResponse, indexesResponse] = await Promise.all([
          api.get('/api/chat/sessions'),
          api.get('/api/repositories/indexes'),
        ]);
        if (mounted) {
          setRecentSessions(sessionsResponse.data.data || []);
          setRepositoryIndexes(indexesResponse.data.data || []);
        }
      } catch (reason) {
        if (mounted && reason.status !== 503) setError(reason.message || 'Could not load recent chats.');
      } finally {
        if (mounted) setLibraryLoading(false);
      }
    })();
    return () => { mounted = false; };
  }, []);

  async function openSession(item) {
    if (busy || deletingSessionId) return;
    setBusy(true); setError('');
    try {
      const response = await api.get(`/api/chat/sessions/${item.id}/messages`);
      setSession(item);
      setRepo({ repositoryId: item.repository_id, indexId: item.repository_index_id, url: `https://github.com/${item.github_owner}/${item.repository_name}` });
      setMessages(response.data.data || []);
      setStatusText('Reopened saved conversation.');
    } catch (reason) { setError(reason.message || 'Could not reopen this conversation.'); }
    finally { setBusy(false); }
  }

  async function deleteSession(item) {
    if (busy || deletingSessionId) return;
    const title = item.title && item.title !== 'New conversation' ? `“${item.title}”` : 'this conversation';
    if (!window.confirm(`Delete ${title} and its saved messages? This cannot be undone.`)) return;

    setDeletingSessionId(item.id);
    setError('');
    try {
      await api.delete(`/api/chat/sessions/${item.id}`);
      setRecentSessions((previous) => previous.filter((saved) => saved.id !== item.id));
      if (session?.id === item.id) {
        setSession(null);
        setRepo(null);
        setMessages([]);
        setStatusText('Enter a public GitHub repository to index its code.');
      }
    } catch (reason) {
      setError(reason.message || 'Could not delete this conversation.');
    } finally {
      setDeletingSessionId(null);
    }
  }

  async function openIndexChat(item) {
    if (busy || deletingIndexId) return;
    const existingSession = recentSessions.find((saved) => saved.repository_index_id === item.index_id);
    if (existingSession) {
      await openSession(existingSession);
      return;
    }

    setBusy(true);
    setError('');
    try {
      const created = await api.post('/api/chat/sessions', {
        repositoryId: item.repository_id,
        indexId: item.index_id,
      });
      const nextSession = {
        ...created.data.data,
        github_owner: item.github_owner,
        repository_name: item.repository_name,
        repository_index_id: item.index_id,
      };
      setSession(nextSession);
      setRepo({
        repositoryId: item.repository_id,
        indexId: item.index_id,
        url: item.github_url,
      });
      setMessages([]);
      setStatusText('Repository is ready. Ask about its code.');
      const sessions = await api.get('/api/chat/sessions');
      setRecentSessions(sessions.data.data || []);
    } catch (reason) {
      setError(reason.message || 'Could not open a chat for this index.');
    } finally {
      setBusy(false);
    }
  }

  async function deleteRepositoryIndex(item) {
    if (busy || deletingIndexId || deletingSessionId) return;
    const repoName = `${item.github_owner}/${item.repository_name}`;
    const confirmed = window.confirm(
      `Remove the ${item.commit_sha.slice(0, 7)} index for ${repoName} from your library? Your chats for this index will also be deleted. Other users' access is kept.`,
    );
    if (!confirmed) return;

    setDeletingIndexId(item.index_id);
    setError('');
    try {
      await api.delete(`/api/repositories/indexes/${item.index_id}`);
      setRepositoryIndexes((previous) => previous.filter((index) => index.index_id !== item.index_id));
      setRecentSessions((previous) => previous.filter((saved) => saved.repository_index_id !== item.index_id));
      if (session?.repository_index_id === item.index_id) {
        setSession(null);
        setRepo(null);
        setMessages([]);
        setStatusText('Index removed from your library.');
      }
    } catch (reason) {
      setError(reason.message || 'Could not remove this repository index.');
    } finally {
      setDeletingIndexId(null);
    }
  }

  async function indexRepository(event) {
    event.preventDefault();
    if (busy || !repoUrl.trim()) return;
    setBusy(true); setError(''); setSession(null); setMessages([]);
    try {
      await ensureGuestSession();
      setStatusText('Starting repository indexing…');
      const started = await api.post('/api/repositories/index', { repositoryUrl: repoUrl.trim() });
      const data = started.data.data;
      setRepo({ repositoryId: data.repositoryId, indexId: data.indexId, url: data.repositoryUrl, jobId: data.jobId });
      let current = data.status;
      for (let attempt = 0; attempt < 180 && current !== 'ready' && current !== 'failed' && current !== 'cancelled'; attempt += 1) {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2_000));
        const status = await api.get(`/api/repositories/${data.repositoryId}/status`);
        const result = status.data.data;
        current = result?.index_status || result?.status || current;
        setStatusText(result?.current_stage ? `Indexing repository · ${result.current_stage} · ${result.progress ?? 0}%` : `Indexing repository · ${current}`);
      }
      if (current !== 'ready') throw new Error(current === 'failed' ? 'Repository indexing failed. Check the backend logs and try again.' : 'Indexing did not finish in time. You can retry in a moment.');
      const created = await api.post('/api/chat/sessions', { repositoryId: data.repositoryId, indexId: data.indexId });
      setSession(created.data.data);
      const history = await api.get(`/api/chat/sessions/${created.data.data.id}/messages`);
      setMessages(history.data.data || []);
      const listed = await api.get('/api/chat/sessions');
      setRecentSessions(listed.data.data || []);
      const indexes = await api.get('/api/repositories/indexes');
      setRepositoryIndexes(indexes.data.data || []);
      setStatusText('Repository is ready. Ask about its code.');
    } catch (reason) {
      setError(reason.message || 'Could not prepare this repository.');
      setStatusText('Repository setup stopped.');
    } finally { setBusy(false); }
  }

  async function submitQuestion(text, retryAssistantId = null) {
    if (!text || !session || sendingRef.current) return;
    sendingRef.current = true;
    setQuestion(''); setError(''); setBusy(true);
    messageSequenceRef.current += 1;
    const assistant = { id: `pending-${messageSequenceRef.current}`, role: 'assistant', content: '', status: 'streaming', citations: [] };
    if (retryAssistantId) {
      setMessages((previous) => previous.map((item) => item.id === retryAssistantId ? assistant : item));
    } else {
      setMessages((previous) => [...previous, { id: `user-${Date.now()}`, role: 'user', content: text, status: 'complete' }, assistant]);
    }
    const controller = new AbortController(); abortRef.current = controller;
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, CHAT_RESPONSE_TIMEOUT_MS);
    try {
      const response = await fetch(`${API_BASE}/api/chat/sessions/${session.id}/messages`, {
        method: 'POST', credentials: 'include', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: text }),
      });
      if (!response.ok) {
        let payload = {}; try { payload = await response.json(); } catch { payload = {}; }
        throw new Error(payload.error?.message || `Chat request failed (${response.status}).`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let completed = false;
      let accumulatedContent = '';
      const handleEventBlock = (block) => {
        const packet = parseEventBlock(block);
        if (!packet) return;
        if (packet.event === 'message-delta') {
          accumulatedContent += packet.data.delta || '';
          setMessages((previous) => previous.map((item) => item.id === assistant.id ? { ...item, content: item.content + packet.data.delta } : item));
        } else if (packet.event === 'message-citations') {
          setMessages((previous) => previous.map((item) => item.id === assistant.id ? { ...item, citations: packet.data.citations || [] } : item));
        } else if (packet.event === 'message-complete') {
          completed = true;
          accumulatedContent = packet.data.content || accumulatedContent;
          setMessages((previous) => previous.map((item) => item.id === assistant.id ? { ...item, id: packet.data.messageId || assistant.id, content: accumulatedContent, status: 'complete', failureMessage: '' } : item));
        } else if (packet.event === 'message-error') {
          throw new Error(packet.data.message);
        }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: !done });
        if (done) buffer += decoder.decode();
        const { blocks, remainder } = splitEventBlocks(buffer);
        buffer = remainder;
        for (const block of blocks) handleEventBlock(block);
        if (done) {
          if (buffer.trim()) handleEventBlock(buffer);
          break;
        }
      }
      // The server can finish persisting a reply even if the final SSE event is
      // lost. Keep streamed text visible instead of leaving a permanent spinner.
      if (!completed && accumulatedContent.trim()) {
        completed = true;
        setMessages((previous) => previous.map((item) => item.id === assistant.id ? { ...item, content: accumulatedContent, status: 'complete' } : item));
      }
      if (!completed) throw new Error('The response ended before it was complete.');
    } catch (reason) {
      const failureMessage = timedOut
        ? 'This reply took too long. Please retry.'
        : reason.name === 'AbortError'
          ? 'The response was interrupted. You can try again.'
          : 'I couldn’t complete that answer. Please try again.';
      setMessages((previous) => previous.map((item) => item.id === assistant.id ? { ...item, status: 'failed', failureMessage } : item));
    } finally { clearTimeout(timeoutId); sendingRef.current = false; setBusy(false); abortRef.current = null; }
  }

  async function sendQuestion(event) {
    event.preventDefault();
    await submitQuestion(question.trim());
  }

  async function retryQuestion(text, assistantId) {
    await submitQuestion(text, assistantId);
  }

  return (
    <section className="chat-page" aria-label="Repository chat">
      <header className="chat-header">
        <div><span className="chat-kicker">CODESHIELD · REPOSITORY AI</span><h1>Understand your codebase.</h1><p>Ask questions grounded in indexed source code, with links to the exact lines.</p></div>
        <span className="chat-status"><i className={session ? 'status-dot ready' : busy ? 'status-dot working' : 'status-dot'} />{statusText}</span>
      </header>
      {!session && <form className="repo-form" onSubmit={indexRepository}>
        <label htmlFor="repo-url">Public GitHub repository</label>
        <div className="repo-form-row"><input id="repo-url" type="url" placeholder="https://github.com/owner/repository" value={repoUrl} onChange={(event) => setRepoUrl(event.target.value)} disabled={busy || Boolean(deletingSessionId)} required /><button disabled={busy || Boolean(deletingSessionId) || !repoUrl.trim()}>{busy ? 'Preparing…' : 'Index repository'}</button></div>
        <p>CodeShield indexes a pinned snapshot. Large repositories may take a few minutes.</p>
      </form>}
      {!session && recentSessions.length > 0 && <section className="recent-chats" aria-label="Recent conversations"><div className="recent-chats-heading"><b>Continue a conversation</b><span>Saved chats are tied to their indexed commit.</span></div>{recentSessions.slice(0, 8).map((item) => <article className="recent-chat-item" key={item.id}><button className="recent-chat-open" onClick={() => openSession(item)} disabled={busy || Boolean(deletingSessionId)}><span>{item.title || 'New conversation'}</span><small>{item.github_owner}/{item.repository_name}</small></button><button className="recent-chat-delete" onClick={() => deleteSession(item)} disabled={busy || Boolean(deletingSessionId)} aria-label={`Delete ${item.title || 'conversation'}`} title="Delete conversation">{deletingSessionId === item.id ? 'Deleting…' : 'Delete'}</button></article>)}</section>}
      {!session && <section className="index-library" aria-label="Your repository indexes">
        <div className="index-library-heading"><b>Your repository indexes</b><span>Indexes saved under your current guest session.</span></div>
        {libraryLoading && <p className="library-empty">Loading your indexes…</p>}
        {!libraryLoading && repositoryIndexes.length === 0 && <p className="library-empty">No indexes yet. Add a public GitHub repository above to get started.</p>}
        {!libraryLoading && repositoryIndexes.length > 0 && <div className="repository-index-list">
          {repositoryIndexes.map((item) => {
            const indexing = ['queued', 'discovering', 'chunking', 'embedding'].includes(item.status);
            const statusLabel = item.status === 'ready' ? 'Ready' : indexing ? 'Indexing' : item.status === 'failed' ? 'Failed' : 'Cancelled';
            const detail = item.status === 'ready'
              ? `${item.indexed_files} files · ${item.total_chunks} chunks`
              : item.current_stage
                ? `${item.current_stage.replaceAll('-', ' ')} · ${item.progress ?? 0}%`
                : `${item.total_files} files found`;
            return <article className="repository-index-card" key={item.index_id}>
              <div className="repository-index-info">
                <div className="repository-index-title"><b>{item.github_owner}/{item.repository_name}</b><span className={`index-status ${item.status}`}>{statusLabel}</span></div>
                <p>{detail}</p>
                <small>Commit {item.commit_sha.slice(0, 7)} · Added {new Date(item.added_at).toLocaleDateString()}</small>
              </div>
              <div className="repository-index-actions">
                <button className="index-open-chat" onClick={() => openIndexChat(item)} disabled={busy || Boolean(deletingIndexId) || item.status !== 'ready'}>Open chat</button>
                <button className="index-delete" onClick={() => deleteRepositoryIndex(item)} disabled={busy || Boolean(deletingIndexId) || Boolean(deletingSessionId) || indexing} title={indexing ? 'Wait for indexing to finish before deleting' : 'Delete this index from your library'}>{deletingIndexId === item.index_id ? 'Deleting…' : 'Delete index'}</button>
              </div>
            </article>;
          })}
        </div>}
      </section>}
      {session && <>
        <div className="active-repo"><span>CHAT ATTACHED TO</span><a href={repo?.url || '#'} target="_blank" rel="noreferrer">{repo?.url?.replace('https://github.com/', '') || 'Indexed repository'} ↗</a><div className="active-repo-actions"><button disabled={busy || Boolean(deletingSessionId)} onClick={() => { setSession(null); setRepo(null); setMessages([]); setStatusText('Enter another public GitHub repository to index its code.'); }}>My library</button><button className="active-chat-delete" disabled={busy || Boolean(deletingSessionId)} onClick={() => deleteSession(session)}>{deletingSessionId === session.id ? 'Deleting…' : 'Delete chat'}</button></div></div>
        <div className="chat-messages" ref={scrollRef} aria-live="polite">
          {!messages.length && <div className="chat-empty"><b>Ask a question about this repository</b><span>Try “Where is authentication handled?” or “How does indexing work?”</span></div>}
          {messages.map((message, index) => <article key={message.id} className={`chat-message ${message.role} ${message.status === 'failed' ? 'failed' : ''}`}>
            <span className="message-role">{message.role === 'user' ? 'YOU' : 'CODESHIELD'}</span>
            <p>{message.content ? renderAnswer(message.content, message.citations) : message.status === 'streaming' ? 'Working on an answer…' : null}{message.status === 'streaming' && <span className="typing-cursor" />}</p>
            {message.status === 'failed' && <div className="message-failure" role="alert"><span>{message.failureMessage || 'This reply did not finish.'}</span>{messages[index - 1]?.role === 'user' && <button type="button" disabled={busy} onClick={() => retryQuestion(messages[index - 1].content, message.id)}>Retry</button>}</div>}
            {message.citations?.length > 0 && <div className="source-list">{message.citations.map((citation) => <a key={citation.citationId} href={citation.githubUrl || '#'} target="_blank" rel="noreferrer"><b>{citation.citationId}</b><span>{citation.filePath}:{citation.startLine}</span></a>)}</div>}
          </article>)}
        </div>
        <form className="question-form" onSubmit={sendQuestion}><textarea value={question} onChange={(event) => setQuestion(event.target.value)} placeholder="Ask a question about the code…" maxLength={4000} rows={2} disabled={busy} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); event.currentTarget.form.requestSubmit(); } }} /><button disabled={busy || !question.trim()} aria-label="Send question">{busy ? 'Thinking…' : 'Ask'} <span>↗</span></button><small>Enter to send · Shift + Enter for a new line</small></form>
      </>}
      {error && <p className="chat-error" role="alert">{error}</p>}
    </section>
  );
}
