import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  REQUIRED_ALL_DLLS,
  buildStepPlan,
  computeFileSha256,
  isDriveC,
  parseCliArgs,
  parseDllDepsOutput,
  parseGatewayE2eOutput,
  stripCudaFromPath,
  validatePreflight,
  verifyNsisInstallerScript,
  withTemporaryModelsDirConfig,
} from './build-windows-cuda-release.mjs'

test('K227 preflight: chấp nhận cấu hình chuẩn trên D:/E:, CUDAARCHS rỗng, jobs=2', () => {
  const res = validatePreflight({
    targetDir: 'D:\\liva-wt\\cuda-rust-target',
    tempDir: 'E:\\liva-data\\tmp',
    jobs: 2,
    cudaArchs: '',
    targetDriveFreeGb: 120,
    cDriveFreeGb: 42,
    freeRamGb: 18,
    platform: 'win32',
  })
  assert.equal(res.ok, true)
  assert.deepEqual(res.errors, [])
})

test('K227 preflight NC: chặn fail-closed khi CUDAARCHS khác rỗng, ghi lên C:, thiếu RAM/đĩa hoặc jobs > 2', () => {
  const res = validatePreflight({
    targetDir: 'C:\\Users\\Admin\\target',
    tempDir: 'c:/temp',
    jobs: 8,
    cudaArchs: '120a-real',
    targetDriveFreeGb: 12.5,
    cDriveFreeGb: 8.0,
    freeRamGb: 2.5,
    platform: 'win32',
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes('CUDAARCHS')), 'phải chặn CUDAARCHS')
  assert.ok(res.errors.some((e) => e.includes('CARGO_TARGET_DIR')), 'phải chặn target trên C:')
  assert.ok(res.errors.some((e) => e.includes('TEMP/TMP')), 'phải chặn temp trên C:')
  assert.ok(res.errors.some((e) => e.includes('--jobs')), 'phải chặn jobs > 2')
  assert.ok(res.errors.some((e) => e.includes('Ổ build')), 'phải chặn thiếu đĩa build')
  assert.ok(res.errors.some((e) => e.includes('Ổ C:')), 'phải chặn thiếu đĩa C:')
  assert.ok(res.errors.some((e) => e.includes('RAM trống')), 'phải chặn thiếu RAM')
})

test('K227 preflight: chặn khi chạy ngoài Windows', () => {
  const res = validatePreflight({
    targetDir: '/tmp/target',
    tempDir: '/tmp/tmp',
    jobs: 2,
    cudaArchs: '',
    platform: 'linux',
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes('chỉ chạy trên Windows')))
})

test('K227 isDriveC: nhận đúng các dạng đường dẫn ổ C: và không báo nhầm ổ D:/E:', () => {
  assert.equal(isDriveC('C:\\temp'), true)
  assert.equal(isDriveC('c:/Users/Admin'), true)
  assert.equal(isDriveC('C:'), true)
  assert.equal(isDriveC('D:\\liva-wt\\target'), false)
  assert.equal(isDriveC('E:\\liva-data\\tmp'), false)
  assert.equal(isDriveC('/var/tmp'), false)
})

test('K227 stripCudaFromPath: tước sạch mọi đường dẫn CUDA Toolkit và giữ nguyên các mục khác', () => {
  const raw = [
    'C:\\Windows\\System32',
    'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v12.8\\bin',
    'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v12.8\\libnvvp',
    'D:\\tools\\cuda\\bin',
    'E:\\tools\\node',
  ].join(';')
  const { cleanedPath, removed } = stripCudaFromPath(raw, ';')
  assert.equal(removed.length, 3)
  assert.equal(cleanedPath, 'C:\\Windows\\System32;E:\\tools\\node')
})

