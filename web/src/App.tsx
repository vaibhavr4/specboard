import '@excalidraw/excalidraw/index.css';
import { CaptureUpdateAction, Excalidraw, exportToBlob } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rectOf, resolveRefs, unionRect, visibleIds, withNeighbours, type Rect } from '@shared/graph';
import type { Board, Cue, Playback, ServerMsg } from '@shared/protocol';
import { Camera, fit, type View } from './camera';
import { DEFAULTS, Dictation, NoSpeechInputError, type DictState, type Phase } from './dictation';
import { Overlay, type Mark } from './Overlay';
import { Player } from './player';
import { authFetch, Socket, type LinkStatus } from './net';
import { SceneCache, isModelElement } from './render';
import { applyPatch } from '@shared/patch';
import { collectEdits, type Collected, type SceneEl } from '@shared/edits';
import { SPEEDS, SpeechQueue, browserSpeaker, recorderAvailable, serverSpeaker, silentSpeaker, speedLabel, startRecorder, startWebSpeech, webSpeechAvailable, type Speaker } from './voice';

type VoiceMode = 'server' | 'browser' | 'off';
/** How long a pause ends dictation, and whether it then sends. "review" stops at the pause but leaves the text for you. */
const PAUSES = { quick: 1200, normal: 2000, patient: 3000, review: 2000 } as const;
type Pause = keyof typeof PAUSES;
const pauseLabel: Record<Pause, string> = { quick: 'Send after 1.2 s pause', normal: 'Send after 2 s pause', patient: 'Send after 3 s pause', review: 'Review before sending' };
const savedPause = (): Pause => { try { const v = localStorage.getItem('sb-pause'); return v && v in PAUSES ? (v as Pause) : 'normal'; } catch { return 'normal'; } };
const savedSpeed = (): number => { try { const v = Number(localStorage.getItem('sb-speed')); return (SPEEDS as readonly number[]).includes(v) ? v : 1; } catch { return 1; } };
/** Pause between steps at 1x; it shrinks with the speed so a fast presentation does not idle between steps. */
const STEP_GAP = 350;
const EMPTY: Playback = { stepId: null, status: 'idle' };
const sameView = (a: View, b: View) => Math.abs(a.scrollX - b.scrollX) < 1 && Math.abs(a.scrollY - b.scrollY) < 1 && Math.abs(a.zoom - b.zoom) < 0.002;

