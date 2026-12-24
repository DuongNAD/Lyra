import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import http from 'node:http'

const REPO = path.resolve(import.meta.dirname, '..')

function repoGia() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-models-test-'))
  for (const dir of ['scripts', 'data', 'models']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true })
  }
  fs.copyFileSync(path.join(REPO, 'scripts/models.mjs'), path.join(root, 'scripts/models.mjs'))
  fs.copyFileSync(
    path.join(REPO, 'data/models-manifest.json'),
    path.join(root, 'data/models-manifest.json'),
  )
  return root
}

test('doctor báo weights Parakeet đời cũ là file mồ côi', (t) => {
  const root = repoGia()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'models/parakeet_vi.onnx.data'), 'legacy')

  const result = spawnSync(process.execPath, ['scripts/models.mjs', 'doctor'], {
    cwd: root,
    encoding: 'utf8',
  })

  assert.match(result.stdout, /mồ côi/u)
  assert.match(result.stdout, /models[\\/]parakeet_vi\.onnx\.data/u)
})

test('manifest có models/af_heart.bin ghim commit và sha256', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO, 'data/models-manifest.json'), 'utf8'),
  )
  const mucTin = manifest.files.find((f) => f.dest === 'models/af_heart.bin')
  assert.ok(mucTin, 'thiếu mục models/af_heart.bin')
  assert.match(mucTin.url, /^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//u)
  assert.match(mucTin.sha256, /^[0-9a-f]{64}$/u)
  assert.equal(mucTin.exactSize, true)
  assert.ok(Number.isInteger(mucTin.bytes) && mucTin.bytes > 0)
  assert.equal(manifest.groups[mucTin.group].required, false)
})

test('fetch chấp nhận profile full dạng positional do npm chuyển tiếp', (t) => {
  const root = repoGia()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const result = spawnSync(process.execPath, ['scripts/models.mjs', 'fetch', 'full', '--dry-run'], {
    cwd: root,
    encoding: 'utf8',
  })

  assert.match(result.stdout, /profile "full"/u)
})

