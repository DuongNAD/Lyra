import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  laCauTraLoiThat,
  main,
  parseArgs,
  timBinary,
  timThuMucEmbed,
} from './e2e-memory.mjs'

test('e2e-memory.mjs không còn nhập ws-client.mjs đã chết sau f041c08', () => {
  const src = fs.readFileSync(new URL('./e2e-memory.mjs', import.meta.url), 'utf8')
  assert.ok(src.includes('./lib/stdin-client.mjs'), 'phải dùng stdin-client.mjs')
  assert.ok(!src.includes('ws-client.mjs'), 'không được nhập lại ws-client.mjs')
})

test('parseArgs đọc đúng cờ CLI và biến môi trường', () => {
  const cfg = parseArgs(
    ['--release', '--restart', '--require-live', '--timeout-ms', '45000', '--db', 'tmp.sqlite'],
    { CHI_HOI: '1', LIVA_ENCRYPTION_KEY: 'custom-test-key-32-bytes-minimum' },
  )
  assert.equal(cfg.release, true)
  assert.equal(cfg.restart, true)
  assert.equal(cfg.requireLive, true)
  assert.equal(cfg.chiHoi, true)
  assert.equal(cfg.hanLuotMs, 45000)
  assert.equal(cfg.dbArg, 'tmp.sqlite')
  assert.equal(cfg.khoa, 'custom-test-key-32-bytes-minimum')
})

test('timBinary tôn trọng --bin và CARGO_TARGET_DIR', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k113-bin-'))
  try {
    const exeName = process.platform === 'win32' ? 'liva-native-core.exe' : 'liva-native-core'
    const fakeRel = path.join(tmp, 'release', exeName)
    fs.mkdirSync(path.dirname(fakeRel), { recursive: true })
    fs.writeFileSync(fakeRel, 'stub')

    const found = timBinary({ release: true, debug: false, binArg: null }, { CARGO_TARGET_DIR: tmp })
    assert.equal(found, fakeRel)

    const explicit = timBinary({ release: true, debug: false, binArg: fakeRel }, {})
    assert.equal(explicit, fakeRel)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('laCauTraLoiThat từ chối lỗi, chuỗi rỗng và chuỗi Simulated response giả lập', () => {
  assert.equal(laCauTraLoiThat({ status: 'ok', data: { text: 'Mèo của bạn tên là Bún.' } }), true)
  assert.equal(laCauTraLoiThat({ status: 'ok', data: { text: '   ' } }), false)
  assert.equal(
    laCauTraLoiThat({ status: 'ok', data: { text: 'Simulated response to: hello' } }),
    false,
  )
  assert.equal(laCauTraLoiThat({ status: 'error', error: 'No model loaded' }), false)
})

test('thiếu model embedding: thoát sạch mã 0 mặc định, thoát 1 khi --require-live', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k113-noemb-'))
  try {
    const fakeBin = path.join(tmp, 'fake-core')
    fs.writeFileSync(fakeBin, 'stub')
    const emptyEmbed = path.join(tmp, 'no-embedding')
    fs.mkdirSync(emptyEmbed)

    assert.equal(timThuMucEmbed(tmp, { LIVA_EMBEDDING_MODEL_DIR: emptyEmbed }), emptyEmbed)

    const codeSkip = await main(['--bin', fakeBin, '--cwd', tmp], {
      LIVA_EMBEDDING_MODEL_DIR: emptyEmbed,
    })
    assert.equal(codeSkip, 0, 'thiếu model embedding mặc định phải thoát sạch mã 0')

    const codeReq = await main(['--bin', fakeBin, '--cwd', tmp, '--require-live'], {
      LIVA_EMBEDDING_MODEL_DIR: emptyEmbed,
    })
    assert.equal(codeReq, 1, 'thiếu model embedding với --require-live phải thoát mã 1')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
