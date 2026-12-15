#!/usr/bin/env node
// U29b / K277: chạy lõi THẬT với LIVA_PROACTIVE=1 để kiểm chứng vòng lặp chủ động:
// - Mặc định (CI/dev không phụ thuộc tải máy): vô hiệu hoá governor và chứng minh
//   lõi tự mở lời đúng MỘT lần (`proactive_tick="ran"`, `kind=proactive_reminder`).
// - Chế độ `--real-governor` (K277 / U29 ĐK 2): giữ nguyên ngưỡng governor mặc định
//   của lõi (`LIVA_GAME_MODE=auto`, `LIVA_BUSY_CPU_PERCENT=85`, `LIVA_BUSY_GPU_PERCENT=80`,
//   vẫn tôn trọng biến môi trường tường minh từ tiến trình gọi để chạy NC).
//   + Không truyền `--expect-skipped-load`: kiểm không tải có `>= 3` tick `ran` + 1 lời nhắc.
//   + Có `--expect-skipped-load`: kiểm dưới tải GPU thật có `>= 3` tick `skipped_load`
//     (kèm `gpu_percent >= gpu_threshold`, `forced=false`, `fullscreen=false`), `0` tick `ran`
//     và `0` báo cáo `proactive_reminder`.
//
// Dùng:
//   node scripts/e2e-proactive.mjs [--release] [--bin đường/dẫn] [--real-governor]
//     [--expect-skipped-load] [--min-ticks 3] [--log-out file.log] [--gpu-samples-out file.csv]
//
// Thoát 1 nếu có điều kiện hỏng.

import { execFile, spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(import.meta.dirname, '..')
// Khớp MIN_TICK_SECS của proactive.rs (`n.max(MIN_TICK_SECS)`).
export const TICK_SECS = 10
export const DEFAULT_MIN_TICKS = 3
// 3 tick × 10 s = 30 s, cộng dư cho khởi động và lấy mẫu.
const HAN_CHO_MS = 120_000
const HAN_TONG_MS = 170_000

export function parseArgs(argv = process.argv.slice(2)) {
  const lay = (ten) => {
    const i = argv.indexOf(ten)
    return i > -1 && i + 1 < argv.length ? argv[i + 1] : null
  }
  const expectSkippedLoad = argv.includes('--expect-skipped-load')
  const realGovernor = argv.includes('--real-governor') || expectSkippedLoad
  const profile = argv.includes('--release') ? 'release' : 'debug'
  const rawMinTicks = lay('--min-ticks')
  const parsedMinTicks = rawMinTicks ? Number.parseInt(rawMinTicks, 10) : DEFAULT_MIN_TICKS
  const minTicks = Number.isFinite(parsedMinTicks) && parsedMinTicks >= 1
    ? parsedMinTicks
    : DEFAULT_MIN_TICKS
  return {
    profile,
    binArg: lay('--bin'),
    realGovernor,
    expectSkippedLoad,
    minTicks,
    logOut: lay('--log-out'),
    gpuSamplesOut: lay('--gpu-samples-out'),
  }
}

export function buildCoreEnv(baseEnv, cfgPath, { realGovernor = false, tickSecs = TICK_SECS } = {}) {
  const env = {
    ...baseEnv,
    LIVA_DB_IN_MEMORY: '1',
    LIVA_ENCRYPTION_KEY: baseEnv.LIVA_ENCRYPTION_KEY || '00000000000000000000000000000000',
    RUST_LOG: baseEnv.RUST_LOG || 'info',
    LIVA_PROACTIVE: '1',
    LIVA_PROACTIVE_TICK_SECS: String(tickSecs),
    LIVA_MCP_CONFIG: cfgPath,
    // Giá trị bất kỳ: chỉ để learning_hub coi là "đã bật"; mock không đọc file.
    SIRIUS_HUB: 'e2e-hub-gia',
    VEGA_HUB: 'e2e-hub-gia',
    // Chặn đẩy ra ngoài: không Telegram thật, không push, lõi tìm đúng server tên mặc định.
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_ALLOWED_IDS: '',
    LIVA_REPORT_PUSH: '0',
    LIVA_SIRIUS_MCP_SERVER: '',
    LIVA_VEGA_MCP_SERVER: '',
  }
  if (!realGovernor) {
    // Mặc định vô hiệu hoá governor: máy dev đang bận/toàn màn hình không làm hỏng bài test ran.
    env.LIVA_GAME_MODE = 'off'
    env.LIVA_BUSY_CPU_PERCENT = '0'
    env.LIVA_BUSY_GPU_PERCENT = '0'
  }
  return env
}

// eslint-disable-next-line no-control-regex
export const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '')

