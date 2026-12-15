import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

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
  assert.match(fullRes.stdout, /Cần tải\s*:\s*32 file/u)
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
  assert.match(minRes.stdout, /Cần tải\s*:\s*13 file/u)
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
  assert.match(optRes.stdout, /Cần tải\s*:\s*1 file/u)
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
