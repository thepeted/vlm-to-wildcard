import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: fileURLToPath(new URL('./ui', import.meta.url)),
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // Only used when running `vite` on its own; `pnpm dev` serves Vite from inside the API server.
  server: { proxy: { '/api': `http://127.0.0.1:${process.env.PORT ?? 4430}` } },
});
