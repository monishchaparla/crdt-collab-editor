import { defineConfig } from 'vite';

// Built into the Vercel site folder; site/vercel.json rewrites /doc/:id here.
export default defineConfig({
  base: '/app/',
  build: { outDir: '../../site/app', emptyOutDir: true, target: 'es2022' },
});
