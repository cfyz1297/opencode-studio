import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The host serves the built bundle from dist/; keep assets relative to the page root.
export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false, target: 'es2022' },
  server: { port: 5173, proxy: { '/studio': 'http://127.0.0.1:4317' } },
})
