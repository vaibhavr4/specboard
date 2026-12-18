import { useState, type FormEvent } from 'react';
import type { JoinResult, SessionMode } from './net';

export interface JoinCardProps {
  boardId: string;
  boardTitle?: string;
  mode: SessionMode;
  waitingMessage: string | null;
  kickedReason: string | null;
  keyError: string | null;
  authError?: string | null;
  canSubmitJoin?: boolean;
  onJoin: (name: string) => Promise<JoinResult>;
}

const savedGuestName = (): string => {
  try { return localStorage.getItem('sb-guest-name') ?? ''; } catch { return ''; }
};

function keyErrorTitle(msg: string): string {
  const lower = msg.toLowerCase();
  if (lower.includes('webcrypto')) return 'Secure context required';
  if (lower.includes('decrypt')) return 'Unable to decrypt room';
  if (lower.includes('verification')) return 'Room verification failed';
  return 'Encryption key missing';
}

export function JoinCard({
  boardId,
  boardTitle,
  mode,
  waitingMessage,
  kickedReason,
  keyError,
  authError = null,
  canSubmitJoin = true,
  onJoin,
}: JoinCardProps) {
  const [name, setName] = useState(savedGuestName);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const clean = name.trim();
    if (!clean || busy) return;
    setError(null);
    setBusy(true);
    try { localStorage.setItem('sb-guest-name', clean); } catch { /* ignore */ }
    const res = await onJoin(clean);
    setBusy(false);
    if (!res.ok) setError(res.error ?? 'Could not join this review session.');
  };

  if (keyError) {
    return (
      <div className="join-screen">
        <div className="join-card" role="alert">
          <div className="join-brand">specboard</div>
          <h1>{keyErrorTitle(keyError)}</h1>
          <p className="join-desc">{keyError}</p>
          <div className="join-note">
            Invite links for remote rooms carry their 256-bit key (<code>#k=…</code>) and Host public key (<code>#h=…</code>) strictly in the URL fragment so the relay never sees your diagram.
          </div>
        </div>
      </div>
    );
  }

  if (kickedReason) {
    return (
      <div className="join-screen">
        <div className="join-card" role="status">
          <div className="join-brand">specboard</div>
          <h1>Session ended</h1>
          <p className="join-desc">{kickedReason}</p>
        </div>
      </div>
    );
  }

  if (authError && !canSubmitJoin) {
    return (
      <div className="join-screen">
        <div className="join-card" role="alert">
          <div className="join-brand">specboard</div>
          <h1>Session unauthorized</h1>
          <p className="join-desc">{authError}</p>
          <div className="join-note">
            Guest sessions expire when sharing stops, invites are revoked, or the Host restarts. Ask the Host for a fresh invite link to rejoin.
          </div>
        </div>
      </div>
    );
  }

  if (waitingMessage !== null) {
    return (
      <div className="join-screen">
        <div className="join-card waiting" role="status" aria-live="polite">
          <div className="join-brand">specboard</div>
          <div className="join-spinner" aria-hidden="true" />
          <h1>Waiting for the Host to admit you…</h1>
          <p className="join-desc">{waitingMessage || 'This review is in Moderated mode. You will enter automatically once admitted.'}</p>
          {mode === 'relay_guest' && (
            <div className="join-e2ee">End-to-end encrypted · Verified against Host key</div>
          )}
        </div>
      </div>
    );
  }

  const displayError = error ?? authError;

  return (
    <div className="join-screen">
      <form className="join-card" onSubmit={handleSubmit}>
        <div className="join-brand">specboard</div>
        <h1>Join live review</h1>
        <p className="join-sub">
          {boardTitle ? <>Board: <b>{boardTitle}</b></> : <>Room: <code>{boardId}</code></>}
        </p>

        <label className="join-field">
          <span>Display name</span>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Alice"
            maxLength={40}
            autoFocus
            required
          />
        </label>

        <div className="join-note">
          <b>Call Mode · Captions synced:</b> Highlighted captions stay aligned with the presenter without overlapping browser voice on Zoom/Meet.
        </div>

        {displayError && <div className="join-error" role="alert">{displayError}</div>}

        <button type="submit" className="btn send join-submit" disabled={busy || !name.trim()}>
          {busy ? 'Joining…' : 'Join Review'}
        </button>

        {mode === 'relay_guest' && (
          <div className="join-e2ee">End-to-end encrypted · Verified against Host key</div>
        )}
      </form>
    </div>
  );
}
