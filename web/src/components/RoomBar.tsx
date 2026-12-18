import type { CSSProperties } from 'react';
import type { ActorRef, Participant, RoomInfo, Step } from '@shared/protocol';
import type { LinkStatus, SessionMode } from '../net';
import { SPEEDS, speedLabel } from '../voice';

export type VoiceMode = 'server' | 'browser' | 'off';
export type PauseKey = 'quick' | 'normal' | 'patient' | 'review';

export const PAUSES: Record<PauseKey, number> = {
  quick: 1200,
  normal: 2000,
  patient: 3000,
  review: 2000,
};

const PAUSE_LABEL: Record<PauseKey, string> = {
  quick: 'Send after 1.2 s pause',
  normal: 'Send after 2 s pause',
  patient: 'Send after 3 s pause',
  review: 'Review before sending',
};

const LINK_LABELS: Record<LinkStatus, string> = {
  open: 'live',
  connecting: 'connecting',
  closed: 'reconnecting',
  unauthorized: 'not authorised',
  ended: 'ended',
};

function avatarInitial(name: string): string {
  const first = Array.from(name.trim())[0];
  return first ? first.toUpperCase() : '?';
}

export interface RoomBarProps {
  boardId: string;
  boardTitle?: string;
  script: Step[];
  activeStepIdx: number;
  busy: boolean;
  canControlStage: boolean;
  multiUser: boolean;
  reviewSolo: boolean;
  isHost: boolean;
  isPresenter: boolean;
  me: ActorRef | null;
  room: RoomInfo;
  participants: Participant[];
  voiceMode: VoiceMode;
  hasServerTts: boolean;
  speed: number;
  micOk: boolean;
  pause: PauseKey;
  follow: boolean;
  unreadCount: number;
  link: LinkStatus;
  sessionMode: SessionMode;
  onSelectStep: (idx: number) => void;
  onVoiceSelect: (mode: VoiceMode) => void;
  onSpeedChange: (speed: number) => void;
  onPauseChange: (pause: PauseKey) => void;
  onToggleReviewSolo: () => void;
  onToggleStandby: () => void;
  onFollowClick: () => void;
  onTakePresenter: () => void;
  onOpenShare: () => void;
  onToggleMobileDrawer: () => void;
}

