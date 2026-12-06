import type { ClientMsg, ServerMsg } from '@shared/protocol';
import type { AuthFetch } from './voice';

let token: string | null = null;

/**
 * The page is opened with a single-use launch code in the URL fragment (never sent to a server, stripped from the
 * address bar at once). It is traded here for the access token, which then lives only in this tab's sessionStorage.
 */
export async function initSession(): Promise<void> {
  try { token = sessionStorage.getItem('sb-token'); } catch { /* storage unavailable */ }
  const m = /[#&]c=([^&]+)/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  try {
    const r = await fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: decodeURIComponent(m[1]!) }) });
    if (!r.ok) return;
    token = ((await r.json()) as { token: string }).token;
    try { sessionStorage.setItem('sb-token', token); } catch { /* keep in memory only */ }
  } catch { /* offline: the status pill will say so */ }
}

export const authFetch: AuthFetch = (path, init = {}) =>
  fetch(path, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });

export type LinkStatus = 'connecting' | 'open' | 'closed' | 'unauthorized';

export class Socket {
  private ws: WebSocket | null = null;
  private tries = 0;
  private everOpened = false;
  private closed = false;
  constructor(private board: string, private onMsg: (m: ServerMsg) => void, private onStatus: (s: LinkStatus) => void) {}

  connect(): void {
    if (this.closed || !token) return void this.onStatus('unauthorized');
    this.onStatus('connecting');
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?board=${encodeURIComponent(this.board)}&token=${encodeURIComponent(token)}`);
    this.ws = ws;
    ws.onopen = () => { this.tries = 0; this.everOpened = true; this.onStatus('open'); };
    ws.onmessage = (e) => { try { this.onMsg(JSON.parse(String(e.data)) as ServerMsg); } catch { /* ignore malformed */ } };
    ws.onclose = () => {
      this.onStatus(!this.everOpened && this.tries >= 2 ? 'unauthorized' : 'closed');
      if (this.closed) return;
      setTimeout(() => this.connect(), Math.min(8000, 400 * 2 ** this.tries++));
    };
  }

  /** `false` when the link is down and the message was NOT sent: callers that must not lose it keep it. */
  send(msg: ClientMsg): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }
  close(): void { this.closed = true; this.ws?.close(); }
}