test('K227 verifyNsisInstallerScript: đạt khi đủ 7 DLL, trượt khi thiếu bất kỳ DLL nào', () => {
  const goodNsi = REQUIRED_ALL_DLLS.map((d) => `File /oname=${d} "resources\\${d}"`).join('\n')
  const okRes = verifyNsisInstallerScript(goodNsi)
  assert.equal(okRes.ok, true)
  assert.equal(okRes.checkedCount, 7)
  assert.deepEqual(okRes.missing, [])

  const badNsi = goodNsi.replaceAll('cublasLt64_12.dll', 'other.dll')
  const badRes = verifyNsisInstallerScript(badNsi)
  assert.equal(badRes.ok, false)
  assert.deepEqual(badRes.missing, ['cublasLt64_12.dll'])
})

test('K227 parseDllDepsOutput: xác nhận 0 DLL lạ + nvcuda.dll delay-load và bắt lỗi NC', () => {
  const goodOut = [
    '  [ok] KERNEL32.dll',
    '  [ok] cudart64_12.dll (cạnh binary)',
    '  [ok, delay-load] nvcuda.dll',
  ].join('\n')
  const pass = parseDllDepsOutput(goodOut, 0, { requireDelayLoadNvcuda: true })
  assert.equal(pass.ok, true)
  assert.equal(pass.hasDelayLoadNvcuda, true)
  assert.equal(pass.foreignCount, 0)

  const badStaticNvcuda = [
    '  [ok] KERNEL32.dll',
    '  [PHẢI DELAY-LOAD] nvcuda.dll',
  ].join('\n')
  const failDelay = parseDllDepsOutput(badStaticNvcuda, 1, { requireDelayLoadNvcuda: true })
  assert.equal(failDelay.ok, false)
  assert.equal(failDelay.badDelayCount, 1)

  const badForeign = [
    '  [ok] KERNEL32.dll',
    '  [ok, delay-load] nvcuda.dll',
    '  [LẠ] strange_vendor.dll',
  ].join('\n')
  const failForeign = parseDllDepsOutput(badForeign, 1, { requireDelayLoadNvcuda: true })
  assert.equal(failForeign.ok, false)
  assert.equal(failForeign.foreignCount, 1)
})

test('K227 parseGatewayE2eOutput: đọc đúng tổng kết 10/10 có model thật', () => {
  const out = [
    '✅ Lõi khởi động và trả lời qua stdin — 120 ms',
    '✅ health_check khớp trạng thái engine thật — model_loaded=true status=ready',
    '⏭️ bỏ qua: thiếu model embedding',
    'Tổng kết: 10/10 đạt (có model chat), bỏ qua embedding',
  ].join('\n')
  const parsed = parseGatewayE2eOutput(out, 0)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.passed, 10)
  assert.equal(parsed.total, 10)
  assert.equal(parsed.skipped, 1)
  assert.equal(parsed.hasModelLoaded, true)

  const fail = parseGatewayE2eOutput('❌ lỗi\nTổng kết: 9/10 đạt', 1)
  assert.equal(fail.ok, false)
})

