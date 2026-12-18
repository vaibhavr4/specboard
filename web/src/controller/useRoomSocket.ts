import { exportToBlob } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { Collected } from '@shared/edits';
import type { Cue, ServerMsg, StageBeat } from '@shared/protocol';
import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { Socket, authFetch, type RelayControlEvent, type SessionMode } from '../net';
import type { Player } from '../player';
import { isModelElement } from '../render';
import type { Speaker, SpeechQueue } from '../voice';
import { isMultiUserRoom, type BoardSessionStore } from './session';

export interface UseRoomSocketArgs {
  boardId: string;
  sessionMode: SessionMode;
  disabled: boolean;
  store: BoardSessionStore;
  sockRef: MutableRefObject<Socket | null>;
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>;
  sendingRef: MutableRefObject<{ collected: Collected; clientRequestId: string } | null>;
  hushSeenRef: MutableRefObject<number>;
  userEpochRef: MutableRefObject<number>;
  draftRef: MutableRefObject<string>;
  hasServerTts: boolean;
  player: Player;
  adhoc: SpeechQueue;
  serverSpeaker: Speaker;
  currentSpeaker: () => Speaker;
  isCurrentHost: () => boolean;
  isCurrentPresenter: () => boolean;
  applyRemoteStageBeat: (beat: StageBeat) => void;
  handleCue: (cue: Cue) => void;
  removeSketchRefs: (refs: readonly string[] | undefined, extra?: Record<string, string[]>) => void;
  scheduleScan: (ms?: number) => void;
  setDraft: Dispatch<SetStateAction<string>>;
  setSeenTeamId: Dispatch<SetStateAction<number>>;
  setComposerTarget: Dispatch<SetStateAction<'ai' | 'team'>>;
  setFatalKeyError: Dispatch<SetStateAction<string | null>>;
  setAuthError: Dispatch<SetStateAction<string | null>>;
  say: (text: string) => void;
}

/**
 * Owns the WebSocket lifecycle, server message routing, relay control events,
 * moderated inbox reconciliation (H2), conflict responses (H3), and Host snapshot upload.
 */
