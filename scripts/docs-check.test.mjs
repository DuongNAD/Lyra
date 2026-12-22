// Bộ kiểm thử đơn vị và tích hợp cho `scripts/docs-check.mjs` và cổng chặn
// fail-closed `scripts/e2e-test-suite.mjs` (K248).
//
// Chạy: node --test scripts/docs-check.test.mjs

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import {
  REQUIRED,
  hasUtf8Bom,
  parseFrontMatter,
  validateFrontMatter,
  stripCode,
  slugify,
  extractAnchorsFromText,
  isExecutedAsMain,
} from './docs-check.mjs'
import {
  DEPRECATED_WEBSOCKET_EXIT_CODE,
  REPLACEMENT_E2E_COMMAND,
  REPLACEMENT_E2E_SCRIPT,
  buildDeprecatedSuiteMessage,
  isExecutedAsMain as isE2eExecutedAsMain,
} from './e2e-test-suite.mjs'

const REPO = path.resolve(import.meta.dirname, '..')

/**
 * Ghi tệp markdown tạm trong `docs/`, chạy `node scripts/docs-check.mjs --quiet`,
 * trả về `{ status, output }` và luôn xoá tệp tạm trong `finally`.
 */
function chayDocsCheckVoiTaiLieuTam(noiDung, suffix, extraArgs = []) {
  const rel = `docs/_test-docs-check-${process.pid}-${suffix}.md`
  const abs = path.join(REPO, rel)
  fs.writeFileSync(abs, noiDung, 'utf8')
  try {
    const res = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet', ...extraArgs], {
      cwd: REPO,
      encoding: 'utf8',
    })
    return {
      rel,
      status: res.status,
      output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`,
    }
  } finally {
    fs.rmSync(abs, { force: true })
  }
}

test('slugify: trim() chạy TRƯỚC bước xoá ký tự/emoji (khớp github-slugger)', () => {
  // Emoji bị xoá sau khi trim, nên khoảng trắng ngay sau emoji trở thành dấu `-` đầu.
  assert.equal(slugify('🔮 Future Roadmap'), '-future-roadmap')
  assert.equal(slugify('  🚀 Mục tiêu tiếng Việt  '), '-mục-tiêu-tiếng-việt')
  // Không bị dính dấu `-` thừa ở đầu khi không có ký tự bị xoá trước khoảng trắng.
  assert.equal(slugify('  Tổng quan hệ thống  '), 'tổng-quan-hệ-thống')
})

test('slugify: thay TỪNG khoảng trắng bằng đúng một `-` (không gộp \\s+)', () => {
  // Em dash `—` bị xoá, hai khoảng trắng quanh nó ở lại thành `--`.
  assert.equal(slugify('U21 — Sổ đo mỗi lượt — `turn_telemetry`'), 'u21--sổ-đo-mỗi-lượt--turn_telemetry')
  assert.equal(slugify('A — B'), 'a--b')
  // Hai khoảng trắng liên tiếp phải tạo đúng hai dấu `-`.
  assert.equal(slugify('a  b'), 'a--b')
})

test('slugify: xoá dấu chấm/dấu câu và lấy chữ hiển thị trong liên kết markdown', () => {
  assert.equal(slugify('Hàm `Input.dispatchKeyEvent`'), 'hàm-inputdispatchkeyevent')
  assert.equal(slugify('Xem [Kiểm thử & CI](./04-kiem-thu-va-ci.md) (v2.1)'), 'xem-kiểm-thử--ci-v21')
})

test('extractAnchorsFromText: trùng tiêu đề thêm -1/-2, bỏ khối code, giữ inline code và thẻ <a id>', () => {
  const md = [
    '# Tiêu đề chính',
    '',
    '```markdown',
    '## Tiêu đề giả trong khối code',
    '```',
    '',
    '## 🔮 Future Roadmap',
    '## Mục lặp',
    '### Mục lặp',
    '### Mục lặp',
    '## U21 — Sổ đo — `turn_telemetry`',
    '<a id="neo-tay"></a>',
    '<a name="neo-ten"></a>',
  ].join('\n')

  const anchors = extractAnchorsFromText(md)
  assert.equal(anchors.has('tiêu-đề-chính'), true)
  assert.equal(anchors.has('tiêu-đề-giả-trong-khối-code'), false)
  assert.equal(anchors.has('-future-roadmap'), true)
  assert.equal(anchors.has('mục-lặp'), true)
  assert.equal(anchors.has('mục-lặp-1'), true)
  assert.equal(anchors.has('mục-lặp-2'), true)
  assert.equal(anchors.has('u21--sổ-đo--turn_telemetry'), true)
  assert.equal(anchors.has('neo-tay'), true)
  assert.equal(anchors.has('neo-ten'), true)
})

