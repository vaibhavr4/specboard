import { CaptureUpdateAction } from '@excalidraw/excalidraw';
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types';
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types';
import type { Collected, SceneEl } from '@shared/edits';
import { rectOf, visibleIds, type Rect } from '@shared/graph';
import type { Board, ParticipantActivity } from '@shared/protocol';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import type { Camera, View } from '../camera';
import type { Socket } from '../net';
import type { Mark } from '../Overlay';
import { SceneCache, isModelElement } from '../render';
import { collectEditsExcludingPending, type BoardSessionStore } from './session';

const DRAG_WATCHDOG_MS = 10_000;

const sameView = (a: View, b: View) =>
  Math.abs(a.scrollX - b.scrollX) < 1 && Math.abs(a.scrollY - b.scrollY) < 1 && Math.abs(a.zoom - b.zoom) < 0.002;

/** Deterministic element-version signature so collaborator-only updates never re-arm edit scans (H1). */
export function computeSceneVersion(elements: readonly ExcalidrawElement[]): string {
  let live = 0;
  let sumV = 0;
  let mixN = 0;
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i]!;
    if (el.isDeleted) continue;
    live++;
    sumV += el.version;
    mixN = (Math.imul(mixN ^ el.versionNonce, 16777619) ^ el.version) | 0;
  }
  return `${elements.length}:${live}:${sumV}:${mixN}`;
}

export interface UseSceneSyncArgs {
  api: ExcalidrawImperativeAPI | null;
  apiRef: MutableRefObject<ExcalidrawImperativeAPI | null>;
  store: BoardSessionStore;
  sockRef: MutableRefObject<Socket | null>;
  camera: Camera;
  expectedViewRef: MutableRefObject<View | null>;
  selectionRef: MutableRefObject<string[]>;
  sendingRef: MutableRefObject<{ collected: Collected; clientRequestId: string } | null>;
  boardRev: number | undefined;
  stepIndex: number | null;
  canCurrentEditBoard: () => boolean;
  sendPresenceThrottled: (activity?: ParticipantActivity) => void;
  fitAll: (ms?: number, force?: boolean) => void;
  addMark: (kind: Mark['kind'], rect: Rect, ms: number) => void;
  setView: Dispatch<SetStateAction<View>>;
  say: (text: string) => void;
}