export function useRoomSocket(args: UseRoomSocketArgs): void {
  const latest = useRef(args);
  latest.current = args;

  const { boardId, sessionMode, disabled } = args;

  useEffect(() => {
    if (disabled) return;

    const STATE_WATCHDOG_MS = 3_000;
    const MAX_STATE_RETRIES = 3;
    let stateWatchdog: ReturnType<typeof setTimeout> | null = null;
    let stateRetries = 0;

    const clearStateWatchdog = () => {
      if (stateWatchdog !== null) {
        clearTimeout(stateWatchdog);
        stateWatchdog = null;
      }
      stateRetries = 0;
    };

    const armStateWatchdog = () => {
      clearStateWatchdog();
      const tick = () => {
        stateWatchdog = null;
        const h = latest.current;
        if (stateRetries >= MAX_STATE_RETRIES) return;
        if (h.store.getSnapshot().link !== 'open' || h.store.getSnapshot().waitingRoom !== null) return;
        stateRetries += 1;
        h.sockRef.current?.send({ t: 'resync' });
        stateWatchdog = setTimeout(tick, STATE_WATCHDOG_MS);
      };
      stateWatchdog = setTimeout(tick, STATE_WATCHDOG_MS);
    };

    const sendSnapshot = async (reqId: string, canonicalOnly?: boolean) => {
      const h = latest.current;
      if (h.sessionMode !== 'host') return;
      const a = h.apiRef.current;
      if (!a) return;
      try {
        const onlyModel = canonicalOnly || h.store.getSnapshot().room.shared;
        const elements = onlyModel
          ? a.getSceneElements().filter((el) => isModelElement(el as { id: string; containerId?: string | null }))
          : a.getSceneElements();
        const blob = await exportToBlob({
          elements,
          appState: { ...a.getAppState(), exportBackground: true, viewBackgroundColor: '#ffffff' },
          files: a.getFiles(),
          mimeType: 'image/png',
          exportPadding: 24,
        });
        await authFetch(`/api/snapshots/${encodeURIComponent(reqId)}`, {
          method: 'POST',
          headers: { 'content-type': 'image/png' },
          body: blob,
        });
      } catch {
        h.say('Could not capture the board.');
      }
    };

    const onControl = (c: RelayControlEvent) => {
      const h = latest.current;
      switch (c.t) {
        case 'session':
          h.store.seedRole(c.role);
          if (c.role === 'viewer') h.setComposerTarget('team');
          break;
        case 'waiting_room':
          clearStateWatchdog();
          h.store.setWaitingRoom(c.message || 'Waiting for the Host to admit you…');
          break;
        case 'host_reconnecting':
          h.store.setHostReconnecting(true, c.graceMs);
          break;
        case 'host_reconnected':
          h.store.setHostReconnecting(false);
          h.say('Host reconnected.');
          break;
        case 'kicked':
          clearStateWatchdog();
          h.store.setKicked(c.reason ?? 'You were removed from this review session.');
          break;
        case 'room_closed':
          clearStateWatchdog();
          h.store.setKicked(c.reason ?? 'The Host ended this shared session.');
          break;
        case 'decrypt_error':
          h.setFatalKeyError(c.message);
          break;
        case 'auth_error':
          h.setAuthError(c.message);
          break;
        case 'error':
          h.say(c.message);
          break;
      }
    };

    const onMsg = (m: ServerMsg) => {
      const h = latest.current;
      switch (m.t) {
        case 'patch': {
          const res = h.store.applyBoardPatch(m.patch, m.seq);
          if (res === 'resync') h.sockRef.current?.send({ t: 'resync' });
          break;
        }
        case 'state': {
          clearStateWatchdog();
          h.store.applyBoardState(m.board, m.seq);
          if (m.reset && !h.store.getSnapshot().reviewSolo) {
            if (h.isCurrentPresenter()) {
              h.player.adopt(m.playback);
              const p = h.player.playback();
              h.store.setPlayback(p);
              const at = p.stepId ? m.board.script.findIndex((s) => s.id === p.stepId) : -1;
              h.store.setStepIndex(p.status === 'idle' || at < 0 ? null : at);
              if (m.playback.status === 'playing') {
                h.sockRef.current?.send({ t: 'playback', playback: p, seen: h.hushSeenRef.current });
              }
            } else if (!h.store.getSnapshot().liveStageBeat) {
              h.store.setPlayback(m.playback);
              const at = m.playback.stepId ? m.board.script.findIndex((s) => s.id === m.playback.stepId) : -1;
              h.store.setStepIndex(m.playback.status === 'idle' || at < 0 ? null : at);
            }
          }
          break;
        }
        case 'welcome': {
          h.store.applyWelcome(m);
          h.setAuthError(null);
          // Guard against a dropped initial/reconnect state frame after welcome.
          armStateWatchdog();
          // L4: initialize seenTeamId from welcome backlog so joining mid-session doesn't mark old chat unread.
          const latestWelcomeChatId = m.teamChat.at(-1)?.id ?? 0;
          h.setSeenTeamId((prev) => Math.max(prev, latestWelcomeChatId));
          if (m.me.role === 'viewer') h.setComposerTarget('team');
          if (m.stageBeat) h.applyRemoteStageBeat(m.stageBeat);
          break;
        }
        case 'room': {
          const wasShared = h.store.getSnapshot().room.shared;
          h.store.applyRoom(m.room, m.participants);
          if (wasShared && !m.room.shared) h.store.clearPresence();
          break;
        }
        case 'stage_beat':
          h.applyRemoteStageBeat(m.beat);
          break;
        case 'agent_status':
          h.store.applyAgentStatus(m.status);
          break;
        case 'presence':
          h.store.applyPresence(m.update);
          break;
        case 'presence_leave':
          h.store.removePresence(m.userId);
          break;
        case 'team_chat':
          h.store.applyTeamChat(m.message);
          break;
        case 'inbox':
          h.store.applyInbox(m.items, m.knocks);
          break;
        case 'host_reconnecting':
          h.store.setHostReconnecting(true, m.graceMs);
          break;
        case 'host_reconnected':
          h.store.setHostReconnecting(false);
          break;
        case 'kicked':
          h.store.setKicked(m.reason ?? 'You were removed from this review session.');
          break;
        case 'cues': {
          if (h.store.getSnapshot().reviewSolo) break;
          m.cues.forEach(h.handleCue);
          break;
        }
        case 'say': {
          const snap = h.store.getSnapshot();
          if (snap.reviewSolo) break;
          if (isMultiUserRoom(snap)) {
            if (h.isCurrentHost() && h.isCurrentPresenter() && snap.room.audioMode === 'host_audio' && h.hasServerTts) {
              if (h.player.status === 'playing') h.player.pause();
              h.adhoc.say((signal) => h.serverSpeaker.speak(m.text, () => {}, signal));
            }
            break;
          }
          if (h.player.status === 'playing') h.player.pause();
          h.adhoc.say((signal) => h.currentSpeaker().speak(m.text, () => {}, signal));
          break;
        }
        case 'snapshot':
          void sendSnapshot(m.reqId, m.canonicalOnly);
          break;
        case 'hush': {
          h.hushSeenRef.current = m.epoch;
          h.userEpochRef.current++;
          h.adhoc.abort();
          if (h.player.status === 'playing') {
            h.player.yield();
            h.store.setPlayback(h.player.playback());
            h.say('Another tab took over this board, so this one stopped talking. Press Play to take it back.');
          }
          break;
        }
        case 'sent': {
          const inFlight = h.sendingRef.current;
          const matchesInFlight = inFlight !== null && (!m.clientRequestId || m.clientRequestId === inFlight.clientRequestId);
          if (matchesInFlight) h.sendingRef.current = null;

          if (!m.ok && m.conflict) {
            h.store.localEditsGuard.finishSending(false);
            h.store.setWaitingSince(null);
            const msg = m.error ?? 'Board changed on those boxes since you started editing.';
            h.store.setEditConflict({ error: msg, conflictIds: m.conflictIds ?? [] });
            h.say(msg);
            h.scheduleScan(0);
            break;
          }
          if (!m.ok) {
            h.store.localEditsGuard.finishSending(false);
            h.store.setWaitingSince(null);
            h.say(m.error ?? 'Not sent.');
            h.scheduleScan(0);
            break;
          }
          if (m.queued) {
            // H2: clear waitingSince for BOTH queued questions and edits; only clear draft for edits!
            h.store.setWaitingSince(null);
            if (matchesInFlight && inFlight) {
              h.store.localEditsGuard.finishSending(false);
              h.store.clearRequestId();
              const refs = [
                ...inFlight.collected.edits.added.map((a) => a.ref),
                ...inFlight.collected.edits.connected.map((c) => c.ref),
              ];
              const renamed: Record<string, string> = {};
              for (const r of inFlight.collected.edits.renamed) renamed[r.id] = r.label;
              h.store.addPendingReview({
                clientRequestId: m.clientRequestId ?? inFlight.clientRequestId,
                refs,
                extra: inFlight.collected.extra,
                renamed,
                removed: [...inFlight.collected.edits.removed],
                summary: inFlight.collected.summary,
              });
              h.draftRef.current = '';
              h.setDraft('');
              h.say('Edits sent to Host inbox for review.');
            } else {
              h.say('Question sent to Host inbox for review.');
            }
            h.scheduleScan(0);
            break;
          }

          h.store.localEditsGuard.finishSending(true);
          h.store.clearRequestId();
          h.store.setEditConflict(null);
          h.removeSketchRefs(m.refs, matchesInFlight ? inFlight?.collected.extra : undefined);
          h.draftRef.current = '';
          h.setDraft('');
          h.say(`Sent to the agent: ${m.summary || (matchesInFlight ? inFlight?.collected.summary : undefined) || 'your note'}.`);
          h.scheduleScan(0);
          break;
        }
        case 'inbox_resolved': {
          // H2: reconcile moderated submissions once the Host approves, drops, or hits a conflict.
          const batch = h.store.consumePendingReview(m.clientRequestId);
          h.store.setWaitingSince(null);
          if (m.action === 'approved') {
            const consumed = m.refs?.length ? m.refs : (batch?.refs ?? []);
            h.removeSketchRefs(consumed, batch?.extra);
            h.say(m.summary ? `Host approved: ${m.summary}.` : 'Host approved your submission.');
          } else if (m.action === 'dropped') {
            h.say(m.error || 'Host dropped your pending submission — your edits remain on the canvas.');
          } else if (m.action === 'conflict') {
            const msg = m.error || 'Board changed while awaiting Host review — discard conflicting edits or retry.';
            h.store.setEditConflict({ error: msg, conflictIds: [] });
            h.say(msg);
          }
          h.scheduleScan(0);
          break;
        }
        case 'error':
          h.say(m.message);
          break;
      }
    };

    const tellVisible = () => {
      latest.current.sockRef.current?.send({ t: 'visible', visible: document.visibilityState === 'visible' });
    };

    const sock = new Socket(
      boardId,
      onMsg,
      (st) => {
        const h = latest.current;
        h.store.setLink(st);
        if (st === 'open') tellVisible();
        else {
          clearStateWatchdog();
          h.sendingRef.current = null;
          h.store.localEditsGuard.finishSending(false);
        }
      },
      onControl,
      sessionMode,
    );
    latest.current.sockRef.current = sock;
    sock.connect();
    document.addEventListener('visibilitychange', tellVisible);
    return () => {
      clearStateWatchdog();
      document.removeEventListener('visibilitychange', tellVisible);
      sock.close();
      if (latest.current.sockRef.current === sock) latest.current.sockRef.current = null;
    };
  }, [boardId, sessionMode, disabled]);
}
