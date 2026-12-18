// Known-pattern + runtime-secret outbound DLP scanner for shared multi-user rooms.
// Best-effort defense-in-depth layer that blocks live runtime secrets, PEM private keys, database
// credentials, and unambiguous provider token prefixes from being published onto a shared board.
// Intentionally avoids generic high-entropy or JWT heuristics so engineers can present auth/API specs.
import type { Board } from '../shared/protocol.js';
import { sanitizeText } from './sanitize.js';

export interface DlpMatch {
  ruleClass: string;
}

const DETERMINISTIC_PATTERNS: readonly { ruleClass: string; re: RegExp }[] = [
  { ruleClass: 'private_key_pem', re: /-----BEGIN\s*[A-Z0-9\s]*PRIVATE\s*KEY(?:\s*BLOCK)?-----/ },
  { ruleClass: 'anthropic_api_key', re: /(?:^|[^A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}/ },
  { ruleClass: 'openai_api_key', re: /(?:^|[^A-Za-z0-9])sk-(?:(?:proj|svcacct|live)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{40,})/ },
  { ruleClass: 'github_token', re: /(?:^|[^A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { ruleClass: 'gitlab_token', re: /(?:^|[^A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/ },
  { ruleClass: 'stripe_key', re: /(?:^|[^A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{20,}/ },
  { ruleClass: 'aws_access_key', re: /(?:^|[^A-Za-z0-9])(?:AKIA|ASIA)(?=[0-9A-Z]*\d)[0-9A-Z]{16}(?:$|[^A-Za-z0-9])/ },
  { ruleClass: 'google_api_key', re: /(?:^|[^A-Za-z0-9])AIza[0-9A-Za-z_-]{35}(?:$|[^A-Za-z0-9_-])/ },
  { ruleClass: 'slack_token', re: /(?:^|[^A-Za-z0-9])(?:xox[baprs]-[0-9A-Za-z-]{16,}|xapp-[0-9]-[A-Za-z0-9-]+-[0-9]+-[A-Za-z0-9]+)/ },
  { ruleClass: 'npm_token', re: /(?:^|[^A-Za-z0-9])npm_[A-Za-z0-9]{30,}/ },
  { ruleClass: 'huggingface_token', re: /(?:^|[^A-Za-z0-9])hf_[A-Za-z0-9]{25,}/ },
  { ruleClass: 'sendgrid_key', re: /(?:^|[^A-Za-z0-9])SG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/ },
  { ruleClass: 'db_connection_uri', re: /(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^/\s:@]+:[^/\s@]{4,}@[^\s/]+/i },
];

const EXAMPLE_ALLOWLIST = [
  'AKIAIOSFODNN7EXAMPLE',
  'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
];

const BASE64_CHUNK_RE = /[A-Za-z0-9+/_-]{36,}={0,2}/g;

function stripExamples(text: string): string {
  let out = text;
  for (const ex of EXAMPLE_ALLOWLIST) out = out.replaceAll(ex, '');
  return out;
}

function tryDecodeBase64Candidates(text: string): string[] {
  const decoded: string[] = [];
  let matches = 0;
  for (const m of text.matchAll(BASE64_CHUNK_RE)) {
    if (++matches > 16) break;
    const raw = m[0];
    if (raw.length > 4096) continue;
    try {
      const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
      const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
      const buf = Buffer.from(normalized + pad, 'base64');
      if (buf.length < 16) continue;
      const str = buf.toString('utf8');
      // Only inspect plausible text decodings (majority printable ASCII/UTF-8)
      let printable = 0;
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if ((c >= 0x20 && c <= 0x7e) || c === 0x0a || c === 0x0d || c === 0x09) printable++;
      }
      if (printable / str.length >= 0.8) decoded.push(str);
    } catch { /* ignore invalid base64 */ }
  }
  return decoded;
}

function matchText(text: string, secrets: string[]): DlpMatch | null {
  if (!text) return null;
  for (const secret of secrets) {
    if (text.includes(secret)) return { ruleClass: 'runtime_secret' };
  }
  const cleaned = stripExamples(text);
  for (const { ruleClass, re } of DETERMINISTIC_PATTERNS) {
    if (re.test(cleaned)) return { ruleClass };
  }
  return null;
}

export class OutboundDlp {
  private runtimeSecrets: () => string[];

  constructor(runtimeSecrets: () => string[]) {
    this.runtimeSecrets = runtimeSecrets;
  }

  /** Scan a list of outbound strings. Returns the first matching rule class or null if clean. */
  scanStrings(strings: Iterable<string>): DlpMatch | null {
    const secrets = this.runtimeSecrets().filter((s) => s.length >= 12);
    const normalizedList: string[] = [];

    for (const raw of strings) {
      if (!raw) continue;
      // 1. Check raw text directly first (catches exact runtime secrets before any transform)
      const direct = matchText(raw, secrets);
      if (direct) return direct;

      // 2. Normalize Unicode & strip hidden/bidi/zero-width characters
      const sanitized = sanitizeText(raw, 65_536);
      normalizedList.push(sanitized);
      if (sanitized !== raw) {
        const m = matchText(sanitized, secrets);
        if (m) return m;
      }

      // 3. Check whitespace-stripped copy (catches newline/space-split tokens inside one field)
      const compact = sanitized.replace(/\s+/g, '');
      if (compact !== sanitized) {
        const m = matchText(compact, secrets);
        if (m) return m;
      }

      // 4. Inspect base64-encoded chunks (catches base64-wrapped keys/secrets)
      for (const decoded of tryDecodeBase64Candidates(sanitized)) {
        const m = matchText(sanitizeText(decoded, 16_384), secrets);
        if (m) return m;
      }
    }

    // 5. Cross-field concatenation check (catches secrets split across multiple nodes/ops)
    if (normalizedList.length > 1) {
      const joined = normalizedList.join('');
      const m1 = matchText(joined, secrets);
      if (m1) return m1;
      const joinedCompact = joined.replace(/\s+/g, '');
      if (joinedCompact !== joined) {
        const m2 = matchText(joinedCompact, secrets);
        if (m2) return m2;
      }
    }

    return null;
  }

  /** Recursively collect string fields from a tool argument object and scan them. */
  scanPayload(payload: unknown): DlpMatch | null {
    const out: string[] = [];
    const walk = (v: unknown, depth: number) => {
      if (depth > 8 || v === null || v === undefined) return;
      if (typeof v === 'string') { out.push(v); return; }
      if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return; }
      if (typeof v === 'object') { for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1); }
    };
    walk(payload, 0);
    return this.scanStrings(out);
  }

  /** Scan all pre-existing board content before sharing a board with a multi-user room. */
  scanBoard(board: Board): DlpMatch | null {
    const texts: string[] = [board.title];
    for (const s of board.sections) {
      texts.push(s.title);
      if (s.spec) texts.push(s.spec);
    }
    for (const n of board.nodes) {
      texts.push(n.label);
      if (n.detail) texts.push(n.detail);
    }
    for (const e of board.edges) {
      if (e.label) texts.push(e.label);
    }
    for (const step of board.script) texts.push(step.say);
    for (const entry of board.log) texts.push(entry.text);
    return this.scanStrings(texts);
  }
}
