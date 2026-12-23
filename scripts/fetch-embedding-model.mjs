#!/usr/bin/env node
// Tải model embedding cho bộ nhớ dài hạn của LIVA.
//
// Vì sao cần script này: thiếu model thì RAG im lặng bỏ qua — lõi vẫn chạy,
// vẫn trả lời, chỉ là **không nhớ gì**. Đó là kiểu hỏng tệ nhất: không có lỗi,
// không có gì đỏ, chỉ có một tính năng lặng lẽ vắng mặt. Lõi đã log WARN lúc
// khởi động, nhưng một lệnh chạy được thì tốt hơn một dòng cảnh báo.
//
// Model: intfloat/multilingual-e5-small — 384 chiều, đa ngữ (có tiếng Việt),
// đúng chiều mà bảng `vec0(embedding int8[384])` trong `db.rs` khai báo. Đổi
// sang model khác chiều sẽ khiến `memory:upsert_vector` từ chối vector.
//
// Một lý do nữa model này khớp hợp đồng trong `llm/embedder.rs`: họ E5 huấn
// luyện với tiền tố `query: ` / `passage: `, đúng thứ `embed_query()` /
// `embed_passage()` đã thêm sẵn.
//
// LƯU Ý (sửa 22/07/2026): bản export ONNX chính thức của model này VẪN đòi input
// `token_type_ids` (graph còn `token_type_embeddings`), dù giá trị luôn là 0.
// Ban đầu embedder chỉ cấp `input_ids` + `attention_mask` nên `session.run` báo
// "Missing Input: token_type_ids" và RAG hỏng ngay dù đã có model. Nay embedder
// đọc input model khai báo và cấp `token_type_ids` = 0 khi cần (`embedder.rs`).
// Bài học: tải về CHẠY THẬT mới biết — đừng tin giả định về hình dạng graph.
//
// Dùng:
//   node scripts/fetch-embedding-model.mjs
//   node scripts/fetch-embedding-model.mjs --dir D:/models/e5-small
//
// Cần mạng. Tải khoảng 465 MB (model.onnx fp32 ~448 MB + tokenizer ~16 MB).
// Nếu máy không có mạng, tải tay hai file rồi đặt vào thư mục đích — script chỉ
// là tiện ích, không phải bắt buộc.
//
// An toàn tải (LD13-05): URL, kích thước và SHA-256 KHÔNG còn nằm ở đây mà lấy
// từ `data/models-manifest.json` — cùng một nguồn với `scripts/models.mjs` và
// trình tải trong ứng dụng, nên ba nơi không thể lệch nhau. URL ghim theo
// commit (không dùng `/resolve/main` di động); dữ liệu đi qua băm SHA-256 theo
// dòng khi ghi xuống `.dangtai`, chỉ đổi tên thành tệp thật khi hash khớp (lõi
// nạp thẳng ONNX này vào đường chạy, nên tệp chưa kiểm không được phép tới đó);
// lệch hash thì xoá và thoát 1. Không nạp cả tệp vào Buffer. Mỗi kết nối có
// timeout "im lặng" (mặc định 60 giây không nhận byte nào; đổi bằng
// `LIVA_EMBED_IDLE_TIMEOUT_MS`).

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const REPO = 'intfloat/multilingual-e5-small'
const ROOT = path.resolve(import.meta.dirname, '..')
const MANIFEST_PATH = path.join(ROOT, 'data', 'models-manifest.json')
const THU_MUC_MAC_DINH = path.resolve(ROOT, 'models', 'embedding')
const TEN_CAN = ['model.onnx', 'tokenizer.json']

const laHex = (s) => typeof s === 'string' && /^[0-9a-fA-F]{64}$/.test(s)
const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB'

/**
 * Hai file model embedding từ manifest dùng chung. FAIL CLOSED: thiếu url,
 * thiếu hash hoặc hash sai định dạng thì không tải gì cả (cùng chính sách với
 * `scripts/models.mjs`).
 */
export function docFileEmbedding(manifestPath = MANIFEST_PATH) {
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  const ds = []
  for (const ten of TEN_CAN) {
    const f = (raw.files ?? []).find((x) => x.dest === `models/embedding/${ten}`)
    if (!f) throw new Error(`manifest thiếu models/embedding/${ten}`)
    if (!f.url || !laHex(f.sha256)) {
      throw new Error(
        `manifest hỏng: ${ten} cần url và sha256 đúng 64 chữ số hex — KHÔNG tải khi chưa có gì để đối chiếu`,
      )
    }
    if (/\/resolve\/main\//u.test(f.url)) {
      throw new Error(`manifest hỏng: ${ten} dùng URL nhánh di động /resolve/main, cần ghim commit`)
    }
    ds.push({ ten, url: f.url, bytes: f.bytes, sha256: f.sha256.toLowerCase() })
  }
  return ds
}

/** SHA-256 của file đã có trên đĩa, đọc theo dòng (không nạp cả file vào RAM). */
function bamFile(p) {
  return new Promise((giai, tu) => {
    const h = crypto.createHash('sha256')
    fs.createReadStream(p)
      .on('data', (c) => h.update(c))
      .on('error', tu)
      .on('end', () => giai(h.digest('hex')))
  })
}

