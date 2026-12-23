import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseLlmTurnLine } from './llm-turn-bench.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BENCH_SCRIPT = path.join(HERE, 'llm-turn-bench.mjs')

const THUONG =
  '2026-11-30T10:00:00.123456Z  INFO liva_native_core::llm::engine: llm turn prompt_tokens=120 reused_prefix_tokens=100 prefill_tokens=20 prefill_ms=Some(123) completion_tokens=7 stop_reason=Eos'

test('đọc dòng thường có prefill_ms=Some(..)', () => {
  assert.deepEqual(parseLlmTurnLine(THUONG), {
    prompt_tokens: 120,
    reused_prefix_tokens: 100,
    prefill_tokens: 20,
    prefill_ms: 123,
    completion_tokens: 7,
    stop_reason: 'Eos',
  })
})

test('prefill_ms=None cho null', () => {
  const r = parseLlmTurnLine(THUONG.replace('Some(123)', 'None'))
  assert.equal(r.prefill_ms, null)
  assert.equal(r.prompt_tokens, 120)
})

test('chịu được mã màu ANSI của tracing', () => {
  const m = (k, v) => `\x1b[3m${k}\x1b[0m\x1b[2m=\x1b[0m${v}`
  const dong =
    '\x1b[2m2026-11-30T10:00:00Z\x1b[0m \x1b[32m INFO\x1b[0m \x1b[2mliva::llm::engine\x1b[0m\x1b[2m:\x1b[0m llm turn ' +
    [
      m('prompt_tokens', 50),
      m('reused_prefix_tokens', 0),
      m('prefill_tokens', 50),
      m('prefill_ms', 'Some(9)'),
      m('completion_tokens', 3),
      m('stop_reason', 'Length'),
    ].join(' ')
  const r = parseLlmTurnLine(dong)
  assert.equal(r.prompt_tokens, 50)
  assert.equal(r.reused_prefix_tokens, 0)
  assert.equal(r.prefill_ms, 9)
  assert.equal(r.stop_reason, 'Length')
})

test('dòng không liên quan trả null', () => {
  assert.equal(parseLlmTurnLine('2026-11-30T10:00:00Z  INFO liva: Router model loaded'), null)
  assert.equal(parseLlmTurnLine(''), null)
  assert.equal(parseLlmTurnLine(undefined), null)
  assert.equal(parseLlmTurnLine('llm turn nhưng thiếu trường'), null)
})

test('LD36-03: defaultBinPath không cứng .exe trên Linux/macOS, docThamSo không nuốt cờ kế tiếp và stderr có trần', async () => {
  const mod = await import('./llm-turn-bench.mjs')
  assert.equal(typeof mod.docThamSo, 'function', 'docThamSo phải được export')
  assert.equal(typeof mod.appendBoundedStderr, 'function', 'appendBoundedStderr phải được export')

  const linuxOpts = mod.docThamSo([], 'linux')
  assert.equal(linuxOpts.bin.endsWith('.exe'), false, `Linux không được cứng .exe: ${linuxOpts.bin}`)
  const winOpts = mod.docThamSo([], 'win32')
  assert.equal(winOpts.bin.endsWith('.exe'), true)

  assert.throws(() => mod.docThamSo(['--bin']), /--bin|thiếu/i)
  assert.throws(() => mod.docThamSo(['--bin', '--json']), /--bin|thiếu/i)
  assert.throws(() => mod.docThamSo(['--turns', '--json']), /--turns|thiếu/i)
  assert.throws(() => mod.docThamSo(['--timeout-s']), /--timeout-s|thiếu/i)

  let buf = ''
  for (let i = 0; i < 20; i += 1) {
    buf = mod.appendBoundedStderr(buf, 'x'.repeat(100), 256)
  }
  assert.ok(buf.length <= 256, `stderr phải bị chặn trần <= 256, thực tế ${buf.length}`)
})

test('LD36-03: CLI từ chối --bin --json và không gọi process.exit(1) cắt ngang finally khi lõi thoát sớm', () => {
  const badCli = spawnSync(process.execPath, [BENCH_SCRIPT, '--bin', '--json'], { encoding: 'utf8' })
  assert.notEqual(badCli.status, 0)
  assert.match(badCli.stderr, /--bin|thiếu/i)

  const src = fs.readFileSync(BENCH_SCRIPT, 'utf8')
  assert.doesNotMatch(src, /process\.exit\(\s*1\s*\)/, 'dùng process.exitCode / return 1 thay vì process.exit(1)')
})

