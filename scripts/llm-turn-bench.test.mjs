import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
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
