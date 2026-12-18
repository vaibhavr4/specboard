import { useEffect, useRef, useState } from 'react';
import type { ActorRef, AudioMode, Participant, Role, RoomInfo, SecurityMode } from '@shared/protocol';
import type { InviteSummary } from '@shared/relay-protocol';
import { authFetch } from './net';

export interface ShareModalProps {
  open: boolean;
  boardId: string;
  me: ActorRef | null;
  room: RoomInfo;
  participants: Participant[];
  defaultRelayUrl: string;
  hasServerTts: boolean;
  onClose: () => void;
  onSetSecurityMode: (mode: SecurityMode) => void;
  onSetAudioMode: (audioMode: AudioMode) => void;
  onGrantPresenter: (userId: string) => void;
  onKick: (userId: string) => void;
  onNotify: (msg: string) => void;
}

type InviteRole = Exclude<Role, 'host'>;

interface ShareApiResponse {
  ok?: boolean;
  error?: string;
  shareUrl?: string;
  invite?: InviteSummary;
  invites?: InviteSummary[];
  room?: RoomInfo;
}

function avatarInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
}

function maskInviteUrl(url: string): string {
  const hashIdx = url.indexOf('#');
  if (hashIdx < 0) return url;
  const base = url.slice(0, hashIdx);
  const params = new URLSearchParams(url.slice(hashIdx + 1));
  if (params.has('k')) return `${base}#k=••••`;
  if (params.has('i')) return `${base}#i=••••`;
  return `${base}#••••`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

const FOCUSABLE_SEL = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ShareModal({
  open,
  boardId,
  me,
  room,
  participants,
  defaultRelayUrl,
  hasServerTts,
  onClose,
  onSetSecurityMode,
  onSetAudioMode,
  onGrantPresenter,
  onKick,
  onNotify,
}: ShareModalProps) {
  const [securityMode, setSecurityMode] = useState<SecurityMode>(room.mode);
  const [audioMode, setAudioMode] = useState<AudioMode>(room.audioMode);
  const [relayUrl, setRelayUrl] = useState<string>(room.relayUrl ?? defaultRelayUrl);
  const [inviteRole, setInviteRole] = useState<InviteRole>('editor');
  const [singleUse, setSingleUse] = useState(false);
  const [inviteUrls, setInviteUrls] = useState<Partial<Record<InviteRole, string>>>({});
  const [revealed, setRevealed] = useState(false);
  const [confirmUnshare, setConfirmUnshare] = useState(false);
  const [confirmKickId, setConfirmKickId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => { setSecurityMode(room.mode); }, [room.mode]);
  useEffect(() => { setAudioMode(room.audioMode); }, [room.audioMode]);
  useEffect(() => {
    if (room.relayUrl) setRelayUrl(room.relayUrl);
    else if (!relayUrl && defaultRelayUrl) setRelayUrl(defaultRelayUrl);
  }, [room.relayUrl, defaultRelayUrl]); // eslint-disable-line react-hooks/exhaustive-deps

  // Reset transient confirmation/reveal state when modal closes or role changes.
  useEffect(() => {
    if (!open) {
      setRevealed(false);
      setConfirmUnshare(false);
      setConfirmKickId(null);
      setError(null);
    }
  }, [open]);

  // Fetch existing invites when opening modal for an active room.
  useEffect(() => {
    if (!room.shared) { setInviteUrls({}); return; }
    if (!open) return;
    let alive = true;
    authFetch(`/api/rooms/${encodeURIComponent(boardId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((body: ShareApiResponse | null) => {
        if (!alive || !body?.invites?.length) return;
        const map: Partial<Record<InviteRole, string>> = {};
        for (const inv of body.invites) {
          if (inv.role !== 'host') map[inv.role] = inv.shareUrl;
        }
        setInviteUrls((prev) => ({ ...map, ...prev }));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [open, room.shared, boardId]);

  // Accessible modal focus management: initial focus, Tab trap, Escape close, focus restore.
  useEffect(() => {
    if (!open) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const initial = dialog?.querySelector<HTMLElement>(FOCUSABLE_SEL);
    initial?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialog) {
        const focusables = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SEL)];
        if (!focusables.length) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      returnFocusRef.current?.focus();
    };
  }, [open, onClose]);

  if (!open) return null;

  const currentUrl = inviteUrls[inviteRole] ?? (inviteRole === 'editor' ? room.shareUrl : undefined) ?? '';
  const connected = participants.filter((p) => p.connected);
  const presenterId = room.presenterId ?? me?.id;
  const isHostAudio = audioMode === 'host_audio';

  const handleSecurityChange = (next: SecurityMode) => {
    setSecurityMode(next);
    if (room.shared) onSetSecurityMode(next);
  };

  const handleAudioChange = (next: AudioMode) => {
    setAudioMode(next);
    if (room.shared) {
      onSetAudioMode(next);
      // In host_audio mode, Host drives narration so voice never goes silent on a delegated guest.
      if (next === 'host_audio' && me?.id && presenterId && presenterId !== me.id) {
        onGrantPresenter(me.id);
        onNotify('Host audio enabled — presenter baton returned to Host.');
      }
    }
  };

  const handleCopyCurrent = async () => {
    if (!currentUrl) return;
    const ok = await copyText(currentUrl);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
      onNotify(`Copied ${inviteRole} invite link.`);
    }
  };

  const handleShareOrCopy = async (forceNewInvite = false) => {
    setError(null);
    if (room.shared && !forceNewInvite && currentUrl) {
      await handleCopyCurrent();
      return;
    }

    setBusy(true);
    try {
      const trimmedRelay = relayUrl.trim();
      const endpoint = room.shared
        ? `/api/rooms/${encodeURIComponent(boardId)}/invites`
        : `/api/rooms/${encodeURIComponent(boardId)}/share`;
      const payload = room.shared
        ? { role: inviteRole, ...(singleUse ? { singleUse: true } : {}) }
        : {
            role: inviteRole,
            mode: securityMode,
            audioMode,
            ...(singleUse ? { singleUse: true } : {}),
            ...(trimmedRelay ? { relayUrl: trimmedRelay } : {}),
          };
      const res = await authFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = (await res.json().catch(() => ({}))) as ShareApiResponse;
      if (!res.ok || body.ok === false) {
        setError(body.error ?? `Could not ${room.shared ? 'create invite' : 'start sharing'} (HTTP ${res.status}).`);
        return;
      }
      const url = body.invite?.shareUrl
        ?? body.shareUrl
        ?? body.invites?.find((i) => i.role === inviteRole)?.shareUrl
        ?? body.room?.shareUrl;
      if (url) {
        setInviteUrls((prev) => ({ ...prev, [inviteRole]: url }));
        setRevealed(false);
        const ok = await copyText(url);
        if (ok) {
          setCopied(true);
          setTimeout(() => setCopied(false), 2200);
          onNotify(room.shared ? `Copied new ${inviteRole} invite link.` : 'Sharing started — invite link copied to clipboard.');
        }
      } else {
        onNotify('Sharing active.');
      }
    } catch {
      setError('Failed to contact the local specboard daemon.');
    } finally {
      setBusy(false);
    }
  };

  const handleUnshare = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await authFetch(`/api/rooms/${encodeURIComponent(boardId)}/unshare`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || body.ok === false) {
        setError(body.error ?? `Could not stop sharing (HTTP ${res.status}).`);
        return;
      }
      setInviteUrls({});
      setConfirmUnshare(false);
      onNotify('Sharing stopped. All guests have been disconnected.');
    } catch {
      setError('Failed to stop sharing.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        ref={dialogRef}
        className="modal share-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-modal-title"
      >
        <div className="modal-head">
          <div>
            <h2 id="share-modal-title">Share review room</h2>
            <div className="modal-sub">
              {room.shared
                ? <>Live{room.relayState && room.relayUrl ? ` · Relay: ${room.relayState}` : ' · Local share active'}</>
                : 'Invite teammates to follow, sketch, and ask the agent together.'}
            </div>
          </div>
          <button type="button" className="btn ghost icon-close" aria-label="Close" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body">
          <div className="field-group">
            <div className="field-label">Security mode</div>
            <div className="seg-grid">
              <button
                type="button"
                className={`seg-card${securityMode === 'team' ? ' on' : ''}`}
                onClick={() => handleSecurityChange('team')}
              >
                <b>Team</b>
                <span>Direct Q&amp;A &amp; board edits with safety shields</span>
              </button>
              <button
                type="button"
                className={`seg-card${securityMode === 'moderated' ? ' on' : ''}`}
                onClick={() => handleSecurityChange('moderated')}
              >
                <b>Moderated</b>
                <span>Waiting room + Host triage inbox before AI sees messages</span>
              </button>
            </div>
          </div>

          <div className="field-group">
            <div className="field-label">Audio mode</div>
            <div className="seg-grid">
              <button
                type="button"
                className={`seg-card${audioMode === 'captions' ? ' on' : ''}`}
                onClick={() => handleAudioChange('captions')}
              >
                <b>Call Mode: Captions only</b>
                <span>Best on Zoom/Meet — synced captions, zero echo, passable baton</span>
              </button>
              <button
                type="button"
                className={`seg-card${audioMode === 'host_audio' ? ' on' : ''}`}
                onClick={() => handleAudioChange('host_audio')}
                title={!hasServerTts ? 'Configure SPECBOARD_TTS_URL for natural Host server voice' : undefined}
              >
                <b>Call Mode: Host shares audio</b>
                <span>{hasServerTts ? 'Host plays natural voice into the call; guests see captions' : 'Host plays voice; configure TTS for natural speech'}</span>
              </button>
            </div>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="share-relay-url">Relay URL <span className="muted-inline">(optional — blank for local share)</span></label>
            <input
              id="share-relay-url"
              type="url"
              className="text-input"
              value={relayUrl}
              disabled={room.shared}
              onChange={(e) => setRelayUrl(e.target.value)}
              placeholder="https://relay.example.com or http://127.0.0.1:4100"
            />
            <div className="field-help">
              Leave blank to share locally on this machine, or point to a zero-knowledge E2EE relay (<code>specboard relay start</code> or your self-hosted relay URL).
            </div>
          </div>

          <div className="field-group">
            <div className="field-label">Invite link</div>
            <div className="invite-row">
              <label className="sel">
                <select
                  aria-label="Invite role"
                  value={inviteRole}
                  onChange={(e) => { setInviteRole(e.target.value as InviteRole); setCopied(false); setRevealed(false); }}
                >
                  <option value="editor">Editor (draw &amp; ask)</option>
                  <option value="commenter">Commenter (ask &amp; chat)</option>
                  <option value="viewer">Viewer (read &amp; team chat)</option>
                </select>
              </label>
              <button
                type="button"
                className="btn send"
                disabled={busy}
                onClick={() => void handleShareOrCopy(false)}
              >
                {busy ? 'Working…' : copied ? 'Copied!' : room.shared ? (currentUrl ? 'Copy link' : `Create & Copy ${inviteRole} Link`) : 'Start Sharing'}
              </button>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={singleUse}
                onChange={(e) => setSingleUse(e.target.checked)}
              />
              <span>Single-use link (expires immediately after one guest joins)</span>
            </label>
            {currentUrl && (
              <div className="invite-url-box">
                <input
                  type="text"
                  readOnly
                  value={revealed ? currentUrl : maskInviteUrl(currentUrl)}
                  aria-label="Invite URL"
                  onFocus={(e) => { if (revealed) e.currentTarget.select(); }}
                />
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void handleCopyCurrent()}
                  disabled={busy}
                  title="Copy full invite link to clipboard"
                >
                  Copy link
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => setRevealed((r) => !r)}
                  aria-pressed={revealed}
                >
                  {revealed ? 'Hide' : 'Reveal'}
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => void handleShareOrCopy(true)}
                  disabled={busy}
                  title="Mint a fresh invite link"
                >
                  New link
                </button>
              </div>
            )}
          </div>

          {(room.shared || connected.length > 0) && (
            <div className="field-group">
              <div className="field-label">Participants ({connected.length})</div>
              {isHostAudio && connected.some((p) => p.role === 'editor') && (
                <div className="field-help">Switch to Captions mode to pass presenter baton to an editor.</div>
              )}
              <div className="roster">
                {connected.map((p) => {
                  const isMe = p.id === me?.id;
                  const isPres = presenterId === p.id;
                  const kickingThis = confirmKickId === p.id;
                  return (
                    <div key={p.id} className="roster-row">
                      <span className="avatar-dot" style={{ background: p.color }}>{avatarInitial(p.name)}</span>
                      <div className="roster-meta">
                        <span className="roster-name">{p.name}{isMe ? ' (you)' : ''}</span>
                        <span className="roster-badges">
                          <span className={`role-tag ${p.role}`}>{p.role}</span>
                          {isPres && <span className="role-tag presenter">presenter</span>}
                        </span>
                      </div>
                      <div className="roster-actions">
                        {p.role === 'editor' && !isPres && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            disabled={isHostAudio}
                            title={isHostAudio ? 'Switch to Captions mode to pass presenter baton' : `Pass presenter baton to ${p.name}`}
                            onClick={() => onGrantPresenter(p.id)}
                          >
                            Pass Presenter
                          </button>
                        )}
                        {isMe && p.role === 'host' && !isPres && (
                          <button type="button" className="btn ghost sm" onClick={() => onGrantPresenter(p.id)}>
                            Take Presenter
                          </button>
                        )}
                        {!isMe && p.role !== 'host' && (
                          kickingThis ? (
                            <>
                              <button
                                type="button"
                                className="btn stop sm"
                                onClick={() => { setConfirmKickId(null); onKick(p.id); }}
                              >
                                Confirm kick
                              </button>
                              <button type="button" className="btn ghost sm" onClick={() => setConfirmKickId(null)}>
                                Cancel
                              </button>
                            </>
                          ) : (
                            <button type="button" className="btn cancel sm" onClick={() => setConfirmKickId(p.id)}>
                              Kick
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {error && <div className="join-error" role="alert">{error}</div>}
        </div>

        {room.shared && (
          <div className="modal-foot">
            {confirmUnshare ? (
              <div className="confirm-bar">
                <span className="confirm-text">Disconnect all guests?</span>
                <button type="button" className="btn stop sm" disabled={busy} onClick={() => void handleUnshare()}>
                  {busy ? 'Stopping…' : 'Confirm Stop'}
                </button>
                <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setConfirmUnshare(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <button type="button" className="btn stop" disabled={busy} onClick={() => setConfirmUnshare(true)}>
                Stop Sharing
              </button>
            )}
            <button type="button" className="btn ghost" onClick={onClose}>Done</button>
          </div>
        )}
      </div>
    </div>
  );
}
