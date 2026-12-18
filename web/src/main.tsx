import './env';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { getRouteTarget, initSession } from './net';
import './styles.css';

void initSession().then(() => {
  const target = getRouteTarget();
  createRoot(document.getElementById('root')!).render(
    <App boardId={target.id} sessionMode={target.mode} />,
  );
});
