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
import { pathToFileURL } from 'node:url'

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
      ['--import', pathToFileURL(preload).href, SCRIPT, '--dir', dich],
      {
        encoding: 'utf8',
        timeout,
        env: { ...process.env, LIVA_EMBED_IDLE_TIMEOUT_MS: '300' },
      },
    )
  const urls = () =>
    fs.existsSync(nhatKy) ? fs.readFileSync(nhatKy, 'utf8').trim().split('\n').filter(Boolean) : []
  const tepDich = () => (fs.existsSync(dich) ? fs.readdirSync(dich) : [])
  return { goc, dich, chay, urls, tepDich }
}

test('nội dung sai SHA-256 bị từ chối: thoát 1, không để lại tệp đích', (t) => {
  const e = dung('sai')
  t.after(() => fs.rmSync(e.goc, { recursive: true, force: true }))
  const r = e.chay()
  assert.doesNotMatch(r.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/, `preload lỗi đường dẫn:\n${r.stderr}`)
  assert.ok(e.urls().length > 0, `script chưa chạy tới fetch:\n${r.stdout}${r.stderr}`)
  assert.equal(r.status, 1, `phải thoát 1, nhận ${r.status}\n${r.stdout}${r.stderr}`)
  assert.deepEqual(e.tepDich(), [], 'không được để model.onnx / tokenizer.json / .dangtai sai hash')
})

test('chỉ tải từ URL ghim revision commit, không phải nhánh di động /resolve/main', (t) => {
  const e = dung('sai')
  t.after(() => fs.rmSync(e.goc, { recursive: true, force: true }))
  const r = e.chay()
  assert.doesNotMatch(r.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/, `preload lỗi đường dẫn:\n${r.stderr}`)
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
  assert.doesNotMatch(r.stderr, /ERR_UNSUPPORTED_ESM_URL_SCHEME/, `preload lỗi đường dẫn:\n${r.stderr}`)
  assert.ok(e.urls().length > 0, `script chưa chạy tới fetch:\n${r.stdout}${r.stderr}`)
  assert.notEqual(r.error?.code, 'ETIMEDOUT', 'script treo, bị test giết')
  assert.equal(r.status, 1, `phải thoát 1, nhận ${r.status}\n${r.stdout}${r.stderr}`)
  assert.deepEqual(e.tepDich(), [])
})

// ---------------------------------------------------------------------------
// Hàm `tai` / `docFileEmbedding` gọi trực tiếp, với máy chủ HTTP cục bộ thật.
// ---------------------------------------------------------------------------
import http from 'node:http'
import crypto from 'node:crypto'

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

async function maychu(handler) {
  const sv = http.createServer(handler)
  await new Promise((r) => sv.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${sv.address().port}/f`, dong: () => sv.close() }
}

test('tai: nội dung đúng hash được nhận, ghi nguyên vẹn, không còn .dangtai', async (t) => {
  const { tai } = await import('./fetch-embedding-model.mjs')
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-tai-'))
  const noiDung = Buffer.from('noi dung hop le cua model')
  const sv = await maychu((_q, s) => s.end(noiDung))
  t.after(() => { sv.dong(); fs.rmSync(goc, { recursive: true, force: true }) })
  const ok = await tai({ url: sv.url, ten: 'a.bin', bytes: noiDung.length, sha256: sha(noiDung) }, goc)
  assert.equal(ok, true)
  assert.deepEqual(fs.readFileSync(path.join(goc, 'a.bin')), noiDung)
  assert.deepEqual(fs.readdirSync(goc), ['a.bin'])
})

test('tai: nội dung sai hash bị từ chối, không tạo tệp đích và xoá tệp tạm', async (t) => {
  const { tai } = await import('./fetch-embedding-model.mjs')
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-tai-'))
  const sv = await maychu((_q, s) => s.end(Buffer.alloc(5000, 0x42)))
  t.after(() => { sv.dong(); fs.rmSync(goc, { recursive: true, force: true }) })
  const ok = await tai({ url: sv.url, ten: 'b.bin', bytes: 5000, sha256: sha(Buffer.from('khac')) }, goc)
  assert.equal(ok, false)
  assert.deepEqual(fs.readdirSync(goc), [])
})

test('tai: tệp đích sẵn có nhưng sai nội dung (to hơn 1 KiB) bị thay, không được "bỏ qua"', async (t) => {
  const { tai } = await import('./fetch-embedding-model.mjs')
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-tai-'))
  const dung = Buffer.from('ban dung')
  const sv = await maychu((_q, s) => s.end(dung))
  t.after(() => { sv.dong(); fs.rmSync(goc, { recursive: true, force: true }) })
  fs.writeFileSync(path.join(goc, 'c.bin'), Buffer.alloc(4096, 0x43))
  const ok = await tai({ url: sv.url, ten: 'c.bin', bytes: dung.length, sha256: sha(dung) }, goc)
  assert.equal(ok, true)
  assert.deepEqual(fs.readFileSync(path.join(goc, 'c.bin')), dung)
})

test('tai: máy chủ gửi dở rồi im lặng thì bị ngắt theo timeout, không để lại tệp', async (t) => {
  const { tai } = await import('./fetch-embedding-model.mjs')
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-tai-'))
  const sv = await maychu((_q, s) => { s.write(Buffer.alloc(1000, 0x44)) /* không end() */ })
  t.after(() => { sv.dong(); fs.rmSync(goc, { recursive: true, force: true }) })
  const ok = await tai(
    { url: sv.url, ten: 'd.bin', bytes: 2000, sha256: sha(Buffer.from('x')) },
    goc,
    { idleMs: 300 },
  )
  assert.equal(ok, false)
  assert.deepEqual(fs.readdirSync(goc), [])
})

test('docFileEmbedding: manifest thật cho hai file có URL ghim commit và sha256 hợp lệ', async () => {
  const { docFileEmbedding } = await import('./fetch-embedding-model.mjs')
  const ds = docFileEmbedding()
  assert.deepEqual(ds.map((d) => d.ten), ['model.onnx', 'tokenizer.json'])
  for (const d of ds) {
    assert.match(d.sha256, /^[0-9a-f]{64}$/u)
    assert.match(d.url, /\/resolve\/[0-9a-f]{40}\//u)
  }
})

test('docFileEmbedding: manifest thiếu hash thì từ chối (fail closed)', async () => {
  const { docFileEmbedding } = await import('./fetch-embedding-model.mjs')
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-embed-mf-'))
  try {
    const p = path.join(goc, 'm.json')
    fs.writeFileSync(p, JSON.stringify({ files: [
      { dest: 'models/embedding/model.onnx', url: 'https://x/resolve/' + 'a'.repeat(40) + '/m', bytes: 1 },
      { dest: 'models/embedding/tokenizer.json', url: 'https://x/resolve/' + 'a'.repeat(40) + '/t', bytes: 1, sha256: 'a'.repeat(64) },
    ] }))
    assert.throws(() => docFileEmbedding(p), /sha256/u)
  } finally {
    fs.rmSync(goc, { recursive: true, force: true })
  }
})
