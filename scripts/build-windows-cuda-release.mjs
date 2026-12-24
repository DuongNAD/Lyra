#!/usr/bin/env node
// K227 (N67-CUDA-PHAT-HANH): Quy trình một lệnh, lặp lại được để dựng và kiểm chứng
// bộ cài Windows CUDA (`--features cuda`) trên máy phát hành Windows (Lối C, QD-SANG-0712 / QD-C36).
//
// Khác với `npm run installer:windows:cuda` vốn chỉ chạy nối lệnh đơn lẻ, script này khoá cứng
// toàn bộ các chốt an toàn trước-trong-sau build:
//   1. Chặn fail-closed nếu `CUDAARCHS` khác rỗng (tránh hỏng RTX 30xx/40xx).
//   2. Chặn fail-closed nếu `CARGO_TARGET_DIR` hoặc `TEMP`/`TMP` nằm trên ổ `C:`.
//   3. Kiểm dung lượng đĩa trống (`>= 30 GB` ổ build, `>= 15 GB` ổ `C:`) và RAM trống (`>= 4 GB`).
//   4. Giới hạn luồng biên dịch (`-j 1..2`), bật `sccache` nếu có, đặt `CARGO_INCREMENTAL=0`.
//   5. Chạy `check:installer`, `test:installer`, dàn dựng 4 DLL VC++ (`--verify-staged`) & 3 DLL CUDA 12.8,
//      `build:ui`, `check-ui-dist.mjs`, biên dịch `liva-native-core.exe` + `tauri build --features cuda`.
//   6. Kiểm `installer.nsi` đủ 7 DLL, chạy `check-dll-deps.mjs` (0 DLL lạ, `nvcuda.dll` delay-load).
//   7. Tuỳ chọn `--smoke-e2e`: chạy `e2e-gateway-ci.mjs --release` trên bản sao cô lập kèm 7 DLL
//      sau khi tước sạch CUDA Toolkit khỏi `PATH`.
//   8. Tính SHA-256 bộ cài NSIS & nhị phân, xuất báo cáo JSON (`--report-json`), và luôn dọn
//      `cuda-redist/` khi xong (trừ khi truyền `--keep-staged`). Tuyệt đối KHÔNG tạo tag/Release.
//
// Ví dụ:
//   node scripts/build-windows-cuda-release.mjs --dry-run --target-dir D:\liva-wt\cuda-rust-target --temp-dir E:\liva-data\tmp
//   node scripts/build-windows-cuda-release.mjs --target-dir D:\liva-wt\cuda-rust-target --temp-dir E:\liva-data\tmp --smoke-e2e --models-dir E:\liva-data\llm --report-json E:\liva-data\tmp\k227_run1.json

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

export const ROOT = path.resolve(import.meta.dirname, '..')

export const REQUIRED_VCRT_DLLS = [
  'msvcp140.dll',
  'msvcp140_1.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
]

export const REQUIRED_CUDA_DLLS = [
  'cudart64_12.dll',
  'cublas64_12.dll',
  'cublasLt64_12.dll',
]

export const REQUIRED_ALL_DLLS = [...REQUIRED_VCRT_DLLS, ...REQUIRED_CUDA_DLLS]

export const MIN_TARGET_DISK_GB = 30
export const MIN_C_DISK_GB = 15
export const MIN_FREE_RAM_GB = 4
export const MAX_BUILD_JOBS = 2

/** Kiểm tra một đường dẫn Windows có trỏ vào ổ C: hay không (không phân biệt hoa/thường). */
export function isDriveC(p) {
  if (!p || typeof p !== 'string') return false
  return /^[cC]:(?:[\\/]|$)/.test(p.trim())
}

/** Lấy ký tự ổ đĩa Windows (vd "D") từ đường dẫn, hoặc null nếu không phải đường dẫn ổ đĩa. */
export function extractDriveLetter(p) {
  if (!p || typeof p !== 'string') return null
  const m = p.trim().match(/^([A-Za-z]):/)
  return m ? m[1].toUpperCase() : null
}

/**
 * Loại bỏ mọi mục trỏ tới CUDA Toolkit khỏi chuỗi `PATH` để chứng minh nhị phân đã build
 * chạy độc lập bằng 3 DLL CUDA đóng kèm cạnh `.exe`.
 */
