// Daemon entry point: `node dist/daemon/main.js` (normally started via `specboard daemon start`).
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, port } from './config.js';
import { cleanSecret, loadToken } from './security.js';
import { startDaemon } from './server.js';
import { loadVoice } from './voice.js';

const dir = dataDir();
const here = dirname(fileURLToPath(import.meta.url));
const webhookUrl = process.env.SPECBOARD_WEBHOOK_URL;
if (webhookUrl) {
  try { new URL(webhookUrl); } catch { throw new Error('SPECBOARD_WEBHOOK_URL is not a valid URL'); } // fail fast, never echo the value
}
const webhookToken = cleanSecret('SPECBOARD_WEBHOOK_TOKEN', process.env.SPECBOARD_WEBHOOK_TOKEN);

const daemon = await startDaemon({
  dataDir: dir,
  port: port(),
  token: loadToken(dir),
  voice: loadVoice(process.env, dir),
  webRoot: process.env.SPECBOARD_WEB_ROOT ?? resolve(here, '../../web/dist'),
  webhook: webhookUrl ? { url: webhookUrl, token: webhookToken } : undefined,
  devOrigin: process.env.SPECBOARD_DEV_ORIGIN,
  relayUrl: process.env.SPECBOARD_RELAY_URL,
});

const info = join(dir, 'daemon.json');
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(info, JSON.stringify({ port: daemon.port, pid: process.pid, started: Date.now() }), { mode: 0o600 });
chmodSync(info, 0o600);
console.error(`[specboard] daemon listening on http://127.0.0.1:${daemon.port} (data: ${dir})`);

// One bad request or board must never take the daemon (and the user's last edits) down with it.
process.on('uncaughtException', (e) => {
  console.error('[specboard] fatal:', e.name, e.message);
  try { daemon.store.flush(); } catch { /* best effort */ }
  rmSync(info, { force: true });
  process.exit(1);
});
process.on('unhandledRejection', (e) => console.error('[specboard] unhandled rejection:', e instanceof Error ? e.name : typeof e));

const stop = () => { rmSync(info, { force: true }); void daemon.close().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
