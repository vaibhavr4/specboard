import type { ClientMsg, ServerMsg } from '@shared/protocol';
import type { AuthFetch } from './voice';

/** The access token arrives in the URL fragment (never sent to any server), is kept for this tab, then stripped from the address bar. */
export const token: string | null = (() => {
  const m = /[#&]t=([^&]+)/.exec(location.hash);
  if (m) {
    try { sessionStorage.setItem('sb-token', m[1]!); } catch { /* private mode */ }
    history.replaceState(null, '', location.pathname + location.search);
  }
  try { return sessionStorage.getItem('sb-token'); } catch { return m?.[1] ?? null; }
})();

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

  send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
  close(): void { this.closed = true; this.ws?.close(); }
}
