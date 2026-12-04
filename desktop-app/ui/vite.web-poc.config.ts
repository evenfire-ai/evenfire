import react from '@vitejs/plugin-react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'

const desktopPackageJson = JSON.parse(
  readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
) as { version?: string }

export default defineConfig({
  root: __dirname,
  base: '/',
  plugins: [react()],
  define: {
    __DESKTOP_APP_VERSION__: JSON.stringify(desktopPackageJson.version || '0.0.0'),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
      '@components': path.resolve(__dirname, 'src/components'),
      '@constants': path.resolve(__dirname, 'src/constants'),
      '@hooks': path.resolve(__dirname, 'src/hooks'),
      '@lib': path.resolve(__dirname, 'src/lib'),
      '@pages': path.resolve(__dirname, 'src/pages'),
      '@contexts': path.resolve(__dirname, 'src/contexts'),
      '@styles': path.resolve(__dirname, 'src/styles'),
      '@types': path.resolve(__dirname, 'src/types'),
    },
  },
  optimizeDeps: {
    include: ['@clerum/gfs-interaction-policy', '@clerum/desktop-app-links'],
  },
  build: {
    outDir: path.resolve(__dirname, '../ui-dist-web-poc'),
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'index.web-poc.html'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5175,
    fs: {
      allow: [path.resolve(__dirname, '..'), path.resolve(__dirname, '../../packages')],
    },
    proxy: {
      '/bff': {
        target: 'http://127.0.0.1:8888',
        changeOrigin: false,
      },
    },
  },
})