test('stripCode: bỏ fence ```/~~~ và inline code khi keepInline=false, giữ inline code khi keepInline=true', () => {
  const src = 'Đoạn `inline_code` và\n```js\n[fake](broken.md)\n```\ncuối.'
  assert.equal(stripCode(src, false).includes('inline_code'), false)
  assert.equal(stripCode(src, false).includes('broken.md'), false)
  assert.equal(stripCode(src, true).includes('inline_code'), true)
  assert.equal(stripCode(src, true).includes('broken.md'), false)
})

test('hasUtf8Bom và validateFrontMatter: phát hiện BOM, thiếu front-matter, thiếu trường bắt buộc và status sai', () => {
  const hopLe = [
    '---',
    'title: "Tài liệu hợp lệ"',
    'updated: 2026-12-14',
    'commit: 94e2c872',
    'stale-ok: 94e2c872',
    'status: living',
    'covers:',
    '  - scripts/docs-check.mjs',
    '---',
    '# Nội dung',
  ].join('\n')

  assert.equal(hasUtf8Bom(hopLe), false)
  const parsedOk = parseFrontMatter(hopLe)
  assert.ok(parsedOk)
  assert.equal(parsedOk.data['stale-ok'], '94e2c872')
  assert.deepEqual(parsedOk.data.covers, ['scripts/docs-check.mjs'])
  assert.deepEqual(validateFrontMatter(parsedOk.data, hopLe), [])

  // 1. Phát hiện UTF-8 BOM ở đầu tệp.
  const coBom = `\uFEFF${hopLe}`
  assert.equal(hasUtf8Bom(coBom), true)
  assert.equal(parseFrontMatter(coBom), null)
  const loiBom = validateFrontMatter(parseFrontMatter(coBom)?.data ?? null, coBom)
  assert.equal(loiBom.length, 1)
  assert.match(loiBom[0], /BOM/i)

  // 2. Không có khối front-matter.
  const khongFm = '# Chỉ có tiêu đề\n'
  const loiKhongFm = validateFrontMatter(parseFrontMatter(khongFm)?.data ?? null, khongFm)
  assert.equal(loiKhongFm.length, 1)
  assert.match(loiKhongFm[0], /thiếu front-matter/i)

  // 3. Thiếu từng trường bắt buộc trong REQUIRED.
  for (const truong of REQUIRED) {
    const fmThieu = { ...parsedOk.data }
    delete fmThieu[truong]
    const loi = validateFrontMatter(fmThieu, hopLe)
    assert.equal(loi.length, 1, `thiếu trường ${truong} phải báo đúng 1 lỗi`)
    assert.match(loi[0], new RegExp(`thiếu trường \`${truong}\``))
  }

  // 4. status ngoài living | frozen | index.
  const loiStatus = validateFrontMatter({ ...parsedOk.data, status: 'draft' }, hopLe)
  assert.equal(loiStatus.length, 1)
  assert.match(loiStatus[0], /status="draft" không hợp lệ/)
})