test('fetch --profile full loại toàn bộ mục profile none và optional, giữ nguyên minimal', (t) => {
  const root = repoGia()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const fullRes = spawnSync(
    process.execPath,
    ['scripts/models.mjs', 'fetch', '--profile', 'full', '--dry-run'],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(fullRes.status, 0, fullRes.stderr)
  assert.match(fullRes.stdout, /Cần tải\s*:\s*34 file/u)
  assert.doesNotMatch(fullRes.stdout, /Nemotron-SEA-LION-v5-E4B-Q4_K_M\.gguf/u)
  assert.doesNotMatch(fullRes.stdout, /Qwen3-VL-2B-Instruct-Q4_K_M\.gguf/u)
  assert.doesNotMatch(fullRes.stdout, /Qwen3-VL-2B-Instruct-GGUF\/mmproj-F16\.gguf/u)
  assert.doesNotMatch(fullRes.stdout, /en_US-lessac-medium\.onnx/u)
  assert.doesNotMatch(fullRes.stdout, /wakeword_embedding\.onnx/u)

  const minRes = spawnSync(
    process.execPath,
    ['scripts/models.mjs', 'fetch', '--profile', 'minimal', '--dry-run'],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(minRes.status, 0, minRes.stderr)
  // 12 file cơ bản + 11 file giọng Trúc Ly (chủ dự án đưa vào gói mặc định 22/12/2026).
  assert.match(minRes.stdout, /Cần tải\s*:\s*23 file/u)
  assert.match(minRes.stdout, /models\/vieneu\/voices_v3_turbo\.json/u)
  // Piper tinh chỉnh từ giọng Lessac (phi thương mại) nên không được tải mặc định.
  assert.doesNotMatch(minRes.stdout + fullRes.stdout, /models\/piper\//u)
  assert.match(minRes.stdout, /gemma-4-E4B-it-qat-UD-Q4_K_XL\.gguf/u)
  assert.doesNotMatch(minRes.stdout, /Nemotron-SEA-LION-v5-E4B-Q4_K_M\.gguf/u)
  assert.doesNotMatch(minRes.stdout, /en_US-lessac-medium\.onnx/u)
})

test('fetch --only tts-en vẫn cho phép tải thủ công mục profile optional khi người dùng chọn rõ', (t) => {
  const root = repoGia()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const optRes = spawnSync(
    process.execPath,
    ['scripts/models.mjs', 'fetch', '--only', 'tts-en', '--dry-run'],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(optRes.status, 0, optRes.stderr)
  assert.match(optRes.stdout, /Cần tải\s*:\s*2 file/u)
  assert.match(optRes.stdout, /en_US-lessac-medium\.onnx/u)
})

test('fetch --only chat-alt vẫn cho phép tải tường minh các model profile none', (t) => {
  const root = repoGia()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  const altRes = spawnSync(
    process.execPath,
    ['scripts/models.mjs', 'fetch', '--only', 'chat-alt', '--dry-run'],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(altRes.status, 0, altRes.stderr)
  assert.match(altRes.stdout, /Cần tải\s*:\s*2 file/u)
  assert.match(altRes.stdout, /Nemotron-SEA-LION-v5-E4B-Q4_K_M\.gguf/u)
  assert.match(altRes.stdout, /Qwen3-VL-2B-Instruct-Q4_K_M\.gguf/u)
})

// ---------------------------------------------------------------------------
// Tải thật qua HTTP cục bộ: hash hoa/thường, timeout, Content-Range của 206.
// Phải dùng `spawn` bất đồng bộ — `spawnSync` chặn vòng lặp sự kiện nên server
// trong cùng tiến trình test sẽ không bao giờ trả lời.
// ---------------------------------------------------------------------------

const NOI_DUNG = Buffer.from('LIVA-test-model-'.repeat(4096)) // 64 KiB
const SHA = crypto.createHash('sha256').update(NOI_DUNG).digest('hex')

async function chayFetchVoiServer(t, { sha256, xuLy, truocKhi, env = {}, gioiHanMs = 30_000 }) {
  const root = repoGia()
  const server = http.createServer(xuLy)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { port } = server.address()
  fs.writeFileSync(
    path.join(root, 'data/models-manifest.json'),
    JSON.stringify({
      version: 1,
      groups: { g: { name: 'Nhóm thử', required: false, broken: 'x' } },
      files: [{
        group: 'g', profile: 'none', dest: 'models/thu.bin',
        url: `http://127.0.0.1:${port}/thu.bin`, bytes: NOI_DUNG.length, exactSize: true, sha256,
      }],
    }),
  )
  truocKhi?.(root)
  const child = spawn(process.execPath, ['scripts/models.mjs', 'fetch', '--only', 'g'], {
    cwd: root,
    env: { ...process.env, ...env },
  })
  let out = ''
  child.stdout.on('data', (c) => { out += c })
  child.stderr.on('data', (c) => { out += c })
  const status = await new Promise((giai) => {
    const gac = setTimeout(() => { child.kill('SIGKILL'); giai('TREO') }, gioiHanMs)
    child.on('close', (code) => { clearTimeout(gac); giai(code) })
  })
  return { status, out, root, dich: path.join(root, 'models/thu.bin') }
}

const phucVuDayDu = (_req, res) => {
  res.writeHead(200, { 'content-length': NOI_DUNG.length })
  res.end(NOI_DUNG)
}

test('fetch: sha256 trong manifest ghi HEX HOA vẫn khớp file đúng (so chữ thường hai phía)', async (t) => {
  const kq = await chayFetchVoiServer(t, { sha256: SHA.toUpperCase(), xuLy: phucVuDayDu })
  assert.equal(kq.status, 0, kq.out)
  assert.ok(fs.readFileSync(kq.dich).equals(NOI_DUNG))
  assert.doesNotMatch(kq.out, /SHA-256 KHÔNG khớp/u)
})

test('fetch: server không trả header thì bị cắt bằng timeout rồi báo lỗi, không treo vô hạn', async (t) => {
  const kq = await chayFetchVoiServer(t, {
    sha256: SHA,
    xuLy: () => { /* nhận kết nối nhưng không bao giờ trả lời */ },
    env: { LIVA_MODELS_HEADERS_TIMEOUT_MS: '300' },
    gioiHanMs: 25_000,
  })
  assert.notEqual(kq.status, 'TREO', 'script phải tự thoát nhờ timeout, không bị kill')
  assert.equal(kq.status, 1, kq.out)
  assert.match(kq.out, /không nhận được header/u)
  assert.ok(!fs.existsSync(kq.dich))
})

test('fetch: server đứng hình giữa body thì bị cắt bằng idle timeout', async (t) => {
  const kq = await chayFetchVoiServer(t, {
    sha256: SHA,
    xuLy: (_req, res) => {
      res.writeHead(200, { 'content-length': NOI_DUNG.length })
      res.write(NOI_DUNG.subarray(0, 1024)) // rồi im lặng
    },
    env: { LIVA_MODELS_IDLE_TIMEOUT_MS: '300' },
    gioiHanMs: 25_000,
  })
  assert.notEqual(kq.status, 'TREO')
  assert.equal(kq.status, 1, kq.out)
  assert.match(kq.out, /không có byte nào tới/u)
})

test('fetch: 206 có Content-Range lệch vị trí KHÔNG được nối vào file tạm — tải lại từ đầu', async (t) => {
  const phan = 1000
  const kq = await chayFetchVoiServer(t, {
    sha256: SHA,
    truocKhi: (root) => fs.writeFileSync(path.join(root, 'models/thu.bin.dangtai'), NOI_DUNG.subarray(0, phan)),
    xuLy: (req, res) => {
      if (req.headers.range) {
        // Nói dối: trả 206 nhưng đoạn bắt đầu ở byte 0 (nối vào sẽ ghép sai).
        res.writeHead(206, { 'content-length': NOI_DUNG.length, 'content-range': `bytes 0-${NOI_DUNG.length - 1}/${NOI_DUNG.length}` })
        res.end(NOI_DUNG)
      } else phucVuDayDu(req, res)
    },
  })
  assert.equal(kq.status, 0, kq.out)
  assert.match(kq.out, /Content-Range/u)
  // Không được rơi vào đường "nối sai rồi hash lệch mới phát hiện".
  assert.doesNotMatch(kq.out, /SHA-256 KHÔNG khớp/u)
  assert.ok(fs.readFileSync(kq.dich).equals(NOI_DUNG))
})

test('fetch: 206 có Content-Range đúng vị trí vẫn được nối tiếp (resume hợp lệ không bị phá)', async (t) => {
  const phan = 1000
  const kq = await chayFetchVoiServer(t, {
    sha256: SHA,
    truocKhi: (root) => fs.writeFileSync(path.join(root, 'models/thu.bin.dangtai'), NOI_DUNG.subarray(0, phan)),
    xuLy: (req, res) => {
      assert.ok(req.headers.range)
      const duoi = NOI_DUNG.subarray(phan)
      res.writeHead(206, { 'content-length': duoi.length, 'content-range': `bytes ${phan}-${NOI_DUNG.length - 1}/${NOI_DUNG.length}` })
      res.end(duoi)
    },
  })
  assert.equal(kq.status, 0, kq.out)
  assert.match(kq.out, /tải tiếp/u)
  assert.ok(fs.readFileSync(kq.dich).equals(NOI_DUNG))
})

test('trang hướng dẫn tải mô hình ghi đủ link và chỗ đặt của mọi tệp trong các gói', () => {
  const goc = path.resolve(import.meta.dirname, '..')
  const trang = fs.readFileSync(path.join(goc, 'docs/03-phat-trien-van-hanh/07-cai-dat-va-tai-mo-hinh.md'), 'utf8')
  const { files } = JSON.parse(fs.readFileSync(path.join(goc, 'data/models-manifest.json'), 'utf8'))
  const can = files.filter((f) => ['minimal', 'full'].includes(f.profile) || f.group === 'tts-vi')
  for (const f of can) {
    assert.ok(trang.includes(`](${f.url})`), `thiếu link ${f.dest}`)
    assert.ok(trang.includes(`<${f.llm ? 'LLM' : 'GỐC'}>/${f.dest}\``), `thiếu chỗ đặt ${f.dest}`)
  }
})
