// The part of the launcher that fetches and verifies the built app (kept apart so tests can import it).
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export async function ensureApp(rel, home, log = (m) => process.stderr.write(`[specboard] ${m}\n`)) {
  if (!/^\d[0-9a-z.+-]{0,39}$/i.test(rel.version) || !/^[0-9a-f]{64}$/.test(rel.sha256)) throw new Error('release.json is malformed');
  const dir = join(home, 'app', rel.version);
  if (existsSync(join(dir, '.verified'))) return dir;
  mkdirSync(join(home, 'app'), { recursive: true, mode: 0o700 });
  // A verified download is kept until it is unpacked, so a run that is cut short (an MCP connect timeout) is not repeated.
  const cached = join(home, 'app', `.${rel.version}.tgz`);
  let buf = existsSync(cached) ? readFileSync(cached) : undefined;
  if (!buf || sha(buf) !== rel.sha256) {
    log(`downloading specboard ${rel.version} (first run only, about 20 MB)...`);
    const res = await fetch(rel.url, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} from ${rel.url}`);
    buf = Buffer.from(await res.arrayBuffer());
    const got = sha(buf);
    if (got !== rel.sha256) throw new Error(`refusing the download: its sha256 is ${got}, expected ${rel.sha256}`);
    writeFileSync(`${cached}.${process.pid}`, buf);
    renameSync(`${cached}.${process.pid}`, cached);
  }
  const got = rel.sha256;
  const tmp = join(home, 'app', `.${rel.version}.${process.pid}`);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp);
  writeFileSync(join(tmp, 'app.tgz'), buf);
  const tar = spawnSync('tar', ['-xzf', 'app.tgz'], { cwd: tmp, stdio: ['ignore', 'ignore', 'pipe'] });
  if (tar.status !== 0) { rmSync(tmp, { recursive: true, force: true }); throw new Error(`could not unpack: ${tar.stderr}`); }
  rmSync(join(tmp, 'app.tgz'));
  writeFileSync(join(tmp, '.verified'), `${got}\n`);
  if (existsSync(dir) && !existsSync(join(dir, '.verified'))) rmSync(dir, { recursive: true, force: true }); // a half-finished install
  try { renameSync(tmp, dir); } catch { rmSync(tmp, { recursive: true, force: true }); if (!existsSync(join(dir, '.verified'))) throw new Error(`could not install into ${dir}`); } // another launcher won the race
  rmSync(cached, { force: true });
  for (const old of readdirSync(join(home, 'app'))) if (old !== rel.version && !old.startsWith('.')) rmSync(join(home, 'app', old), { recursive: true, force: true }); // earlier versions
  log(`installed into ${dir}`);
  return dir;
}


function sha(buf) { return createHash('sha256').update(buf).digest('hex'); }