test('CLI docs-check.mjs: bắt lỗi UTF-8 BOM thật trên đĩa', () => {
  const docBom = [
    '\uFEFF---',
    'title: "Test BOM"',
    'updated: 2026-12-14',
    'commit: 94e2c872',
    'status: living',
    '---',
    '# Test BOM',
    '',
  ].join('\n')

  const kq = chayDocsCheckVoiTaiLieuTam(docBom, 'bom')
  assert.notEqual(kq.status, 0, 'file có UTF-8 BOM phải khiến docs-check thoát khác 0')
  assert.match(kq.output, new RegExp(kq.rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  assert.match(kq.output, /UTF-8 BOM/i)
})

test('CLI docs-check.mjs: bắt lỗi front-matter thiếu trường commit và status sai', () => {
  const docThieu = [
    '---',
    'title: "Test thiếu trường"',
    'updated: 2026-12-14',
    'status: draft',
    '---',
    '# Test thiếu trường',
    '',
  ].join('\n')

  const kq = chayDocsCheckVoiTaiLieuTam(docThieu, 'missing-field')
  assert.notEqual(kq.status, 0, 'front-matter thiếu commit & status sai phải khiến docs-check thoát khác 0')
  assert.match(kq.output, /thiếu trường `commit`/)
  assert.match(kq.output, /status="draft" không hợp lệ/)
})

test('CLI docs-check.mjs: chấp nhận neo GitHub hợp lệ và bắt neo #anchor hỏng', () => {
  const docNeoDung = [
    '---',
    'title: "Test neo hợp lệ"',
    'updated: 2026-12-14',
    'commit: 94e2c872',
    'status: living',
    '---',
    '# Test neo hợp lệ',
    '',
    '## 🔮 Future Roadmap',
    '## A — B',
    '',
    'Xem [lộ trình](#-future-roadmap) và [mục đôi](#a--b).',
    '',
  ].join('\n')
  const kqDung = chayDocsCheckVoiTaiLieuTam(docNeoDung, 'anchor-ok')
  assert.equal(kqDung.status, 0, `neo hợp lệ phải qua cổng, output:\n${kqDung.output}`)

  const docNeoSai = [
    '---',
    'title: "Test neo hỏng"',
    'updated: 2026-12-14',
    'commit: 94e2c872',
    'status: living',
    '---',
    '# Test neo hỏng',
    '',
    '## 🔮 Future Roadmap',
    '',
    // Cố ý thiếu dấu `-` đầu (bẫy trim sai thứ tự) để chứng minh cổng bắt được.
    'Xem [sai](#future-roadmap).',
    '',
  ].join('\n')
  const kqSai = chayDocsCheckVoiTaiLieuTam(docNeoSai, 'anchor-bad')
  assert.notEqual(kqSai.status, 0, 'neo #future-roadmap thiếu dấu `-` đầu phải bị docs-check chặn')
  assert.match(kqSai.output, /neo không tồn tại → `#future-roadmap`/)
})

test('scripts/e2e-test-suite.mjs: thoát mã khác 0 ngay lập tức và chỉ sang npm run e2e:gateway', () => {
  const t0 = Date.now()
  const res = spawnSync(process.execPath, ['scripts/e2e-test-suite.mjs'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 5000,
  })
  const elapsedMs = Date.now() - t0
  assert.equal(res.error, undefined, 'không được treo hoặc lỗi spawn')
  assert.equal(res.status, DEPRECATED_WEBSOCKET_EXIT_CODE)
  assert.ok(res.status !== 0, 'phải thoát mã khác 0')
  assert.ok(elapsedMs < 5000, `phải fail-fast ngay lập tức, thực tế ${elapsedMs} ms`)
  assert.match(res.stderr, /npm run e2e:gateway/)
  assert.match(res.stderr, /scripts\/e2e-gateway-ci\.mjs/)

  // Chế độ --json phải in JSON hợp lệ trỏ rõ lệnh thay thế.
  const resJson = spawnSync(process.execPath, ['scripts/e2e-test-suite.mjs', '--json'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 5000,
  })
  assert.equal(resJson.status, DEPRECATED_WEBSOCKET_EXIT_CODE)
  const parsed = JSON.parse(resJson.stdout)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.deprecated, true)
  assert.equal(parsed.replacement.npmScript, REPLACEMENT_E2E_COMMAND)
  assert.equal(parsed.replacement.script, REPLACEMENT_E2E_SCRIPT)

  // Kiểm hàm tạo thông điệp thuần.
  assert.match(buildDeprecatedSuiteMessage({ json: false }), /npm run e2e:gateway/)
})

test('isExecutedAsMain: nhận diện đúng khi chạy qua symlink/junction và khác chữ hoa/thường trên Windows', () => {
  const docsCheckAbs = path.join(REPO, 'scripts', 'docs-check.mjs')
  const e2eAbs = path.join(REPO, 'scripts', 'e2e-test-suite.mjs')
  const docsCheckUrl = pathToFileURL(docsCheckAbs).href
  const e2eUrl = pathToFileURL(e2eAbs).href

  assert.equal(isExecutedAsMain('', docsCheckUrl), false)
  assert.equal(isExecutedAsMain(e2eAbs, docsCheckUrl), false)
  assert.equal(isExecutedAsMain(docsCheckAbs, docsCheckUrl), true)
  assert.equal(isE2eExecutedAsMain(e2eAbs, e2eUrl), true)

  if (process.platform === 'win32') {
    assert.equal(isExecutedAsMain(docsCheckAbs.toLowerCase(), docsCheckUrl), true)
    assert.equal(isE2eExecutedAsMain(e2eAbs.toUpperCase(), e2eUrl), true)
  }

  // Tạo symlink (macOS/Linux) hoặc junction (Windows) trỏ tới thư mục scripts/ và chạy thật qua alias đó.
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k248-link-'))
  const linkDir = path.join(tmpBase, 'scripts-alias')
  try {
    fs.symlinkSync(
      path.join(REPO, 'scripts'),
      linkDir,
      process.platform === 'win32' ? 'junction' : 'dir',
    )
    const viaLinkDocsCheck = path.join(linkDir, 'docs-check.mjs')
    const viaLinkE2e = path.join(linkDir, 'e2e-test-suite.mjs')

    assert.equal(isExecutedAsMain(viaLinkDocsCheck, docsCheckUrl), true)
    assert.equal(isE2eExecutedAsMain(viaLinkE2e, e2eUrl), true)

    // Chạy thật e2e-test-suite.mjs qua alias symlink/junction → PHẢI thoát mã 2 (không được âm thầm thoát 0).
    const resE2e = spawnSync(process.execPath, [viaLinkE2e], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 5000,
    })
    assert.equal(resE2e.status, DEPRECATED_WEBSOCKET_EXIT_CODE)
    assert.match(resE2e.stderr, /npm run e2e:gateway/)
  } finally {
    try {
      if (process.platform === 'win32') fs.rmdirSync(linkDir)
      else fs.unlinkSync(linkDir)
    } catch {
      // đã gỡ trước đó
    }
    fs.rmSync(tmpBase, { recursive: true, force: true })
  }
})