export function scrubLogText(raw) {
  return stripAnsi(raw)
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED]')
    .replace(/(LIVA_ENCRYPTION_KEY|TELEGRAM_BOT_TOKEN|API_KEY|TOKEN|SECRET)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
}

export function parseProactiveTicks(rawStderr) {
  const clean = stripAnsi(rawStderr)
  const lines = clean.split(/\r?\n/)
  const ranLines = []
  const skippedLoad = []
  const skippedBudgetLines = []
  const errorLines = []

  for (const line of lines) {
    if (/proactive_tick="?ran"?/.test(line)) {
      ranLines.push(line)
    } else if (/proactive_tick="?skipped_load"?/.test(line)) {
      const readBool = (k) => {
        const m = line.match(new RegExp(`\\b${k}=(true|false)\\b`))
        return m ? m[1] === 'true' : null
      }
      const readInt = (k) => {
        const m = line.match(new RegExp(`\\b${k}=(-?\\d+)\\b`))
        return m ? Number.parseInt(m[1], 10) : null
      }
      skippedLoad.push({
        line,
        fullscreen: readBool('fullscreen'),
        forced: readBool('forced'),
        cpuPercent: readInt('cpu_percent'),
        cpuThreshold: readInt('cpu_threshold'),
        gpuPercent: readInt('gpu_percent'),
        gpuThreshold: readInt('gpu_threshold'),
      })
    } else if (/proactive_tick="?skipped_budget"?/.test(line)) {
      skippedBudgetLines.push(line)
    } else if (/proactive_tick="?error"?/.test(line)) {
      errorLines.push(line)
    }
  }

  return {
    ran: ranLines.length,
    ranLines,
    skippedLoad,
    skippedBudget: skippedBudgetLines.length,
    errors: errorLines.length,
  }
}