export function App({ boardId }: { boardId: string }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [pb, setPb] = useState<Playback>(EMPTY);
  const [stepIndex, setStepIndex] = useState<number | null>(null);
  const [link, setLink] = useState<LinkStatus>('connecting');
  const [caps, setCaps] = useState({ stt: false, tts: false });
  const [voiceMode, setVoiceMode] = useState<VoiceMode>('browser');
  const [marks, setMarks] = useState<Mark[]>([]);
  const [view, setView] = useState<View>({ scrollX: 0, scrollY: 0, zoom: 1 });
  const [sentence, setSentence] = useState<{ start: number; end: number } | null>(null);
  const [draft, setDraft] = useState('');
  const [mic, setMic] = useState<{ state: DictState; phase: Phase }>({ state: 'idle', phase: 'waiting' });
  const [pause, setPauseState] = useState<Pause>(savedPause);
  const [speed, setSpeedState] = useState<number>(savedSpeed);
  const [review, setReview] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  /** Hand edits not yet sent to the agent (new boxes, arrows, renames, deletions), found by scanning the canvas. */
  const [edits, setEdits] = useState<Collected | null>(null);

  // Latest values for callbacks that outlive a render (player, socket, camera).
  const live = useRef({ api, board, pb, follow, voiceMode, caps, pause, draft, speed, stepIndex, edits });
  live.current = { api, board, pb, follow, voiceMode, caps, pause, draft, speed, stepIndex, edits };
  const sock = useRef<Socket | null>(null);
  const selection = useRef<string[]>([]);
  const expectedView = useRef<View | null>(null);
  const prevVisible = useRef<Set<string> | null>(null);
  const boardSeq = useRef(-1); // number of the last board message applied; patches must follow it
  const [scene] = useState(() => ({ current: new SceneCache() }));
  const markSeq = useRef(0);
  const adhoc = useMemo(() => new SpeechQueue(), []);
  const micBtn = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  /** Bumped whenever the user takes the floor (asks, presses Stop): an agent "play" that was waiting its turn is dropped. */
  const userEpoch = useRef(0);
  /** The edits in flight to the agent, until the daemon answers with `sent`. */
  const sending = useRef<Collected | null>(null);
  const scanTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The board revision and step the canvas was last drawn for: edits are only read from a canvas that matches the board. */
  const drawn = useRef<{ rev: number; step: number | null } | null>(null);
  /** The newest hush this page has heard; sent with every playback report so the server can tell stale ones apart. */
  const hushSeen = useRef(0);
  const speakers = useMemo(() => {
    const rate = () => live.current.speed;
    return { server: serverSpeaker(authFetch, rate), browser: browserSpeaker(rate), off: silentSpeaker(rate) };
  }, []);
  const currentSpeaker = useCallback((): Speaker => speakers[live.current.voiceMode], [speakers]);

  const say = useCallback((text: string) => { setToast(text); setTimeout(() => setToast((t) => (t === text ? null : t)), 4500); }, []);

  // ------------------------------------------------------------------ camera
  const camera = useMemo(() => new Camera(
    () => { const s = live.current.api!.getAppState(); return { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value }; },
    (v) => {
      expectedView.current = v;
      live.current.api?.updateScene({ appState: { scrollX: v.scrollX, scrollY: v.scrollY, zoom: { value: v.zoom as never } }, captureUpdate: CaptureUpdateAction.NEVER });
    },
  ), []);
  const frame = useCallback((rect: Rect | undefined, ms = 700, maxZoom = 1.2) => {
    const a = live.current.api;
    if (!a || !rect) return;
    const s = a.getAppState();
    camera.to(fit(rect, s.width, s.height, 0.78, maxZoom), ms);
  }, [camera]);
  const rectFor = useCallback((target: string | string[], deep = true, context = false): Rect | undefined => {
    const b = live.current.board;
    if (!b) return undefined;
    const ids = resolveRefs(b, target, deep);
    return unionRect([...(context ? withNeighbours(b, ids) : ids)].map((id) => rectOf(b, id)).filter((r): r is Rect => !!r));
  }, []);
  const fitAll = useCallback((ms = 600) => {
    const b = live.current.board;
    if (!b) return;
    const vis = visibleIds(b, null);
    frame(unionRect([...vis].map((id) => rectOf(b, id)).filter((r): r is Rect => !!r)), ms, 1);
  }, [frame]);

  const addMark = useCallback((kind: Mark['kind'], rect: Rect, ms: number) => {
    const id = ++markSeq.current;
    setMarks((m) => [...m.slice(-11), { id, kind, rect }]);
    setTimeout(() => setMarks((m) => m.filter((x) => x.id !== id)), ms);
  }, []);

  // ------------------------------------------------------------------ player
  const player = useMemo(() => new Player({
    get gap() { return STEP_GAP / live.current.speed; },
    steps: () => live.current.board?.script ?? [],
    speak: (text, onSentence, signal) => {
      return currentSpeaker().speak(text, (s, e) => { setSentence({ start: s, end: e }); onSentence(s, e); }, signal);
    },
    enter: (i, step) => {
      setStepIndex(i);
      setSentence(null);
      if (step.section) frame(rectFor(step.section, false));
      else if (step.show?.length) frame(rectFor(step.show, false, true)); // the reveal plus what it connects to
    },
    cue: (c) => handleCue(c),
    report: (p, entry) => { setPb(p); sock.current?.send({ t: 'playback', playback: p, seen: hushSeen.current, ...(entry ? { entry } : {}) }); },
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCue = useCallback((c: Cue) => {
    if (c.cue === 'play') return startPlayback(true);
    if (c.cue === 'pause') return player.pause();
    if (c.cue === 'goto') { const e = userEpoch.current; return void adhoc.idle().then(() => { if (e === userEpoch.current) player.gotoId(c.step); }); } // let a spoken answer finish first
    const rect = rectFor(c.target);
    if (!rect) return;
    if (c.cue === 'focus') frame(rect);
    else if (c.cue === 'point') addMark('pointer', rect, 3500);
    else {
      const b = live.current.board!;
      for (const id of [...resolveRefs(b, c.target)].slice(0, 8)) { const r = rectOf(b, id); if (r) addMark('pulse', r, 2400); }
    }
  }, [player, rectFor, frame, addMark]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Browsers refuse audio before the first click, so a remote "play" cue may need the user to press Play once. */
  const startPlayback = useCallback((fromAgent = false) => {
    if (live.current.voiceMode !== 'off' && !navigator.userActivation?.hasBeenActive) return say('Press Play to start: browsers only allow audio after a click.');
    if (fromAgent) { const e = userEpoch.current; return void adhoc.idle().then(() => { if (e === userEpoch.current) player.play(); }); } // the agent's spoken answer finishes (and the mic closes) first
    adhoc.abort(); // the user pressed Play: they have the floor
    player.play();
  }, [player, say, adhoc]);

  // ------------------------------------------------------------------ socket
  useEffect(() => {
    const onMsg = (m: ServerMsg) => {
      switch (m.t) {
        case 'patch': {
          const b = live.current.board;
          if (!b || boardSeq.current < 0) break; // a resync is on its way: the full board replaces whatever arrives before it
          if (m.seq !== boardSeq.current + 1) { boardSeq.current = -1; sock.current?.send({ t: 'resync' }); break; } // missed one: ask once for the whole board
          boardSeq.current = m.seq;
          const next = applyPatch(b, m.patch);
          live.current.board = next;
          setBoard(next);
          break;
        }
        case 'state': {
          boardSeq.current = m.seq;
          live.current.board = m.board; // cues and the player may run before the next render: they must see this board
          setBoard(m.board);
          if (m.reset) {
            player.adopt(m.playback);
            const p = player.playback(); // the page never resumes mid-sentence, so "playing" becomes "paused" here...
            setPb(p);
            const at = p.stepId ? m.board.script.findIndex((s) => s.id === p.stepId) : -1;
            setStepIndex(p.status === 'idle' || at < 0 ? null : at);
            if (m.playback.status === 'playing') sock.current?.send({ t: 'playback', playback: p, seen: hushSeen.current }); // ...and the server is told
          }
          break;
        }
        case 'cues': m.cues.forEach(handleCue); break;
        case 'say':
          if (player.status === 'playing') player.pause();
          adhoc.say((signal) => currentSpeaker().speak(m.text, () => {}, signal)); // queued: replies never cut each other off
          break;
        case 'snapshot': void sendSnapshot(m.reqId); break;
        case 'hush': { // another page took over presenting this board: go quiet, and do not tell the agent
          hushSeen.current = m.epoch;
          userEpoch.current++; // an agent "play" that was waiting its turn must not start here now
          adhoc.abort();
          if (player.status === 'playing') {
            player.yield();
            setPb(player.playback());
            say('Another tab took over this board, so this one stopped talking. Press Play to take it back.');
          }
          break;
        }
        case 'sent': {
          const sent = sending.current;
          sending.current = null;
          if (!m.ok) { setWaitingSince(null); say(m.error ?? 'Not sent.'); }
          const a = live.current.api;
          if (a && m.refs?.length) { // the sketches are board items now: drop the hand-drawn copies
            const gone = new Set(m.refs.flatMap((r) => [r, ...(sent?.extra[r] ?? [])]));
            a.updateScene({ elements: a.getSceneElements().filter((el) => !gone.has(el.id) && !('containerId' in el && el.containerId && gone.has(el.containerId))), captureUpdate: CaptureUpdateAction.NEVER });
          }
          if (m.ok) { live.current.draft = ''; setDraft(''); say(`Sent to the agent: ${sent?.summary || 'your note'}.`); }
          scheduleScan(0);
          break;
        }
        case 'error': say(m.message); break;
      }
    };
    const tellVisible = () => { sock.current?.send({ t: 'visible', visible: document.visibilityState === 'visible' }); };
    const s = new Socket(boardId, onMsg, (st) => { setLink(st); if (st === 'open') tellVisible(); else sending.current = null; }); // also after every reconnect
    sock.current = s;
    s.connect();
    document.addEventListener('visibilitychange', tellVisible);
    return () => { document.removeEventListener('visibilitychange', tellVisible); s.close(); sock.current = null; };
  }, [boardId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    authFetch('/api/config').then((r) => r.json()).then((c: { voice?: { stt?: boolean; tts?: boolean } }) => {
      const next = { stt: !!c.voice?.stt, tts: !!c.voice?.tts };
      setCaps(next);
      if (next.tts) setVoiceMode('server');
    }).catch(() => {});
  }, []);

  async function sendSnapshot(reqId: string) {
    const a = live.current.api;
    if (!a) return;
    try {
      const blob = await exportToBlob({ elements: a.getSceneElements(), appState: { ...a.getAppState(), exportBackground: true, viewBackgroundColor: '#ffffff' }, files: a.getFiles(), mimeType: 'image/png', exportPadding: 24 });
      await authFetch(`/api/snapshots/${encodeURIComponent(reqId)}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: blob });
    } catch { say('Could not capture the board.'); }
  }

  // ------------------------------------------------------------ board -> scene
  useEffect(() => {
    if (!api || !board) return;
    const visible = visibleIds(board, stepIndex);
    const onCanvas = new Set(api.getSceneElements().map((el) => el.id));
    if (!scene.current.allIn(onCanvas)) scene.current = new SceneCache(); // the user deleted or reset model elements: draw them all again
    const els = scene.current.build(board, visible); // converts only what changed; null when nothing on the canvas did
    if (els) {
      const user = api.getSceneElements().filter((el) => !isModelElement(el as { id: string; containerId?: string | null }));
      api.updateScene({ elements: [...els, ...user] as ExcalidrawElement[], captureUpdate: CaptureUpdateAction.NEVER });
    }
    drawn.current = { rev: board.rev, step: stepIndex };

    const prev = prevVisible.current;
    prevVisible.current = visible;
    if (prev === null) return void fitAll(1);
    const added = board.nodes.filter((n) => visible.has(n.id) && !prev.has(n.id));
    for (const n of added.slice(0, 8)) { const r = rectOf(board, n.id); if (r) addMark('pulse', r, 1800); }
    if (live.current.follow && live.current.pb.status !== 'playing') fitAll();
  }, [api, board?.rev, stepIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------- scene -> user intent
  /** Looks for hand edits the agent has not seen. Debounced: onChange fires on every pointer move. */
  const scheduleScan = useCallback((ms = 250) => {
    if (scanTimer.current) clearTimeout(scanTimer.current);
    scanTimer.current = setTimeout(() => {
      scanTimer.current = null;
      const { api: a, board: b, stepIndex: si } = live.current;
      if (!a || !b || sending.current) return;
      if (drawn.current?.rev !== b.rev || drawn.current.step !== si) return scheduleScan(); // the canvas has not caught up with the board yet
      const found = collectEdits(b, a.getSceneElements() as unknown as SceneEl[], visibleIds(b, si));
      const next = found.count ? found : null;
      setEdits((prev) => (prev && next && JSON.stringify(prev.edits) === JSON.stringify(next.edits) && prev.ignored === next.ignored ? prev : next));
    }, ms);
  }, []);
  useEffect(() => () => { if (scanTimer.current) clearTimeout(scanTimer.current); }, []);

  const onChange = useCallback((elements: readonly ExcalidrawElement[], s: { scrollX: number; scrollY: number; zoom: { value: number }; selectedElementIds: Readonly<Record<string, boolean>> }) => {
    scheduleScan();
    const v: View = { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value };
    setView((p) => (sameView(p, v) ? p : v));
    if (expectedView.current && !sameView(expectedView.current, v) && live.current.follow) setFollow(false); // the user took the camera
    const picked = elements.filter((el) => s.selectedElementIds[el.id]);
    const byId = picked.length ? new Map(elements.map((e) => [e.id, e])) : null;
    selection.current = [...new Set(picked.flatMap((el) => {
      const own = el.customData?.sb as string | undefined;
      const parent = 'containerId' in el && el.containerId ? (byId?.get(el.containerId)?.customData?.sb as string | undefined) : undefined;
      return own ?? parent ?? [];
    }))];
  }, [scheduleScan]);

  /** After a drag ends, tell the server which nodes the user repositioned so they stay put. */
  const onPointerUp = useCallback(() => {
    const { api: a, board: b } = live.current;
    if (!a || !b) return;
    const moves: { id: string; x: number; y: number }[] = [];
    for (const el of a.getSceneElements()) {
      const id = el.customData?.sb as string | undefined;
      const n = id ? b.nodes.find((x) => x.id === id) : undefined;
      if (n && el.id === `sb-${n.id}` && (Math.abs(el.x - (n.x ?? 0)) > 1 || Math.abs(el.y - (n.y ?? 0)) > 1)) moves.push({ id: n.id, x: el.x, y: el.y });
    }
    if (moves.length) { setFollow(false); sock.current?.send({ t: 'moved', moves }); }
  }, []);

  // ------------------------------------------------------------- user -> agent
  /** Sends a question. The composer is cleared only once the message has actually gone out. */
  const ask = useCallback((raw: string, via: 'voice' | 'text'): boolean => {
    const text = raw.trim();
    if (!text) return false;
    const sent = sock.current?.send({ t: 'event', event: { type: 'question', text, via, ...(live.current.pb.stepId ? { stepId: live.current.pb.stepId } : {}), ...(selection.current.length ? { selection: selection.current } : {}) } });
    if (!sent) return false; // the caller says why: the composer keeps the text
    userEpoch.current++;
    adhoc.abort();
    player.pause();
    setDraft('');
    setReview(false);
    setWaitingSince(Date.now());
    return true;
  }, [player, adhoc]);

  /** "Send to agent": the hand edits since the agent last drew, with whatever is in the box as a note. */
  const sendEdits = useCallback((): boolean => {
    const e = live.current.edits;
    if (!e || sending.current) return false;
    const note = live.current.draft.trim();
    const stepId = live.current.pb.stepId;
    const sent = sock.current?.send({ t: 'send', edits: e.edits, ...(note ? { note } : {}), ...(stepId ? { stepId } : {}) });
    if (!sent) return false;
    sending.current = e;
    setEdits(null);
    userEpoch.current++;
    adhoc.abort();
    player.pause();
    setReview(false);
    setWaitingSince(Date.now());
    return true;
  }, [player, adhoc]);

  // The microphone: one click starts, a pause (or a second click) sends. Typed text stays at the front of the message.
  const dictation = useMemo(() => new Dictation(
    async (h) => {
      const l = live.current;
      if (l.caps.stt && recorderAvailable()) return startRecorder(authFetch, h);
      if (webSpeechAvailable()) return startWebSpeech(h);
      throw new NoSpeechInputError();
    },
    {
      draft: (t) => { live.current.draft = t; setDraft(t); setReview(false); }, // the ref moves at once: current() must never lag a render
      current: () => live.current.draft,
      review: () => { setReview(true); requestAnimationFrame(() => field.current?.focus()); },
      state: (state) => {
        setMic((m) => ({ ...m, state }));
        if (state === 'starting') { adhoc.abort(); adhoc.hold(); player.pause(); } // silence the presenter: the mic must not hear it
        if (state === 'idle') adhoc.release();
      },
      phase: (phase) => setMic((m) => ({ ...m, phase })),
      level: (v) => micBtn.current?.style.setProperty('--level', v.toFixed(2)),
      send: (text) => ask(text, 'voice'),
      notify: say,
      autoSend: () => live.current.pause !== 'review',
    },
    () => ({ ...DEFAULTS, silenceMs: PAUSES[live.current.pause] }),
  ), [ask, say, adhoc, player]);

  const setPause = (p: Pause) => { setPauseState(p); try { localStorage.setItem('sb-pause', p); } catch { /* not persisted */ } };
  const setSpeed = (n: number) => { setSpeedState(n); try { localStorage.setItem('sb-speed', String(n)); } catch { /* not persisted */ } };
  useEffect(() => {
    if (mic.state === 'idle') return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); dictation.cancel(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mic.state, dictation]);

  const [, tick] = useState(0);
  useEffect(() => {
    if (waitingSince === null) return;
    const t = setTimeout(() => tick((n) => n + 1), 15_500 - (Date.now() - waitingSince));
    return () => clearTimeout(t);
  }, [waitingSince]);

  useEffect(() => {
    const last = board?.log.at(-1);
    if (last?.role === 'agent') setWaitingSince(null);
  }, [board?.log.at(-1)?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const stop = () => { userEpoch.current++; adhoc.abort(); player.pause(); sock.current?.send({ t: 'event', event: { type: 'stop', ...(pb.stepId ? { stepId: pb.stepId } : {}) } }); };
  const resume = () => { sock.current?.send({ t: 'event', event: { type: 'resume', ...(pb.stepId ? { stepId: pb.stepId } : {}) } }); startPlayback(); };

  // ------------------------------------------------------------------ render
  const script = board?.script ?? [];
  const idx = pb.stepId ? script.findIndex((s) => s.id === pb.stepId) : -1;
  const step = idx >= 0 ? script[idx] : undefined;
  const playing = pb.status === 'playing';
  const waiting = waitingSince !== null;
  const micOk = caps.stt || webSpeechAvailable();
  const listening = mic.state === 'listening';
  const busy = mic.state !== 'idle';
  const serverStt = caps.stt && recorderAvailable();
  const auto = pause !== 'review';
  /** One line that always says what the mic is doing and how to get out: the placeholder disappears once the box has text. */
  const status = mic.state === 'starting' ? 'Allow the microphone… (Esc cancels)'
    : mic.state === 'transcribing' ? (serverStt ? 'Transcribing… (Esc cancels)' : 'Finishing…')
    : mic.state === 'sending' ? 'Sending… press Esc to edit instead'
    : listening ? (mic.phase === 'waiting' ? 'Listening. Speak now. Esc cancels.'
      : mic.phase === 'speaking' ? 'Hearing you…'
      : auto ? 'Sending after this pause. Keep talking to continue.' : 'Stopping after this pause. Keep talking to continue.')
    : review ? 'Press Enter to send, or keep editing.'
    : null;
  const placeholder = listening ? 'Listening…' : edits ? 'Add a note for the agent (optional)' : waiting ? 'Waiting for the agent…' : 'Ask a question or request a change';
  const linkLabel = { open: 'live', connecting: 'connecting', closed: 'reconnecting', unauthorized: 'not authorised' }[link];

  return (
    <div className="app">
      <header className="top">
        <div className="brand">specboard</div>
        <div className="title" title={board?.title}>{board?.title ?? boardId}</div>
        <div className="steps" role="tablist" aria-label="Steps">
          {script.map((s, i) => (
            <button key={s.id} disabled={busy} className={`chip${i === idx ? ' on' : ''}${i < idx ? ' seen' : ''}`} title={s.say} onClick={() => { adhoc.abort(); player.goto(i, true); }}>{i + 1}</button>
          ))}
        </div>
        <div className="ctrl">
          <label className="sel" title="Voice output">
            <select value={voiceMode} onChange={(e) => setVoiceMode(e.target.value as VoiceMode)}>
              <option value="browser">Browser voice</option>
              {caps.tts && <option value="server">Server voice</option>}
              <option value="off">Captions only</option>
            </select>
          </label>
          <label className="sel" title="Narration speed. With Server voice the server itself speaks faster, so the voice stays natural.">
            <select value={speed} aria-label="Narration speed" onChange={(e) => setSpeed(Number(e.target.value))}>
              {SPEEDS.map((n) => <option key={n} value={n}>{speedLabel(n)}</option>)}
            </select>
          </label>
          {micOk && (
            <label className="sel" title="What a pause does when you talk to the board">
              <select value={pause} aria-label="Dictation pause" onChange={(e) => setPause(e.target.value as Pause)}>
                {(Object.keys(PAUSES) as Pause[]).map((k) => <option key={k} value={k}>{pauseLabel[k]}</option>)}
              </select>
            </label>
          )}
          <button className={`btn ghost${follow ? ' on' : ''}`} onClick={() => { setFollow(true); fitAll(); }} title="Keep the whole board in view as it is drawn">Follow</button>
        </div>
        <div className={`dot ${link}`} title={link === 'unauthorized' ? 'Open the board with `specboard open` so the page gets its access token.' : undefined}>{linkLabel}</div>
      </header>

      <div className="main">
        <section className="board">
          <Excalidraw
            excalidrawAPI={setApi}
            onChange={onChange as never}
            onPointerUp={onPointerUp}
            initialData={{ appState: { viewBackgroundColor: '#ffffff' } }}
            UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false } }}
          />
          <Overlay marks={marks} view={view} />
          {board && !board.nodes.length && !board.script.length && (
            <div className="empty"><b>Waiting for the agent</b><span>Ask your agent to call <code>board_draw</code> or <code>board_present</code> on board “{boardId}”.</span></div>
          )}
          {step && pb.status !== 'done' && (
            <div className="caption" aria-live="polite">
              {sentence ? (<>{step.say.slice(0, sentence.start)}<mark>{step.say.slice(sentence.start, sentence.end)}</mark>{step.say.slice(sentence.end)}</>) : step.say}
            </div>
          )}
          {toast && <div className="toast" role="status">{toast}</div>}

          <form className={`chat${listening ? ' live' : ''}${busy ? ' busy' : ''}`} onSubmit={(e) => { e.preventDefault(); if (busy) return; if (!(edits ? sendEdits() : ask(draft, 'text'))) say('Not sent: the board connection is down. Your text is still in the box; try again when the pill says “live”.'); }}>
            <button ref={micBtn} type="button" className={`icon mic${listening ? ' on' : ''}${listening && mic.phase === 'speaking' ? ' hearing' : ''}`} disabled={!micOk}
              aria-pressed={listening} aria-disabled={mic.state === 'transcribing' || mic.state === 'sending'} aria-label="Dictate a question"
              title={!micOk ? 'No speech input available' : listening ? 'Click to stop and send now' : mic.state === 'starting' ? 'Click to cancel' : 'Click once, then talk. It sends when you pause.'}
              onClick={() => dictation.toggle(live.current.draft)}>
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V22h2v-3.1A7 7 0 0 0 19 12h-2Z" /></svg>
            </button>
            <input ref={field} value={draft} maxLength={2000} aria-label="Ask a question" placeholder={placeholder}
              onChange={(e) => { live.current.draft = e.target.value; setDraft(e.target.value); setReview(false); if (dictation.state !== 'idle') dictation.interrupt(); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && dictation.state === 'listening') { e.preventDefault(); dictation.toggle(live.current.draft); } }} />
            {edits
              ? <button type="submit" className="btn send agent" disabled={busy} title="Send your changes to the board, and the note in the box if any, to the agent">Send to agent</button>
              : <button type="submit" className="btn send" disabled={!draft.trim() || busy}>Ask</button>}
            {busy
              ? <button type="button" className="btn cancel" onClick={() => dictation.cancel()} title="Esc">{mic.state === 'sending' ? 'Edit' : 'Cancel'}</button>
              : playing
                ? <button type="button" className="btn stop" onClick={stop}>Stop</button>
                : <button type="button" className="btn play" disabled={!script.length} onClick={resume}>{pb.status === 'done' || pb.status === 'idle' ? 'Play' : 'Resume'}</button>}
            {listening && mic.phase === 'pausing' && <span className="countdown" aria-hidden="true" style={{ animationDuration: `${Math.max(100, PAUSES[pause] - DEFAULTS.quietAfterMs)}ms` }} />}
          </form>
          {status ? <div className="hint status">{status}</div>
            : edits && <div className="hint status">You changed the board: {edits.summary}.{edits.ignored ? ` ${edits.ignored} freehand ${edits.ignored === 1 ? 'mark stays' : 'marks stay'} on your screen only.` : ''} Add a note if you like, then Send to agent.</div>}
          <div className="sr-only" role="status" aria-live="polite">{status ?? ''}</div>
          {waitingSince !== null && Date.now() - waitingSince > 15_000 && <div className="hint">Question sent. The agent picks it up the next time it checks the board.</div>}
        </section>

        <aside className="transcript" aria-label="Transcript">
          <h2>Transcript</h2>
          <Log board={board} />
        </aside>
      </div>
    </div>
  );
}

function Log({ board }: { board: Board | null }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [board?.log.at(-1)?.id]); // last id, not length: the log is capped
  if (!board?.log.length) return <p className="muted">Narration and your questions appear here as the presentation runs.</p>;
  return (
    <div className="log">
      {board.log.map((l) => (
        <div key={l.id} className={`msg ${l.role}`}>
          <span className="who">{l.role === 'user' ? (l.via === 'voice' ? 'You (voice)' : 'You') : 'Agent'}</span>
          <p>{l.text}</p>
        </div>
      ))}
      <div ref={end} />
    </div>
  );
}
