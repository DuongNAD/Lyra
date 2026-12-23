// Test cho bộ dò trích dẫn tài liệu — riêng nhánh "ngoài repo / gitlink".
//
// Vì sao nhánh này đáng có test trong khi phần còn lại của script thì chưa:
// nó là nhánh **nới lỏng** duy nhất được thêm vào một bộ kiểm mà cả file
// `docs-citations.mjs` sinh ra để diệt kiểu lỗi "luôn xanh". Một nhánh nới
// lỏng viết rộng quá tay sẽ nuốt luôn nhóm `file-khong-ton-tai` — tức mọi lỗi
// gõ nhầm đường dẫn hoá im lặng — và **không ai phát hiện được**, vì triệu
// chứng của nó chính là "cổng vẫn xanh".
//
// Nên hai test dưới đây đi thành một CẶP, và cặp đó mới là phép kiểm:
//   1. đường dẫn dưới gitlink  → PHẢI được bỏ qua  (nếu không, CI đỏ vĩnh viễn)
//   2. đường dẫn gõ nhầm       → PHẢI vẫn báo hỏng (nếu không, cổng thành đồ trang trí)
// Bỏ test (2) thì test (1) một mình sẽ xanh cả khi ai đó nới thành "bỏ qua mọi
// đường dẫn không tồn tại".
//
// Bối cảnh lịch sử: ngày 29/07/2026 `docs-citations` XANH trên máy dev và ĐỎ
// trên CI cho cùng một commit. Máy dev có `models/nemotron-asr/` (repo git lồng
// + LFS, tải out-of-band); git ghi thư mục đó là gitlink (mode 160000) nhưng
// repo không có `.gitmodules`, nên bản checkout của CI chỉ có thư mục RỖNG.
//
// Chạy: node --test scripts/docs-citations.test.mjs
//
// ⚠️ Lưu ý: tính tới 29/07/2026 CI **không** chạy bất kỳ file `scripts/*.test.mjs`
// nào (xem `.github/workflows/test.yml`) — kể cả hai file test đã có từ trước.
// Test này vì thế là lưới an toàn cho người chạy tay, chưa phải một cổng.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import os from 'node:os'
import { bocKyHieu, kyHieuBao, hoTroKyHieu } from './lib/symbols.mjs'

const REPO = path.resolve(import.meta.dirname, '..')

/** Thư mục gitlink đầu tiên trong index, hoặc `null` nếu repo không có cái nào. */
function gitlinkDauTien() {
  const ra = execFileSync('git', ['ls-files', '-s'], { cwd: REPO, encoding: 'utf8' })
  const dong = ra.split('\n').find((l) => l.startsWith('160000 '))
  return dong ? dong.split('\t')[1] : null
}

/**
 * Viết một tài liệu tạm dưới `docs/`, chạy bộ dò, rồi xoá.
 *
 * Phải đặt trong `docs/` thật vì bộ dò quét cứng thư mục đó. Xoá trong
 * `finally` để một assert đỏ không bỏ lại rác làm hỏng lần chạy sau — đúng
 * kiểu nhiễu khiến người ta nghi nhầm mã nguồn.
 */
function doVoiTaiLieu(noiDung) {
  const rel = `docs/_test-citations-${process.pid}.md`
  const abs = path.join(REPO, rel)
  fs.writeFileSync(
    abs,
    `---\ntitle: "test tạm"\nupdated: 2026-07-29\nstatus: living\nowns: []\ncovers: []\n---\n# test tạm\n\n${noiDung}\n`,
  )
  try {
    const ra = execFileSync('node', ['scripts/docs-citations.mjs', '--json'], {
      cwd: REPO,
      encoding: 'utf8',
    })
    const bao = JSON.parse(ra)
    return (bao.findings ?? []).filter((f) => f.doc === rel)
  } catch (e) {
    // Thoát 1 khi có neo hỏng — vẫn có JSON trên stdout, đó mới là thứ cần đọc.
    const bao = JSON.parse(e.stdout)
    return (bao.findings ?? []).filter((f) => f.doc === rel)
  } finally {
    fs.rmSync(abs, { force: true })
  }
}

test('toạ độ dưới cây gitlink được bỏ qua, không báo hỏng', () => {
  const gitlink = gitlinkDauTien()
  assert.ok(
    gitlink,
    'repo không còn gitlink nào — test này mất đối tượng, hãy xoá nó thay vì để xanh rỗng',
  )

  // Cố ý trỏ vào một file KHÔNG tồn tại kể cả trên máy dev: nếu test dùng file
  // có thật thì nó sẽ xanh nhờ nhánh hỏi-đĩa cũ, và không kiểm được nhánh mới.
  const ket = doVoiTaiLieu(`Trỏ vào gitlink: \`${gitlink}/khong-ton-tai-o-dau-ca.rs:1\``)

  assert.deepEqual(
    ket,
    [],
    'nội dung dưới gitlink không thể có ở bất kỳ checkout nào ⇒ phải xử như "ngoài repo"',
  )
})