test('CLI docs-check.mjs: --strict-stale thiếu giá trị thoát mã 2 ngay lập tức (KC2)', () => {
  for (const flag of ['--strict-stale', '--strict-stale=']) {
    const res = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet', flag], {
      cwd: REPO,
      encoding: 'utf8',
    })
    assert.equal(res.status, 2, `cờ ${flag} rỗng phải thoát mã 2`)
    assert.match(`${res.stdout}\n${res.stderr}`, /--strict-stale cần giá trị/)
  }
})

test('CLI docs-check.mjs: chặn covers không tồn tại, covers quá rộng và stale-ok không có trong lịch sử Git (KC2)', () => {
  const pkgHistory = spawnSync('git', ['log', '-n', '2', '--format=%h', '--', 'package.json'], {
    cwd: REPO,
    encoding: 'utf8',
  })
    .stdout.trim()
    .split(/\r?\n/)
    .filter(Boolean)
  assert.ok(pkgHistory.length >= 1, 'cần ít nhất 1 commit lịch sử cho package.json')
  const oldCommit =
    pkgHistory.length >= 2
      ? pkgHistory[1]
      : spawnSync('git', ['rev-parse', '--short=8', `${pkgHistory[0]}~1`], {
          cwd: REPO,
          encoding: 'utf8',
        }).stdout.trim()
  assert.ok(oldCommit.length >= 7, 'cần commit cũ hơn lần sửa package.json mới nhất')

  const docLoi = [
    '---',
    'title: "Test covers và stale-ok lỗi"',
    'updated: 2026-12-15',
    `commit: ${oldCommit}`,
    'stale-ok: deadbeefdeadbeef',
    'status: living',
    'covers:',
    '  - package.json',
    '  - duong-dan-khong-ton-tai-kc2.rs',
    '  - docs/*',
    '---',
    '# Test covers lỗi',
    '',
  ].join('\n')

  const kq = chayDocsCheckVoiTaiLieuTam(docLoi, 'bad-covers-staleok')
  assert.notEqual(kq.status, 0, 'covers sai + quá rộng + stale-ok giả phải bị chặn')
  assert.match(kq.output, /covers trỏ tới đường dẫn không tồn tại/)
  assert.match(kq.output, /covers có mục quá rộng/)
  assert.match(kq.output, /không phải commit có trong lịch sử/)
})

