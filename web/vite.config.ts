import react from '@vitejs/plugin-react';
import { cpSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));

/** Excalidraw loads its fonts at runtime; ship them with the app so the page works offline and under a strict CSP. */
function copyExcalidrawFonts(): Plugin {
  return {
    name: 'copy-excalidraw-fonts',
    writeBundle() {
      cpSync(resolve(here, '../node_modules/@excalidraw/excalidraw/dist/prod/fonts'), resolve(here, 'dist/excalidraw-assets/fonts'), { recursive: true });
    },
  };
}

export default defineConfig({
  root: here,
  plugins: [react(), copyExcalidrawFonts()],
  define: { 'process.env.IS_PREACT': JSON.stringify('false') },
  resolve: { alias: { '@shared': resolve(here, '../src/shared') } },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 6000 },
});