test('đường dẫn gõ nhầm NGOÀI gitlink vẫn phải báo hỏng', () => {
  // `normalize.rs` — thiếu chữ "r" so với `normalizer.rs` có thật. Đây là ca
  // giữ cho nhánh nới lỏng ở trên không bị viết rộng thành "bỏ qua mọi thứ
  // không tồn tại".
  const ket = doVoiTaiLieu('Gõ nhầm: `liva-native-core/src/tts/normalize.rs:1`')

  assert.equal(ket.length, 1, 'đường dẫn không tồn tại ngoài gitlink phải bị bắt')
  assert.equal(ket[0].loai, 'file-khong-ton-tai')
})

test('citation checker chỉ lập chỉ mục file được git theo dõi', () => {
  const rel = `tools/wakeword/work/_test-citations-untracked-${process.pid}.rs`
  const abs = path.join(REPO, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, 'pub fn untracked_only() {}\n')

  try {
    const ket = doVoiTaiLieu(`File sinh cục bộ không được tính là nguồn: \`${rel}:1\``)
    assert.equal(ket.length, 1, 'file không track phải vắng khỏi chỉ mục citation')
    assert.equal(ket[0].loai, 'file-khong-ton-tai')
  } finally {
    fs.rmSync(abs, { force: true })
  }
})

test('citation checker bỏ qua đúng snapshot FREEZE từ document inventory', () => {
  const raw = execFileSync('node', ['scripts/docs-citations.mjs', '--json'], {
    cwd: REPO,
    encoding: 'utf8',
  })
  const report = JSON.parse(raw)

  // 1. Vùng đông lạnh / lưu trữ phải được ghi nhận và có danh sách files nhất quán
  assert.ok(report.dongBang.docs > 0, 'vùng 99-luu-tru phải được ghi nhận trong dongBang')
  assert.equal(
    report.dongBang.docs,
    report.dongBang.files.length,
    'số lượng dongBang.docs phải khớp với độ dài danh sách dongBang.files',
  )

  // 2. Các snapshot tài liệu lịch sử đã di trú vào docs/99-luu-tru/ phải nằm trong danh sách đóng băng
  assert.ok(
    report.dongBang.files.includes('docs/99-luu-tru/bao-cao-lich-su/00-bao-cao-khao-sat-goc-2026-07.md'),
    'snapshot khảo sát gốc phải nằm trong danh sách tài liệu đóng băng',
  )
  assert.ok(
    report.dongBang.files.includes('docs/99-luu-tru/bao-cao-lich-su/04-de-xuat-tich-hop-openspace.md'),
    'đề xuất OpenSpace đã FREEZE không được so citation với HEAD và phải nằm trong dongBang',
  )
  assert.ok(
    report.dongBang.files.includes('docs/99-luu-tru/ban-ve-va-khao-sat-2026-07/03-duong-ong-thoai.md'),
    'khảo sát voice cũ đã hoàn tất di trú phải được bỏ qua như snapshot trong dongBang',
  )
  assert.ok(
    report.dongBang.files.includes('docs/99-luu-tru/ban-ve-va-khao-sat-2026-07/05-agent-bo-nho-va-tien-hoa.md'),
    'khảo sát agent/memory/evolution cũ phải được bỏ qua như snapshot trong dongBang',
  )

  // 3. Các tài liệu canonical KEEP ở 01-kien-truc, 02-thanh-phan, 03-phat-trien-van-hanh KHÔNG được nằm trong dongBang
  assert.ok(
    !report.dongBang.files.includes('docs/01-kien-truc/01-tong-quan-va-tam-nhin.md'),
    'tài liệu kiến trúc canonical KEEP phải tiếp tục được quét (không thuộc dongBang)',
  )
  assert.ok(
    !report.dongBang.files.includes('docs/02-thanh-phan/01-liva-native-core.md'),
    'tài liệu crate canonical KEEP phải tiếp tục được quét (không thuộc dongBang)',
  )
  assert.ok(
    !report.dongBang.files.includes('docs/03-phat-trien-van-hanh/01-cau-hinh-va-bien-moi-truong.md'),
    'tài liệu vận hành canonical KEEP phải tiếp tục được quét (không thuộc dongBang)',
  )

  // 4. Kiểm tra tính toàn vẹn của tập tài liệu sống được quét: mọi file .md
  //    trong docs/ ngoài 99-luu-tru/ đều phải được quét, không thiếu cái nào.
  //    Đếm từ đĩa thay vì ghi cứng một con số (từng là 17), vì con số cứng
  //    đỏ mỗi lần thêm một tài liệu mà không nói được gì về lỗi thật.
  const demTaiLieuSong = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).reduce((n, e) => {
      if (e.isDirectory()) return e.name === '99-luu-tru' ? n : n + demTaiLieuSong(path.join(dir, e.name))
      return n + (e.name.endsWith('.md') ? 1 : 0)
    }, 0)
  const soTaiLieuSong = demTaiLieuSong(path.join(REPO, 'docs'))
  assert.ok(soTaiLieuSong > 0, 'docs/ phải có tài liệu sống')
  assert.equal(report.docs, soTaiLieuSong, `phải quét đúng ${soTaiLieuSong} tài liệu sống`)
  assert.deepEqual(report.frozenDocsSkipped, [], 'không còn tài liệu FREEZE nào rải rác ngoài docs/99-luu-tru/')
})