test('CLI docs-check.mjs: --strict-stale chặn tài liệu lỗi thời, cho qua khi stale-ok phủ tới HEAD và chỉ cảnh báo ngoài strict (KC2)', () => {
  const headSha = spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], {
    cwd: REPO,
    encoding: 'utf8',
  }).stdout.trim()
  const pkgHistory = spawnSync('git', ['log', '-n', '2', '--format=%h', '--', 'package.json'], {
    cwd: REPO,
    encoding: 'utf8',
  })
    .stdout.trim()
    .split(/\r?\n/)
    .filter(Boolean)
  assert.ok(pkgHistory.length >= 2, 'cần ít nhất 2 commit lịch sử trên package.json để kiểm tra stale')
  const oldCommit = pkgHistory[1]

  const docStale = [
    '---',
    'title: "Test strict-stale"',
    'updated: 2026-12-15',
    `commit: ${oldCommit}`,
    'status: living',
    'covers:',
    '  - package.json',
    '---',
    '# Test strict-stale',
    '',
  ].join('\n')

  const strictDirRel = `docs/_test-strict-kc2-${process.pid}`
  const strictDirAbs = path.join(REPO, strictDirRel)
  const docAbs = path.join(strictDirAbs, 'strict-stale.md')
  fs.mkdirSync(strictDirAbs, { recursive: true })
  try {
    // (a) Trong phạm vi --strict-stale=<dir tạm> mà không có stale-ok -> PHẢI CHẶN (exit != 0)
    fs.writeFileSync(docAbs, docStale, 'utf8')
    const resBiChan = spawnSync(
      process.execPath,
      ['scripts/docs-check.mjs', '--quiet', `--strict-stale=${strictDirRel}`],
      { cwd: REPO, encoding: 'utf8' },
    )
    const outBiChan = `${resBiChan.stdout ?? ''}\n${resBiChan.stderr ?? ''}`
    assert.notEqual(resBiChan.status, 0, 'tài liệu lỗi thời nằm trong --strict-stale phải bị chặn')
    assert.match(outBiChan, /LỖI THỜI/)

    // (b) Cùng tài liệu đó nhưng ngoài --strict-stale -> chỉ cảnh báo, vẫn exit 0
    const resCanhBao = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet'], {
      cwd: REPO,
      encoding: 'utf8',
    })
    const outCanhBao = `${resCanhBao.stdout ?? ''}\n${resCanhBao.stderr ?? ''}`
    assert.equal(resCanhBao.status, 0, `ngoài --strict-stale chỉ được cảnh báo, output:\n${outCanhBao}`)

    // (c) Thêm stale-ok: <headSha> phủ hết diff -> qua cổng ngay cả dưới --strict-stale=<dir tạm>
    const docCoStaleOk = [
      '---',
      'title: "Test strict-stale có stale-ok"',
      'updated: 2026-12-15',
      `commit: ${oldCommit}`,
      `stale-ok: ${headSha}`,
      'status: living',
      'covers:',
      '  - package.json',
      '---',
      '# Test strict-stale có stale-ok',
      '',
    ].join('\n')
    fs.writeFileSync(docAbs, docCoStaleOk, 'utf8')
    const resQuaCong = spawnSync(
      process.execPath,
      ['scripts/docs-check.mjs', '--quiet', `--strict-stale=${strictDirRel}`],
      { cwd: REPO, encoding: 'utf8' },
    )
    const outQuaCong = `${resQuaCong.stdout ?? ''}\n${resQuaCong.stderr ?? ''}`
    assert.equal(resQuaCong.status, 0, `có stale-ok phủ tới HEAD phải qua --strict-stale, output:\n${outQuaCong}`)
  } finally {
    fs.rmSync(strictDirAbs, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Fail-closed: các cách cổng có thể xanh giả (ld13)
// ---------------------------------------------------------------------------

function gitNgan(...args) {
  return spawnSync('git', args, { cwd: REPO, encoding: 'utf8' }).stdout.trim()
}

/** Chạy docs-check trên repo giả (script nằm trong `<root>/scripts`, ROOT = thư mục tạm). */
function chayTrenRepoGia(taiLieu, args, env = process.env) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-docscheck-gia-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    for (const f of ['docs-check.mjs', 'lib/conflict-markers.mjs']) {
      fs.copyFileSync(path.join(REPO, 'scripts', f), path.join(root, 'scripts', f))
    }
    for (const [ten, nd] of Object.entries(taiLieu)) {
      fs.mkdirSync(path.dirname(path.join(root, 'docs', ten)), { recursive: true })
      fs.writeFileSync(path.join(root, 'docs', ten), nd)
    }
    fs.writeFileSync(path.join(root, 'code.rs'), 'fn a() {}\n')
    spawnSync('git', ['init', '-q'], { cwd: root })
    spawnSync('git', ['add', '-A'], { cwd: root })
    spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: root })
    const r = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet', ...args], { cwd: root, encoding: 'utf8', env })
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const docSong = (commit) =>
  ['---', 'title: "t"', 'updated: 2026-12-15', `commit: ${commit}`, 'status: living', 'covers:', '  - code.rs', '---', '# t', ''].join('\n')

