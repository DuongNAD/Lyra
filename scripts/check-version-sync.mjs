#!/usr/bin/env node
/**
 * check-version-sync.mjs — Kiểm tra đồng bộ số phiên bản ứng dụng Lyra (K290 / QD-TAG-090-1512)
 * =============================================================================================
 * Đảm bảo toàn bộ các tệp công bố phiên bản ứng dụng (5 tệp manifest + `CUP_APP_VERSION` hiển thị
 * trên trang thông tin Cốc) đều mang đúng MỘT chuỗi SemVer hợp lệ giống hệt nhau:
 *   1. liva-desktop/src-tauri/tauri.conf.json  (`version`)
 *   2. liva-desktop/src-tauri/Cargo.toml       (`[package].version`)
 *   3. liva-native-core/Cargo.toml             (`[package].version`)
 *   4. liva-desktop/package.json               (`version`)
 *   5. liva-ui/package.json                    (`version`)
 *   6. liva-ui/src/cup/cupInfoPanel.ts         (`export const CUP_APP_VERSION = '...'`)
 *
 * Không kiểm hay ép phiên bản các crate nội bộ trong `crates/liva-*`.
 *
 * Dùng:
 *   node scripts/check-version-sync.mjs          # thoát 1 nếu lệch phiên bản hoặc sai định dạng
 *   node scripts/check-version-sync.mjs --json
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

export const VERSION_SOURCES = Object.freeze([
  { id: 'tauri.conf.json', relPath: 'liva-desktop/src-tauri/tauri.conf.json', kind: 'json' },
  { id: 'liva-desktop/Cargo.toml', relPath: 'liva-desktop/src-tauri/Cargo.toml', kind: 'cargo' },
  { id: 'liva-native-core/Cargo.toml', relPath: 'liva-native-core/Cargo.toml', kind: 'cargo' },
  { id: 'liva-desktop/package.json', relPath: 'liva-desktop/package.json', kind: 'json' },
  { id: 'liva-ui/package.json', relPath: 'liva-ui/package.json', kind: 'json' },
  { id: 'cupInfoPanel.ts (CUP_APP_VERSION)', relPath: 'liva-ui/src/cup/cupInfoPanel.ts', kind: 'cup_ts' },
])

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value.trim())
}

/** Đọc riêng trường `version = "..."` nằm trong mục `[package]` của tệp Cargo.toml. */
export function readCargoPackageVersion(tomlText) {
  let inPackageSection = false
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    if (line.startsWith('[')) {
      inPackageSection = line === '[package]'
      continue
    }
    if (inPackageSection) {
      const m = line.match(/^version\s*=\s*"([^"]+)"\s*$/)
      if (m) return m[1].trim()
    }
  }
  return null
}

/** Đọc hằng `export const CUP_APP_VERSION = '...'` trong `liva-ui/src/cup/cupInfoPanel.ts`. */
export function readCupAppVersion(tsText) {
  const m = tsText.match(/export\s+const\s+CUP_APP_VERSION\s*=\s*['"]([^'"]+)['"]/)
  return m ? m[1].trim() : null
}

/**
 * Kiểm tra đồng bộ toàn bộ 6 nguồn phiên bản ứng dụng dưới thư mục `root`.
 * Trả về `{ version, entries, loi }`.
 */
export function checkVersionSync(root = ROOT) {
  const loi = []
  const entries = []

  for (const src of VERSION_SOURCES) {
    const abs = path.join(root, src.relPath)
    let raw
    try {
      raw = fs.readFileSync(abs, 'utf8')
    } catch (err) {
      loi.push(`Không đọc được ${src.relPath}: ${err.message}`)
      entries.push({ ...src, version: null })
      continue
    }

    let version = null
    try {
      if (src.kind === 'json') {
        const parsed = JSON.parse(raw)
        version = typeof parsed.version === 'string' ? parsed.version.trim() : null
      } else if (src.kind === 'cargo') {
        version = readCargoPackageVersion(raw)
      } else if (src.kind === 'cup_ts') {
        version = readCupAppVersion(raw)
      }
    } catch (err) {
      loi.push(`Không phân tích được ${src.relPath}: ${err.message}`)
      entries.push({ ...src, version: null })
      continue
    }

    if (!version) {
      loi.push(`Thiếu trường phiên bản trong ${src.relPath}`)
    } else if (!isValidSemver(version)) {
      loi.push(`Phiên bản không hợp lệ (không đúng SemVer) trong ${src.relPath}: ${JSON.stringify(version)}`)
    }
    entries.push({ ...src, version })
  }

  const validVersions = entries.map((e) => e.version).filter((v) => typeof v === 'string' && v.length > 0)
  const unique = [...new Set(validVersions)]
  if (unique.length > 1) {
    const detail = entries.map((e) => `${e.relPath}=${e.version ?? '<thiếu>'}`).join(', ')
    loi.push(`Lệch phiên bản giữa các tệp ứng dụng (tìm thấy ${unique.join(' vs ')}): ${detail}`)
  }

  return {
    version: loi.length === 0 && unique.length === 1 ? unique[0] : null,
    entries,
    loi,
  }
}

export function isExecutedAsMain(metaUrl = import.meta.url, argv1 = process.argv[1]) {
  if (!argv1) return false
  try {
    const a = fs.realpathSync(fileURLToPath(metaUrl))
    const b = fs.realpathSync(path.resolve(argv1))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return path.resolve(fileURLToPath(metaUrl)) === path.resolve(argv1)
  }
}

if (isExecutedAsMain()) {
  const result = checkVersionSync()
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log('\nLIVA — kiểm tra đồng bộ phiên bản ứng dụng (K290)\n')
    for (const e of result.entries) {
      console.log(`  • ${e.relPath.padEnd(42)} → ${e.version ?? '<thiếu>'}`)
    }
    for (const err of result.loi) {
      console.log(`  ✗ ${err}`)
    }
    console.log(
      result.loi.length
        ? `\n  ❌ ${result.loi.length} lỗi đồng bộ phiên bản.`
        : `\n  ✅ Toàn bộ ${result.entries.length}/${result.entries.length} tệp đồng bộ ở phiên bản ${result.version}.`,
    )
  }
  process.exit(result.loi.length ? 1 : 0)
}