export function RoomBar({
  boardId,
  boardTitle,
  script,
  activeStepIdx,
  busy,
  canControlStage,
  multiUser,
  reviewSolo,
  isHost,
  isPresenter,
  room,
  participants,
  voiceMode,
  hasServerTts,
  speed,
  micOk,
  pause,
  follow,
  unreadCount,
  link,
  sessionMode,
  onSelectStep,
  onVoiceSelect,
  onSpeedChange,
  onPauseChange,
  onToggleReviewSolo,
  onToggleStandby,
  onFollowClick,
  onTakePresenter,
  onOpenShare,
  onToggleMobileDrawer,
}: RoomBarProps) {
  const connectedParticipants = participants.filter((p) => p.connected);
  const hostDelegatedBaton = multiUser && !reviewSolo && isHost && !isPresenter;

  return (
    <header className="top">
      <div className="brand">specboard</div>
      <div className="title" title={boardTitle}>{boardTitle ?? boardId}</div>

      <div className="steps" role="group" aria-label="Presentation steps">
        {script.map((s, i) => (
          <button
            key={s.id}
            type="button"
            disabled={busy || !canControlStage}
            aria-current={i === activeStepIdx ? 'step' : undefined}
            className={`chip${i === activeStepIdx ? ' on' : ''}${i < activeStepIdx ? ' seen' : ''}`}
            title={!canControlStage ? 'Switch to Review Solo to step independently' : s.say}
            onClick={() => onSelectStep(i)}
          >
            {i + 1}
          </button>
        ))}
      </div>

      {multiUser && connectedParticipants.length > 0 && (
        <div className="avatars" aria-label="Participants">
          {connectedParticipants.slice(0, 6).map((p) => {
            const isPres = (room.presenterId ?? (p.role === 'host' ? p.id : undefined)) === p.id;
            const act = p.activity && p.activity !== 'idle' ? ` · ${p.activity}` : '';
            return (
              <span
                key={p.id}
                className={`avatar-chip${isPres ? ' presenter' : ''}${p.activity && p.activity !== 'idle' ? ' active' : ''}`}
                style={{ '--av': p.color } as CSSProperties}
                title={`${p.name} (${p.role})${isPres ? ' · Presenter' : ''}${act}`}
              >
                {avatarInitial(p.name)}{isPres ? '*' : ''}
              </span>
            );
          })}
          {connectedParticipants.length > 6 && (
            <span className="avatar-chip more" title={`${connectedParticipants.length} participants`}>
              +{connectedParticipants.length - 6}
            </span>
          )}
        </div>
      )}

      <div className="ctrl">
        {hostDelegatedBaton && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={onTakePresenter}
            title={
              room.audioMode === 'host_audio'
                ? 'Host voice is paused while a guest presents. Click to take the presenter baton back (or switch to Captions mode).'
                : 'Take the presenter baton back from the current guest presenter'
            }
          >
            {room.audioMode === 'host_audio' ? 'Take Presenter (Voice paused)' : 'Take Presenter'}
          </button>
        )}

        {/* Audio selector: in synced multi-user mode, Browser Web Speech is hidden/disabled */}
        {multiUser && !reviewSolo ? (
          isHost ? (
            <label className="sel" title="Multi-user call audio mode (Browser Web Speech is disabled to prevent echo)">
              <select
                value={voiceMode === 'server' && hasServerTts ? 'server' : 'off'}
                aria-label="Call audio mode"
                onChange={(e) => onVoiceSelect(e.target.value as VoiceMode)}
              >
                <option value="off">Call Mode: Captions</option>
                {hasServerTts && <option value="server">Call Mode: Host voice</option>}
              </select>
            </label>
          ) : (
            <span className="mode-pill" title="Synced captions with no competing browser voice">Call Mode: Captions</span>
          )
        ) : (
          <label className="sel" title="Voice output">
            <select value={voiceMode} aria-label="Voice output" onChange={(e) => onVoiceSelect(e.target.value as VoiceMode)}>
              <option value="browser">Browser voice</option>
              {isHost && hasServerTts && <option value="server">Server voice</option>}
              <option value="off">Captions only</option>
            </select>
          </label>
        )}

        {canControlStage && (
          <label className="sel" title="Narration speed. With Server voice the server itself speaks faster, so the voice stays natural.">
            <select value={speed} aria-label="Narration speed" onChange={(e) => onSpeedChange(Number(e.target.value))}>
              {SPEEDS.map((n) => <option key={n} value={n}>{speedLabel(n)}</option>)}
            </select>
          </label>
        )}

        {micOk && !multiUser && (
          <label className="sel" title="What a pause does when you talk to the board">
            <select value={pause} aria-label="Dictation pause" onChange={(e) => onPauseChange(e.target.value as PauseKey)}>
              {(Object.keys(PAUSES) as PauseKey[]).map((k) => <option key={k} value={k}>{PAUSE_LABEL[k]}</option>)}
            </select>
          </label>
        )}

        {multiUser && (
          <button
            type="button"
            className={`btn ghost${reviewSolo ? ' on' : ''}`}
            onClick={onToggleReviewSolo}
            title="Detach from the live stage to step through privately at 0.75x–2x speed"
          >
            {reviewSolo ? 'Exit Solo' : 'Review Solo'}
          </button>
        )}

        {multiUser && isHost && (
          <button
            type="button"
            className={`btn ghost${room.standby ? ' standby-on' : ''}`}
            onClick={onToggleStandby}
            title={room.standby ? 'Resume AI participation' : 'Pause AI during human discussion (0 AI turns)'}
          >
            {room.standby ? 'Summon AI' : 'Pause AI'}
          </button>
        )}

        {!multiUser && (
          <button
            type="button"
            className={`btn ghost${follow ? ' on' : ''}`}
            onClick={onFollowClick}
            title="Keep the whole board in view as it is drawn"
          >
            Follow
          </button>
        )}

        {isHost && (
          <button
            type="button"
            className={`btn ghost share-btn${room.shared ? ' sharing' : ''}`}
            onClick={onOpenShare}
            title="Share this board with teammates"
          >
            {room.shared && <span className="share-dot" aria-hidden="true" />}
            Share
          </button>
        )}

        <button
          type="button"
          className="btn ghost mobile-drawer-btn"
          onClick={onToggleMobileDrawer}
          aria-label="Toggle sidebar"
        >
          {multiUser ? `Chat${unreadCount > 0 ? ` (${unreadCount})` : ''}` : 'Log'}
        </button>
      </div>

      <div
        className={`dot ${link}`}
        title={
          link === 'unauthorized'
            ? (sessionMode === 'host'
              ? 'Open the board with `specboard open` so the page gets its session.'
              : 'Ask the Host for a fresh invite link.')
            : link === 'ended'
              ? 'This session has ended.'
              : undefined
        }
      >
        {LINK_LABELS[link]}
      </div>
    </header>
  );
}
