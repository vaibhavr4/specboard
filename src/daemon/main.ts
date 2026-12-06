// Daemon entry point: `node dist/daemon/main.js` (normally started via `specboard daemon start`).
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir, port } from './config.js';
import { loadToken } from './security.js';
import { startDaemon } from './server.js';
import { voiceFromEnv } from './voice.js';

const dir = dataDir();
const here = dirname(fileURLToPath(import.meta.url));
const webhookUrl = process.env.SPECBOARD_WEBHOOK_URL;
if (webhookUrl) new URL(webhookUrl); // fail fast on a bad URL

const daemon = await startDaemon({
  dataDir: dir,
  port: port(),
  token: loadToken(dir),
  voice: voiceFromEnv(process.env),
  webRoot: process.env.SPECBOARD_WEB_ROOT ?? resolve(here, '../../web/dist'),
  webhook: webhookUrl ? { url: webhookUrl, token: process.env.SPECBOARD_WEBHOOK_TOKEN } : undefined,
  devOrigin: process.env.SPECBOARD_DEV_ORIGIN,
});

const info = join(dir, 'daemon.json');
mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(info, JSON.stringify({ port: daemon.port, pid: process.pid, started: Date.now() }), { mode: 0o600 });
chmodSync(info, 0o600);
console.error(`[specboard] daemon listening on http://127.0.0.1:${daemon.port} (data: ${dir})`);

const stop = () => { rmSync(info, { force: true }); void daemon.close().finally(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
