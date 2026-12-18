import type { FormEvent, RefObject } from 'react';
import type { Collected } from '@shared/edits';
import type { Playback } from '@shared/protocol';
import type { EditConflict } from '../controller/session';
import { DEFAULTS, type DictState, type Phase } from '../dictation';
import { PAUSES, type PauseKey } from './RoomBar';

export type ComposerTarget = 'ai' | 'team';

export interface ComposerProps {
  multiUser: boolean;
  isViewer: boolean;
  canEditBoard: boolean;
  canControlStage: boolean;
  canStop?: boolean;
  effectiveTarget: ComposerTarget;
  draft: string;
  mic: { state: DictState; phase: Phase };
  micOk: boolean;
  serverStt: boolean;
  pause: PauseKey;
  review: boolean;
  edits: Collected | null;
  pendingReviewCount: number;
  editConflict: EditConflict | null;
  waitingSince: number | null;
  pb: Playback;
  hasScript: boolean;
  liveNotice: string;
  micBtnRef: RefObject<HTMLButtonElement>;
  fieldRef: RefObject<HTMLInputElement>;
  onSelectTarget: (target: ComposerTarget) => void;
  onDraftChange: (value: string) => void;
  onToggleMic: () => void;
  onCancelMic: () => void;
  onEnterListening: () => void;
  onSubmit: () => void;
  onStop: () => void;
  onResume: () => void;
  onDiscardConflict: () => void;
}

