// The plugin folder ships two manifests: Claude Code's (.claude-plugin/plugin.json + .mcp.json) and the portable
// Agent Plugins 1.0 one (plugin.json + mcp.json) that Codex, Kiro, VS Code and others read. They must describe the
// same plugin and start the same MCP server.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const claude = read('plugin/.claude-plugin/plugin.json');
const portable = read('plugin/plugin.json');

describe('Agent Plugins package', () => {
  it('declares the 1.0.0 schema and only fields the closed schema allows', () => {
    expect(portable.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    const allowed = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'];
    for (const k of Object.keys(portable)) expect(allowed).toContain(k);
  });

  it('matches the Claude Code manifest', () => {
    for (const k of ['name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords']) {
      expect(portable[k], k).toEqual(claude[k]);
    }
  });

  it('starts the same MCP server, with the portable root variable', () => {
    const mcp = read('plugin/mcp.json');
    expect(mcp.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
    expect(Object.keys(mcp)).toEqual(['$schema', 'mcpServers']);
    const ours = mcp.mcpServers.specboard;
    const theirs = read('plugin/.mcp.json').mcpServers.specboard;
    expect(ours.type).toBe('stdio');
    expect(ours.command).toBe(theirs.command);
    expect(ours.args).toEqual(theirs.args.map((a: string) => a.replace('${CLAUDE_PLUGIN_ROOT}', '${PLUGIN_ROOT}')));
    expect(JSON.stringify(mcp)).not.toContain('CLAUDE_');
    expect(existsSync('plugin/launcher.mjs')).toBe(true);
  });

  it('keeps every skill at skills/<name>/SKILL.md with a matching name', () => {
    const skills = readdirSync('plugin/skills');
    expect(skills.length).toBeGreaterThan(0);
    for (const s of skills) {
      const md = readFileSync(join('plugin/skills', s, 'SKILL.md'), 'utf8');
      expect(md).toMatch(new RegExp(`^---\\nname: ${s}\\n`));
    }
  });

  it('has a Codex marketplace that points at the plugin folder', () => {
    const m = read('.agents/plugins/marketplace.json');
    const entry = m.plugins.find((p: { name: string }) => p.name === 'specboard');
    expect(entry.source).toEqual({ source: 'local', path: './plugin' });
    expect(entry.policy.installation).toBe('AVAILABLE');
    expect(existsSync(join(entry.source.path, 'plugin.json'))).toBe(true);
  });
});

describe('present-spec skill', () => {
  it('tells the agent to lead with examples', () => {
    const md = readFileSync('plugin/skills/present-spec/SKILL.md', 'utf8');
    expect(md).toContain('## Lead with examples');
    expect(md).toContain('Open each section with an example');
  });
});
