#!/usr/bin/env node
// Runs specboard from the plugin. The built app is not in git (about 20 MB): on first use it is downloaded from the
// GitHub release named in release.json, checked against the sha256 pinned there (a swapped file is refused), and
// unpacked into ~/.specboard/app/<version>. Later runs start at once. Progress goes to stderr: stdout may be MCP.
// `--prefetch` only fetches (the plugin runs it at session start, so the MCP server need not wait for a download).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureApp } from './app.mjs';

try {
  const rel = JSON.parse(readFileSync(new URL('./release.json', import.meta.url), 'utf8'));
  const home = process.env.SPECBOARD_HOME ?? join(homedir(), '.specboard');
  const dir = await ensureApp(rel, home);
  if (process.argv[2] !== '--prefetch') {
    const cli = join(dir, 'dist', 'cli', 'index.js');
    process.argv = [process.argv[0], cli, ...process.argv.slice(2)];
    await import(pathToFileURL(cli).href);
  }
} catch (e) {
  process.stderr.write(`[specboard] ${e.message}\n`);
  process.exit(1);
}
