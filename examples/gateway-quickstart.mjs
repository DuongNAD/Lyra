#!/usr/bin/env node
//
// LIVA native core — ví dụ mở đầu tối giản qua giao thức IPC stdin/stdout (K266)
// ==============================================================================
//
// Cổng WebSocket :8002 đã bị xoá từ commit `f041c08` (21/09/2026); binary độc
// lập `liva-native-core` nay giao tiếp bằng từng dòng JSON trên stdin/stdout
// (xem `docs/01-kien-truc/04-giao-thuc-ipc-tauri-v2.md` mục 6).
//
// Ví dụ này dùng `scripts/lib/stdin-client.mjs` để tự khởi chạy lõi với DB
// trong RAM (`LIVA_DB_IN_MEMORY=1`), gửi 3 lệnh cơ bản (`ping`, `status`,
// `llm:health_check`) rồi đóng stdin để lõi thoát sạch.
//
// ## Chạy
//
//   cargo build --bin liva-native-core -j 2
//   node examples/gateway-quickstart.mjs                      # dùng target/debug
//   node examples/gateway-quickstart.mjs --release            # dùng target/release
//   node examples/gateway-quickstart.mjs --bin <đường-dẫn>    # hoặc biến LIVA_CORE_BIN
//
// Thoát 0 nếu cả ba bước đạt, 1 nếu có bước trượt.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { khoiDong } from '../scripts/lib/stdin-client.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)

function resolveBinary() {
  const idx = argv.indexOf('--bin')
  if (idx >= 0 && argv[idx + 1]) return path.resolve(argv[idx + 1])
  if (process.env.LIVA_CORE_BIN) return path.resolve(process.env.LIVA_CORE_BIN)
  const profile = argv.includes('--release') ? 'release' : 'debug'
  const exe = process.platform === 'win32' ? 'liva-native-core.exe' : 'liva-native-core'
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(ROOT, 'target')
  return path.join(targetDir, profile, exe)
}

const bin = resolveBinary()
if (!fs.existsSync(bin)) {
  console.error(`Không tìm thấy binary lõi tại: ${bin}`)
  console.error('Hãy build trước: cargo build --bin liva-native-core -j 2 (hoặc truyền --bin <đường-dẫn>).')
  process.exit(1)
}

console.log(`Khởi chạy lõi qua stdin/stdout: ${bin}\n`)

const client = khoiDong({
  bin,
  cwd: ROOT,
  env: {
    LIVA_DB_IN_MEMORY: '1',
    LIVA_LLM_WARMUP: '0',
    LIVA_MODEL_AUTO_LOAD: '0',
    LIVA_ENCRYPTION_KEY: process.env.LIVA_ENCRYPTION_KEY || '12345678901234567890123456789012',
  },
})

let passed = 0
const check = (label, ok, detail) => {
  if (ok) passed += 1
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ` — ${detail}` : ''}`)
}

try {
  // 1. ping
  const ping = await client.goi('ping', {}, 15_000)
  check('1. ping', ping.status === 'ok' && ping.data?.pong === true, JSON.stringify(ping.data ?? ping.error))

  // 2. status
  const status = await client.goi('status', {}, 15_000)
  check(
    '2. status',
    status.status === 'ok' && typeof status.data === 'object' && status.data !== null,
    JSON.stringify(status.data ?? status.error),
  )

  // 3. llm:health_check
  const health = await client.goi('llm:health_check', {}, 15_000)
  check(
    '3. llm:health_check',
    health.status === 'ok' && typeof health.data === 'object' && health.data !== null,
    JSON.stringify(health.data ?? health.error),
  )
} finally {
  await client.dong()
}

console.log(`\nKết quả: ${passed}/3 bước đạt.`)
process.exit(passed === 3 ? 0 : 1)
