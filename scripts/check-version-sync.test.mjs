import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  VERSION_SOURCES,
  checkVersionSync,
  isValidSemver,
  readCargoPackageVersion,
  readCupAppVersion,
} from './check-version-sync.mjs'

function makeFixtureRepo(version = '0.9.0', overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ver-sync-'))
  const v = (rel) => overrides[rel] ?? version
  const files = {
    'liva-desktop/src-tauri/tauri.conf.json': JSON.stringify({ productName: 'Lyra', version: v('liva-desktop/src-tauri/tauri.conf.json') }, null, 2),
    'liva-desktop/src-tauri/Cargo.toml': `[package]\nname = "liva-desktop"\nversion = "${v('liva-desktop/src-tauri/Cargo.toml')}"\n\n[dependencies]\nserde = { version = "1.0" }\n`,
    'liva-native-core/Cargo.toml': `[package]\nname = "liva-native-core"\nversion = "${v('liva-native-core/Cargo.toml')}"\n\n[dependencies]\ntokio = { version = "1" }\n`,
    'liva-desktop/package.json': JSON.stringify({ name: 'liva-desktop', version: v('liva-desktop/package.json') }, null, 2),
    'liva-ui/package.json': JSON.stringify({ name: 'liva-ui', version: v('liva-ui/package.json') }, null, 2),
    'liva-ui/src/cup/cupInfoPanel.ts': `export const CUP_APP_VERSION = '${v('liva-ui/src/cup/cupInfoPanel.ts')}';\n`,
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return dir
}

test('K290: repo thật đồng bộ đủ 6/6 nguồn phiên bản ở 0.9.0', () => {
  const res = checkVersionSync()
  assert.deepEqual(res.loi, [], `Phát hiện lỗi đồng bộ phiên bản: ${res.loi.join('; ')}`)
  assert.equal(res.version, '0.9.0')
  assert.equal(res.entries.length, 6)
  for (const e of res.entries) {
    assert.equal(e.version, '0.9.0', `${e.relPath} phải là 0.9.0`)
  }
})

test('K290: readCargoPackageVersion chỉ đọc [package].version, bỏ qua [dependencies]', () => {
  const toml = `[dependencies]\nfoo = { version = "9.9.9" }\n[package]\nname = "demo"\n# version = "8.8.8"\nversion = "0.9.0"\n[dev-dependencies]\nbar = { version = "7.7.7" }\n`
  assert.equal(readCargoPackageVersion(toml), '0.9.0')
  assert.equal(readCupAppVersion(`export const CUP_APP_VERSION = "0.9.0";`), '0.9.0')
  assert.equal(isValidSemver('0.9.0'), true)
  assert.equal(isValidSemver('0.9.0-beta.1'), true)
  assert.equal(isValidSemver('v0.9.0'), false)
  assert.equal(isValidSemver('0.9'), false)
})

test('K290: đối chứng lệch từng tệp trong 6 tệp phải báo lỗi ngay lập tức', () => {
  for (const src of VERSION_SOURCES) {
    const dir = makeFixtureRepo('0.9.0', { [src.relPath]: '1.0.0' })
    try {
      const res = checkVersionSync(dir)
      assert.ok(res.loi.length > 0, `Lệch ${src.relPath} phải báo lỗi`)
      assert.equal(res.version, null)
      assert.ok(
        res.loi.some((m) => m.includes(src.relPath) && m.includes('1.0.0')),
        `Thông báo lỗi phải chỉ rõ ${src.relPath}: ${res.loi.join('; ')}`,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('K290: chặn SemVer sai định dạng và tệp thiếu', () => {
  const dirBad = makeFixtureRepo('0.9.0', { 'liva-ui/package.json': 'not-semver' })
  try {
    const res = checkVersionSync(dirBad)
    assert.ok(res.loi.some((m) => m.includes('SemVer') && m.includes('liva-ui/package.json')))
  } finally {
    fs.rmSync(dirBad, { recursive: true, force: true })
  }

  const dirMissing = makeFixtureRepo('0.9.0')
  try {
    fs.unlinkSync(path.join(dirMissing, 'liva-desktop/src-tauri/tauri.conf.json'))
    const res = checkVersionSync(dirMissing)
    assert.ok(res.loi.some((m) => m.includes('tauri.conf.json')))
  } finally {
    fs.rmSync(dirMissing, { recursive: true, force: true })
  }
})