export function evaluateProactiveRun({
  stderr,
  reportsResponse,
  expectSkippedLoad = false,
  minTicks = DEFAULT_MIN_TICKS,
  elapsedSec = 0,
}) {
  const ticks = parseProactiveTicks(stderr)
  const reports = reportsResponse?.data?.reports
  const rows = Array.isArray(reports) ? reports : []
  const nhac = rows.filter((r) => r.kind === 'proactive_reminder')
  const urgent = rows.filter((r) => r.level === 'urgent' && String(r.source).startsWith('learning_hub:'))
  const panic = stripAnsi(stderr).split(/\r?\n/).filter((l) => /panicked at/.test(l))

  const checks = []
  const add = (name, ok, detail = '') => checks.push({ name, ok, detail })

  if (expectSkippedLoad) {
    const gpuBacked = ticks.skippedLoad.filter(
      (s) =>
        s.forced === false
        && s.fullscreen === false
        && typeof s.gpuThreshold === 'number'
        && s.gpuThreshold > 0
        && typeof s.gpuPercent === 'number'
        && s.gpuPercent >= s.gpuThreshold,
    )
    add(
      `Log có ít nhất ${minTicks} tick proactive_tick="skipped_load"`,
      ticks.skippedLoad.length >= minTicks,
      `${ticks.skippedLoad.length} tick sau ${elapsedSec} s (ran=${ticks.ran})`,
    )
    add(
      'Ít nhất 1 tick skipped_load do tải GPU thật (gpu_percent >= gpu_threshold, forced=false, fullscreen=false)',
      gpuBacked.length >= 1,
      gpuBacked.length > 0
        ? `max gpu_percent=${Math.max(...gpuBacked.map((g) => g.gpuPercent))}% / threshold=${gpuBacked[0].gpuThreshold}% (${gpuBacked.length}/${ticks.skippedLoad.length} tick)`
        : `0/${ticks.skippedLoad.length} tick đạt ngưỡng GPU thật`,
    )
    add(
      'Không có tick proactive_tick="ran" dưới tải GPU thật',
      ticks.ran === 0,
      `ran=${ticks.ran}`,
    )
    add('reports:list trả ok', reportsResponse?.status === 'ok' && Array.isArray(reports), String(reportsResponse?.status))
    add(
      'Không sinh báo cáo chủ động kind=proactive_reminder nào',
      nhac.length === 0,
      `${nhac.length} báo cáo`,
    )
    add('stderr không có panic', panic.length === 0, panic[0] ?? '')
  } else {
    add(
      `Log có ít nhất ${minTicks} tick proactive_tick="ran"`,
      ticks.ran >= minTicks,
      `${ticks.ran} tick sau ${elapsedSec} s (skipped_load=${ticks.skippedLoad.length})`,
    )
    add('reports:list trả ok', reportsResponse?.status === 'ok' && Array.isArray(reports), String(reportsResponse?.status))
    add('Có đúng MỘT báo cáo kind=proactive_reminder', nhac.length === 1, `${nhac.length} báo cáo`)
    add(
      'Có báo cáo level=urgent, source learning_hub:* (Sirius giả)',
      urgent.length >= 1,
      urgent[0] ? `kind=${urgent[0].kind}` : 'không thấy',
    )
    add(
      'Lời nhắc khoá theo báo cáo urgent (source proactive:urgent:<id>)',
      nhac.length === 1 && urgent.some((u) => nhac[0].source === `proactive:urgent:${u.id}`),
      nhac[0]?.source ?? '',
    )
    add('Có dòng log proactive_tick (đã chạy)', ticks.ran > 0)
    add('stderr không có panic', panic.length === 0, panic[0] ?? '')
  }

  const failed = checks.filter((c) => !c.ok).length
  return { checks, failed, passed: checks.length - failed, ticks }
}

function sampleNvidiaSmiOnce() {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      [
        '--query-gpu=timestamp,name,utilization.gpu,memory.used,memory.total',
        '--format=csv,noheader',
      ],
      { timeout: 3000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(null)
          return
        }
        const line = stdout.trim().split(/\r?\n/)[0]?.trim()
        resolve(line || null)
      },
    )
  })
}

export function isExecutedAsMain(metaUrl, entryArg = process.argv[1]) {
  if (!entryArg) return false
  try {
    const selfPath = fs.realpathSync(fileURLToPath(metaUrl))
    const argPath = fs.realpathSync(path.resolve(entryArg))
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath
  } catch {
    return false
  }
}