export function Composer({
  multiUser,
  isViewer,
  canEditBoard,
  canControlStage,
  canStop,
  effectiveTarget,
  draft,
  mic,
  micOk,
  serverStt,
  pause,
  review,
  edits,
  pendingReviewCount,
  editConflict,
  waitingSince,
  pb,
  hasScript,
  liveNotice,
  micBtnRef,
  fieldRef,
  onSelectTarget,
  onDraftChange,
  onToggleMic,
  onCancelMic,
  onEnterListening,
  onSubmit,
  onStop,
  onResume,
  onDiscardConflict,
}: ComposerProps) {
  const listening = mic.state === 'listening';
  const busy = mic.state !== 'idle';
  const playing = pb.status === 'playing';
  const waiting = waitingSince !== null;
  const hasPendingReview = pendingReviewCount > 0;
  const auto = pause !== 'review' && !edits && !hasPendingReview && effectiveTarget === 'ai';

  const status = mic.state === 'starting' ? 'Allow the microphone… (Esc cancels)'
    : mic.state === 'transcribing' ? (serverStt ? 'Transcribing… (Esc cancels)' : 'Finishing…')
    : mic.state === 'sending' ? 'Sending… press Esc to edit instead'
    : listening ? (mic.phase === 'waiting' ? 'Listening. Speak now. Esc cancels.'
      : mic.phase === 'speaking' ? 'Hearing you…'
      : auto ? 'Sending after this pause. Keep talking to continue.' : 'Stopping after this pause. Keep talking to continue.')
    : review ? (edits ? 'Press Enter or click Send to agent.' : 'Press Enter to send, or keep editing.')
    : null;

  const placeholder = listening
    ? 'Listening…'
    : effectiveTarget === 'team'
      ? 'Message teammates (humans only · 0 AI tokens)'
      : hasPendingReview && canEditBoard
        ? 'Awaiting Host review of your pending board edits…'
        : edits && canEditBoard
          ? 'Add a note for the agent (optional)'
          : waiting
            ? 'Waiting for the agent…'
            : 'Ask a question or request a change';

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    onSubmit();
  };

  return (
    <>
      {editConflict && (
        <div className="conflict-banner" role="alert">
          <span>{editConflict.error}</span>
          <button type="button" className="btn cancel sm" onClick={onDiscardConflict}>
            Discard conflicting edits &amp; sync
          </button>
        </div>
      )}

      <form
        className={`chat${listening ? ' live' : ''}${busy ? ' busy' : ''}${effectiveTarget === 'team' ? ' team-mode' : ''}`}
        onSubmit={handleFormSubmit}
      >
        {isViewer ? (
          <span className="viewer-pill" title="Viewers can roam freely and chat with teammates">View-only</span>
        ) : (
          <>
            {multiUser && (
              <div className="target-toggle" role="group" aria-label="Message destination">
                <button
                  type="button"
                  className={effectiveTarget === 'ai' ? 'on' : ''}
                  onClick={() => onSelectTarget('ai')}
                >
                  Ask AI
                </button>
                <button
                  type="button"
                  className={effectiveTarget === 'team' ? 'on' : ''}
                  onClick={() => onSelectTarget('team')}
                >
                  Team
                </button>
              </div>
            )}
            <button
              ref={micBtnRef}
              type="button"
              className={`icon mic${listening ? ' on' : ''}${listening && mic.phase === 'speaking' ? ' hearing' : ''}`}
              disabled={!micOk}
              aria-pressed={listening}
              aria-disabled={mic.state === 'transcribing' || mic.state === 'sending'}
              aria-label="Dictate a question"
              title={!micOk ? 'No speech input available' : listening ? 'Click to stop and send now' : mic.state === 'starting' ? 'Click to cancel' : 'Click once, then talk. It sends when you pause.'}
              onClick={onToggleMic}
            >
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
                <path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V22h2v-3.1A7 7 0 0 0 19 12h-2Z" />
              </svg>
            </button>
          </>
        )}

        <input
          ref={fieldRef}
          value={draft}
          maxLength={effectiveTarget === 'team' ? 1500 : 2000}
          aria-label={effectiveTarget === 'team' ? 'Team chat message' : 'Ask a question'}
          placeholder={placeholder}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && listening) {
              e.preventDefault();
              onEnterListening();
            }
          }}
        />

        {effectiveTarget === 'team' ? (
          <button type="submit" className="btn send team" disabled={!draft.trim() || busy}>Send</button>
        ) : hasPendingReview && canEditBoard && !draft.trim() ? (
          <button type="button" className="btn send agent pending-review" disabled>
            Awaiting Host review…
          </button>
        ) : edits && canEditBoard && !hasPendingReview ? (
          <button
            type="submit"
            className="btn send agent"
            disabled={busy}
            title="Send your changes to the board, and the note in the box if any, to the agent"
          >
            Send to agent
          </button>
        ) : (
          <button type="submit" className="btn send" disabled={!draft.trim() || busy || isViewer}>Ask</button>
        )}

        {busy ? (
          <button type="button" className="btn cancel" onClick={onCancelMic} title="Esc">
            {mic.state === 'sending' ? 'Edit' : 'Cancel'}
          </button>
        ) : canControlStage ? (
          playing ? (
            <button type="button" className="btn stop" onClick={onStop}>Stop</button>
          ) : (
            <button type="button" className="btn play" disabled={!hasScript} onClick={onResume}>
              {pb.status === 'done' || pb.status === 'idle' ? 'Play' : 'Resume'}
            </button>
          )
        ) : canStop && playing ? (
          <button type="button" className="btn stop" onClick={onStop} title="Stop presenter and reclaim the baton">Stop</button>
        ) : null}

        {listening && mic.phase === 'pausing' && (
          <span
            className="countdown"
            aria-hidden="true"
            style={{ animationDuration: `${Math.max(100, PAUSES[pause] - DEFAULTS.quietAfterMs)}ms` }}
          />
        )}
      </form>

      {status ? (
        <div className="hint status">{status}</div>
      ) : hasPendingReview && canEditBoard && effectiveTarget === 'ai' ? (
        <div className="hint status">
          Awaiting Host review ({pendingReviewCount} pending {pendingReviewCount === 1 ? 'submission' : 'submissions'}). Your sketches will sync once approved.
        </div>
      ) : edits && canEditBoard && effectiveTarget === 'ai' ? (
        <div className="hint status">
          You changed the board: {edits.summary}.{edits.ignored ? ` ${edits.ignored} freehand ${edits.ignored === 1 ? 'mark stays' : 'marks stay'} on your screen only.` : ''} Add a note if you like, then Send to agent.
        </div>
      ) : null}

      <div className="sr-only" role="status" aria-live="polite">{status ?? liveNotice}</div>
      {waitingSince !== null && Date.now() - waitingSince > 15_000 && (
        <div className="hint">Question sent. The agent picks it up the next time it checks the board.</div>
      )}
    </>
  );
}
