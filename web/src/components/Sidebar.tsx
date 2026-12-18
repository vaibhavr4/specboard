import { useEffect, useRef, type KeyboardEvent } from 'react';
import type {
  ActorRef,
  AgentStatus,
  Board,
  PendingInboxItem,
  Role,
  TeamMessage,
  WaitingKnock,
} from '@shared/protocol';

export type SidebarTab = 'stage' | 'team' | 'inbox';

export function formatAgentBanner(
  status: AgentStatus,
  hostReconnecting: boolean,
  standby: boolean,
  localSince?: number,
): { label: string; tone: string } | null {
  if (hostReconnecting) return { label: 'Host reconnecting…', tone: 'warn' };
  if (standby || status.state === 'standby') return { label: 'Agent paused (Human Discussion)', tone: 'muted' };
  const who = status.addressing?.length ? ` about ${status.addressing.join(' & ')}` : '';
  const sinceMs = localSince ?? status.since;
  const elapsed = Math.max(1, Math.floor((Date.now() - sinceMs) / 1000));
  switch (status.state) {
    case 'batching':
      return { label: `Collecting questions…${status.queuedCount ? ` (${status.queuedCount})` : ''}`, tone: 'info' };
    case 'thinking':
      return { label: `Agent thinking${who} (${elapsed}s)…`, tone: 'info' };
    case 'working':
      return { label: 'Updating diagram…', tone: 'info' };
    case 'speaking':
      return { label: status.addressing?.length ? `Agent answering ${status.addressing.join(' & ')}` : 'Agent speaking', tone: 'ok' };
    case 'listening':
      return { label: 'Agent listening', tone: 'ok' };
    case 'idle':
      return { label: 'Agent listening', tone: 'muted' };
  }
}

export interface SidebarProps {
  multiUser: boolean;
  mobileDrawerOpen: boolean;
  sidebarTab: SidebarTab;
  showInboxTab: boolean;
  unreadTeam: number;
  inboxCount: number;
  board: Board | null;
  me: ActorRef | null;
  isViewer: boolean;
  teamChat: TeamMessage[];
  knocks: WaitingKnock[];
  inbox: PendingInboxItem[];
  onSelectTab: (tab: SidebarTab) => void;
  onCloseMobileDrawer: () => void;
  onEscalateChat: (messageId: number) => void;
  onKnockAction: (knockId: string, action: 'admit' | 'deny', role?: Role) => void;
  onInboxAction: (action: 'approve' | 'approve_all' | 'drop', itemId?: string) => void;
}

