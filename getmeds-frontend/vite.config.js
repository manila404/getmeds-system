import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // Dec 4, 2026: alerts are drawn by Sonner the way Ovio draws them. Every
      // `import toast from 'react-hot-toast'` in the app now reaches src/lib/toast.jsx,
      // which speaks react-hot-toast's API and hands each call to Sonner — so the
      // ~50 files that raise alerts did not have to change. See that file.
      'react-hot-toast': fileURLToPath(new URL('./src/lib/toast.jsx', import.meta.url)),
    },
  },
})