test('LD36-03: chay() trả mã 1 sạch (không giết tiến trình) khi tiến trình con thoát sớm', async () => {
  const mod = await import('./llm-turn-bench.mjs')
  assert.equal(typeof mod.chay, 'function', 'chay phải được export')
  const { spawn } = await import('node:child_process')
  const code = await mod.chay(
    { bin: process.execPath, turns: 1, timeoutS: 5, json: true },
    {
      spawnImpl: (_bin, _args, options) =>
        spawn(process.execPath, ['-e', 'process.stderr.write("error: boom\\n"); process.exit(42)'], options),
    },
  )
  assert.equal(code, 1)
})

/**
 * Chạy chay() trong một tiến trình con riêng với lõi giả `fakeCore`, đúng như khối
 * main (gán process.exitCode rồi để tiến trình tự thoát). Quá hạn thì giết.
 */
function chayTrongTienTrinhCon({ fakeCore, before = '', timeoutS }, limitMs) {
  const harness = `
    import { spawn } from 'node:child_process'
    const { chay } = await import(${JSON.stringify(new URL('./llm-turn-bench.mjs', import.meta.url).href)})
    process.exitCode = await chay(
      { bin: process.execPath, turns: 1, timeoutS: ${timeoutS}, json: true },
      {
        spawnImpl: (_bin, _args, options) => {
          const core = spawn(process.execPath, ['-e', ${JSON.stringify(fakeCore)}], options)
          console.log('CORE_PID=' + core.pid)
          ${before}
          return core
        },
      },
    )
    console.log('CHAY_DONE')
  `
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', harness], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.on('data', (d) => (stderr += d))
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, limitMs)
    // 'exit' chứ không phải 'close': tiến trình cháu có thể còn giữ pipe.
    child.on('exit', (code) => {
      clearTimeout(timer)
      setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        resolve({ code, stdout, stderr, timedOut })
      }, 200)
    })
  })
}

function conSong(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function choChet(pid, ms) {
  const han = Date.now() + ms
  while (conSong(pid) && Date.now() < han) await new Promise((r) => setTimeout(r, 50))
  return !conSong(pid)
}

// Lõi giả luôn trả model_loaded=false và không in dòng quyết định nạp model.
const LOI_CHO_MAI = `
  let buf = ''
  process.stdin.on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i))
      buf = buf.slice(i + 1)
      process.stdout.write(JSON.stringify({ id: m.id, status: 'ok', data: { model_loaded: false } }) + '\\n')
    }
  })
  setInterval(() => {}, 1000)
`

test('LD36-03 (B2): SIGINT giết lõi con và thoát mã 130 ngay, không chờ hết --timeout-s', async () => {
  // Trên Windows child.kill('SIGINT') giết thẳng tiến trình, nên phát sự kiện ngay trong tiến trình con.
  const res = await chayTrongTienTrinhCon(
    { fakeCore: LOI_CHO_MAI, before: "setTimeout(() => process.emit('SIGINT'), 1500)", timeoutS: 60 },
    10_000,
  )
  const pid = Number(/CORE_PID=(\d+)/.exec(res.stdout)?.[1])
  assert.ok(pid > 0, res.stderr)
  try {
    assert.equal(res.timedOut, false, 'SIGINT không dừng được bench')
    assert.equal(res.code, 130, res.stderr)
    assert.equal(await choChet(pid, 3000), true, 'lõi con còn sống sau SIGINT')
  } finally {
    if (conSong(pid)) process.kill(pid, 'SIGKILL')
  }
})

test('LD36-03: bench tự thoát dù tiến trình cháu của lõi còn giữ pipe stdout/stderr', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ld36-pipe-'))
  const pidFile = path.join(tmp, 'grandchild.pid')
  const fakeCore = `
    const { spawn } = require('node:child_process')
    const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))
    g.unref()
    process.exit(42)
  `
  try {
    const res = await chayTrongTienTrinhCon({ fakeCore, timeoutS: 20 }, 10_000)
    assert.match(res.stdout, /CHAY_DONE/, res.stderr)
    assert.equal(res.timedOut, false, 'chay() đã trả về nhưng tiến trình không thoát')
    assert.equal(res.code, 1, res.stderr)
  } finally {
    const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : 0
    if (pid > 0 && conSong(pid)) process.kill(pid, 'SIGKILL')
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