async function main() {
  const opts = parseArgs()
  const exe = process.platform === 'win32' ? 'liva-native-core.exe' : 'liva-native-core'
  const BIN = path.resolve(ROOT, opts.binArg || path.join('target', opts.profile, exe))

  if (!fs.existsSync(BIN)) {
    console.error(`Không thấy binary: ${BIN}`)
    console.error(`Build trước:  cargo build ${opts.profile === 'release' ? '--release ' : ''}--bin liva-native-core`)
    process.exit(1)
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-e2e-proactive-'))
  const mock = path.join(ROOT, 'scripts', 'e2e-sirius-mock.mjs')
  const cfgPath = path.join(tmp, 'mcp_config.json')
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      mcpServers: {
        sirius: { command: process.execPath, args: [mock, 'sirius'] },
        vega: { command: process.execPath, args: [mock, 'vega'] },
      },
    }),
  )

  const coreEnv = buildCoreEnv(process.env, cfgPath, {
    realGovernor: opts.realGovernor,
    tickSecs: TICK_SECS,
  })

  const core = spawn(BIN, [], {
    cwd: ROOT,
    // stdin phải là pipe mở: EOF làm lõi thoát.
    stdio: ['pipe', 'pipe', 'pipe'],
    env: coreEnv,
  })

  let stderr = ''
  core.stderr.on('data', (d) => {
    stderr += d
  })

  const gpuSamples = []
  let gpuTimer = null
  if (opts.gpuSamplesOut) {
    const collectSample = async () => {
      const line = await sampleNvidiaSmiOnce()
      if (line) gpuSamples.push(line)
    }
    void collectSample()
    gpuTimer = setInterval(() => {
      void collectSample()
    }, 1000)
  }

  let daDon = false
  const don = () => {
    if (daDon) return
    daDon = true
    if (gpuTimer) clearInterval(gpuTimer)
    try {
      core.stdin.end()
    } catch {
      /* đã đóng */
    }
    try {
      core.kill('SIGKILL')
    } catch {
      /* đã chết */
    }
    try {
      fs.rmSync(tmp, { recursive: true, force: true })
    } catch {
      /* thôi */
    }
  }
  process.on('exit', don)
  process.on('SIGINT', () => process.exit(130))
  process.on('SIGTERM', () => process.exit(143))
  const hanTong = setTimeout(() => {
    console.error('✗ quá thời gian tổng')
    process.exit(1)
  }, HAN_TONG_MS)

  let loiThoat = false
  core.on('exit', (ma) => {
    loiThoat = true
    if (!daDon) {
      console.error(`✗ Lõi thoát sớm (mã ${ma})`)
      console.error(stderr.split('\n').filter((l) => /panicked|error/i.test(l)).slice(-5).join('\n'))
      process.exit(1)
    }
  })

  // ─── Kênh IPC ───────────────────────────────────────────────────────────────
  const cho = new Map()
  let buf = ''
  core.stdout.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const dong = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!dong) continue
      let m
      try {
        m = JSON.parse(dong)
      } catch {
        continue
      }
      const xong = cho.get(m.id)
      if (xong) {
        cho.delete(m.id)
        xong(m)
      }
    }
  })
  let dem = 0
  const goi = (command, payload = {}, timeoutMs = 15000) =>
    new Promise((resolve) => {
      const id = `proactive-${++dem}`
      const hen = setTimeout(() => {
        cho.delete(id)
        resolve({ id, status: 'timeout' })
      }, timeoutMs)
      cho.set(id, (m) => {
        clearTimeout(hen)
        resolve(m)
      })
      core.stdin.write(JSON.stringify({ id, command, payload }) + '\n')
    })

  // ─── Chờ đủ số tick mục tiêu, không gõ lệnh chat nào ───────────────────────
  const t0 = Date.now()
  while (Date.now() - t0 < HAN_CHO_MS && !loiThoat) {
    const cur = parseProactiveTicks(stderr)
    if (opts.expectSkippedLoad) {
      // Dừng sớm nếu đủ skipped_load HOẶC đã có >= minTicks ran (NC thất bại rõ ràng)
      if (cur.skippedLoad.length >= opts.minTicks || cur.ran >= opts.minTicks) break
    } else if (cur.ran >= opts.minTicks) {
      break
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  const elapsedSec = Math.round((Date.now() - t0) / 1000)

  const ds = await goi('reports:list', { limit: 200 })
  const result = evaluateProactiveRun({
    stderr,
    reportsResponse: ds,
    expectSkippedLoad: opts.expectSkippedLoad,
    minTicks: opts.minTicks,
    elapsedSec,
  })

  for (const c of result.checks) {
    console.log(`${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? ' — ' + c.detail : ''}`)
  }

  if (opts.logOut) {
    const outPath = path.resolve(opts.logOut)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, scrubLogText(stderr), 'utf8')
  }
  if (opts.gpuSamplesOut) {
    const outPath = path.resolve(opts.gpuSamplesOut)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    const header = 'timestamp, name, utilization.gpu [%], memory.used [MiB], memory.total [MiB]'
    fs.writeFileSync(outPath, [header, ...gpuSamples].join('\n') + '\n', 'utf8')
  }

  clearTimeout(hanTong)
  console.log(`\n${result.passed}/${result.checks.length} đạt`)
  don()
  process.exit(result.failed > 0 ? 1 : 0)
}

if (isExecutedAsMain(import.meta.url)) {
  void main()
}
