import { CaptureUpdateAction } from '@excalidraw/excalidraw';
import type { Collaborator, ExcalidrawImperativeAPI, SocketId } from '@excalidraw/excalidraw/types';
import type { ParticipantActivity, PresenceUpdate } from '@shared/protocol';
import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { Socket } from '../net';
import type { BoardSessionStore } from './session';

const PRESENCE_THROTTLE_MS = 75;
const POINTER_IDLE_CLEAR_MS = 3000;

export interface PresenceHandle {
  onPointerUpdate: (payload: { pointer: { x: number; y: number; tool: 'pointer' | 'laser' } }) => void;
  onPointerLeave: () => void;
  sendPresenceThrottled: (activityOverride?: ParticipantActivity) => void;
}

/**
 * Manages multi-user presence outside React state:
 * - rAF-coalesced (<= 60/s) Excalidraw collaborator updates with Host-authenticated roster name/color resolution.
 * - Initial flush of existing PresenceMap as soon as Excalidraw API mounts.
 * - 75 ms leading+trailing outbound throttle with pointer clearing on pointerleave, blur, tab hide,
 *   typing/dictating, and 3 s pointer idle (eliminating ghost cursors).
 */
export function usePresence(
  api: ExcalidrawImperativeAPI | null,
  store: BoardSessionStore,
  sockRef: MutableRefObject<Socket | null>,
  selectionRef: MutableRefObject<string[]>,
): PresenceHandle {
  const lastPresenceAt = useRef(0);
  const presenceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idlePointerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPointer = useRef<{ x: number; y: number; tool: 'pointer' | 'laser' } | null>(null);
  const lastActivity = useRef<ParticipantActivity>('idle');

  // Inbound presence -> Excalidraw collaborators, coalesced via requestAnimationFrame.
  useEffect(() => {
    if (!api) return;
    let rafId: number | null = null;
    let dirty = false;
    let lastSig = '';

    const buildAndFlush = (presenceMap: ReadonlyMap<string, PresenceUpdate>) => {
      const snap = store.getSnapshot();
      const selfId = snap.me?.id;
      const rosterById = new Map(
        snap.participants
          .filter((p) => p.connected && p.id !== selfId)
          .map((p) => [p.id, p] as const),
      );

      const collaborators = new Map<SocketId, Collaborator>();
      const sigParts: string[] = [];

      for (const [uid, p] of presenceMap) {
        // Strictly resolve identity from Host-authenticated roster; drop unknown peerIds.
        const member = rosterById.get(uid) ?? rosterById.get(`p_${uid}`);
        if (!member) continue;

        const selectedElementIds: Record<string, true> = {};
        if (p.selected) {
          for (const sbId of p.selected) selectedElementIds[`sb-${sbId}`] = true;
        }
        const ptr = p.pointer
          ? { x: p.pointer.x, y: p.pointer.y, tool: p.pointer.tool ?? ('pointer' as const), renderCursor: true }
          : undefined;

        collaborators.set(member.id as SocketId, {
          id: member.id,
          socketId: member.id as SocketId,
          username: member.name,
          color: { background: member.color, stroke: member.color },
          ...(ptr ? { pointer: ptr } : {}),
          ...(p.selected?.length ? { selectedElementIds } : {}),
        });

        sigParts.push(
          `${member.id}|${member.name}|${member.color}|${ptr ? `${Math.round(ptr.x)},${Math.round(ptr.y)},${ptr.tool}` : ''}|${p.selected?.join(',') ?? ''}`,
        );
      }

      const sig = sigParts.join(';');
      if (sig === lastSig) return;
      lastSig = sig;
      api.updateScene({ collaborators, captureUpdate: CaptureUpdateAction.NEVER });
    };

    const scheduleFlush = () => {
      dirty = true;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!dirty) return;
        dirty = false;
        buildAndFlush(store.presence);
      });
    };

    const unsubscribe = store.subscribePresence(() => {
      scheduleFlush();
    });

    // Flush any presence entries already received before Excalidraw mounted (e.g. leaving Waiting Room).
    if (store.presence.size > 0) {
      scheduleFlush();
    }

    return () => {
      unsubscribe();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [api, store]);

  const flushPresence = useCallback((activityOverride?: ParticipantActivity) => {
    if (!store.isMultiUser()) return;
    const act = activityOverride ?? lastActivity.current;
    lastActivity.current = act;
    lastPresenceAt.current = performance.now();
    sockRef.current?.sendPresence({
      pointer: pendingPointer.current,
      selected: selectionRef.current.slice(0, 30),
      activity: act,
    });
  }, [store, sockRef, selectionRef]);

  const sendPresenceThrottled = useCallback((activityOverride?: ParticipantActivity) => {
    if (!store.isMultiUser()) return;
    if (activityOverride !== undefined) {
      lastActivity.current = activityOverride;
      if (activityOverride === 'typing' || activityOverride === 'dictating') {
        pendingPointer.current = null;
        if (idlePointerTimer.current) {
          clearTimeout(idlePointerTimer.current);
          idlePointerTimer.current = null;
        }
      }
    }
    const elapsed = performance.now() - lastPresenceAt.current;
    if (elapsed >= PRESENCE_THROTTLE_MS) {
      if (presenceTimer.current) {
        clearTimeout(presenceTimer.current);
        presenceTimer.current = null;
      }
      flushPresence();
      return;
    }
    if (!presenceTimer.current) {
      presenceTimer.current = setTimeout(() => {
        presenceTimer.current = null;
        flushPresence();
      }, PRESENCE_THROTTLE_MS - elapsed);
    }
  }, [store, flushPresence]);

  const clearPointerNow = useCallback((resetIdleActivity = false) => {
    if (idlePointerTimer.current) {
      clearTimeout(idlePointerTimer.current);
      idlePointerTimer.current = null;
    }
    const hadPointer = pendingPointer.current !== null;
    pendingPointer.current = null;
    if (resetIdleActivity) lastActivity.current = 'idle';
    if (hadPointer || resetIdleActivity) {
      if (presenceTimer.current) {
        clearTimeout(presenceTimer.current);
        presenceTimer.current = null;
      }
      flushPresence(resetIdleActivity ? 'idle' : undefined);
    }
  }, [flushPresence]);

  const onPointerUpdate = useCallback((payload: { pointer: { x: number; y: number; tool: 'pointer' | 'laser' } }) => {
    pendingPointer.current = { x: payload.pointer.x, y: payload.pointer.y, tool: payload.pointer.tool };
    if (idlePointerTimer.current) clearTimeout(idlePointerTimer.current);
    idlePointerTimer.current = setTimeout(() => {
      idlePointerTimer.current = null;
      clearPointerNow(false);
    }, POINTER_IDLE_CLEAR_MS);
    sendPresenceThrottled();
  }, [sendPresenceThrottled, clearPointerNow]);

  const onPointerLeave = useCallback(() => {
    clearPointerNow(false);
  }, [clearPointerNow]);

  // Clear ghost cursor when window blurs or tab becomes hidden.
  useEffect(() => {
    const onBlur = () => clearPointerNow(true);
    const onVis = () => {
      if (document.visibilityState !== 'visible') clearPointerNow(true);
    };
    window.addEventListener('blur', onBlur);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
      if (presenceTimer.current) clearTimeout(presenceTimer.current);
      if (idlePointerTimer.current) clearTimeout(idlePointerTimer.current);
    };
  }, [clearPointerNow]);

  return { onPointerUpdate, onPointerLeave, sendPresenceThrottled };
}
