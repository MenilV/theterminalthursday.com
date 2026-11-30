import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import packageJson from './package.json' with { type: 'json' }

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    // Emit every imported asset as a file. Inlined as a data: URI, an image or font would be
    // blocked, since img-src and font-src in public/_headers don't allow data:.
    assetsInlineLimit: 0
  },
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(packageJson.version)
  }
})
