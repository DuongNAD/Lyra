// Kiểm `scripts/fetch-embedding-model.mjs` (LD13-05) mà KHÔNG chạm mạng: chạy
// script như tiến trình con, với một mô-đun `--import` thay `globalThis.fetch`
// bằng bản giả. Cách này giữ nguyên giao diện dòng lệnh thật nên chạy được cả
// trên mã cũ (bằng chứng đỏ) lẫn mã mới.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const REPO = path.resolve(import.meta.dirname, '..')
const SCRIPT = path.join(REPO, 'scripts', 'fetch-embedding-model.mjs')

/** Thư mục tạm + mô-đun preload giả `fetch`. `kieu`: 'sai' | 'treo'. */
function dung(kieu) {
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-test-'))
  const nhatKy = path.join(goc, 'urls.log')
  const preload = path.join(goc, 'preload.mjs')
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs'
const kieu = ${JSON.stringify(kieu)}
const nhatKy = ${JSON.stringify(nhatKy)}
globalThis.fetch = async (url, init = {}) => {
  fs.appendFileSync(nhatKy, String(url) + '\\n')
  if (kieu === 'treo') {
    // Máy chủ nhận kết nối rồi im lặng: chỉ thoát khi phía gọi đặt signal.
    // setInterval giữ vòng lặp sự kiện sống như một socket đang mở thật.
    return new Promise((_, tu) => {
      const giu = setInterval(() => {}, 1000)
      init.signal?.addEventListener('abort', () => {
        clearInterval(giu)
        tu(init.signal.reason ?? new Error('abort'))
      })
    })
  }
  // Nội dung > 1 KiB nhưng KHÔNG phải file dự án công bố.
  return new Response(Buffer.alloc(4096, 0x41), { status: 200 })
}
`,
  )
  const dich = path.join(goc, 'out')
  const chay = (timeout = 20000) =>
    spawnSync(
      process.execPath,
      ['--import', preload, SCRIPT, '--dir', dich],
      {
        encoding: 'utf8',
        timeout,
        env: { ...process.env, LIVA_EMBED_IDLE_TIMEOUT_MS: '300' },
      },
    )
  const urls = () => (fs.existsSync(nhatKy) ? fs.readFileSync(nhatKy, 'utf8').trim().split('\n') : [])
  const tepDich = () => (fs.existsSync(dich) ? fs.readdirSync(dich) : [])
  return { goc, dich, chay, urls, tepDich }
}

test('nội dung sai SHA-256 bị từ chối: thoát 1, không để lại tệp đích', (t) => {
  const e = dung('sai')
  t.after(() => fs.rmSync(e.goc, { recursive: true, force: true }))
  const r = e.chay()
  assert.equal(r.status, 1, `phải thoát 1, nhận ${r.status}\n${r.stdout}${r.stderr}`)
  assert.deepEqual(e.tepDich(), [], 'không được để model.onnx / tokenizer.json / .dangtai sai hash')
})

test('chỉ tải từ URL ghim revision commit, không phải nhánh di động /resolve/main', (t) => {
  const e = dung('sai')
  t.after(() => fs.rmSync(e.goc, { recursive: true, force: true }))
  e.chay()
  const urls = e.urls()
  assert.ok(urls.length > 0, 'phải có ít nhất một lần tải')
  for (const u of urls) {
    assert.doesNotMatch(u, /\/resolve\/main\//u, `URL di động: ${u}`)
    assert.match(u, /\/resolve\/[0-9a-f]{40}\//u, `URL chưa ghim commit: ${u}`)
  }
})

test('máy chủ treo không trả gì thì script tự bỏ cuộc (có timeout), không treo mãi', (t) => {
  const e = dung('treo')
  t.after(() => fs.rmSync(e.goc, { recursive: true, force: true }))
  const r = e.chay(8000)
  assert.notEqual(r.error?.code, 'ETIMEDOUT', 'script treo, bị test giết')
  assert.equal(r.status, 1, `phải thoát 1, nhận ${r.status}\n${r.stdout}${r.stderr}`)
  assert.deepEqual(e.tepDich(), [])
})
