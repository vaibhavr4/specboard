import './env';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initSession } from './net';
import './styles.css';

const m = /^\/b\/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})/.exec(location.pathname);
void initSession().then(() => createRoot(document.getElementById('root')!).render(<App boardId={m?.[1] ?? 'main'} />));
