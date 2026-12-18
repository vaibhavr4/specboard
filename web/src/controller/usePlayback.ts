import { CaptureUpdateAction } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { rectOf, resolveRefs, unionRect, visibleIds, withNeighbours, type Rect } from '@shared/graph';
import type { Cue, StageBeat } from '@shared/protocol';
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { Camera, fit, type View } from '../camera';
import type { VoiceMode } from '../components/RoomBar';
import { authFetch, type Socket } from '../net';
import type { Mark } from '../Overlay';
import { Player } from '../player';
import { SpeechQueue, browserSpeaker, serverSpeaker, silentSpeaker, type Speaker } from '../voice';
import { isMultiUserRoom, type BoardSessionStore } from './session';

const STEP_GAP = 350;

export interface PlaybackPrefs {
  voiceMode: VoiceMode;
  hasServerTts: boolean;
  speed: number;
}

export interface UsePlaybackArgs {
  store: BoardSessionStore;
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>;
  sockRef: MutableRefObject<Socket | null>;
  expectedViewRef: MutableRefObject<View | null>;
  userEpochRef: MutableRefObject<number>;
  hushSeenRef: MutableRefObject<number>;
  prefsRef: MutableRefObject<PlaybackPrefs>;
  multiUser: boolean;
  reviewSolo: boolean;
  isPresenter: boolean;
  shareOpen: boolean;
  isCurrentHost: () => boolean;
  isCurrentPresenter: () => boolean;
  setMarks: Dispatch<SetStateAction<Mark[]>>;
  say: (text: string) => void;
}

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/**
 * Owns Camera, Player, SpeechQueue, speakers, stage beat sync, presenter baton handoff (H4/M15),
 * Review Solo, and the Shift+R Rejoin Live shortcut (M10). Uses lazy refs so playback state is
 * never dropped across React re-renders.
 */
