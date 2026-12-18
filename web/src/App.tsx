import '@excalidraw/excalidraw/index.css';
import { Excalidraw } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Collected } from '@shared/edits';
import type { AudioMode, Role, SecurityMode } from '@shared/protocol';
import type { View } from './camera';
import { Composer, type ComposerTarget } from './components/Composer';
import { PAUSES, RoomBar, type PauseKey, type VoiceMode } from './components/RoomBar';
import { Sidebar, formatAgentBanner, type SidebarTab } from './components/Sidebar';
import { BoardSessionStore, isMultiUserRoom } from './controller/session';
import { usePlayback } from './controller/usePlayback';
import { usePresence } from './controller/usePresence';
import { useRoomSocket } from './controller/useRoomSocket';
import { useSceneSync } from './controller/useSceneSync';
import { DEFAULTS, Dictation, NoSpeechInputError, type DictState, type Phase } from './dictation';
import { JoinCard } from './JoinCard';
import {
  type Socket,
  authFetch,
  getKeyError,
  getSessionMode,
  hasPendingInvite,
  joinRoom,
  needsJoin,
  setHostCsrfToken,
  type SessionMode,
} from './net';
import { Overlay, type Mark } from './Overlay';
import { ShareModal } from './ShareModal';
import { SPEEDS, recorderAvailable, startRecorder, startWebSpeech, webSpeechAvailable } from './voice';

/** Hoisted module-level callback so Excalidraw shallow prop compare never triggers spurious re-renders (M3). */
const denyEmbeds = () => false;

const savedPause = (): PauseKey => {
  try {
    const v = localStorage.getItem('sb-pause');
    return v && Object.hasOwn(PAUSES, v) ? (v as PauseKey) : 'normal';
  } catch {
    return 'normal';
  }
};

const savedSpeed = (): number => {
  try {
    const v = Number(localStorage.getItem('sb-speed'));
    return (SPEEDS as readonly number[]).includes(v) ? v : 1;
  } catch {
    return 1;
  }
};

