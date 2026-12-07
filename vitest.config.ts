import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  resolve: { alias: { '@shared': fileURLToPath(new URL('./src/shared', import.meta.url)) } }, // as in web/vite.config.ts, for tests of page code
  test: {
    include: ['test/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 30_000, pool: 'forks',
    server: { deps: { inline: ['@excalidraw/excalidraw'] } }, // let Vite load its JSON imports under Node
  },
});
