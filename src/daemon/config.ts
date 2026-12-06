import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_PORT = 4777;
export const VERSION = '0.1.0';

export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.SPECBOARD_HOME ?? join(homedir(), '.specboard');
}
export function port(env: NodeJS.ProcessEnv = process.env): number {
  const p = Number(env.SPECBOARD_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`invalid SPECBOARD_PORT '${env.SPECBOARD_PORT}'`);
  return p;
}