export function App({ boardId, sessionMode = getSessionMode() }: { boardId: string; sessionMode?: SessionMode }) {
  const [store] = useState(() => new BoardSessionStore());
  const session = useSyncExternalStore(store.subscribe, store.getSnapshot);

  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [caps, setCaps] = useState({ stt: false, tts: false });
  const [defaultRelayUrl, setDefaultRelayUrl] = useState('');
  const [voiceMode, setVoiceMode] = useState<VoiceMode>(sessionMode === 'host' ? 'browser' : 'off');
  const [marks, setMarks] = useState<Mark[]>([]);
  const [view, setView] = useState<View>({ scrollX: 0, scrollY: 0, zoom: 1 });
  const [draft, setDraft] = useState('');
  const [mic, setMic] = useState<{ state: DictState; phase: Phase }>({ state: 'idle', phase: 'waiting' });
  const [pause, setPauseState] = useState<PauseKey>(savedPause);
  const [speed, setSpeedState] = useState<number>(savedSpeed);
  const [review, setReview] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [liveNotice, setLiveNotice] = useState('');
  const [shareOpen, setShareOpen] = useState(false);
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>('stage');
  const [composerTarget, setComposerTarget] = useState<ComposerTarget>('ai');
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [seenTeamId, setSeenTeamId] = useState(0);
  const [joinRequired, setJoinRequired] = useState(() => needsJoin());
  const [fatalKeyError, setFatalKeyError] = useState<string | null>(() => getKeyError());
  const [authError, setAuthError] = useState<string | null>(null);

  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  apiRef.current = api;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const prefsRef = useRef({ voiceMode, hasServerTts: caps.tts, caps, pause, speed, composerTarget, sessionMode });
  prefsRef.current = { voiceMode, hasServerTts: caps.tts, caps, pause, speed, composerTarget, sessionMode };

  const sock = useRef<Socket | null>(null);
  const selection = useRef<string[]>([]);
  const expectedView = useRef<View | null>(null);
  const micBtn = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const userEpoch = useRef(0);
  const sending = useRef<{ collected: Collected; clientRequestId: string } | null>(null);
  const hushSeen = useRef(0);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenKnockIds = useRef<Set<string>>(new Set());

  const multiUser = isMultiUserRoom(session);
  const effectiveRole: Role | null = session.me?.role ?? session.seededRole;
  const isHost = sessionMode === 'host' && (!effectiveRole || effectiveRole === 'host');
  const isPresenter = !multiUser ? true : (session.room.presenterId ? session.room.presenterId === session.me?.id : isHost);

  const isCurrentHost = useCallback((): boolean => {
    const { me, seededRole } = store.getSnapshot();
    const role = me?.role ?? seededRole;
    return prefsRef.current.sessionMode === 'host' && (!role || role === 'host');
  }, [store]);

  const isCurrentPresenter = useCallback((): boolean => {
    const s = store.getSnapshot();
    if (!isMultiUserRoom(s)) return true;
    if (s.room.presenterId) return s.me?.id === s.room.presenterId;
    return isCurrentHost();
  }, [store, isCurrentHost]);

  const canCurrentEditBoard = useCallback((): boolean => {
    const { me, seededRole } = store.getSnapshot();
    const role = me?.role ?? seededRole;
    return !role || role === 'host' || role === 'editor';
  }, [store]);

  const say = useCallback((text: string) => {
    setToast(text);
    setTimeout(() => setToast((t) => (t === text ? null : t)), 4500);
  }, []);

  const { onPointerUpdate, onPointerLeave, sendPresenceThrottled } = usePresence(api, store, sock, selection);

  const {
    camera,
    adhoc,
    speakers,
    player,
    currentSpeaker,
    fitAll,
    addMark,
    handleCue,
    applyRemoteStageBeat,
    rejoinLive,
    toggleReviewSolo,
    stop,
    resume,
  } = usePlayback({
    store,
    apiRef,
    sockRef: sock,
    expectedViewRef: expectedView,
    userEpochRef: userEpoch,
    hushSeenRef: hushSeen,
    prefsRef,
    multiUser,
    reviewSolo: session.reviewSolo,
    isPresenter,
    shareOpen,
    isCurrentHost,
    isCurrentPresenter,
    setMarks,
    say,
  });

  const {
    drawnRef,
    scheduleScan,
    removeSketchRefs,
    discardConflictingEdits,
    onChange,
    onPointerDown,
    onPointerUp,
  } = useSceneSync({
    api,
    apiRef,
    store,
    sockRef: sock,
    camera,
    expectedViewRef: expectedView,
    selectionRef: selection,
    sendingRef: sending,
    boardRev: session.board?.rev,
    stepIndex: session.stepIndex,
    canCurrentEditBoard,
    sendPresenceThrottled,
    fitAll,
    addMark,
    setView,
    say,
  });

  useRoomSocket({
    boardId,
    sessionMode,
    disabled: Boolean(fatalKeyError || joinRequired),
    store,
    sockRef: sock,
    apiRef,
    sendingRef: sending,
    hushSeenRef: hushSeen,
    userEpochRef: userEpoch,
    draftRef,
    hasServerTts: caps.tts,
    player,
    adhoc,
    serverSpeaker: speakers.server,
    currentSpeaker,
    isCurrentHost,
    isCurrentPresenter,
    applyRemoteStageBeat,
    handleCue,
    removeSketchRefs,
    scheduleScan,
    setDraft,
    setSeenTeamId,
    setComposerTarget,
    setFatalKeyError,
    setAuthError,
    say,
  });

  // Fetch local daemon config (Host only).
  useEffect(() => {
    if (sessionMode !== 'host') return;
    authFetch('/api/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((c: { voice?: { stt?: boolean; tts?: boolean }; relayUrl?: string; csrfToken?: string } | null) => {
        if (!c) return;
        if (typeof c.csrfToken === 'string' && c.csrfToken) setHostCsrfToken(c.csrfToken);
        const next = { stt: !!c.voice?.stt, tts: !!c.voice?.tts };
        setCaps(next);
        if (c.relayUrl) setDefaultRelayUrl(c.relayUrl);
        if (next.tts && !store.isMultiUser()) setVoiceMode('server');
      })
      .catch(() => {});
  }, [sessionMode, store]);

  useEffect(() => () => { if (typingTimer.current) clearTimeout(typingTimer.current); }, []);

  // Enforce multi-user audio policy: never allow Browser Web Speech in synced multi-user rooms.
  useEffect(() => {
    if (!multiUser || session.reviewSolo) return;
    setVoiceMode(isHost && session.room.audioMode === 'host_audio' && caps.tts ? 'server' : 'off');
  }, [multiUser, session.reviewSolo, session.room.audioMode, isHost, caps.tts]);

  // M5: Announce Waiting Room knocks via toast + aria-live region for Host.
  useEffect(() => {
    if (!isHost) return;
    const activeIds = new Set(session.knocks.map((k) => k.knockId));
    for (const oldId of [...seenKnockIds.current]) {
      if (!activeIds.has(oldId)) seenKnockIds.current.delete(oldId);
    }
    const fresh = session.knocks.filter((k) => !seenKnockIds.current.has(k.knockId));
    if (!fresh.length) return;
    for (const k of fresh) seenKnockIds.current.add(k.knockId);
    const msg = fresh.length === 1
      ? `${fresh[0]!.name} is waiting in the lobby to join (${fresh[0]!.requestedRole}).`
      : `${fresh.length} guests are waiting in the lobby to join.`;
    say(msg);
    setLiveNotice(msg);
  }, [isHost, session.knocks, say]);

  // Clear unread team chat badge while Team Chat tab is visible.
  const latestTeamId = session.teamChat.at(-1)?.id ?? 0;
  useEffect(() => {
    if (sidebarTab === 'team' && latestTeamId > seenTeamId) setSeenTeamId(latestTeamId);
  }, [sidebarTab, latestTeamId, seenTeamId]);

  // ------------------------------------------------------------- user actions
  const ask = useCallback((raw: string, via: 'voice' | 'text'): boolean => {
    const text = raw.trim();
    if (!text) return false;
    const snap = store.getSnapshot();
    if ((snap.me?.role ?? snap.seededRole) === 'viewer') return false;
    const sent = sock.current?.send({
      t: 'event',
      event: {
        type: 'question',
        text,
        via,
        ...(snap.pb.stepId ? { stepId: snap.pb.stepId } : {}),
        ...(selection.current.length ? { selection: selection.current } : {}),
      },
    });
    if (!sent) return false;
    userEpoch.current++;
    adhoc.abort();
    if (!snap.reviewSolo && isCurrentPresenter()) player.pause();
    draftRef.current = '';
    setDraft('');
    setReview(false);
    store.setWaitingSince(Date.now());
    sendPresenceThrottled('idle');
    return true;
  }, [player, adhoc, store, isCurrentPresenter, sendPresenceThrottled]);

  const sendTeamChat = useCallback((raw: string): boolean => {
    const text = raw.trim();
    if (!text) return false;
    const stepId = store.getSnapshot().pb.stepId;
    const sent = sock.current?.send({ t: 'team_chat', text, ...(stepId ? { stepId } : {}) });
    if (!sent) return false;
    draftRef.current = '';
    setDraft('');
    setReview(false);
    sendPresenceThrottled('idle');
    return true;
  }, [store, sendPresenceThrottled]);

  const sendEdits = useCallback((): boolean => {
    const snap = store.getSnapshot();
    const e = snap.edits;
    if (!e || sending.current || !canCurrentEditBoard() || snap.pendingReviews.length > 0) return false;
    const note = draftRef.current.trim();
    const stepId = snap.pb.stepId;
    const clientRequestId = store.getOrCreateRequestId();
    const fallbackRev = drawnRef.current?.board.rev ?? snap.board?.rev ?? 0;
    const editBaseRevs = store.localEditsGuard.getEditBaseRevs(e.edits, fallbackRev);
    const baseRev = store.localEditsGuard.getMinBaseRev(e.edits, fallbackRev);

    const sent = sock.current?.send({
      t: 'send',
      edits: e.edits,
      ...(note ? { note } : {}),
      ...(stepId ? { stepId } : {}),
      baseRev,
      ...(Object.keys(editBaseRevs).length ? { editBaseRevs } : {}),
      clientRequestId,
    });
    if (!sent) return false;
    sending.current = { collected: e, clientRequestId };
    store.localEditsGuard.markSending(e, fallbackRev);
    store.setEdits(null, undefined, true);
    store.setEditConflict(null);
    userEpoch.current++;
    adhoc.abort();
    if (!snap.reviewSolo && isCurrentPresenter()) player.pause();
    setReview(false);
    store.setWaitingSince(Date.now());
    sendPresenceThrottled('idle');
    return true;
  }, [player, adhoc, store, drawnRef, canCurrentEditBoard, isCurrentPresenter, sendPresenceThrottled]);

  const dictation = useMemo(() => new Dictation(
    async (h) => {
      const p = prefsRef.current;
      if (p.sessionMode === 'host' && p.caps.stt && recorderAvailable()) return startRecorder(authFetch, h);
      if (webSpeechAvailable()) return startWebSpeech(h);
      throw new NoSpeechInputError();
    },
    {
      draft: (t) => { draftRef.current = t; setDraft(t); setReview(false); },
      current: () => draftRef.current,
      review: () => { setReview(true); requestAnimationFrame(() => field.current?.focus()); },
      state: (state) => {
        setMic((m) => ({ ...m, state }));
        if (state === 'starting') {
          adhoc.abort();
          adhoc.hold();
          if (!store.getSnapshot().reviewSolo && isCurrentPresenter()) player.pause();
          sendPresenceThrottled('dictating');
        }
        if (state === 'idle') {
          adhoc.release();
          sendPresenceThrottled('idle');
        }
      },
      phase: (phase) => setMic((m) => ({ ...m, phase })),
      level: (v) => micBtn.current?.style.setProperty('--level', v.toFixed(2)),
      send: (text) => (prefsRef.current.composerTarget === 'team' ? sendTeamChat(text) : ask(text, 'voice')),
      notify: say,
      autoSend: () => !store.getSnapshot().edits && prefsRef.current.pause !== 'review' && prefsRef.current.composerTarget !== 'team',
    },
    () => ({ ...DEFAULTS, silenceMs: PAUSES[prefsRef.current.pause] }),
  ), [ask, sendTeamChat, say, adhoc, player, store, isCurrentPresenter, sendPresenceThrottled]);

  const setPause = (p: PauseKey) => { setPauseState(p); try { localStorage.setItem('sb-pause', p); } catch { /* ignore */ } };
  const setSpeed = (n: number) => { setSpeedState(n); try { localStorage.setItem('sb-speed', String(n)); } catch { /* ignore */ } };

  useEffect(() => {
    if (mic.state === 'idle') return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); dictation.cancel(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mic.state, dictation]);

  const [, tick] = useState(0);
  useEffect(() => {
    if (session.waitingSince === null) return;
    const rem = Math.max(250, 15_500 - (Date.now() - session.waitingSince));
    const t = setTimeout(() => tick((n) => n + 1), rem);
    return () => clearTimeout(t);
  }, [session.waitingSince]);

  useEffect(() => {
    if (session.agentStatus.state !== 'thinking' && session.agentStatus.state !== 'working') return;
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [session.agentStatus.state]);

  const handleJoin = async (name: string) => {
    setVoiceMode('off');
    const res = await joinRoom(name);
    if (res.ok) {
      store.seedRole(res.role);
      if (res.role === 'viewer') setComposerTarget('team');
      if (res.waiting) store.setWaitingRoom('Waiting for the Host to admit you…');
      setAuthError(null);
      setJoinRequired(false);
    }
    return res;
  };

  const handleVoiceSelect = (next: VoiceMode) => {
    setVoiceMode(next);
    if (multiUser && !session.reviewSolo && isHost) {
      const nextAudio: AudioMode = next === 'server' ? 'host_audio' : 'captions';
      sock.current?.send({ t: 'set_audio_mode', audioMode: nextAudio });
      if (nextAudio === 'host_audio' && !isPresenter && session.me?.id) {
        sock.current?.send({ t: 'grant_presenter', userId: session.me.id });
        say('Host voice enabled — presenter baton returned to Host.');
      }
    }
  };

  // ------------------------------------------------------------------ join gate
  if (
    sessionMode !== 'host' &&
    (fatalKeyError || session.kickedReason || joinRequired || session.waitingRoom !== null || session.link === 'unauthorized')
  ) {
    return (
      <JoinCard
        boardId={boardId}
        boardTitle={session.board?.title}
        mode={sessionMode}
        waitingMessage={session.waitingRoom}
        kickedReason={session.kickedReason}
        keyError={fatalKeyError}
        authError={authError ?? (session.link === 'unauthorized' ? 'Your guest session expired or is unauthorized.' : null)}
        canSubmitJoin={hasPendingInvite()}
        onJoin={handleJoin}
      />
    );
  }

  // ------------------------------------------------------------------ render
  const {
    board, pb, sentence, link, me, room, participants, agentStatus, agentStatusLocalSince,
    teamChat, inbox, knocks, follow, reviewSolo, waitingSince, edits, pendingReviews,
    editConflict, hostReconnecting, liveStageBeat,
  } = session;

  const script = board?.script ?? [];
  const idx = pb.stepId ? script.findIndex((s) => s.id === pb.stepId) : -1;
  const step = idx >= 0 ? script[idx] : undefined;
  const isViewer = effectiveRole === 'viewer';
  const canEditBoard = !effectiveRole || effectiveRole === 'host' || effectiveRole === 'editor';
  const canControlStage = !multiUser || reviewSolo || isPresenter;
  const effectiveTarget: ComposerTarget = multiUser ? (isViewer ? 'team' : composerTarget) : 'ai';
  const micOk = !isViewer && ((sessionMode === 'host' && caps.stt) || webSpeechAvailable());
  const busy = mic.state !== 'idle';
  const serverStt = sessionMode === 'host' && caps.stt && recorderAvailable();
  const unreadTeam = sidebarTab === 'team' ? 0 : teamChat.filter((m) => m.id > seenTeamId).length;
  const inboxCount = inbox.length + knocks.length;
  const showInboxTab = multiUser && isHost && (room.mode === 'moderated' || inboxCount > 0);
  const liveStepNum = (() => {
    if (liveStageBeat?.stepIndex !== null && liveStageBeat?.stepIndex !== undefined) return liveStageBeat.stepIndex + 1;
    if (liveStageBeat?.stepId) {
      const i = script.findIndex((s) => s.id === liveStageBeat.stepId);
      if (i >= 0) return i + 1;
    }
    return idx >= 0 ? idx + 1 : null;
  })();
  const agentBanner = formatAgentBanner(agentStatus, hostReconnecting, room.standby, agentStatusLocalSince);

  return (
    <div className="app">
      <RoomBar
        boardId={boardId}
        boardTitle={board?.title}
        script={script}
        activeStepIdx={idx}
        busy={busy}
        canControlStage={canControlStage}
        multiUser={multiUser}
        reviewSolo={reviewSolo}
        isHost={isHost}
        isPresenter={isPresenter}
        me={me}
        room={room}
        participants={participants}
        voiceMode={voiceMode}
        hasServerTts={caps.tts}
        speed={speed}
        micOk={micOk}
        pause={pause}
        follow={follow}
        unreadCount={unreadTeam + inboxCount}
        link={link}
        sessionMode={sessionMode}
        onSelectStep={(i) => { adhoc.abort(); player.goto(i, true); }}
        onVoiceSelect={handleVoiceSelect}
        onSpeedChange={setSpeed}
        onPauseChange={setPause}
        onToggleReviewSolo={toggleReviewSolo}
        onToggleStandby={() => sock.current?.send({ t: 'set_standby', standby: !room.standby })}
        onFollowClick={() => { store.setFollow(true); fitAll(600, true); }}
        onTakePresenter={() => { if (me?.id) sock.current?.send({ t: 'grant_presenter', userId: me.id }); }}
        onOpenShare={() => setShareOpen(true)}
        onToggleMobileDrawer={() => setMobileDrawerOpen((o) => !o)}
      />

      <div className="main">
        <section
          className="board"
          onWheelCapture={() => { camera.cancel(); }}
          onPointerLeave={multiUser ? onPointerLeave : undefined}
        >
          <Excalidraw
            excalidrawAPI={setApi}
            isCollaborating={multiUser}
            viewModeEnabled={!canEditBoard}
            validateEmbeddable={multiUser ? denyEmbeds : undefined}
            onChange={onChange as never}
            onPointerUpdate={multiUser ? onPointerUpdate : undefined}
            onPointerDown={onPointerDown}
            onPointerUp={onPointerUp}
            initialData={{ appState: { viewBackgroundColor: '#ffffff' } }}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false } }}
          />
          <Overlay marks={marks} view={view} />

          {(multiUser || hostReconnecting) && (
            <div className="canvas-banners">
              {agentBanner && (
                <div className={`status-pill ${agentBanner.tone}`} role="status" aria-live="polite">
                  <span className="status-dot" aria-hidden="true" />
                  <span>{agentBanner.label}</span>
                </div>
              )}
              {multiUser && (!follow || reviewSolo) && (
                <div className="roam-pill" role="status">
                  <span>
                    {reviewSolo ? 'Review Solo' : 'Free Roam'}
                    {liveStepNum !== null ? ` · Live is on Step ${liveStepNum}` : ''}
                  </span>
                  <button type="button" className="btn ghost sm" onClick={rejoinLive}>
                    Rejoin live (Shift+R)
                  </button>
                </div>
              )}
            </div>
          )}

          {board && !board.nodes.length && !board.script.length && (
            <div className="empty">
              <b>Waiting for the agent</b>
              <span>Ask your agent to call <code>board_draw</code> or <code>board_present</code> on board “{boardId}”.</span>
            </div>
          )}

          {step && pb.status !== 'done' && (
            <div className="caption" aria-live="polite">
              {sentence ? (
                <>{step.say.slice(0, sentence.start)}<mark>{step.say.slice(sentence.start, sentence.end)}</mark>{step.say.slice(sentence.end)}</>
              ) : step.say}
            </div>
          )}

          {toast && <div className="toast" role="status">{toast}</div>}

          <Composer
            multiUser={multiUser}
            isViewer={isViewer}
            canEditBoard={canEditBoard}
            canControlStage={canControlStage}
            canStop={canControlStage || (isHost && !reviewSolo)}
            effectiveTarget={effectiveTarget}
            draft={draft}
            mic={mic}
            micOk={micOk}
            serverStt={serverStt}
            pause={pause}
            review={review}
            edits={edits}
            pendingReviewCount={pendingReviews.length}
            editConflict={editConflict}
            waitingSince={waitingSince}
            pb={pb}
            hasScript={script.length > 0}
            liveNotice={liveNotice}
            micBtnRef={micBtn}
            fieldRef={field}
            onSelectTarget={(t) => {
              setComposerTarget(t);
              if (t === 'ai' && sidebarTab === 'team') setSidebarTab('stage');
              if (t === 'team') setSidebarTab('team');
            }}
            onDraftChange={(val) => {
              draftRef.current = val;
              setDraft(val);
              setReview(false);
              if (dictation.state !== 'idle') dictation.interrupt();
              if (multiUser) {
                sendPresenceThrottled(val.trim() ? 'typing' : 'idle');
                if (typingTimer.current) clearTimeout(typingTimer.current);
                if (val.trim()) typingTimer.current = setTimeout(() => sendPresenceThrottled('idle'), 2500);
              }
            }}
            onToggleMic={() => dictation.toggle(draftRef.current)}
            onCancelMic={() => dictation.cancel()}
            onEnterListening={() => dictation.toggle(draftRef.current)}
            onSubmit={() => {
              if (effectiveTarget === 'ai' && pendingReviews.length > 0 && canEditBoard && !draft.trim()) return;
              const ok = effectiveTarget === 'team'
                ? sendTeamChat(draft)
                : (edits && canEditBoard && pendingReviews.length === 0 ? sendEdits() : ask(draft, 'text'));
              if (!ok) {
                say('Not sent: the board connection is down. Your text is still in the box; try again when the pill says “live”.');
              }
            }}
            onStop={stop}
            onResume={resume}
            onDiscardConflict={discardConflictingEdits}
          />
        </section>

        <Sidebar
          multiUser={multiUser}
          mobileDrawerOpen={mobileDrawerOpen}
          sidebarTab={sidebarTab}
          showInboxTab={showInboxTab}
          unreadTeam={unreadTeam}
          inboxCount={inboxCount}
          board={board}
          me={me}
          isViewer={isViewer}
          teamChat={teamChat}
          knocks={knocks}
          inbox={inbox}
          onSelectTab={(tab) => {
            setSidebarTab(tab);
            if (tab === 'stage' && !isViewer) setComposerTarget('ai');
            if (tab === 'team') setComposerTarget('team');
          }}
          onCloseMobileDrawer={() => setMobileDrawerOpen(false)}
          onEscalateChat={(messageId) => {
            if (sock.current?.send({ t: 'escalate_chat', messageId })) say('Promoted message to Ask AI.');
          }}
          onKnockAction={(knockId, action, role) =>
            sock.current?.send({ t: 'knock_action', knockId, action, ...(role ? { role } : {}) })
          }
          onInboxAction={(action, itemId) =>
            sock.current?.send({ t: 'inbox_action', action, ...(itemId ? { itemId } : {}) })
          }
        />
      </div>

      {isHost && (
        <ShareModal
          open={shareOpen}
          boardId={boardId}
          me={me}
          room={room}
          participants={participants}
          defaultRelayUrl={defaultRelayUrl}
          hasServerTts={caps.tts}
          onClose={() => setShareOpen(false)}
          onSetSecurityMode={(mode: SecurityMode) => sock.current?.send({ t: 'set_security_mode', mode })}
          onSetAudioMode={(audioMode: AudioMode) => sock.current?.send({ t: 'set_audio_mode', audioMode })}
          onGrantPresenter={(userId: string) => sock.current?.send({ t: 'grant_presenter', userId })}
          onKick={(userId: string) => sock.current?.send({ t: 'kick', userId })}
          onNotify={say}
        />
      )}
    </div>
  );
}