export function stripCudaFromPath(pathValue, delimiter = ';') {
  if (!pathValue || typeof pathValue !== 'string') {
    return { cleanedPath: '', removed: [] }
  }
  const removed = []
  const kept = []
  for (const raw of pathValue.split(delimiter)) {
    const entry = raw.trim()
    if (!entry) continue
    const lower = entry.toLowerCase()
    if (
      lower.includes('nvidia gpu computing toolkit') ||
      /[\\/]cuda([\\/]|$)/i.test(lower)
    ) {
      removed.push(entry)
    } else {
      kept.push(entry)
    }
  }
  return { cleanedPath: kept.join(delimiter), removed }
}

/** Phân tích tham số dòng lệnh thuần hàm (dễ kiểm thử đơn vị trên mọi hệ điều hành). */
export function parseCliArgs(argv, env = process.env) {
  const opts = {
    targetDir: env.CARGO_TARGET_DIR || '',
    tempDir: env.TEMP || env.TMP || '',
    sccacheDir: env.SCCACHE_DIR || '',
    jobs: 2,
    smokeE2e: false,
    modelsDir: '',
    reportJson: '',
    dryRun: false,
    keepStaged: false,
    skipCoreBin: false,
    skipDiskCheck: false,
    allowCustomCudaArchs: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Thiếu giá trị sau tham số ${arg}`)
      }
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--smoke-e2e') opts.smokeE2e = true
    else if (arg === '--keep-staged') opts.keepStaged = true
    else if (arg === '--skip-core-bin') opts.skipCoreBin = true
    else if (arg === '--skip-disk-check') opts.skipDiskCheck = true
    else if (arg === '--allow-custom-cudaarchs') opts.allowCustomCudaArchs = true
    else if (arg === '--target-dir') opts.targetDir = next()
    else if (arg === '--temp-dir') opts.tempDir = next()
    else if (arg === '--sccache-dir') opts.sccacheDir = next()
    else if (arg === '--models-dir') opts.modelsDir = next()
    else if (arg === '--report-json') opts.reportJson = next()
    else if (arg === '--jobs') {
      const parsed = Number.parseInt(next(), 10)
      opts.jobs = Number.isFinite(parsed) ? parsed : -1
    } else {
      throw new Error(`Tham số không hợp lệ: ${arg}`)
    }
  }
  return opts
}

/**
 * Kiểm tiền điều kiện fail-closed trước khi chạy quy trình đóng gói CUDA Windows.
 */
export function validatePreflight({
  targetDir,
  tempDir,
  jobs = 2,
  cudaArchs = '',
  targetDriveFreeGb = null,
  cDriveFreeGb = null,
  freeRamGb = null,
  platform = process.platform,
  allowCustomCudaArchs = false,
  skipDiskCheck = false,
}) {
  const errors = []
  const warnings = []

  if (platform !== 'win32') {
    errors.push(`Quy trình đóng gói bộ cài Windows CUDA chỉ chạy trên Windows (hiện tại: ${platform}).`)
  }

  if (!allowCustomCudaArchs && String(cudaArchs || '').trim() !== '') {
    errors.push(
      `CUDAARCHS đang được đặt ('${cudaArchs}'). Bắt buộc để trống CUDAARCHS khi đóng gói phát hành ` +
        `để hỗ trợ đầy đủ RTX 30xx/40xx/50xx (sm_50–sm_120a, xem liva-desktop/src-tauri/Cargo.toml:25-37).`,
    )
  }

  if (!targetDir || !String(targetDir).trim()) {
    errors.push('Thiếu --target-dir hoặc CARGO_TARGET_DIR (bắt buộc trỏ sang ổ build ngoài C:, ví dụ D:\\liva-wt\\cuda-rust-target).')
  } else if (isDriveC(targetDir)) {
    errors.push(`CARGO_TARGET_DIR / --target-dir không được nằm trên ổ C: ('${targetDir}'). Hãy đặt trên D: hoặc E:.`)
  }

  if (!tempDir || !String(tempDir).trim()) {
    errors.push('Thiếu --temp-dir hoặc TEMP/TMP (bắt buộc trỏ sang ổ tạm ngoài C:, ví dụ E:\\liva-data\\tmp).')
  } else if (isDriveC(tempDir)) {
    errors.push(`TEMP/TMP / --temp-dir không được nằm trên ổ C: ('${tempDir}'). Hãy đặt trên E: hoặc D:.`)
  }

  if (!Number.isInteger(jobs) || jobs < 1 || jobs > MAX_BUILD_JOBS) {
    errors.push(`--jobs phải là số nguyên trong đoạn 1..=${MAX_BUILD_JOBS} (nhận: ${jobs}) để giữ trần RAM an toàn.`)
  }

  if (typeof targetDriveFreeGb === 'number' && Number.isFinite(targetDriveFreeGb)) {
    if (targetDriveFreeGb < MIN_TARGET_DISK_GB) {
      errors.push(
        `Ổ build còn ${targetDriveFreeGb.toFixed(2)} GB trống (< ngưỡng bắt buộc ${MIN_TARGET_DISK_GB} GB cho biên dịch multi-arch CUDA).`,
      )
    }
  } else if (platform === 'win32') {
    const msg =
      'Không đo được dung lượng trống ổ build (PowerShell Get-PSDrive thất bại hoặc đường dẫn thiếu ký tự ổ).'
    if (skipDiskCheck) {
      warnings.push(`${msg} Đã bỏ qua theo cờ --skip-disk-check.`)
    } else {
      errors.push(`${msg} Hãy sửa lỗi đo đĩa hoặc truyền --skip-disk-check để bỏ qua có chủ đích.`)
    }
  }

  if (typeof cDriveFreeGb === 'number' && Number.isFinite(cDriveFreeGb)) {
    if (cDriveFreeGb < MIN_C_DISK_GB) {
      errors.push(
        `Ổ C: còn ${cDriveFreeGb.toFixed(2)} GB trống (< ngưỡng an toàn ${MIN_C_DISK_GB} GB).`,
      )
    }
  } else if (platform === 'win32') {
    const msg = 'Không đo được dung lượng trống ổ C: (PowerShell Get-PSDrive thất bại).'
    if (skipDiskCheck) {
      warnings.push(`${msg} Đã bỏ qua theo cờ --skip-disk-check.`)
    } else {
      errors.push(`${msg} Hãy sửa lỗi đo đĩa hoặc truyền --skip-disk-check để bỏ qua có chủ đích.`)
    }
  }

  if (typeof freeRamGb === 'number' && Number.isFinite(freeRamGb)) {
    if (freeRamGb < MIN_FREE_RAM_GB) {
      errors.push(
        `RAM trống hiện tại ${freeRamGb.toFixed(2)} GB (< ngưỡng tối thiểu ${MIN_FREE_RAM_GB} GB trước build/test).`,
      )
    }
  } else if (platform === 'win32') {
    errors.push('Không đo được dung lượng RAM trống hiện tại.')
  }

  return { ok: errors.length === 0, errors, warnings }
}

/**
 * Kiểm tra tệp `installer.nsi` do Tauri sinh ra có đóng đủ 4 DLL VC++ retail và 3 DLL CUDA 12.8
 * vào gốc `$INSTDIR` hay không.
 */
export function verifyNsisInstallerScript(nsiText) {
  const lower = String(nsiText || '').toLowerCase()
  const missing = REQUIRED_ALL_DLLS.filter((dll) => !lower.includes(dll.toLowerCase()))
  return {
    ok: missing.length === 0,
    checkedCount: REQUIRED_ALL_DLLS.length,
    missing,
  }
}

/**
 * Đối chiếu kết quả `node scripts/check-dll-deps.mjs <file>`:
 * - Bắt buộc exitCode === 0, 0 dòng `[LẠ]`, 0 dòng `[PHẢI DELAY-LOAD]`.
 * - Nếu `requireDelayLoadNvcuda === true`, bắt buộc thấy `nvcuda.dll` mang nhãn `[ok, delay-load]`.
 */
export function parseDllDepsOutput(stdout, exitCode, { requireDelayLoadNvcuda = false } = {}) {
  const text = String(stdout || '')
  const lines = text.split(/\r?\n/)
  const foreign = lines.filter((l) => l.includes('[LẠ]'))
  const badDelay = lines.filter((l) => l.includes('[PHẢI DELAY-LOAD]'))
  const hasDelayLoadNvcuda = lines.some(
    (l) => l.toLowerCase().includes('nvcuda.dll') && l.includes('[ok, delay-load]'),
  )
  const errors = []
  if (exitCode !== 0) errors.push(`check-dll-deps thoát mã ${exitCode}`)
  if (foreign.length > 0) errors.push(`phát hiện ${foreign.length} DLL lạ`)
  if (badDelay.length > 0) errors.push(`phát hiện ${badDelay.length} DLL bắt buộc delay-load nằm ở import tĩnh`)
  if (requireDelayLoadNvcuda && !hasDelayLoadNvcuda) {
    errors.push('không thấy dòng `[ok, delay-load]` cho `nvcuda.dll` trên binary CUDA')
  }
  return {
    ok: errors.length === 0,
    exitCode,
    foreignCount: foreign.length,
    badDelayCount: badDelay.length,
    hasDelayLoadNvcuda,
    errors,
  }
}

/** Phân tích đầu ra của `scripts/e2e-gateway-ci.mjs --release`. */
export function parseGatewayE2eOutput(stdout, exitCode) {
  const text = String(stdout || '')
  const passed = (text.match(/^✅/gm) || []).length
  const failed = (text.match(/^❌/gm) || []).length
  const skipped = (text.match(/^⏭️/gm) || []).length
  const mTotal = text.match(/(\d+)\/(\d+)\s+đạt/)
  const summaryPassed = mTotal ? Number.parseInt(mTotal[1], 10) : passed
  const summaryTotal = mTotal ? Number.parseInt(mTotal[2], 10) : passed + failed
  const hasModelLoaded = /model_loaded=true/i.test(text)
  const ok = exitCode === 0 && failed === 0 && summaryPassed === summaryTotal && summaryTotal > 0
  return {
    ok,
    exitCode,
    passed: summaryPassed,
    total: summaryTotal,
    failed,
    skipped,
    hasModelLoaded,
  }
}

/** Dựng danh sách các bước thực thi chuẩn (dùng cho `--dry-run` và ghi nhật ký). */
export function buildStepPlan(opts) {
  const steps = [
    'preflight: kiểm CUDAARCHS rỗng, ổ build/tạm ngoài C:, dung lượng đĩa, RAM, CUDA Toolkit',
    'installer-checks: npm run check:installer && npm run test:installer',
    'stage-dlls: node scripts/stage-vc-runtime.mjs (--verify-staged) && node scripts/stage-cuda-redist.mjs',
    'build-ui: npm run build:ui && node scripts/check-ui-dist.mjs && node scripts/kiem-goi-vrm.mjs --phai-co',
  ]
  if (!opts.skipCoreBin) {
    steps.push(
      `build-core-cuda: cargo build --release --locked -j ${opts.jobs} --features cuda --bin liva-native-core`,
    )
  }
  steps.push(
    `build-installer-cuda: (liva-desktop) npx tauri build -- --locked -j ${opts.jobs} --features cuda`,
    'verify-pe-and-nsi: kiểm installer.nsi đủ 7 DLL + check-dll-deps.mjs (0 DLL lạ, nvcuda.dll delay-load)',
  )
  if (opts.smokeE2e) {
    steps.push(
      'smoke-e2e: dàn bản sao cô lập kèm 7 DLL, tước CUDA khỏi PATH, chạy e2e-gateway-ci.mjs --release',
    )
  }
  steps.push(
    opts.keepStaged
      ? 'checksum-and-report: tính SHA-256 bộ cài/nhị phân (giữ thư mục dàn dựng theo --keep-staged)'
      : 'checksum-and-cleanup: tính SHA-256 bộ cài/nhị phân + dọn cuda-redist (0 tag, 0 GitHub Release)',
  )
  return steps
}

/** Tính SHA-256 (hex viết hoa) và kích thước byte của một tệp theo dạng stream. */
export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(1024 * 1024)
  let bytes = 0
  try {
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      hash.update(buf.subarray(0, n))
      bytes += n
    }
  } finally {
    fs.closeSync(fd)
  }
  return { sha256: hash.digest('hex').toUpperCase(), bytes }
}

function queryWindowsDriveFreeGb(driveLetter) {
  if (process.platform !== 'win32' || !driveLetter) return null
  const r = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `(Get-PSDrive -Name '${driveLetter}').Free`,
    ],
    { encoding: 'utf8' },
  )
  if (r.status !== 0) return null
  const val = Number.parseFloat(String(r.stdout || '').trim())
  return Number.isFinite(val) ? val / 1024 ** 3 : null
}

function queryFreeRamGb() {
  return os.freemem() / 1024 ** 3
}

function hasCommand(name) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which'
  return spawnSync(cmd, [name], { stdio: 'ignore' }).status === 0
}

function runChecked(cmd, args, { cwd = ROOT, env = process.env, label = cmd } = {}) {
  const t0 = Date.now()
  console.log(`\n==> [${label}] ${cmd} ${args.join(' ')}`)
  const r = spawnSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd),
  })
  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2))
  if (r.stdout) process.stdout.write(r.stdout)
  if (r.stderr) process.stderr.write(r.stderr)
  if (r.error) {
    throw new Error(`[${label}] lỗi khởi chạy tiến trình: ${r.error.message}`)
  }
  if (r.status !== 0) {
    throw new Error(`[${label}] thất bại với mã thoát ${r.status} sau ${elapsedSec}s`)
  }
  console.log(`<== [${label}] PASS (${elapsedSec}s)`)
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status ?? 0, elapsedSec }
}

function findNsisInstaller(targetDir) {
  const nsisDir = path.join(targetDir, 'release', 'bundle', 'nsis')
  if (!fs.existsSync(nsisDir)) {
    throw new Error(`Không tìm thấy thư mục NSIS đầu ra: ${nsisDir}`)
  }
  const exes = fs
    .readdirSync(nsisDir)
    .filter((f) => f.toLowerCase().endsWith('-setup.exe'))
    .map((f) => {
      const full = path.join(nsisDir, f)
      return { name: f, full, mtimeMs: fs.statSync(full).mtimeMs }
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  if (exes.length === 0) {
    throw new Error(`Không thấy tệp *-setup.exe trong ${nsisDir}`)
  }
  return exes[0].full
}

function getGitHeadCommit() {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : 'unknown'
}

function printHelp() {
  console.log(`Cách dùng: node scripts/build-windows-cuda-release.mjs [tuỳ chọn]

Tuỳ chọn:
  --target-dir <dir>         Thư mục CARGO_TARGET_DIR (bắt buộc ngoài ổ C:, vd D:\\liva-wt\\cuda-rust-target)
  --temp-dir <dir>           Thư mục TEMP/TMP (bắt buộc ngoài ổ C:, vd E:\\liva-data\\tmp)
  --sccache-dir <dir>        Thư mục SCCACHE_DIR (tuỳ chọn)
  --jobs <1|2>               Số luồng biên dịch song song Cargo (mặc định 2, tối đa 2)
  --smoke-e2e                Chạy e2e-gateway-ci.mjs --release trên bản sao cô lập sau khi tước CUDA khỏi PATH
  --models-dir <dir>         Thư mục chứa GGUF cho --smoke-e2e (tạm trỏ localModelsDir rồi khôi phục nguyên văn)
  --report-json <file>       Ghi biên bản kết quả JSON (commit, SHA-256, DLL deps, E2E)
  --keep-staged              Không dọn liva-desktop/src-tauri/cuda-redist sau khi chạy
  --skip-core-bin            Bỏ qua bước biên dịch riêng binary liva-native-core.exe
  --skip-disk-check          Cho phép tiếp tục khi PowerShell không đo được dung lượng đĩa (mặc định fail-closed)
  --dry-run                  Chỉ kiểm preflight và in kế hoạch các bước, không biên dịch
  --help, -h                 Hiện hướng dẫn này
`)
}

/**
 * Tạm trỏ `ai.localModelsDir` trong `liva-config.json` khi chạy `--smoke-e2e --models-dir`
 * và luôn hoàn nguyên sạch (kể cả khi thiếu tệp cấu hình ban đầu ENOENT, ném lỗi, hoặc nhận SIGINT/SIGTERM — LD13-10).
 */
export function withTemporaryModelsDirConfig(
  configPath,
  modelsDir,
  fn,
  { signalTarget = process, onSignalExit = (sig) => process.exit(sig === 'SIGINT' ? 130 : 143) } = {},
) {
  if (!modelsDir) {
    return fn()
  }
  let originalConfig = null
  let existed = false
  let restored = false

  const restore = () => {
    if (restored) return
    restored = true
    try {
      if (existed && originalConfig !== null) {
        fs.writeFileSync(configPath, originalConfig, 'utf8')
      } else if (!existed && fs.existsSync(configPath)) {
        fs.rmSync(configPath, { force: true })
      }
    } catch (err) {
      console.error(`⚠️ Không hoàn nguyên được ${configPath}: ${err.message}`)
    }
  }

  const onSigInt = () => {
    restore()
    onSignalExit('SIGINT')
  }
  const onSigTerm = () => {
    restore()
    onSignalExit('SIGTERM')
  }

  signalTarget.once('SIGINT', onSigInt)
  signalTarget.once('SIGTERM', onSigTerm)

  try {
    try {
      originalConfig = fs.readFileSync(configPath, 'utf8')
      existed = true
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        originalConfig = null
        existed = false
      } else {
        throw err
      }
    }

    const cfg = existed ? JSON.parse(originalConfig) : {}
    cfg.ai = cfg.ai || {}
    cfg.ai.localModelsDir = modelsDir
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
    return fn()
  } finally {
    signalTarget.off('SIGINT', onSigInt)
    signalTarget.off('SIGTERM', onSigTerm)
    restore()
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2), process.env)
  if (opts.help) {
    printHelp()
    return
  }

  const targetDrive = extractDriveLetter(opts.targetDir)
  const targetDriveFreeGb = queryWindowsDriveFreeGb(targetDrive)
  const cDriveFreeGb = queryWindowsDriveFreeGb('C')
  const freeRamGb = queryFreeRamGb()

  const preflight = validatePreflight({
    targetDir: opts.targetDir,
    tempDir: opts.tempDir,
    jobs: opts.jobs,
    cudaArchs: process.env.CUDAARCHS || '',
    targetDriveFreeGb,
    cDriveFreeGb,
    freeRamGb,
    platform: process.platform,
    allowCustomCudaArchs: opts.allowCustomCudaArchs,
    skipDiskCheck: opts.skipDiskCheck,
  })

  const plan = buildStepPlan(opts)
  console.log('=== LIVA Windows CUDA Release Pipeline (K227 / N67) ===')
  console.log(`Commit HEAD : ${getGitHeadCommit()}`)
  console.log(`Target dir  : ${opts.targetDir || '(chưa đặt)'} (trống: ${targetDriveFreeGb?.toFixed(2) ?? 'n/a'} GB)`)
  console.log(`Temp dir    : ${opts.tempDir || '(chưa đặt)'}`)
  console.log(`C: free     : ${cDriveFreeGb?.toFixed(2) ?? 'n/a'} GB | RAM free: ${freeRamGb.toFixed(2)} GB`)
  console.log(`Jobs        : ${opts.jobs} | CUDAARCHS: '${process.env.CUDAARCHS || ''}'`)

  if (!preflight.ok) {
    console.error('\n❌ Preflight KHÔNG ĐẠT (fail-closed):')
    for (const err of preflight.errors) console.error(`  - ${err}`)
    process.exit(1)
  }

  console.log('\nKế hoạch thực thi:')
  plan.forEach((step, idx) => console.log(`  ${idx + 1}. ${step}`))

  if (opts.dryRun) {
    console.log('\n✅ --dry-run PASS (đủ tiền điều kiện, không biên dịch).')
    return
  }

  fs.mkdirSync(opts.targetDir, { recursive: true })
  fs.mkdirSync(opts.tempDir, { recursive: true })

  const useSccache = hasCommand('sccache')
  const buildEnv = {
    ...process.env,
    CARGO_TARGET_DIR: opts.targetDir,
    TEMP: opts.tempDir,
    TMP: opts.tempDir,
    CARGO_INCREMENTAL: '0',
    CARGO_BUILD_JOBS: String(opts.jobs),
  }
  delete buildEnv.CUDAARCHS
  // Bản phát hành: hook kiểm .vrm của Tauri phải chặt, biến bản-tại-máy không được lọt vào.
  delete buildEnv.LIVA_BAN_DUNG_TAI_MAY
  if (useSccache) {
    buildEnv.RUSTC_WRAPPER = 'sccache'
    if (opts.sccacheDir) buildEnv.SCCACHE_DIR = opts.sccacheDir
  }

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const tStart = Date.now()
  const report = {
    schemaVersion: 1,
    timestampUtc: new Date().toISOString(),
    commit: getGitHeadCommit(),
    platform: process.platform,
    arch: process.arch,
    targetDir: opts.targetDir,
    tempDir: opts.tempDir,
    jobs: opts.jobs,
    useSccache,
    preflight: {
      targetDriveFreeGb: targetDriveFreeGb ? Number(targetDriveFreeGb.toFixed(2)) : null,
      cDriveFreeGb: cDriveFreeGb ? Number(cDriveFreeGb.toFixed(2)) : null,
      freeRamGb: Number(freeRamGb.toFixed(2)),
    },
    steps: {},
    dllDeps: {},
    artifacts: {},
    smokeE2e: null,
  }

  try {
    report.steps.checkInstaller = runChecked(npmCmd, ['run', 'check:installer'], {
      env: buildEnv,
      label: 'check:installer',
    }).elapsedSec
    report.steps.testInstaller = runChecked(npmCmd, ['run', 'test:installer'], {
      env: buildEnv,
      label: 'test:installer',
    }).elapsedSec

    report.steps.stageVc = runChecked(process.execPath, ['scripts/stage-vc-runtime.mjs'], {
      env: buildEnv,
      label: 'stage-vc-runtime',
    }).elapsedSec
    runChecked(process.execPath, ['scripts/stage-vc-runtime.mjs', '--verify-staged'], {
      env: buildEnv,
      label: 'verify-vc-runtime',
    })
    report.steps.stageCuda = runChecked(process.execPath, ['scripts/stage-cuda-redist.mjs'], {
      env: buildEnv,
      label: 'stage-cuda-redist',
    }).elapsedSec

    report.steps.buildUi = runChecked(npmCmd, ['run', 'build:ui'], {
      env: buildEnv,
      label: 'build:ui',
    }).elapsedSec
    report.steps.checkUiDist = runChecked(process.execPath, ['scripts/check-ui-dist.mjs'], {
      env: buildEnv,
      label: 'check-ui-dist',
    }).elapsedSec
    report.steps.checkVrm = runChecked(process.execPath, ['scripts/kiem-goi-vrm.mjs', '--phai-co'], {
      env: buildEnv,
      label: 'kiem-goi-vrm (--phai-co)',
    }).elapsedSec

    if (!opts.skipCoreBin) {
      report.steps.buildCoreCuda = runChecked(
        'cargo',
        ['build', '--release', '--locked', '-j', String(opts.jobs), '--features', 'cuda', '--bin', 'liva-native-core'],
        { env: buildEnv, label: 'cargo build liva-native-core (--features cuda)' },
      ).elapsedSec
    }

    report.steps.tauriBuildCuda = runChecked(
      npxCmd,
      ['tauri', 'build', '--', '--locked', '-j', String(opts.jobs), '--features', 'cuda'],
      { cwd: path.join(ROOT, 'liva-desktop'), env: buildEnv, label: 'tauri build (--features cuda)' },
    ).elapsedSec

    // Kiểm installer.nsi
    const nsiPath = path.join(opts.targetDir, 'release', 'nsis', 'x64', 'installer.nsi')
    if (!fs.existsSync(nsiPath)) {
      throw new Error(`Không tìm thấy tệp NSIS sinh ra: ${nsiPath}`)
    }
    const nsiCheck = verifyNsisInstallerScript(fs.readFileSync(nsiPath, 'utf8'))
    report.installerNsi = { path: nsiPath, ...nsiCheck }
    if (!nsiCheck.ok) {
      throw new Error(`installer.nsi thiếu DLL bắt buộc: ${nsiCheck.missing.join(', ')}`)
    }

    // Kiểm check-dll-deps trên 2 binary + 7 DLL dàn dựng
    const desktopExe = path.join(opts.targetDir, 'release', 'liva-desktop.exe')
    const coreExe = path.join(opts.targetDir, 'release', 'liva-native-core.exe')
    const vcDir = path.join(ROOT, 'liva-desktop', 'src-tauri', 'vc-runtime')
    const cudaDir = path.join(ROOT, 'liva-desktop', 'src-tauri', 'cuda-redist')

    const peTargets = [
      { key: 'liva-desktop.exe', file: desktopExe, requireDelayLoadNvcuda: true },
      ...(!opts.skipCoreBin
        ? [{ key: 'liva-native-core.exe', file: coreExe, requireDelayLoadNvcuda: true }]
        : []),
      ...REQUIRED_VCRT_DLLS.map((d) => ({ key: d, file: path.join(vcDir, d), requireDelayLoadNvcuda: false })),
      ...REQUIRED_CUDA_DLLS.map((d) => ({ key: d, file: path.join(cudaDir, d), requireDelayLoadNvcuda: false })),
    ]

    for (const target of peTargets) {
      const r = spawnSync(process.execPath, ['scripts/check-dll-deps.mjs', target.file], {
        cwd: ROOT,
        env: buildEnv,
        encoding: 'utf8',
      })
      const parsed = parseDllDepsOutput(r.stdout + '\n' + r.stderr, r.status ?? 1, {
        requireDelayLoadNvcuda: target.requireDelayLoadNvcuda,
      })
      report.dllDeps[target.key] = parsed
      if (!parsed.ok) {
        throw new Error(`check-dll-deps thất bại cho ${target.key}: ${parsed.errors.join('; ')}`)
      }
      console.log(`  ✅ [check-dll-deps] ${target.key}: 0 DLL lạ${target.requireDelayLoadNvcuda ? ', nvcuda.dll [ok, delay-load]' : ''}`)
    }

    // Tính SHA-256 bộ cài NSIS & nhị phân
    const installerExe = findNsisInstaller(opts.targetDir)
    report.artifacts.installer = {
      path: installerExe,
      ...computeFileSha256(installerExe),
    }
    report.artifacts.desktopExe = {
      path: desktopExe,
      ...computeFileSha256(desktopExe),
    }
    if (!opts.skipCoreBin && fs.existsSync(coreExe)) {
      report.artifacts.coreExe = {
        path: coreExe,
        ...computeFileSha256(coreExe),
      }
    }

    // Smoke E2E với GGUF thật trên bản sao cô lập kèm 7 DLL và PATH tước sạch CUDA
    if (opts.smokeE2e) {
      if (opts.skipCoreBin || !fs.existsSync(coreExe)) {
        throw new Error('--smoke-e2e yêu cầu liva-native-core.exe (không dùng kèm --skip-core-bin)')
      }
      const smokeDir = path.join(
        opts.tempDir,
        `k227-smoke-${report.commit.slice(0, 8)}-${Date.now()}`,
      )
      fs.mkdirSync(smokeDir, { recursive: true })
      const isolatedCore = path.join(smokeDir, 'liva-native-core.exe')
      fs.copyFileSync(coreExe, isolatedCore)
      for (const dll of REQUIRED_VCRT_DLLS) {
        fs.copyFileSync(path.join(vcDir, dll), path.join(smokeDir, dll))
      }
      for (const dll of REQUIRED_CUDA_DLLS) {
        fs.copyFileSync(path.join(cudaDir, dll), path.join(smokeDir, dll))
      }

      // Kiểm check-dll-deps trực tiếp trên bản sao cô lập kèm 7 DLL cạnh binary
      const isoDeps = spawnSync(process.execPath, ['scripts/check-dll-deps.mjs', isolatedCore], {
        cwd: ROOT,
        env: buildEnv,
        encoding: 'utf8',
      })
      const isoParsed = parseDllDepsOutput(isoDeps.stdout + '\n' + isoDeps.stderr, isoDeps.status ?? 1, {
        requireDelayLoadNvcuda: true,
      })
      if (!isoParsed.ok) {
        throw new Error(`check-dll-deps bản cô lập thất bại: ${isoParsed.errors.join('; ')}`)
      }

      const { cleanedPath, removed } = stripCudaFromPath(buildEnv.PATH || buildEnv.Path || '', ';')
      const smokeEnv = { ...buildEnv, PATH: cleanedPath }
      delete smokeEnv.Path

      const configPath = path.join(ROOT, 'data', 'liva-config.json')
      withTemporaryModelsDirConfig(configPath, opts.modelsDir, () => {
        const e2eRes = runChecked(
          process.execPath,
          ['scripts/e2e-gateway-ci.mjs', '--release', '--bin', isolatedCore],
          { env: smokeEnv, label: 'e2e-gateway-ci --release (PATH stripped CUDA)' },
        )
        const parsedE2e = parseGatewayE2eOutput(e2eRes.stdout, e2eRes.status)
        report.smokeE2e = {
          isolatedDir: smokeDir,
          removedCudaPathEntries: removed.length,
          elapsedSec: e2eRes.elapsedSec,
          isolatedDllDepsOk: isoParsed.ok,
          ...parsedE2e,
        }
        if (!parsedE2e.ok) {
          throw new Error(`e2e-gateway-ci không đạt: ${JSON.stringify(parsedE2e)}`)
        }
      })
    }

    report.totalElapsedSec = Number(((Date.now() - tStart) / 1000).toFixed(2))
    if (opts.reportJson) {
      fs.mkdirSync(path.dirname(path.resolve(opts.reportJson)), { recursive: true })
      fs.writeFileSync(opts.reportJson, JSON.stringify(report, null, 2) + '\n', 'utf8')
      console.log(`\nĐã ghi báo cáo JSON: ${opts.reportJson}`)
    }

    console.log('\n=== HOÀN TẤT BỘ CÀI WINDOWS CUDA (K227 / N67) ===')
    console.log(`Installer : ${report.artifacts.installer.path}`)
    console.log(`Size      : ${report.artifacts.installer.bytes} B`)
    console.log(`SHA-256   : ${report.artifacts.installer.sha256}`)
    console.log(`Tổng thời gian: ${report.totalElapsedSec}s`)
  } finally {
    if (!opts.keepStaged) {
      spawnSync(process.execPath, ['scripts/stage-cuda-redist.mjs', '--clean'], {
        cwd: ROOT,
        env: buildEnv,
        stdio: 'inherit',
      })
    }
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) {
  main().catch((err) => {
    console.error(`\n❌ Lỗi quy trình CUDA release: ${err.message}`)
    process.exit(1)
  })
}