export function Sidebar({
  multiUser,
  mobileDrawerOpen,
  sidebarTab,
  showInboxTab,
  unreadTeam,
  inboxCount,
  board,
  me,
  isViewer,
  teamChat,
  knocks,
  inbox,
  onSelectTab,
  onCloseMobileDrawer,
  onEscalateChat,
  onKnockAction,
  onInboxAction,
}: SidebarProps) {
  // Close mobile drawer on Escape (L2).
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseMobileDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileDrawerOpen, onCloseMobileDrawer]);

  const availableTabs: SidebarTab[] = showInboxTab ? ['stage', 'team', 'inbox'] : ['stage', 'team'];

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const curIdx = availableTabs.indexOf(sidebarTab);
    if (curIdx < 0) return;
    const delta = e.key === 'ArrowRight' ? 1 : -1;
    const nextTab = availableTabs[(curIdx + delta + availableTabs.length) % availableTabs.length]!;
    onSelectTab(nextTab);
    document.getElementById(`sb-tab-${nextTab}`)?.focus();
  };

  return (
    <>
      {mobileDrawerOpen && (
        <div
          className="drawer-backdrop"
          aria-hidden="true"
          onClick={onCloseMobileDrawer}
        />
      )}
      <aside
        className={`transcript${mobileDrawerOpen ? ' open' : ''}`}
        aria-label={multiUser ? 'Room sidebar' : 'Transcript'}
      >
        {!multiUser ? (
          <>
            <div className="drawer-head">
              <h2>Transcript</h2>
              <button
                type="button"
                className="btn ghost icon-close drawer-close-btn"
                aria-label="Close sidebar"
                onClick={onCloseMobileDrawer}
              >
                ✕
              </button>
            </div>
            <StageLog board={board} me={me} multiUser={false} />
          </>
        ) : (
          <>
            <div className="side-tabs-bar">
              <div className="side-tabs" role="tablist" aria-label="Room panes" onKeyDown={handleTabKeyDown}>
                <button
                  id="sb-tab-stage"
                  type="button"
                  role="tab"
                  aria-selected={sidebarTab === 'stage'}
                  aria-controls="sb-panel-stage"
                  tabIndex={sidebarTab === 'stage' ? 0 : -1}
                  className={sidebarTab === 'stage' ? 'on' : ''}
                  onClick={() => onSelectTab('stage')}
                >
                  Stage &amp; AI
                </button>
                <button
                  id="sb-tab-team"
                  type="button"
                  role="tab"
                  aria-selected={sidebarTab === 'team'}
                  aria-controls="sb-panel-team"
                  tabIndex={sidebarTab === 'team' ? 0 : -1}
                  className={sidebarTab === 'team' ? 'on' : ''}
                  onClick={() => onSelectTab('team')}
                >
                  Team Chat
                  {unreadTeam > 0 && <span className="tab-badge">{unreadTeam}</span>}
                </button>
                {showInboxTab && (
                  <button
                    id="sb-tab-inbox"
                    type="button"
                    role="tab"
                    aria-selected={sidebarTab === 'inbox'}
                    aria-controls="sb-panel-inbox"
                    tabIndex={sidebarTab === 'inbox' ? 0 : -1}
                    className={sidebarTab === 'inbox' ? 'on' : ''}
                    onClick={() => onSelectTab('inbox')}
                  >
                    Inbox
                    {inboxCount > 0 && <span className="tab-badge warn">{inboxCount}</span>}
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn ghost icon-close drawer-close-btn"
                aria-label="Close sidebar"
                onClick={onCloseMobileDrawer}
              >
                ✕
              </button>
            </div>

            {sidebarTab === 'stage' && (
              <div id="sb-panel-stage" role="tabpanel" aria-labelledby="sb-tab-stage" className="tab-panel">
                <StageLog board={board} me={me} multiUser />
              </div>
            )}
            {sidebarTab === 'team' && (
              <div id="sb-panel-team" role="tabpanel" aria-labelledby="sb-tab-team" className="tab-panel">
                <TeamChatPane
                  messages={teamChat}
                  me={me}
                  canEscalate={!isViewer}
                  onEscalate={onEscalateChat}
                />
              </div>
            )}
            {sidebarTab === 'inbox' && showInboxTab && (
              <div id="sb-panel-inbox" role="tabpanel" aria-labelledby="sb-tab-inbox" className="tab-panel">
                <HostInboxPane
                  knocks={knocks}
                  items={inbox}
                  onKnockAction={onKnockAction}
                  onInboxAction={onInboxAction}
                />
              </div>
            )}
          </>
        )}
      </aside>
    </>
  );
}

function StageLog({ board, me, multiUser }: { board: Board | null; me: ActorRef | null; multiUser: boolean }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [board?.log.at(-1)?.id]);
  if (!board?.log.length) return <p className="muted">Narration and questions appear here as the presentation runs.</p>;
  return (
    <div className="log">
      {board.log.map((l) => {
        const actor = l.actor;
        const isSelf = !actor || (me && actor.id === me.id);
        return (
          <div key={l.id} className={`msg ${l.role}`}>
            <div className="msg-head">
              {l.role === 'user' ? (
                <>
                  {multiUser && actor?.color && <span className="who-dot" style={{ background: actor.color }} />}
                  <span className="who">
                    {multiUser && actor
                      ? `${actor.name}${isSelf ? ' (you)' : ''}${l.via === 'voice' ? ' · voice' : ''}`
                      : (l.via === 'voice' ? 'You (voice)' : 'You')}
                  </span>
                  {multiUser && actor && <span className={`role-tag ${actor.role}`}>{actor.role}</span>}
                </>
              ) : (
                <>
                  <span className="who">Agent</span>
                  {l.to && l.to.length > 0 && (
                    <span className="to-badges">
                      {l.to.map((name) => <span key={name} className="to-tag">@{name}</span>)}
                    </span>
                  )}
                </>
              )}
            </div>
            <p>{l.text}</p>
          </div>
        );
      })}
      <div ref={end} />
    </div>
  );
}

function TeamChatPane({
  messages,
  me,
  canEscalate,
  onEscalate,
}: {
  messages: TeamMessage[];
  me: ActorRef | null;
  canEscalate: boolean;
  onEscalate: (messageId: number) => void;
}) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [messages.at(-1)?.id]);
  return (
    <div className="team-pane">
      <div className="pane-banner">Humans only · 0 AI tokens</div>
      {!messages.length ? (
        <p className="muted">Discuss trade-offs with teammates here. The agent never sees this chat unless you click “Ask AI ↗”.</p>
      ) : (
        <div className="log">
          {messages.map((m) => {
            const isSelf = me && m.actor.id === me.id;
            return (
              <div key={m.id} className="msg team-msg">
                <div className="msg-head">
                  {m.actor.color && <span className="who-dot" style={{ background: m.actor.color }} />}
                  <span className="who">{m.actor.name}{isSelf ? ' (you)' : ''}</span>
                  <span className={`role-tag ${m.actor.role}`}>{m.actor.role}</span>
                  {canEscalate && (
                    <button
                      type="button"
                      className={`escalate-btn${m.escalated ? ' done' : ''}`}
                      disabled={!!m.escalated}
                      onClick={() => onEscalate(m.id)}
                      title={m.escalated ? 'Already sent to AI' : 'Promote this message to an Ask AI question'}
                    >
                      {m.escalated ? 'Asked AI ✓' : 'Ask AI ↗'}
                    </button>
                  )}
                </div>
                <p>{m.text}</p>
              </div>
            );
          })}
          <div ref={end} />
        </div>
      )}
    </div>
  );
}

