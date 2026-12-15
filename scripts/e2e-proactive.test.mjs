import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCoreEnv,
  evaluateProactiveRun,
  parseArgs,
  parseProactiveTicks,
  scrubLogText,
} from './e2e-proactive.mjs'

test('parseArgs: mặc định tắt realGovernor; --real-governor và --expect-skipped-load bật đúng cờ', () => {
  const def = parseArgs([])
  assert.equal(def.realGovernor, false)
  assert.equal(def.expectSkippedLoad, false)
  assert.equal(def.minTicks, 3)

  const rg = parseArgs(['--real-governor', '--min-ticks', '2', '--log-out', 'a.log'])
  assert.equal(rg.realGovernor, true)
  assert.equal(rg.expectSkippedLoad, false)
  assert.equal(rg.minTicks, 2)
  assert.equal(rg.logOut, 'a.log')

  const sk = parseArgs(['--expect-skipped-load', '--gpu-samples-out', 'gpu.csv'])
  assert.equal(sk.realGovernor, true)
  assert.equal(sk.expectSkippedLoad, true)
  assert.equal(sk.gpuSamplesOut, 'gpu.csv')
})

test('buildCoreEnv: mặc định tắt governor; --real-governor giữ nguyên ngưỡng mặc định và tôn trọng override NC', () => {
  const offEnv = buildCoreEnv({}, '/tmp/mcp.json', { realGovernor: false })
  assert.equal(offEnv.LIVA_GAME_MODE, 'off')
  assert.equal(offEnv.LIVA_BUSY_CPU_PERCENT, '0')
  assert.equal(offEnv.LIVA_BUSY_GPU_PERCENT, '0')

  const realEnv = buildCoreEnv({}, '/tmp/mcp.json', { realGovernor: true })
  assert.equal(realEnv.LIVA_GAME_MODE, undefined)
  assert.equal(realEnv.LIVA_BUSY_CPU_PERCENT, undefined)
  assert.equal(realEnv.LIVA_BUSY_GPU_PERCENT, undefined)
  assert.equal(realEnv.LIVA_PROACTIVE, '1')

  // NC: người gọi đặt LIVA_BUSY_GPU_PERCENT=0 phải được giữ nguyên ở chế độ --real-governor
  const ncEnv = buildCoreEnv({ LIVA_BUSY_GPU_PERCENT: '0' }, '/tmp/mcp.json', { realGovernor: true })
  assert.equal(ncEnv.LIVA_BUSY_GPU_PERCENT, '0')
})

test('parseProactiveTicks & evaluateProactiveRun: nhận diện skipped_load dưới tải GPU thật và từ chối khi tắt ngưỡng (NC)', () => {
  const skippedLog = [
    '2026-12-15T08:00:10Z INFO liva_native_core::proactive: proactive: bỏ tick vì governor báo tải vượt ngưỡng proactive_tick="skipped_load" fullscreen=false forced=false cpu_percent=-1 cpu_threshold=85 gpu_percent=94 gpu_threshold=80',
    '2026-12-15T08:00:20Z INFO liva_native_core::proactive: proactive: bỏ tick vì governor báo tải vượt ngưỡng proactive_tick="skipped_load" fullscreen=false forced=false cpu_percent=-1 cpu_threshold=85 gpu_percent=96 gpu_threshold=80',
    '2026-12-15T08:00:30Z INFO liva_native_core::proactive: proactive: bỏ tick vì governor báo tải vượt ngưỡng proactive_tick="skipped_load" fullscreen=false forced=false cpu_percent=-1 cpu_threshold=85 gpu_percent=92 gpu_threshold=80',
  ].join('\n')

  const ticks = parseProactiveTicks(skippedLog)
  assert.equal(ticks.skippedLoad.length, 3)
  assert.equal(ticks.ran, 0)
  assert.equal(ticks.skippedLoad[0].gpuPercent, 94)
  assert.equal(ticks.skippedLoad[0].gpuThreshold, 80)

  const okRes = evaluateProactiveRun({
    stderr: skippedLog,
    reportsResponse: { status: 'ok', data: { reports: [] } },
    expectSkippedLoad: true,
    minTicks: 3,
    elapsedSec: 31,
  })
  assert.equal(okRes.failed, 0, `phải đạt đủ kiểm tra skipped_load: ${JSON.stringify(okRes.checks)}`)

  // NC: nếu LIVA_BUSY_GPU_PERCENT=0 làm tick chạy thật và sinh báo cáo → expectSkippedLoad PHẢI fail
  const ranLog = [
    '2026-12-15T08:00:10Z INFO liva_native_core::proactive: proactive: tick đã chạy proactive_tick="ran" reminded=1 errors=0',
    '2026-12-15T08:00:20Z INFO liva_native_core::proactive: proactive: tick đã chạy proactive_tick="ran" reminded=0 errors=0',
    '2026-12-15T08:00:30Z INFO liva_native_core::proactive: proactive: tick đã chạy proactive_tick="ran" reminded=0 errors=0',
  ].join('\n')
  const ncFail = evaluateProactiveRun({
    stderr: ranLog,
    reportsResponse: {
      status: 'ok',
      data: {
        reports: [
          { id: 1, level: 'urgent', source: 'learning_hub:sirius', kind: 'deadline' },
          { id: 2, level: 'important', source: 'proactive:urgent:1', kind: 'proactive_reminder' },
        ],
      },
    },
    expectSkippedLoad: true,
    minTicks: 3,
    elapsedSec: 31,
  })
  assert.ok(ncFail.failed >= 4, 'NC với ran thay vì skipped_load phải fail ít nhất 4 tiêu chí')

  // Chế độ không tải (ran) phải đạt trên cùng log ranLog
  const idleOk = evaluateProactiveRun({
    stderr: ranLog,
    reportsResponse: {
      status: 'ok',
      data: {
        reports: [
          { id: 1, level: 'urgent', source: 'learning_hub:sirius', kind: 'deadline' },
          { id: 2, level: 'important', source: 'proactive:urgent:1', kind: 'proactive_reminder' },
        ],
      },
    },
    expectSkippedLoad: false,
    minTicks: 3,
    elapsedSec: 31,
  })
  assert.equal(idleOk.failed, 0)

  // Kiểm tra không cho qua nếu skipped_load chỉ do ép LIVA_GAME_MODE=on (forced=true)
  const forcedLog =
    '2026-12-15T08:00:10Z INFO proactive_tick="skipped_load" fullscreen=false forced=true cpu_percent=-1 cpu_threshold=85 gpu_percent=5 gpu_threshold=80\n'
      .repeat(3)
  const forcedFail = evaluateProactiveRun({
    stderr: forcedLog,
    reportsResponse: { status: 'ok', data: { reports: [] } },
    expectSkippedLoad: true,
    minTicks: 3,
  })
  assert.equal(forcedFail.failed, 1, 'forced=true không được tính là tải GPU thật')
})

test('scrubLogText: che khoá/token nếu vô tình xuất hiện trong log', () => {
  const s = scrubLogText('LIVA_ENCRYPTION_KEY=00000000000000000000000000000000 sk-1234567890abcdef')
  assert.ok(!s.includes('0000000000000000'))
  assert.ok(!s.includes('sk-1234567890abcdef'))
})
