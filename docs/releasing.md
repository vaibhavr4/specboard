# Releasing the Claude Code plugin

The plugin (`plugin/`) does not contain the built app. Its launcher downloads `specboard-app-<version>.tgz` from this repo's GitHub release `v<version>` and refuses it unless its sha256 matches `plugin/release.json`. Order matters: **publish the tarball before pushing the release.json that names it**, or every new install fails with a 404.

1. Bump the version in `package.json`, `src/daemon/config.ts` (`VERSION`) and `plugin/.claude-plugin/plugin.json`. A test fails if they differ. A daemon whose version differs from the client's is replaced automatically, so users never run new tools against an old daemon.
2. `npm run typecheck && npm test && npm run build`
3. `node scripts/pack-release.mjs release` packs `dist`, `web/dist` and production dependencies, and writes the tarball's sha256 into `plugin/release.json`. It refuses to re-pin a version that already has a different hash (tar output is not byte-reproducible); pass `--force` only if that version was never published.
4. `gh release create v<version> release/specboard-app-<version>.tgz --title v<version> --notes "..."`
5. Check that the published file matches: `curl -sL <url from release.json> | shasum -a 256`
6. Commit `plugin/release.json` with the version bump, and push.

Users get the update when Claude Code updates the marketplace (`/plugin marketplace update specboard`). The next session's start hook downloads the new app once, removes older versions from `~/.specboard/app`, and the first client call restarts the daemon on the new version.
