/**
 * Tệp tuỳ chọn nằm ngoài git (clip Tripo, danh sách tủ đồ): quét `public/` lúc khởi động hay dựng và
 * đưa danh sách vào mã, để app không gọi tệp chắc chắn thiếu. Dev: thêm tệp rồi khởi động lại.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Plugin } from 'vite'

export function scanOptionalAssets(publicDir: string): string[] {
  const clips = join(publicDir, 'animations/tripo')
  const found = existsSync(clips)
    ? readdirSync(clips).filter((f) => f.endsWith('.vrma')).sort().map((f) => `/animations/tripo/${f}`)
    : []
  if (existsSync(join(publicDir, 'models/vrm/tu-do.json'))) found.push('/models/vrm/tu-do.json')
  return found
}

export function optionalAssetsPlugin(publicDir: string): Plugin {
  return {
    name: 'liva-optional-assets',
    // Chạy test thì không khai báo: kết quả không được phụ thuộc tệp riêng của máy.
    config: (_config, { mode }) =>
      mode === 'test' ? undefined : { define: { __LIVA_OPTIONAL_ASSETS__: JSON.stringify(scanOptionalAssets(publicDir)) } },
  }
}