const xoaNeuCo = (p) => {
  try {
    fs.unlinkSync(p)
  } catch {
    /* không có thì thôi */
  }
}

/**
 * Tải một file về `thuMuc/ten`, kiểm SHA-256. Trả true khi tệp đích đã có và
 * đúng hash; false khi lỗi (tệp tạm đã bị xoá, tệp đích không bị đụng tới).
 */
export async function tai(
  { url, ten, bytes, sha256 },
  thuMuc,
  { idleMs = Number(process.env.LIVA_EMBED_IDLE_TIMEOUT_MS) || 60_000 } = {},
) {
  const dich = path.join(thuMuc, ten)
  const mong = sha256.toLowerCase()

  // "Đã có" nghĩa là đúng hash, không phải "to hơn 1 KiB": tệp dở dang hay bị
  // thay đổi phải được tải lại, không được bỏ qua.
  if (fs.existsSync(dich)) {
    if ((await bamFile(dich)) === mong) {
      console.log(`  ✓ ${ten} đã có (${mb(fs.statSync(dich).size)}), hash khớp — bỏ qua`)
      return true
    }
    console.log(`  ! ${ten} đã có nhưng SHA-256 không khớp — tải lại`)
  }
  console.log(`  ↓ ${ten} (~${mb(bytes)}) từ ${REPO}`)

  // Ghi ra file tạm rồi mới đổi tên: tải dở dang mà để nguyên tên thật sẽ bị
  // lần chạy sau tưởng là đã xong, và lõi thì bung lỗi parse ONNX khó hiểu.
  const tam = dich + '.dangtai'
  const ac = new AbortController()
  let dongHo
  const datLai = () => {
    clearTimeout(dongHo)
    dongHo = setTimeout(
      () => ac.abort(new Error(`quá ${idleMs} ms không nhận được byte nào`)),
      idleMs,
    )
  }
  datLai()
  try {
    const res = await fetch(url, { redirect: 'follow', signal: ac.signal })
    if (!res.ok) {
      console.error(`  ✗ ${ten}: HTTP ${res.status} ${res.statusText}`)
      return false
    }
    const hash = crypto.createHash('sha256')
    let daGhi = 0
    const dem = new Transform({
      transform(chunk, _enc, cb) {
        datLai()
        hash.update(chunk)
        daGhi += chunk.length
        cb(null, chunk)
      },
    })
    fs.mkdirSync(thuMuc, { recursive: true })
    await pipeline(Readable.fromWeb(res.body), dem, fs.createWriteStream(tam), { signal: ac.signal })

    const thuc = hash.digest('hex')
    if (thuc !== mong) {
      xoaNeuCo(tam)
      console.error(
        `  ✗ ${ten}: SHA-256 KHÔNG khớp — file nhận được không phải file LIVA công bố.\n` +
          `        mong đợi ${mong}\n        nhận     ${thuc}\n` +
          `        File tạm đã bị xoá. ĐỪNG dùng nó.`,
      )
      return false
    }
    fs.renameSync(tam, dich)
    console.log(`  ✓ ${ten} — ${mb(daGhi)}, SHA-256 khớp`)
    return true
  } catch (e) {
    xoaNeuCo(tam)
    const lyDo = ac.signal.aborted ? ac.signal.reason?.message ?? e.message : e.message
    console.error(`  ✗ ${ten}: không tải được — ${lyDo}`)
    return false
  } finally {
    clearTimeout(dongHo)
  }
}

const main = async () => {
  const argDir = process.argv.indexOf('--dir')
  const DICH =
    argDir > -1 && process.argv[argDir + 1] ? path.resolve(process.argv[argDir + 1]) : THU_MUC_MAC_DINH

  let FILES
  try {
    FILES = docFileEmbedding()
  } catch (e) {
    console.error(`LỖI: ${e.message}`)
    process.exit(2)
  }

  console.log(`Thư mục đích: ${DICH}\n`)
  fs.mkdirSync(DICH, { recursive: true })

  let du = true
  for (const f of FILES) du = (await tai(f, DICH)) && du

  if (!du) {
    console.log('\n❌ Chưa đủ file. Tải tay cũng được:')
    for (const f of FILES) console.log(`   ${f.url}`)
    console.log(`   rồi đặt vào ${DICH}`)
    console.log('   SHA-256 mong đợi (kiểm bằng shasum -a 256 / Get-FileHash):')
    for (const f of FILES) console.log(`   ${f.sha256}  ${f.ten}`)
    process.exit(1)
  }

  console.log('\n✅ Xong. Khởi động lại lõi — dòng WARN "Bo nho dai han TAT" sẽ biến mất.')
  if (DICH !== THU_MUC_MAC_DINH) {
    console.log(`   Thư mục không phải mặc định, nhớ đặt: LIVA_EMBEDDING_MODEL_DIR=${DICH}`)
  }
  console.log('   Số ký ức lấy ra mỗi lượt: LIVA_RAG_TOP_K (mặc định 3).')
}

// Chỉ chạy khi gọi trực tiếp; `import` (để test hàm `tai`) không được kích hoạt tải.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error('LỖI:', e)
    process.exit(1)
  })
}