test('CLI docs-check.mjs: commit: không có trong lịch sử là LỖI trong --strict-stale, chỉ cảnh báo ngoài phạm vi', () => {
  const strictDir = `docs/_test-badcommit-${process.pid}`
  const abs = path.join(REPO, strictDir)
  fs.mkdirSync(abs, { recursive: true })
  try {
    fs.writeFileSync(path.join(abs, 'x.md'), docSong('deadbeefcafe').replace('code.rs', 'package.json'))
    const strict = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet', `--strict-stale=${strictDir}`], { cwd: REPO, encoding: 'utf8' })
    assert.equal(strict.status, 1, `${strict.stdout}\n${strict.stderr}`)
    assert.match(strict.stdout, /không phải commit có trong lịch sử/)
    const lax = spawnSync(process.execPath, ['scripts/docs-check.mjs', '--quiet'], { cwd: REPO, encoding: 'utf8' })
    assert.equal(lax.status, 0, `ngoài strict chỉ cảnh báo:\n${lax.stdout}\n${lax.stderr}`)
    assert.match(lax.stdout, /không đối chiếu được commit/)
  } finally {
    fs.rmSync(abs, { recursive: true, force: true })
  }
})

test('CLI docs-check.mjs: --strict-stale mà git không khả dụng KHÔNG được thoát 0 (hiện sập to ở quét dấu xung đột)', () => {
  const sha = gitNgan('rev-parse', '--short', 'HEAD')
  const khongGit = { ...process.env, PATH: path.dirname(process.execPath) }
  assert.notEqual(spawnSync('git', ['--version'], { env: khongGit }).status, 0, 'PATH giả phải không có git')
  const r = chayTrenRepoGia({ 'a/x.md': docSong(sha) }, ['--strict-stale=docs/a'], khongGit)
  assert.notEqual(r.status, 0, r.out)
})

test('CLI docs-check.mjs: --strict-stale khớp 0 tài liệu (gõ sai đường dẫn) phải thoát 1', () => {
  const r = chayTrenRepoGia({ 'a/x.md': docSong('HEAD') }, ['--strict-stale=docs/khong-co-that'])
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /không khớp tài liệu nào/)
})

test('CLI docs-check.mjs: docs/ không có .md nào phải thoát 1, không báo "sạch"', () => {
  const r = chayTrenRepoGia({}, [])
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /không có file \.md nào/)
})

test('CLI docs-check.mjs: liên kết có mã phần trăm lỗi (%ZZ) báo lỗi liên kết chứ không sập URIError (LD13-12)', () => {
  const r = chayTrenRepoGia(
    {
      'a.md': `${docSong('HEAD')}\nXem [mục lỗi](a.md#%ZZ) và [file lỗi](bad%ZZ.md).\n`,
    },
    [],
  )
  assert.equal(r.status, 1, r.out)
  assert.doesNotMatch(r.out, /URIError/i, r.out)
  assert.match(r.out, /neo không tồn tại|liên kết hỏng/i, r.out)
})
