import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { resolve } from 'path'
import { optionalAssetsPlugin } from './vite.optionalAssets'

export function vendorChunkName(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined
  if (id.includes('three') || id.includes('@pixiv')) return 'vendor-three'
  if (
    id.includes('pixi.js') ||
    id.includes('pixi-live2d-display') ||
    id.includes('@pixi/')
  ) {
    return 'vendor-pixi'
  }
  if (id.includes('@mediapipe')) return 'vendor-ai'
  if (id.includes('jsqr')) return 'vendor-qr'
  if (id.includes('vue')) return 'vendor-vue'
  return 'vendor'
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [
    vue(),
    UnoCSS(),
    optionalAssetsPlugin(resolve(__dirname, 'public'))
  ],
  base: './',
  build: {
    chunkSizeWarningLimit: 1000,
    // App đóng gói có CSP `script-src 'self'`: worklet bị nhúng thành `data:` sẽ bị chặn và micro không chạy.
    assetsInlineLimit: (file) => (file.endsWith('.worklet.js') ? false : undefined),
    rollupOptions: {
      // [Phase 5.1] Fail-fast: Cắt đứt mọi liên kết vô tình với Node.js API trong Frontend
      external: ['fs', 'path', 'os', 'crypto', 'child_process'],
      input: {
        widget: resolve(__dirname, 'widget.html'),
        dashboard: resolve(__dirname, 'dashboard.html'),
        cup: resolve(__dirname, 'cup.html'),
      },
      output: {
        manualChunks: vendorChunkName
      }
    }
  },
  server: {
    host: true, // Listen on all local IPs (0.0.0.0) for Mobile LAN access
    port: 5173,
    strictPort: true
  }
})