export function useSceneSync({
  api,
  apiRef,
  store,
  sockRef,
  camera,
  expectedViewRef,
  selectionRef,
  sendingRef,
  boardRev,
  stepIndex,
  canCurrentEditBoard,
  sendPresenceThrottled,
  fitAll,
  addMark,
  setView,
  say,
}: UseSceneSyncArgs) {
  const [scene] = useState(() => ({ current: new SceneCache() }));
  const lastApiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const prevVisible = useRef<Set<string> | null>(null);
  const drawnRef = useRef<{ board: Board; step: number | null } | null>(null);
  const lastSceneVersion = useRef('');
  const scanTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragWatchdog = useRef<ReturnType<typeof setTimeout> | null>(null);

  const removeSketchRefs = useCallback((refs: readonly string[] | undefined, extra?: Record<string, string[]>) => {
    const a = apiRef.current;
    if (!a || !refs?.length) return;
    const gone = new Set(refs.flatMap((r) => [r, ...(extra?.[r] ?? [])]));
    const nextEls = a.getSceneElements().filter(
      (el) => !gone.has(el.id) && !('containerId' in el && el.containerId && gone.has(el.containerId)),
    );
    a.updateScene({ elements: nextEls, captureUpdate: CaptureUpdateAction.NEVER });
    lastSceneVersion.current = computeSceneVersion(nextEls);
  }, [apiRef]);

  const syncBoardToCanvas = useCallback((forceRebuild = false) => {
    const a = apiRef.current;
    // Reset canvas bookkeeping whenever Excalidraw remounts (e.g. after a moderated waiting-room gate),
    // so the fresh empty canvas is never misread as "every node deleted".
    if (a !== lastApiRef.current) {
      const hadPrevApi = lastApiRef.current !== null;
      lastApiRef.current = a;
      drawnRef.current = null;
      prevVisible.current = null;
      lastSceneVersion.current = '';
      scene.current = new SceneCache();
      if (scanTimer.current) {
        clearTimeout(scanTimer.current);
        scanTimer.current = null;
      }
      if (hadPrevApi) {
        store.localEditsGuard.discardOverrides([]);
        store.setEdits(null);
        store.setEditConflict(null);
        store.clearRequestId();
        sendingRef.current = null;
      }
      if (a) forceRebuild = true;
    }
    const s = store.getSnapshot();
    const b = s.board;
    if (!a || !b) return;
    if (store.localEditsGuard.isDragging && !forceRebuild) {
      store.localEditsGuard.markPendingSync();
      return;
    }

    const currentEls = a.getSceneElements();

    // H1: Synchronously capture unsent local edits from the previously drawn board BEFORE replacing elements.
    if (!forceRebuild && drawnRef.current && canCurrentEditBoard()) {
      const prevBoard = drawnRef.current.board;
      const prevVis = visibleIds(prevBoard, drawnRef.current.step);
      const captured = collectEditsExcludingPending(
        prevBoard,
        currentEls as unknown as SceneEl[],
        prevVis,
        s.pendingReviews,
      );
      store.localEditsGuard.captureBeforeSync(captured, prevBoard.rev);
    }

    const visible = visibleIds(b, s.stepIndex);
    const allCanvasEls = a.getSceneElementsIncludingDeleted();
    const onCanvas = new Set((store.localEditsGuard.hasRemoved() ? allCanvasEls : currentEls).map((el) => el.id));
    if (forceRebuild || !scene.current.allIn(onCanvas)) scene.current = new SceneCache();
    const els = scene.current.build(b, visible);
    if (els) {
      // Defer replacing a node whose text is currently open in Excalidraw's WYSIWYG editor (H1).
      const appState = a.getAppState() as { editingTextElement?: { id?: string; containerId?: string | null } | null };
      const editingEl = appState.editingTextElement;
      const editingContainerId = editingEl ? (editingEl.containerId ?? editingEl.id ?? null) : null;

      const protectedModel = store.localEditsGuard.protectSceneElements(els, currentEls, editingContainerId);
      const user = currentEls.filter((el) => !isModelElement(el as { id: string; containerId?: string | null }));
      const nextEls = [...protectedModel, ...user] as ExcalidrawElement[];
      a.updateScene({ elements: nextEls, captureUpdate: CaptureUpdateAction.NEVER });
      lastSceneVersion.current = computeSceneVersion(nextEls);
    }
    drawnRef.current = { board: b, step: s.stepIndex };

    const prev = prevVisible.current;
    prevVisible.current = visible;
    if (prev === null) return void fitAll(1, true);
    const added = b.nodes.filter((n) => visible.has(n.id) && !prev.has(n.id));
    for (const n of added.slice(0, 8)) {
      const r = rectOf(b, n.id);
      if (r) addMark('pulse', r, 1800);
    }
    if (s.follow && s.pb.status !== 'playing') fitAll();
  }, [apiRef, store, scene, sendingRef, fitAll, addMark, canCurrentEditBoard]);

  useEffect(() => {
    syncBoardToCanvas();
  }, [api, boardRev, stepIndex, syncBoardToCanvas]);

  const scheduleScan = useCallback((ms = 250) => {
    if (scanTimer.current) clearTimeout(scanTimer.current);
    scanTimer.current = setTimeout(() => {
      scanTimer.current = null;
      const a = apiRef.current;
      const snap = store.getSnapshot();
      const { board: b, stepIndex: si } = snap;
      if (!a || !b || sendingRef.current) return;
      if (!canCurrentEditBoard()) {
        store.setEdits(null);
        return;
      }
      if (drawnRef.current?.board.rev !== b.rev || drawnRef.current.step !== si) {
        return scheduleScan();
      }
      const found = collectEditsExcludingPending(
        b,
        a.getSceneElements() as unknown as SceneEl[],
        visibleIds(b, si),
        snap.pendingReviews,
      );
      store.setEdits(found.count ? found : null, b.rev);
    }, ms);
  }, [apiRef, store, sendingRef, canCurrentEditBoard]);

  const discardConflictingEdits = useCallback(() => {
    const conflict = store.getSnapshot().editConflict;
    store.localEditsGuard.discardOverrides(conflict?.conflictIds ?? []);
    store.setEditConflict(null);
    store.clearRequestId();
    syncBoardToCanvas(true);
    scheduleScan(0);
    say('Discarded conflicting local edits and synced with the board.');
  }, [store, syncBoardToCanvas, scheduleScan, say]);

  const clearDragGuard = useCallback((flushPending: boolean) => {
    if (dragWatchdog.current) {
      clearTimeout(dragWatchdog.current);
      dragWatchdog.current = null;
    }
    if (!store.localEditsGuard.isDragging) return;
    store.localEditsGuard.setDragging(false);
    if (flushPending && store.localEditsGuard.consumePendingSync()) {
      syncBoardToCanvas();
    }
  }, [store, syncBoardToCanvas]);

  // M8: Clear stuck isDragging on window blur or pointercancel so remote patches never freeze.
  useEffect(() => {
    const onAbortDrag = () => clearDragGuard(true);
    window.addEventListener('blur', onAbortDrag);
    window.addEventListener('pointercancel', onAbortDrag);
    return () => {
      window.removeEventListener('blur', onAbortDrag);
      window.removeEventListener('pointercancel', onAbortDrag);
      if (scanTimer.current) clearTimeout(scanTimer.current);
      if (dragWatchdog.current) clearTimeout(dragWatchdog.current);
    };
  }, [clearDragGuard]);

  const onChange = useCallback((
    elements: readonly ExcalidrawElement[],
    s: { scrollX: number; scrollY: number; zoom: { value: number }; selectedElementIds: Readonly<Record<string, boolean>> },
  ) => {
    // H1: Always update view for <Overlay>, only schedule edit scans when element versions actually changed!
    const v: View = { scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value };
    setView((p) => (sameView(p, v) ? p : v));
    if (expectedViewRef.current && !sameView(expectedViewRef.current, v) && store.getSnapshot().follow) {
      camera.cancel();
      store.setFollow(false);
    }

    const ver = computeSceneVersion(elements);
    if (ver !== lastSceneVersion.current) {
      lastSceneVersion.current = ver;
      scheduleScan();
    }

    const picked = elements.filter((el) => s.selectedElementIds[el.id]);
    const byId = picked.length ? new Map(elements.map((e) => [e.id, e])) : null;
    const nextSel = [...new Set(picked.flatMap((el) => {
      const own = el.customData?.sb as string | undefined;
      const parent = 'containerId' in el && el.containerId
        ? (byId?.get(el.containerId)?.customData?.sb as string | undefined)
        : undefined;
      return own ?? parent ?? [];
    }))];
    const changedSel = nextSel.length !== selectionRef.current.length || nextSel.some((x, i) => x !== selectionRef.current[i]);
    selectionRef.current = nextSel;
    if (changedSel) sendPresenceThrottled();
  }, [setView, expectedViewRef, store, camera, scheduleScan, selectionRef, sendPresenceThrottled]);

  const onPointerDown = useCallback(() => {
    camera.cancel();
    store.localEditsGuard.setDragging(true);
    if (dragWatchdog.current) clearTimeout(dragWatchdog.current);
    dragWatchdog.current = setTimeout(() => clearDragGuard(true), DRAG_WATCHDOG_MS);
    if (canCurrentEditBoard()) sendPresenceThrottled('editing');
  }, [camera, store, canCurrentEditBoard, sendPresenceThrottled, clearDragGuard]);

  const onPointerUp = useCallback(() => {
    if (dragWatchdog.current) {
      clearTimeout(dragWatchdog.current);
      dragWatchdog.current = null;
    }
    store.localEditsGuard.setDragging(false);
    sendPresenceThrottled('idle');
    const a = apiRef.current;
    const b = store.getSnapshot().board;
    if (a && b && canCurrentEditBoard()) {
      const moves: { id: string; x: number; y: number }[] = [];
      for (const el of a.getSceneElements()) {
        const id = el.customData?.sb as string | undefined;
        const n = id ? b.nodes.find((x) => x.id === id) : undefined;
        if (n && el.id === `sb-${n.id}` && (Math.abs(el.x - (n.x ?? 0)) > 1 || Math.abs(el.y - (n.y ?? 0)) > 1)) {
          moves.push({ id: n.id, x: el.x, y: el.y });
        }
      }
      if (moves.length) {
        // M8: Record pending moves BEFORE flushing pendingSceneSync so dragged nodes don't snap back!
        store.localEditsGuard.recordPendingMoves(moves);
        store.setFollow(false);
        sockRef.current?.send({ t: 'moved', moves });
      }
    }
    if (store.localEditsGuard.consumePendingSync()) syncBoardToCanvas();
  }, [apiRef, store, sockRef, canCurrentEditBoard, sendPresenceThrottled, syncBoardToCanvas]);

  return {
    drawnRef,
    syncBoardToCanvas,
    scheduleScan,
    removeSketchRefs,
    discardConflictingEdits,
    onChange,
    onPointerDown,
    onPointerUp,
  };
}