test('file còn trong git index nhưng đã bị xoá trên đĩa phải báo file-khong-ton-tai thay vì sập TypeError', () => {
  const relTracked = 'scripts/check-dll-deps.test.mjs'
  const absTracked = path.join(REPO, relTracked)
  const backup = `${absTracked}.m29-bak-${process.pid}`
  assert.ok(fs.existsSync(absTracked), `thiếu fixture git-tracked ${relTracked}`)

  fs.renameSync(absTracked, backup)
  try {
    const ket = doVoiTaiLieu(`File đã xoá trên đĩa: \`${relTracked}:1\``)
    assert.equal(ket.length, 1, 'phải báo 1 lỗi thay vì ném TypeError khi docFile trả null')
    assert.equal(ket[0].loai, 'file-khong-ton-tai')
    assert.equal(ket[0].target, relTracked)
  } finally {
    if (fs.existsSync(backup)) {
      fs.renameSync(backup, absTracked)
    }
  }
})

// ─── K239: Hỗ trợ trích dẫn Python (.py) ────────────────────────────────────

test('K239: bocKyHieu bóc đúng def, async def, class, phương thức và hằng mức module của Python', () => {
  assert.equal(hoTroKyHieu('scripts/prepare-fleurs-vi.py'), true)
  assert.equal(hoTroKyHieu('scripts/SAMPLE.PY'), true)

  const pySrc = [
    '"""',
    'Docstring mẫu — không được sinh ký hiệu giả:',
    'FAKE_DOC_CONST = 1',
    'def fake_in_docstring():',
    '    pass',
    '"""',
    '',
    'DATASET_ID = "google/fleurs"',
    'SAMPLE_RATE: int = 16_000',
    '_INTERNAL_LIMIT: Final[int] = 42',
    'lowercase_var = "ignored"',
    '# COMMENT_CONST = 99',
    '',
    'def top_func(x: int) -> int:',
    '    LOCAL_CONST = 123',
    '    def nested_helper():',
    '        return LOCAL_CONST',
    '    return nested_helper() + x',
    '',
    'async def async_worker(name: str):',
    '    return name',
    '',
    'class AudioPipeline(Base):',
    '    """',
    '    def fake_method(self):',
    '        pass',
    '    """',
    '    @staticmethod',
    '    def normalize(buf):',
    '        return buf',
    '',
    '    async def run(self):',
    '        return await async_worker("ok")',
    '',
    '    class InnerStage:',
    '        def step(self):',
    '            pass',
    '',
    'if __name__ == "__main__":',
    '    MAIN_LOCAL = 1',
  ].join('\n')

  const syms = bocKyHieu('demo/sample.py', pySrc)
  const ids = syms.map((s) => `${s.kind}:${s.id}@${s.line}`)

  assert.deepEqual(ids, [
    'const:DATASET_ID@8',
    'const:SAMPLE_RATE@9',
    'const:_INTERNAL_LIMIT@10',
    'def:top_func@14',
    'def:async_worker@20',
    'class:AudioPipeline@23',
    'def:AudioPipeline::normalize@29',
    'def:AudioPipeline::run@32',
    'class:AudioPipeline::InnerStage@35',
    'def:AudioPipeline::InnerStage::step@36',
  ])

  // kyHieuBao phải trỏ đúng phương thức khi dòng nằm trong thân phương thức
  assert.equal(kyHieuBao(syms, 30)?.id, 'AudioPipeline::normalize')
  assert.equal(kyHieuBao(syms, 33)?.id, 'AudioPipeline::run')
  assert.equal(kyHieuBao(syms, 9)?.id, 'SAMPLE_RATE')
})