function HostInboxPane({
  knocks,
  items,
  onKnockAction,
  onInboxAction,
}: {
  knocks: WaitingKnock[];
  items: PendingInboxItem[];
  onKnockAction: (knockId: string, action: 'admit' | 'deny', role?: Role) => void;
  onInboxAction: (action: 'approve' | 'approve_all' | 'drop', itemId?: string) => void;
}) {
  if (!knocks.length && !items.length) {
    return (
      <div className="inbox-pane">
        <div className="pane-banner">Moderated triage · Host only</div>
        <p className="muted">No guests waiting and no pending questions or board edits.</p>
      </div>
    );
  }
  return (
    <div className="inbox-pane">
      <div className="pane-banner">Moderated triage · Host only</div>
      <div className="log">
        {knocks.length > 0 && (
          <div className="inbox-sec">
            <div className="inbox-sec-head">Waiting room ({knocks.length})</div>
            {knocks.map((k) => (
              <div key={k.knockId} className="inbox-card">
                <div className="inbox-card-head">
                  <b>{k.name}</b>
                  <span className={`role-tag ${k.requestedRole}`}>invite: {k.requestedRole}</span>
                </div>
                <div className="inbox-actions">
                  <button
                    type="button"
                    className={`btn ghost sm${k.requestedRole === 'editor' ? ' on' : ''}`}
                    onClick={() => onKnockAction(k.knockId, 'admit', 'editor')}
                  >
                    Admit Editor
                  </button>
                  <button
                    type="button"
                    className={`btn ghost sm${k.requestedRole === 'commenter' ? ' on' : ''}`}
                    onClick={() => onKnockAction(k.knockId, 'admit', 'commenter')}
                  >
                    Commenter
                  </button>
                  <button
                    type="button"
                    className={`btn ghost sm${k.requestedRole === 'viewer' ? ' on' : ''}`}
                    onClick={() => onKnockAction(k.knockId, 'admit', 'viewer')}
                  >
                    Viewer
                  </button>
                  <button type="button" className="btn cancel sm" onClick={() => onKnockAction(k.knockId, 'deny')}>Deny</button>
                </div>
              </div>
            ))}
          </div>
        )}

        {items.length > 0 && (
          <div className="inbox-sec">
            <div className="inbox-sec-head">
              <span>Pending for AI ({items.length})</span>
              {items.length > 1 && (
                <button type="button" className="btn send sm" onClick={() => onInboxAction('approve_all')}>
                  Forward All
                </button>
              )}
            </div>
            {items.map((item) => (
              <div key={item.id} className="inbox-card">
                <div className="inbox-card-head">
                  {item.actor.color && <span className="who-dot" style={{ background: item.actor.color }} />}
                  <b>{item.actor.name}</b>
                  <span className={`role-tag ${item.actor.role}`}>{item.actor.role}</span>
                  <span className="kind-tag">{item.kind === 'board_edits' ? 'edits' : 'question'}</span>
                  {item.strippedHidden !== undefined && item.strippedHidden > 0 && (
                    <span
                      className="warn-tag"
                      title="Invisible/hidden Unicode control characters were stripped from this guest input"
                    >
                      {item.strippedHidden} hidden char{item.strippedHidden === 1 ? '' : 's'} stripped
                    </span>
                  )}
                </div>
                {item.kind === 'question' ? (
                  <p className="inbox-text">{item.text}</p>
                ) : (
                  <p className="inbox-text">
                    {item.summary ?? 'Board edits'}
                    {item.note ? ` — “${item.note}”` : ''}
                  </p>
                )}
                {item.lastError && (
                  <div className="inbox-error" role="alert">
                    {item.lastError}
                  </div>
                )}
                <div className="inbox-actions">
                  <button type="button" className="btn send sm" onClick={() => onInboxAction('approve', item.id)}>Forward to AI</button>
                  <button type="button" className="btn cancel sm" onClick={() => onInboxAction('drop', item.id)}>Drop</button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