test('K227 parseCliArgs + buildStepPlan + computeFileSha256 hoạt động nhất quán', () => {
  const opts = parseCliArgs(
    [
      '--target-dir', 'D:\\liva-wt\\cuda-rust-target',
      '--temp-dir', 'E:\\liva-data\\tmp',
      '--jobs', '2',
      '--smoke-e2e',
      '--models-dir', 'E:\\liva-data\\llm',
      '--dry-run',
    ],
    {},
  )
  assert.equal(opts.targetDir, 'D:\\liva-wt\\cuda-rust-target')
  assert.equal(opts.smokeE2e, true)
  assert.equal(opts.dryRun, true)

  const plan = buildStepPlan(opts)
  assert.ok(plan.some((s) => s.startsWith('build-core-cuda:')))
  assert.ok(plan.some((s) => s.startsWith('build-installer-cuda:')))
  assert.ok(plan.some((s) => s.startsWith('smoke-e2e:')))
  assert.ok(plan.some((s) => s.includes('0 tag, 0 GitHub Release')))

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k227-test-'))
  const sampleFile = path.join(tmpDir, 'sample.bin')
  try {
    fs.writeFileSync(sampleFile, 'liva-cuda-k227')
    const { sha256, bytes } = computeFileSha256(sampleFile)
    assert.equal(bytes, 14)
    assert.equal(sha256.length, 64)
    assert.equal(sha256, sha256.toUpperCase())
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('LD13-10 preflight fail-closed khi không đo được dung lượng đĩa trên Windows (null)', () => {
  const resTargetNull = validatePreflight({
    targetDir: 'D:\\liva-wt\\cuda-rust-target',
    tempDir: 'E:\\liva-data\\tmp',
    jobs: 2,
    cudaArchs: '',
    targetDriveFreeGb: null,
    cDriveFreeGb: 42,
    freeRamGb: 18,
    platform: 'win32',
  })
  assert.equal(
    resTargetNull.ok,
    false,
    'LD13-10: không đo được dung lượng ổ build (null) phải fail-closed thay vì bỏ qua im lặng',
  )
  assert.ok(resTargetNull.errors.some((e) => e.includes('ổ build') || e.includes('Ổ build')))

  const resCNull = validatePreflight({
    targetDir: 'D:\\liva-wt\\cuda-rust-target',
    tempDir: 'E:\\liva-data\\tmp',
    jobs: 2,
    cudaArchs: '',
    targetDriveFreeGb: 120,
    cDriveFreeGb: null,
    freeRamGb: 18,
    platform: 'win32',
  })
  assert.equal(
    resCNull.ok,
    false,
    'LD13-10: không đo được dung lượng ổ C: (null) phải fail-closed thay vì bỏ qua im lặng',
  )

  // Khi truyền --skip-disk-check, cho phép qua kèm cảnh báo tường minh
  const skipped = validatePreflight({
    targetDir: 'D:\\liva-wt\\cuda-rust-target',
    tempDir: 'E:\\liva-data\\tmp',
    jobs: 2,
    cudaArchs: '',
    targetDriveFreeGb: null,
    cDriveFreeGb: null,
    freeRamGb: 18,
    platform: 'win32',
    skipDiskCheck: true,
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.warnings.length, 2)
})

test('LD13-10 withTemporaryModelsDirConfig xử lý ENOENT, hoàn nguyên khi lỗi và khi nhận SIGINT', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ld13-10-cfg-'))
  try {
    // Ca 1: tệp config chưa tồn tại (ENOENT) -> tạo tạm rồi dọn sạch khi lỗi
    const missingCfg = path.join(tmpDir, 'nested', 'liva-config.json')
    assert.throws(() => {
      withTemporaryModelsDirConfig(missingCfg, 'E:\\models', () => {
        const cur = JSON.parse(fs.readFileSync(missingCfg, 'utf8'))
        assert.equal(cur.ai.localModelsDir, 'E:\\models')
        throw new Error('simulated smoke failure')
      })
    }, /simulated smoke failure/)
    assert.equal(fs.existsSync(missingCfg), false, 'phải dọn tệp cấu hình tạm sinh từ ENOENT')

    // Ca 2: tệp config đã có sẵn + mô phỏng SIGINT giữa chừng -> hoàn nguyên nguyên văn
    const existingCfg = path.join(tmpDir, 'liva-config.json')
    const original = JSON.stringify({ ai: { localModelsDir: 'D:\\orig' } }, null, 2) + '\n'
    fs.writeFileSync(existingCfg, original, 'utf8')
    const fakeSignals = new EventEmitter()
    let exitSig = null
    withTemporaryModelsDirConfig(
      existingCfg,
      'E:\\override-models',
      () => {
        const mid = JSON.parse(fs.readFileSync(existingCfg, 'utf8'))
        assert.equal(mid.ai.localModelsDir, 'E:\\override-models')
        fakeSignals.emit('SIGINT')
        assert.equal(
          fs.readFileSync(existingCfg, 'utf8'),
          original,
          'SIGINT phải hoàn nguyên nguyên văn liva-config.json ngay lập tức',
        )
      },
      { signalTarget: fakeSignals, onSignalExit: (sig) => { exitSig = sig } },
    )
    assert.equal(exitSig, 'SIGINT')
    assert.equal(fs.readFileSync(existingCfg, 'utf8'), original)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