test('K239: docs-citations nhận neo ký hiệu .py hợp lệ (def, class, method, hằng) và không nuốt dấu chấm cuối câu', () => {
  const ket = doVoiTaiLieu([
    'Hằng mức module: `scripts/prepare-fleurs-vi.py#SAMPLE_RATE`.',
    'Hàm mức module: `scripts/prepare-fleurs-vi.py#materialize` và `scripts/fetch-wake-public-corpus.py#normalize_text`.',
    'Class và hằng: `scripts/fetch-wake-public-corpus.py#RejectedAudioSample`, `scripts/fetch-wake-public-corpus.py#ALLOWED_SPLITS`.',
    'Phương thức trong class (cả `::` lẫn `.`): `scripts/prepare-fleurs-vi.test.py#PrepareFleursViTests::test_writes_pcm16_wav_and_relative_jsonl_manifest` và `scripts/prepare-fleurs-vi.test.py#PrepareFleursViTests.test_accepts_undecoded_wav_bytes_without_torchcodec`.',
    'Toạ độ số dòng hợp lệ: `scripts/prepare-fleurs-vi.py:19-23`.',
  ].join('\n'))

  assert.deepEqual(ket, [], 'mọi trích dẫn .py hợp lệ phải qua cổng không lỗi')
})

test('K239: docs-citations bắt đúng trích dẫn .py hỏng (sai ký hiệu, vượt dòng, sai tệp)', () => {
  const ket = doVoiTaiLieu([
    'Ký hiệu không tồn tại: `scripts/prepare-fleurs-vi.py#khong_ton_tai`',
    'Số dòng vượt cuối tệp: `scripts/prepare-fleurs-vi.py:99999`',
    'Tệp .py không tồn tại: `scripts/tep-py-khong-ton-tai.py:1`',
  ].join('\n'))

  assert.equal(ket.length, 3, 'phải bắt đủ cả 3 lỗi trích dẫn .py')
  assert.equal(ket[0].loai, 'ky-hieu-khong-ton-tai')
  assert.equal(ket[1].loai, 'so-dong-vuot-file')
  assert.equal(ket[2].loai, 'file-khong-ton-tai')
})

// Cổng không được xanh khi quét rỗng. Dựng repo giả (script chạy từ `<root>/scripts`
// nên ROOT = thư mục tạm) để kiểm hai trường hợp: không tài liệu nào, và có tài liệu
// nhưng không trích dẫn nào được kiểm.
function chayTrenRepoGia(taiLieu) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-cit-gia-'))
  try {
    fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    for (const f of ['docs-citations.mjs', 'lib/symbols.mjs']) {
      fs.copyFileSync(path.join(REPO, 'scripts', f), path.join(root, 'scripts', f))
    }
    fs.mkdirSync(path.join(root, 'docs/_data'), { recursive: true })
    fs.writeFileSync(path.join(root, 'docs/_data/document-inventory.json'), '{"documents":[]}')
    fs.writeFileSync(path.join(root, 'src/a.rs'), 'fn a() {}\nfn b() {}\n')
    for (const [ten, nd] of Object.entries(taiLieu)) fs.writeFileSync(path.join(root, 'docs', ten), nd)
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['add', '-A'], { cwd: root })
    const r = spawnSync(process.execPath, ['scripts/docs-citations.mjs'], { cwd: root, encoding: 'utf8' })
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('cổng thoát 1 khi không quét được tài liệu nào (docs/ rỗng)', () => {
  const r = chayTrenRepoGia({})
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /Cổng không kiểm được gì/u)
})

test('cổng thoát 1 khi có tài liệu nhưng 0 trích dẫn được kiểm', () => {
  const r = chayTrenRepoGia({ 'a.md': '# a\n\nKhông có trích dẫn nào ở đây.\n' })
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /0 trích dẫn được kiểm/u)
})

test('cổng thoát 0 khi quét ít nhất một trích dẫn kiểm được và đúng', () => {
  const r = chayTrenRepoGia({ 'a.md': '# a\n\nXem `src/a.rs:2`.\n' })
  assert.equal(r.status, 0, r.out)
})

test('cổng thoát 1 khi tài liệu chỉ có trích dẫn ngoài repo (ngoaiRepo)', () => {
  const r = chayTrenRepoGia({
    'a.md': '# a\n\nVí dụ minh hoạ ngoài repo: `path/to/fake.rs:1`.\n',
  })
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /0 trích dẫn được kiểm/u)
})
