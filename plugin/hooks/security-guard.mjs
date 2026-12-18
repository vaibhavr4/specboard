#!/usr/bin/env node
// Opt-in Claude Code PreToolUse security guard for active specboard multi-user rooms.
// Zero dependencies (Node 20 ESM).
//
// Activation (opt-in so unrelated dev sessions are never disrupted):
//   - Set SPECBOARD_GUARD=1 in the environment, OR
//   - Create <dataDir>/guard.json containing { "enabled": true }.
// Otherwise exits 0 silently.
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const STALE_MS = 10 * 60 * 1000; // 10 minutes: stale active rooms fail-safe to 'ask'

const READ_PATH_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const WRITE_PATH_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const ASK_TOOLS = new Set([
  'Bash',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
]);

// Tight secret-path pattern inspected ONLY against structured path/pattern fields
// (NEVER file contents, old_string/new_string, or git commit messages).
const SECRET_PATH_RE =
  /(?:^|[\\/])(?:\.env(?:\.(?!example$|sample$|template$)[^\\/\s]+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.[^\\/\s]+)?|\.ssh(?:[\\/].*)?|auth\.json|\.aws[\\/]credentials|\.git-credentials|credentials\.json|\.npmrc|\.netrc|\.pypirc|\.kube[\\/]config|\.config[\\/]gh[\\/]hosts\.yml|\.docker[\\/]config\.json|\.pgpass|[^\\/]+\.pem|[^\\/]+\.key)$/i;

const SHARE_CMD_RE = /\bspecboard\s+(?:share|invite)\b|\/api\/rooms\/[^\s/]+\/(?:share|invites)\b/i;

function resolveDataDir() {
  return process.env.SPECBOARD_HOME || process.env.SPECBOARD_DIR || join(homedir(), '.specboard');
}

function isGuardEnabled(baseDir) {
  if (process.env.SPECBOARD_GUARD === '1') return true;
  if (process.env.SPECBOARD_GUARD === '0') return false;
  try {
    const raw = readFileSync(join(baseDir, 'guard.json'), 'utf8');
    const cfg = JSON.parse(raw);
    return Boolean(cfg && typeof cfg === 'object' && cfg.enabled === true);
  } catch {
    return false;
  }
}

function readActiveRoomsState(baseDir) {
  const statePath = join(baseDir, 'active-rooms.json');
  let stat;
  try {
    stat = statSync(statePath);
  } catch {
    return { active: false, stale: false, tainted: false };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    // Existing but unreadable/corrupt active-rooms.json while guard is opted in: fail-safe to stale/ask.
    return { active: true, stale: true, tainted: false };
  }

  if (!data || typeof data !== 'object') {
    return { active: false, stale: false, tainted: false };
  }

  const count =
    typeof data.activeSharedRooms === 'number'
      ? data.activeSharedRooms
      : Array.isArray(data.rooms)
        ? data.rooms.length
        : Array.isArray(data.boards)
          ? data.boards.length
          : 0;

  if (count <= 0) {
    return { active: false, stale: false, tainted: false };
  }

  let updatedAt = stat.mtimeMs;
  if (typeof data.updatedAt === 'number' && Number.isFinite(data.updatedAt)) {
    updatedAt = data.updatedAt;
  } else if (typeof data.updatedAt === 'string') {
    const parsed = Date.parse(data.updatedAt);
    if (Number.isFinite(parsed)) updatedAt = parsed;
  } else if (typeof data.ts === 'number' && Number.isFinite(data.ts)) {
    updatedAt = data.ts;
  }

  const stale = !Number.isFinite(updatedAt) || Date.now() - updatedAt > STALE_MS;
  const tainted = data.taintedByRemoteInput === true;
  return { active: true, stale, tainted };
}

function inspectPathFields(toolName, toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return null;
  let candidates = [];
  if (READ_PATH_TOOLS.has(toolName)) {
    candidates = [toolInput.file_path, toolInput.path, toolInput.pattern, toolInput.glob];
  } else if (WRITE_PATH_TOOLS.has(toolName)) {
    candidates = [toolInput.file_path, toolInput.notebook_path, toolInput.path];
  } else if (toolName.startsWith('mcp__')) {
    candidates = [toolInput.file_path, toolInput.path, toolInput.uri, toolInput.target];
  } else {
    return null;
  }

  for (const field of candidates) {
    if (typeof field !== 'string') continue;
    const trimmed = field.trim();
    if (!trimmed) continue;
    const m = SECRET_PATH_RE.exec(trimmed);
    if (m) return m[0].replace(/^[\\/]/, '');
  }
  return null;
}

function emitDecision(permissionDecision, permissionDecisionReason) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision,
        permissionDecisionReason,
      },
    })}\n`,
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const baseDir = resolveDataDir();
  if (!isGuardEnabled(baseDir)) return;

  const roomState = readActiveRoomsState(baseDir);
  if (!roomState.active) return;

  const raw = await readStdin();
  if (!raw.trim()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const toolName = typeof payload?.tool_name === 'string' ? payload.tool_name : '';
  const toolInput = payload?.tool_input;

  // Never gate specboard's own MCP tools (direct server prefix or installed plugin prefix).
  if (!toolName || toolName.startsWith('mcp__specboard__') || toolName.startsWith('mcp__plugin_specboard_specboard__')) return;

  // Always block secret path reads/writes/globs while any room is actively shared.
  const secretHit = inspectPathFields(toolName, toolInput);
  if (secretHit) {
    emitDecision(
      'deny',
      `[specboard] Active multi-user room — blocked access to sensitive path (${secretHit}).`,
    );
    return;
  }

  // Always ask before minting/sharing room links via Bash while a room is active (even before taint).
  if (toolName === 'Bash' && typeof toolInput?.command === 'string' && SHARE_CMD_RE.test(toolInput.command)) {
    emitDecision(
      'ask',
      '[specboard] Active multi-user room — confirm before running specboard share/invite (links contain #k= room keys).',
    );
    return;
  }

  // High-friction gating activates once remote input has arrived (tainted) or if active-rooms.json is stale (>10m).
  if (roomState.tainted || roomState.stale) {
    const isExternalMcp = toolName.startsWith('mcp__');
    if (ASK_TOOLS.has(toolName) || isExternalMcp) {
      const reason = roomState.tainted
        ? `[specboard] Shared room received remote input — confirm before running ${toolName}.`
        : `[specboard] Shared room state file is stale (>10m) — confirm before running ${toolName}.`;
      emitDecision('ask', reason);
    }
  }
}

main().catch(() => {
  process.exitCode = 0;
});
