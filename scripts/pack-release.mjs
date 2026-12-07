#!/usr/bin/env node
// Packs the built app (dist, web/dist, production node_modules) for the plugin's launcher, and pins its sha256 in
// plugin/release.json. Usage: npm run build && node scripts/pack-release.mjs <out-dir>
// Then: commit plugin/release.json, push, and attach the tarball to the GitHub release named in it.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = resolve(process.argv[2] ?? join(root, 'release'));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const plugin = JSON.parse(readFileSync(join(root, 'plugin/.claude-plugin/plugin.json'), 'utf8'));
if (plugin.version !== version) throw new Error(`plugin.json version ${plugin.version} != package.json ${version}`);
const portable = JSON.parse(readFileSync(join(root, 'plugin/plugin.json'), 'utf8'));
if (portable.version !== version) throw new Error(`plugin/plugin.json version ${portable.version} != package.json ${version}`);
for (const p of ['dist/cli/index.js', 'dist/daemon/main.js', 'dist/mcp/server.js', 'web/dist/index.html']) if (!existsSync(join(root, p))) throw new Error(`${p} missing: run npm run build`);

const stage = mkdtempSync(join(tmpdir(), 'specboard-pack-'));
for (const f of ['package.json', 'package-lock.json', 'LICENSE', 'README.md']) if (existsSync(join(root, f))) cpSync(join(root, f), join(stage, f));
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage, stdio: 'inherit' });
cpSync(join(root, 'dist'), join(stage, 'dist'), { recursive: true });
cpSync(join(root, 'web/dist'), join(stage, 'web/dist'), { recursive: true });
mkdirSync(out, { recursive: true });
const name = `specboard-app-${version}.tgz`;
const tgz = join(out, name);
execFileSync('tar', ['-czf', tgz, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } }); // no macOS ._ files
rmSync(stage, { recursive: true, force: true });
const sha256 = createHash('sha256').update(readFileSync(tgz)).digest('hex');
const relFile = join(root, 'plugin/release.json');
if (existsSync(relFile) && !process.argv.includes('--force')) {
  const cur = JSON.parse(readFileSync(relFile, 'utf8'));
  // tar output is not byte-reproducible: re-pinning a version whose tarball is already published would break every install
  if (cur.version === version && cur.sha256 !== sha256) throw new Error(`plugin/release.json already pins ${version} to another tarball; bump the version, or pass --force if ${version} was never published`);
}
const rel = { version, url: `https://github.com/vaibhavr4/specboard/releases/download/v${version}/${name}`, sha256 };
writeFileSync(relFile, `${JSON.stringify(rel, null, 2)}\n`);
console.log(`${tgz}\n${JSON.stringify(rel, null, 2)}`);
