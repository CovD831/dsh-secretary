import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: '/',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
  },
  server: {
    port: 4331,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4330',
        changeOrigin: false,
      },
    },
  },
})
