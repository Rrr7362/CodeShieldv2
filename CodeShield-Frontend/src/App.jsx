import ScanPage from './pages/ScanPage.jsx';
import ChatPage from './pages/ChatPage.jsx';
import './App.css';
import { useState } from 'react';

export default function App() {
  const [page, setPage] = useState('scan');
  return (
    <div className="app">
      <nav className="app-nav" aria-label="Application sections">
        <button className={page === 'scan' ? 'selected' : ''} onClick={() => setPage('scan')}>Security scan</button>
        <button className={page === 'chat' ? 'selected' : ''} onClick={() => setPage('chat')}>Repository chat</button>
      </nav>
      {page === 'scan' ? <ScanPage /> : <ChatPage />}
    </div>
  );
}
