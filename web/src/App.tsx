import '@excalidraw/excalidraw/index.css';
import { CaptureUpdateAction, Excalidraw, exportToBlob } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rectOf, resolveRefs, unionRect, visibleIds, withNeighbours, type Rect } from '@shared/graph';
import type { Board, Cue, Playback, ServerMsg } from '@shared/protocol';
import { Camera, fit, type View } from './camera';
import { Overlay, type Mark } from './Overlay';
import { Player } from './player';
import { authFetch, Socket, type LinkStatus } from './net';
import { buildElements, isModelElement } from './render';
import {
  SpeechQueue, browserSpeaker, recorderAvailable, serverSpeaker, silentSpeaker, startRecorder, startWebSpeech, webSpeechAvailable,
  type Listener, type Speaker,
} from './voice';

type VoiceMode = 'server' | 'browser' | 'off';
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
  const [listening, setListening] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [follow, setFollow] = useState(true);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);

  // Latest values for callbacks that outlive a render (player, socket, camera).
  const live = useRef({ api, board, pb, follow, voiceMode, caps });
  live.current = { api, board, pb, follow, voiceMode, caps };
  const sock = useRef<Socket | null>(null);
  const selection = useRef<string[]>([]);
  const expectedView = useRef<View | null>(null);
  const prevVisible = useRef<Set<string> | null>(null);
  const markSeq = useRef(0);
  const adhoc = useMemo(() => new SpeechQueue(), []);
  const listener = useRef<{ l: Listener | null; held: boolean }>({ l: null, held: false });
  const server = useMemo(() => serverSpeaker(authFetch), []);
  const currentSpeaker = useCallback((): Speaker => {
    const mode = live.current.voiceMode;
    return mode === 'off' ? silentSpeaker : mode === 'server' ? server : browserSpeaker();
  }, [server]);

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
    report: (p, entry) => { setPb(p); sock.current?.send({ t: 'playback', playback: p, ...(entry ? { entry } : {}) }); },
  }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleCue = useCallback((c: Cue) => {
    if (c.cue === 'play') return startPlayback(true);
    if (c.cue === 'pause') return player.pause();
    if (c.cue === 'goto') return void adhoc.idle().then(() => player.gotoId(c.step)); // let a spoken answer finish first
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
    if (fromAgent) return void adhoc.idle().then(() => player.play()); // the agent's spoken answer finishes before the script resumes
    adhoc.abort(); // the user pressed Play: they have the floor
    player.play();
  }, [player, say, adhoc]);

  // ------------------------------------------------------------------ socket
  useEffect(() => {
    const onMsg = (m: ServerMsg) => {
      switch (m.t) {
        case 'state': {
          live.current.board = m.board; // cues and the player may run before the next render: they must see this board
          setBoard(m.board);
          if (m.reset) {
            player.adopt(m.playback);
            const p = player.playback(); // the page never resumes mid-sentence, so "playing" becomes "paused" here...
            setPb(p);
            const at = p.stepId ? m.board.script.findIndex((s) => s.id === p.stepId) : -1;
            setStepIndex(p.status === 'idle' || at < 0 ? null : at);
            if (m.playback.status === 'playing') sock.current?.send({ t: 'playback', playback: p }); // ...and the server is told
          }
          break;
        }
        case 'cues': m.cues.forEach(handleCue); break;
        case 'say':
          if (player.status === 'playing') player.pause();
          adhoc.say((signal) => currentSpeaker().speak(m.text, () => {}, signal)); // queued: replies never cut each other off
          break;
        case 'snapshot': void sendSnapshot(m.reqId); break;
        case 'error': say(m.message); break;
      }
    };
    const s = new Socket(boardId, onMsg, setLink);
    sock.current = s;
    s.connect();
    return () => { s.close(); sock.current = null; };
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
    const user = api.getSceneElements().filter((el) => !isModelElement(el as { id: string; containerId?: string | null }));
    api.updateScene({ elements: [...buildElements(board, visible), ...user] as ExcalidrawElement[], captureUpdate: CaptureUpdateAction.NEVER });

    const prev = prevVisible.current;
    prevVisible.current = visible;
    if (prev === null) return void fitAll(1);
    const added = board.nodes.filter((n) => visible.has(n.id) && !prev.has(n.id));
    for (const n of added.slice(0, 8)) { const r = rectOf(board, n.id); if (r) addMark('pulse', r, 1800); }
    if (live.current.follow && live.current.pb.status !== 'playing') fitAll();
  }, [api, board?.rev, stepIndex]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------- scene -> user intent
  const onChange = useCallback((elements: readonly ExcalidrawElement[], s: { scrollX: number; scrollY: number; zoom: { value: number }; selectedElementIds: Readonly<Record<string, boolean>> }) => {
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
  }, []);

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
  const ask = useCallback((raw: string, via: 'voice' | 'text') => {
    const text = raw.trim();
    if (!text) return;
    adhoc.abort();
    player.pause();
    sock.current?.send({ t: 'event', event: { type: 'question', text, via, ...(live.current.pb.stepId ? { stepId: live.current.pb.stepId } : {}), ...(selection.current.length ? { selection: selection.current } : {}) } });
    setDraft('');
    setWaitingSince(Date.now());
  }, [player]);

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

  const stop = () => { adhoc.abort(); player.pause(); sock.current?.send({ t: 'event', event: { type: 'stop', ...(pb.stepId ? { stepId: pb.stepId } : {}) } }); };
  const resume = () => { sock.current?.send({ t: 'event', event: { type: 'resume', ...(pb.stepId ? { stepId: pb.stepId } : {}) } }); startPlayback(); };

  async function micDown() {
    if (listener.current.l || listener.current.held) return;
    listener.current.held = true;
    adhoc.abort();
    player.pause(); // silence the presenter so the mic never hears it
    try {
      const l = live.current.caps.stt && recorderAvailable() ? await startRecorder(authFetch) : webSpeechAvailable() ? startWebSpeech(setDraft) : null;
      if (!l) { listener.current.held = false; return say('No speech input available: configure SPECBOARD_STT_URL or use a browser with Web Speech (Chrome, Edge, Safari).'); }
      if (!listener.current.held) return l.cancel(); // released before the mic opened
      listener.current.l = l;
      setListening(true);
    } catch (e) { listener.current.held = false; say(e instanceof Error && e.name === 'NotAllowedError' ? 'Microphone permission was denied.' : 'Could not start the microphone.'); }
  }
  async function micUp() {
    listener.current.held = false;
    const l = listener.current.l;
    if (!l) return;
    listener.current.l = null;
    setListening(false);
    try {
      const text = await l.stop();
      if (text) ask(text, 'voice'); else say("Didn't catch that. Hold the mic button while you speak.");
    } catch (e) { say(e instanceof Error ? e.message : 'Speech recognition failed.'); }
  }

  // ------------------------------------------------------------------ render
  const script = board?.script ?? [];
  const idx = pb.stepId ? script.findIndex((s) => s.id === pb.stepId) : -1;
  const step = idx >= 0 ? script[idx] : undefined;
  const playing = pb.status === 'playing';
  const waiting = waitingSince !== null;
  const micOk = caps.stt || webSpeechAvailable();
  const linkLabel = { open: 'live', connecting: 'connecting', closed: 'reconnecting', unauthorized: 'not authorised' }[link];

  return (
    <div className="app">
      <header className="top">
        <div className="brand">specboard</div>
        <div className="title" title={board?.title}>{board?.title ?? boardId}</div>
        <div className="steps" role="tablist" aria-label="Steps">
          {script.map((s, i) => (
            <button key={s.id} className={`chip${i === idx ? ' on' : ''}${i < idx ? ' seen' : ''}`} title={s.say} onClick={() => { adhoc.abort(); player.goto(i, true); }}>{i + 1}</button>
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

          <form className={`chat${listening ? ' live' : ''}`} onSubmit={(e) => { e.preventDefault(); ask(draft, 'text'); }}>
            <button type="button" className={`icon mic${listening ? ' on' : ''}`} disabled={!micOk} title={micOk ? 'Hold to talk' : 'No speech input available'}
              onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); void micDown(); }} onPointerUp={() => void micUp()} onPointerCancel={() => void micUp()}>
              <svg viewBox="0 0 24 24" width="20" height="20"><path fill="currentColor" d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.9V22h2v-3.1A7 7 0 0 0 19 12h-2Z" /></svg>
            </button>
            <input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={2000} aria-label="Ask a question"
              placeholder={listening ? 'Listening…' : waiting ? 'Waiting for the agent…' : 'Ask a question or request a change'} />
            <button type="submit" className="btn send" disabled={!draft.trim()}>Ask</button>
            {playing
              ? <button type="button" className="btn stop" onClick={stop}>Stop</button>
              : <button type="button" className="btn play" disabled={!script.length} onClick={resume}>{pb.status === 'done' || pb.status === 'idle' ? 'Play' : 'Resume'}</button>}
          </form>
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