export function usePlayback({
  store,
  apiRef,
  sockRef,
  expectedViewRef,
  userEpochRef,
  hushSeenRef,
  prefsRef,
  multiUser,
  reviewSolo,
  isPresenter,
  shareOpen,
  isCurrentHost,
  isCurrentPresenter,
  setMarks,
  say,
}: UsePlaybackArgs) {
  const markSeq = useRef(0);
  const stageEpoch = useRef(0);
  const prevPresenterRef = useRef<boolean | null>(null);

  const adhocRef = useRef<SpeechQueue | null>(null);
  if (!adhocRef.current) adhocRef.current = new SpeechQueue();
  const adhoc = adhocRef.current;

  const speakersRef = useRef<{ server: Speaker; browser: Speaker; off: Speaker } | null>(null);
  if (!speakersRef.current) {
    const rate = () => prefsRef.current.speed;
    speakersRef.current = {
      server: serverSpeaker(authFetch, rate),
      browser: browserSpeaker(rate),
      off: silentSpeaker(rate),
    };
  }
  const speakers = speakersRef.current;

  const cameraRef = useRef<Camera | null>(null);
  if (!cameraRef.current) {
    cameraRef.current = new Camera(
      () => {
        const s = apiRef.current!.getAppState();
        return { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value };
      },
      (v) => {
        expectedViewRef.current = v;
        apiRef.current?.updateScene({
          appState: { scrollX: v.scrollX, scrollY: v.scrollY, zoom: { value: v.zoom as never } },
          captureUpdate: CaptureUpdateAction.NEVER,
        });
      },
    );
  }
  const camera = cameraRef.current;

  const currentSpeaker = useCallback((): Speaker => {
    const s = store.getSnapshot();
    const multiSynced = isMultiUserRoom(s) && !s.reviewSolo;
    const mode = prefsRef.current.voiceMode;
    if (multiSynced && mode === 'browser') return speakers.off;
    if (multiSynced && mode === 'server' && !(isCurrentHost() && isCurrentPresenter() && prefsRef.current.hasServerTts)) {
      return speakers.off;
    }
    return speakers[mode];
  }, [speakers, store, prefsRef, isCurrentHost, isCurrentPresenter]);

  const frame = useCallback((rect: Rect | undefined, ms = 700, maxZoom = 1.2, force = false) => {
    const a = apiRef.current;
    if (!a || !rect) return;
    if (!force && !store.getSnapshot().follow) return;
    const s = a.getAppState();
    camera.to(fit(rect, s.width, s.height, 0.78, maxZoom), ms);
  }, [apiRef, camera, store]);

  const rectFor = useCallback((target: string | string[], deep = true, context = false): Rect | undefined => {
    const b = store.getSnapshot().board;
    if (!b) return undefined;
    const ids = resolveRefs(b, target, deep);
    return unionRect([...(context ? withNeighbours(b, ids) : ids)].map((id) => rectOf(b, id)).filter((r): r is Rect => !!r));
  }, [store]);

  const fitAll = useCallback((ms = 600, force = false) => {
    const b = store.getSnapshot().board;
    if (!b) return;
    const vis = visibleIds(b, null);
    frame(unionRect([...vis].map((id) => rectOf(b, id)).filter((r): r is Rect => !!r)), ms, 1, force);
  }, [frame, store]);

  const frameStep = useCallback((stepIndex: number | null, force = false) => {
    const b = store.getSnapshot().board;
    if (!b) return;
    const step = stepIndex !== null && stepIndex >= 0 ? b.script[stepIndex] : undefined;
    if (step?.section) frame(rectFor(step.section, false), 700, 1.2, force);
    else if (step?.show?.length) frame(rectFor(step.show, false, true), 700, 1.2, force);
    else if (force) fitAll(600, true);
  }, [store, frame, rectFor, fitAll]);

  const addMark = useCallback((kind: Mark['kind'], rect: Rect, ms: number) => {
    const id = ++markSeq.current;
    setMarks((m) => [...m.slice(-11), { id, kind, rect }]);
    setTimeout(() => setMarks((m) => m.filter((x) => x.id !== id)), ms);
  }, [setMarks]);

  const emitStageBeat = useCallback((beat: Omit<StageBeat, 'epoch' | 'speed'>) => {
    const s = store.getSnapshot();
    if (!isMultiUserRoom(s) || s.reviewSolo || !isCurrentPresenter()) return;
    const full: StageBeat = { ...beat, epoch: ++stageEpoch.current, speed: prefsRef.current.speed };
    store.applyStageBeat(full);
    sockRef.current?.send({ t: 'stage_beat', beat: full });
  }, [store, sockRef, prefsRef, isCurrentPresenter]);

  const cueHandlerRef = useRef<(c: Cue) => void>(() => {});
  const playerRef = useRef<Player | null>(null);
  if (!playerRef.current) {
    playerRef.current = new Player({
      get gap() { return STEP_GAP / prefsRef.current.speed; },
      steps: () => store.getSnapshot().board?.script ?? [],
      speak: (text, onSentence, signal) =>
        currentSpeaker().speak(text, (s, e) => { store.setSentence({ start: s, end: e }); onSentence(s, e); }, signal),
      onSentence: (stepId, stepIndex, start, end) => {
        emitStageBeat({ stepId, stepIndex, sentenceStart: start, sentenceEnd: end, status: 'playing' });
      },
      enter: (i, step) => {
        store.setStepIndex(i);
        store.setSentence(null);
        emitStageBeat({ stepId: step.id, stepIndex: i, sentenceStart: 0, sentenceEnd: 0, status: 'playing' });
        if (store.getSnapshot().follow) {
          if (step.section) frame(rectFor(step.section, false));
          else if (step.show?.length) frame(rectFor(step.show, false, true));
        }
      },
      cue: (c) => cueHandlerRef.current(c),
      report: (p, entry) => {
        store.setPlayback(p);
        const snap = store.getSnapshot();
        if (snap.reviewSolo) return;
        if (isMultiUserRoom(snap) && !isCurrentPresenter()) return;
        sockRef.current?.send({ t: 'playback', playback: p, seen: hushSeenRef.current, ...(entry ? { entry } : {}) });
        if (p.status !== 'playing') {
          const idx = p.stepId ? (snap.board?.script.findIndex((s) => s.id === p.stepId) ?? -1) : -1;
          emitStageBeat({ stepId: p.stepId, stepIndex: idx >= 0 ? idx : null, sentenceStart: 0, sentenceEnd: 0, status: p.status });
        }
      },
    });
  }
  const player = playerRef.current;

  const startPlayback = useCallback((fromAgent = false) => {
    const s = store.getSnapshot();
    const multiSynced = isMultiUserRoom(s) && !s.reviewSolo;
    const effectiveVoice = multiSynced && prefsRef.current.voiceMode === 'browser' ? 'off' : prefsRef.current.voiceMode;
    if (effectiveVoice !== 'off' && !navigator.userActivation?.hasBeenActive) {
      return say('Press Play to start: browsers only allow audio after a click.');
    }
    if (fromAgent) {
      const e = userEpochRef.current;
      return void adhoc.idle().then(() => { if (e === userEpochRef.current) player.play(); });
    }
    adhoc.abort();
    player.play();
  }, [player, say, adhoc, store, prefsRef, userEpochRef]);

  const handleCue = useCallback((c: Cue) => {
    if (c.cue === 'play') return startPlayback(true);
    if (c.cue === 'pause') return player.pause();
    if (c.cue === 'goto') {
      const e = userEpochRef.current;
      return void adhoc.idle().then(() => { if (e === userEpochRef.current) player.gotoId(c.step); });
    }
    const rect = rectFor(c.target);
    if (!rect) return;
    if (c.cue === 'focus') {
      if (store.getSnapshot().follow) frame(rect);
    } else if (c.cue === 'point') {
      addMark('pointer', rect, 3500);
    } else {
      const b = store.getSnapshot().board;
      if (!b) return;
      for (const id of [...resolveRefs(b, c.target)].slice(0, 8)) {
        const r = rectOf(b, id);
        if (r) addMark('pulse', r, 2400);
      }
    }
  }, [startPlayback, player, adhoc, userEpochRef, rectFor, store, frame, addMark]);
  cueHandlerRef.current = handleCue;

  const applyRemoteStageBeat = useCallback((beat: StageBeat) => {
    const prevIdx = store.getSnapshot().stepIndex;
    store.applyStageBeat(beat);
    const snap = store.getSnapshot();
    if (snap.reviewSolo) return;
    if (isCurrentPresenter() && player.status === 'playing') return;

    store.setPlayback({ stepId: beat.stepId, status: beat.status });
    const resolvedIdx = beat.stepIndex !== null
      ? beat.stepIndex
      : beat.stepId && snap.board
        ? snap.board.script.findIndex((x) => x.id === beat.stepId)
        : -1;
    const nextIdx = resolvedIdx >= 0 ? resolvedIdx : null;
    store.setStepIndex(nextIdx);
    store.setSentence(beat.sentenceEnd > beat.sentenceStart ? { start: beat.sentenceStart, end: beat.sentenceEnd } : null);
    if (nextIdx !== null && nextIdx !== prevIdx && snap.follow) frameStep(nextIdx, false);
  }, [store, isCurrentPresenter, player, frameStep]);

  // H4 & M15: Yield & silence on presenter baton loss; adopt room step on baton gain.
  useEffect(() => {
    if (!multiUser || reviewSolo) {
      prevPresenterRef.current = isPresenter;
      return;
    }
    const prev = prevPresenterRef.current;
    prevPresenterRef.current = isPresenter;
    if (prev === null || prev === isPresenter) return;

    if (!isPresenter) {
      userEpochRef.current++;
      player.yield();
      adhoc.abort();
      const beat = store.getSnapshot().liveStageBeat;
      store.setPlayback(beat ? { stepId: beat.stepId, status: beat.status } : player.playback());
      say('Presenter baton passed.');
    } else {
      const snap = store.getSnapshot();
      player.adopt({ stepId: snap.liveStageBeat?.stepId ?? snap.pb.stepId, status: 'paused' });
      store.setPlayback(player.playback());
      say('You now have the presenter baton.');
    }
  }, [isPresenter, multiUser, reviewSolo, player, adhoc, store, userEpochRef, say]);

  const rejoinLive = useCallback(() => {
    const snap = store.getSnapshot();
    if (snap.reviewSolo) {
      player.yield();
      adhoc.abort();
      store.setReviewSolo(false);
    }
    store.setFollow(true);
    const beat = store.getSnapshot().liveStageBeat;
    if (isMultiUserRoom(snap) && beat) {
      applyRemoteStageBeat(beat);
      const idx = beat.stepIndex ?? (beat.stepId && snap.board ? snap.board.script.findIndex((x) => x.id === beat.stepId) : -1);
      if (idx !== null && idx >= 0) frameStep(idx, true);
      else fitAll(600, true);
    } else if (snap.stepIndex !== null) {
      frameStep(snap.stepIndex, true);
    } else {
      fitAll(600, true);
    }
  }, [store, player, adhoc, applyRemoteStageBeat, frameStep, fitAll]);

  const toggleReviewSolo = useCallback(() => {
    const snap = store.getSnapshot();
    if (snap.reviewSolo) return rejoinLive();
    store.setReviewSolo(true);
    const curPb = snap.liveStageBeat
      ? { stepId: snap.liveStageBeat.stepId, status: 'paused' as const }
      : { stepId: snap.pb.stepId, status: 'paused' as const };
    player.adopt(curPb);
    store.setPlayback(player.playback());
    say('Review Solo on — step at your own pace without affecting the room.');
  }, [store, rejoinLive, player, say]);

  // M10: Capture-phase Shift+R shortcut (never collides with Excalidraw's Frame tool `F`).
  useEffect(() => {
    if (!multiUser) return;
    const onKey = (e: KeyboardEvent) => {
      if (shareOpen || e.metaKey || e.ctrlKey || e.altKey || !e.shiftKey || isEditableTarget(e.target)) return;
      if (e.key === 'R' || e.key === 'r') {
        e.preventDefault();
        e.stopPropagation();
        rejoinLive();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [multiUser, shareOpen, rejoinLive]);

  const stop = useCallback(() => {
    userEpochRef.current++;
    adhoc.abort();
    player.pause();
    if (!store.getSnapshot().reviewSolo) {
      const stepId = store.getSnapshot().pb.stepId;
      sockRef.current?.send({ t: 'event', event: { type: 'stop', ...(stepId ? { stepId } : {}) } });
    }
  }, [userEpochRef, adhoc, player, store, sockRef]);

  const resume = useCallback(() => {
    if (!store.getSnapshot().reviewSolo) {
      const stepId = store.getSnapshot().pb.stepId;
      sockRef.current?.send({ t: 'event', event: { type: 'resume', ...(stepId ? { stepId } : {}) } });
    }
    startPlayback();
  }, [store, sockRef, startPlayback]);

  return {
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
  };
}
