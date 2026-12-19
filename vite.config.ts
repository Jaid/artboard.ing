import react from '@vitejs/plugin-react'
import {defineConfig} from 'vite'
import mediaMixins from 'vite-plugin-media-mixins'
import title from 'vite-plugin-title'

export default defineConfig({
  plugins: [title(), react(), mediaMixins()],
  optimizeDeps: {
    // Other HTML files, including private project copies, may resolve a second React instance.
    entries: ['index.html'],
    // Prebundling lazy imports prevents a full reload during the first generation.
    include: ['monacozen', 'ai', 'minimatch'],
  },
  worker: {format: 'es'},
  server: {
    host: '127.0.0.1',
    watch: {ignored: ['**/out/**', '**/temp/**', '**/dist/**', '**/private/**']},
  },
  preview: {host: '127.0.0.1'},
  build: {
    target: 'chrome160',
    minify: 'oxc',
    reportCompressedSize: false,
    chunkSizeWarningLimit: 5000,
  },
})
