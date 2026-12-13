#!/usr/bin/env node
// Kiểm chứng BỘ NHỚ DÀI HẠN đầu-cuối qua đường IPC stdin/stdout thật (không mở
// cổng WebSocket — cổng :8002 đã gỡ ở `f041c08`): tự spawn binary `liva-native-core`,
// kể một sự kiện ở lượt 1, hỏi lại ở lượt 2 (không truyền lịch sử trong payload),
// chứng minh LIVA ghi thật vào SQLite cô lập và nhớ lại được.
//
// Hai phép kiểm, cố ý tách rời:
//  1. TẤT ĐỊNH  — mở trực tiếp SQLite cô lập (`LIVA_DB_PATH`) ở chế độ chỉ đọc,
//     giải mã bao AES-256-GCM v2 theo đúng `memory_owner:local` (`memory-db.mjs`),
//     xác nhận lượt vừa kể nằm thật trong bảng `vectors_meta` + `events`.
//  2. HÀNH VI   — câu trả lời lượt 2 nhắc đúng chi tiết đã kể. LLM có tính ngẫu
//     nhiên nên đây là phép kiểm mềm (WARN chứ không đỏ), in nguyên văn để thẩm định.
//
// Lưu ý về đường gọi sau `f041c08`:
//  - Sự kiện WebSocket cũ `user_voice_command` đã bị gỡ cùng `websocket.rs`.
//  - Trên kênh IPC stdin/stdout, bộ này kiểm cả hai nhánh thật của `chat:completion`:
//    (1) `stream: true` (đường tương tác trực tiếp của UI desktop) và
//    (2) `stream: false` (đường gọi một phát như Telegram / API client).
//
// ## Chạy (một lệnh duy nhất, không cần mở hai terminal)
//
//   node scripts/e2e-memory.mjs --release
//   node scripts/e2e-memory.mjs --bin target/release/liva-native-core.exe
//   node scripts/e2e-memory.mjs --release --restart       # khởi động lại lõi giữa lượt kể & hỏi
//   node scripts/e2e-memory.mjs --release --cwd E:\path\to\repo-with-models
//   CHI_HOI=1 LIVA_DB_PATH=C:\tmp\e2e_mem.sqlite node scripts/e2e-memory.mjs --release
//
// Cần: model LLM (data/liva-config.json → ai.localModelsDir) và model embedding
// (models/embedding/ — node scripts/fetch-embedding-model.mjs).
// KHÔNG nằm trong CI: cần weights (gitignored). Khi máy không có model LLM hoặc
// model embedding, script thông báo rõ lý do và thoát sạch với mã 0 (như
// `e2e-gateway-ci.mjs`); truyền `--require-live` nếu muốn bắt buộc có model (thoát 1).

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { conversationMemoryContains } from './lib/memory-db.mjs'
import { khoiDong } from './lib/stdin-client.mjs'

const THIS_FILE = fileURLToPath(import.meta.url)
const ROOT = path.resolve(path.dirname(THIS_FILE), '..')
const EXE = process.platform === 'win32' ? 'liva-native-core.exe' : 'liva-native-core'
const KHOA_MAC_DINH = 'liva-e2e-memory-key-0123456789ab'
const QUYET_DINH_MODEL =
  /Router model loaded|Failed to load router model|Từ chối nạp router model|skipping router model load/

// Sự kiện đủ đặc trưng để không trùng kiến thức sẵn có trong model.
const SU_KIEN_STREAM =
  'Tên tôi là Dương. Món uống yêu thích của tôi là cà phê sữa đá, và tôi nuôi một con mèo tên là Bún.'
const CAU_HOI_STREAM = 'Bạn còn nhớ con mèo của tôi tên là gì không?'
const SU_KIEN_NON_STREAM =
  'Ghi nhớ giúp tôi: mã dự án của tôi là ORION-7, và deadline là thứ Sáu.'
const CAU_HOI_NON_STREAM = 'Mã dự án của tôi là gì?'

/** Phân tích tham số CLI của `e2e-memory.mjs`. */
export const parseArgs = (argv = process.argv.slice(2), env = process.env) => {
  const lay = (ten) => {
    const i = argv.indexOf(ten)
    return i > -1 && i + 1 < argv.length ? argv[i + 1] : null
  }
  const cwdArg = lay('--cwd')
  const cwd = cwdArg ? path.resolve(ROOT, cwdArg) : ROOT
  const binArg = lay('--bin')
  const dbArg = lay('--db') || (env.LIVA_DB_PATH ? env.LIVA_DB_PATH : null)
  const release = argv.includes('--release')
  const debug = argv.includes('--debug')
  const restart = argv.includes('--restart')
  const requireLive = argv.includes('--require-live')
  const chiHoi = argv.includes('--chi-hoi') || env.CHI_HOI === '1'
  const timeoutArg = Number(lay('--timeout-ms') || env.HAN_LUOT_MS || 0)
  const hanLuotMs = Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : 300000
  const khoa = (env.LIVA_ENCRYPTION_KEY || '').trim() || KHOA_MAC_DINH
  return {
    cwd,
    binArg,
    dbArg,
    release,
    debug,
    restart,
    requireLive,
    chiHoi,
    hanLuotMs,
    khoa,
  }
}

/** Dò đường dẫn binary `liva-native-core` (hỗ trợ `--bin`, `CARGO_TARGET_DIR`, `target/{release,debug}`). */
export const timBinary = ({ binArg, release, debug, cwd = ROOT }, env = process.env) => {
  if (binArg) return path.resolve(ROOT, binArg)
  const profiles = release ? ['release'] : debug ? ['debug'] : ['release', 'debug']
  const gocTarget = []
  if ((env.CARGO_TARGET_DIR || '').trim()) {
    gocTarget.push(path.resolve(env.CARGO_TARGET_DIR.trim()))
  }
  gocTarget.push(path.join(ROOT, 'target'))
  if (path.resolve(cwd) !== ROOT) {
    gocTarget.push(path.join(cwd, 'target'))
  }
  const ungVien = []
  for (const dir of gocTarget) {
    for (const p of profiles) {
      ungVien.push(path.join(dir, p, EXE))
    }
  }
  return ungVien.find((p) => fs.existsSync(p)) ?? ungVien[0]
}

/** Dò thư mục model embedding cùng quy tắc `embedder::resolve_model_dir`. */
export const timThuMucEmbed = (cwd = ROOT, env = process.env) => {
  const envDir = (env.LIVA_EMBEDDING_MODEL_DIR || '').trim()
  if (envDir) return path.resolve(cwd, envDir)
  for (const rel of ['models/embedding', '../models/embedding', '../../models/embedding']) {
    const p = path.resolve(cwd, rel)
    if (fs.existsSync(path.join(p, 'model.onnx')) && fs.existsSync(path.join(p, 'tokenizer.json'))) {
      return p
    }
  }
  return path.resolve(cwd, 'models/embedding')
}

/** Kiểm câu trả lời là hồi âm thật từ LLM (không rỗng, không phải chuỗi giả lập/echo). */
export const laCauTraLoiThat = (res) => {
  if (!res || res.status !== 'ok') return false
  const text = String(res?.data?.text ?? '')
  if (text.trim() === '') return false
  if (/Simulated response|You are LIVA/.test(text)) return false
  return true
}

const loi = (m) => String(m?.error ?? m?.status ?? 'không rõ')
const ngu = (ms) => new Promise((r) => setTimeout(r, ms))

/** Spawn lõi, chờ `llm:health_check` + autoload model LLM + nạp xong embedder. */
const moLoi = async ({ bin, cwd, dbPath, khoa, hanNapMs = 300000 }) => {
  const core = khoiDong({
    bin,
    cwd,
    env: {
      LIVA_DB_PATH: dbPath,
      LIVA_DB_IN_MEMORY: 'false',
      LIVA_ENCRYPTION_KEY: khoa,
      // K52 mặc định loại 5 lượt gần nhất trong cùng `conversation:default` vì giả định
      // UI gửi kèm chúng trong `messages`. Script này cố ý gửi lượt 2 không kèm lịch sử
      // để kiểm RAG dài hạn trên đúng 1 lượt vừa lưu, nên mặc định đặt 0 (cho phép ghi đè qua env).
      LIVA_RAG_EXCLUDE_RECENT_TURNS: process.env.LIVA_RAG_EXCLUDE_RECENT_TURNS ?? '0',
      RUST_LOG: process.env.RUST_LOG || 'info',
    },
  })

  const t0 = Date.now()
  let suc = { status: 'timeout' }
  while (Date.now() - t0 < 120000 && !core.daThoat()) {
    suc = await core.goi('llm:health_check', {}, 5000)
    if (suc.status !== 'timeout') break
  }
  if (suc.status === 'closed' || core.daThoat()) {
    const vet = core.stderr().split('\n').filter((l) => /panicked|error/i.test(l)).slice(-5)
    await core.dong()
    return {
      ok: false,
      lyDo: `Lõi thoát sớm (mã ${core.maThoat()})${vet.length ? '\n' + vet.join('\n') : ''}`,
    }
  }
  if (suc.status !== 'ok') {
    await core.dong()
    return { ok: false, lyDo: `Lõi không hồi âm llm:health_check trong 120s (${loi(suc)})` }
  }

  // Chờ autoload nền quyết định (nạp xong / thất bại / bỏ qua).
  await core.doiStderr(QUYET_DINH_MODEL, hanNapMs)
  const healthRes = await core.goi('llm:health_check', {}, 15000)
  const health = healthRes?.data ?? null
  if (health?.model_loaded !== true) {
    const vet = core
      .stderr()
      .split('\n')
      .filter((l) => /router model|liva-config|localModelsDir|Từ chối|Failed|skipping/i.test(l))
      .slice(-4)
    await core.dong()
    return { ok: true, coModel: false, health, vet }
  }

  // Chờ embedder nền nạp xong (tối đa 60s) để persist lượt 1 chắc chắn ghi vector.
  const te = Date.now()
  let embedOk = false
  while (Date.now() - te < 60000 && !core.daThoat()) {
    const e = await core.goi('llm:embed', { input: 'kiểm tra bộ nhúng sẵn sàng' }, 30000)
    if (e.status === 'ok' && Array.isArray(e.data) && e.data.length > 0) {
      embedOk = true
      break
    }
    await ngu(1500)
  }

  return {
    ok: true,
    coModel: true,
    embedOk,
    core,
    health,
    modelName: String(health?.model_path ?? '').split(/[\\/]/).pop() || '(không rõ)',
  }
}

export const main = async (argv = process.argv.slice(2), env = process.env) => {
  const cfg = parseArgs(argv, env)
  const bin = timBinary(cfg, env)
  if (!fs.existsSync(bin)) {
    console.error(`❌ Không thấy binary: ${bin}`)
    console.error(
      `   Build trước: cargo build ${cfg.release ? '--release ' : ''}--bin liva-native-core`,
    )
    return 1
  }

  const thuMucEmbed = timThuMucEmbed(cfg.cwd, env)
  const coEmbed =
    fs.existsSync(path.join(thuMucEmbed, 'model.onnx')) &&
    fs.existsSync(path.join(thuMucEmbed, 'tokenizer.json'))
  if (!coEmbed) {
    const msg = `Thiếu model embedding (cần model.onnx + tokenizer.json trong ${thuMucEmbed}). Tải bằng: node scripts/fetch-embedding-model.mjs`
    if (cfg.requireLive) {
      console.error(`❌ ${msg}`)
      return 1
    }
    console.log(`⏭️  Bỏ qua kiểm bộ nhớ E2E: ${msg}`)
    return 0
  }

  const tuChiDinhDb = Boolean(cfg.dbArg)
  const thuMucTam = tuChiDinhDb
    ? null
    : fs.mkdtempSync(path.join(os.tmpdir(), 'liva-e2e-memory-'))
  const dbPath = tuChiDinhDb
    ? path.resolve(cfg.dbArg)
    : path.join(thuMucTam, 'e2e_memory.sqlite')

  const donDep = () => {
    if (thuMucTam) {
      try {
        fs.rmSync(thuMucTam, { recursive: true, force: true })
      } catch {
        /* hệ điều hành tự dọn */
      }
    }
  }

  console.log(`Lõi: ${bin}`)
  console.log(`CWD: ${cfg.cwd}`)
  console.log(`DB cô lập: ${dbPath}${tuChiDinhDb ? ' (giữ lại)' : ' (tạm)'}`)
  console.log(`Embedder: ${thuMucEmbed}\n`)

  const ket = []
  const ghi = (ten, dat, chiTiet = '') => {
    ket.push({ ten, dat })
    console.log(`${dat ? '✅' : '❌'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`)
  }

  let core = null
  let allStderr = ''
  try {
    let lan = await moLoi({ bin, cwd: cfg.cwd, dbPath, khoa: cfg.khoa })
    if (!lan.ok) {
      console.error(`❌ Không khởi động được lõi: ${lan.lyDo}`)
      return 1
    }
    if (!lan.coModel) {
      const chiTietLog = lan.vet?.length ? `\n   Log lõi:\n   ${lan.vet.join('\n   ')}` : ''
      const msg =
        'Chưa nạp được model LLM (kiểm tra data/liva-config.json → ai.localModelsDir và file .gguf). ' +
        `health_check=${JSON.stringify(lan.health)}${chiTietLog}`
      if (cfg.requireLive) {
        console.error(`❌ ${msg}`)
        return 1
      }
      console.log(`⏭️  Bỏ qua kiểm bộ nhớ E2E: ${msg}`)
      return 0
    }

    core = lan.core
    ghi('LLM đã nạp model', true, `${lan.modelName}${lan.embedOk ? ', embedder sẵn sàng' : ', embedder chưa sẵn sàng'}`)
    if (!lan.embedOk) {
      ghi('Embedder nền sẵn sàng', false, 'hết 60s vẫn chưa trả vector từ llm:embed')
      return 1
    }

    // ── Nhánh 1: chat:completion với stream: true (đường UI desktop) ─────────
    if (cfg.chiHoi) {
      console.log('\n(CHI_HOI=1 — bỏ qua lượt kể nhánh stream; ký ức phải đến từ DB sẵn có)')
    } else {
      console.log(`\n→ Nhánh stream — Lượt 1: "${SU_KIEN_STREAM}"`)
      const t1 = Date.now()
      const l1 = await core.goi(
        'chat:completion',
        { messages: [{ role: 'user', content: SU_KIEN_STREAM }], stream: true },
        cfg.hanLuotMs,
      )
      const ok1 = laCauTraLoiThat(l1)
      ghi(
        'chat:completion (stream) lượt 1 có hồi âm thật',
        ok1,
        ok1 ? `${((Date.now() - t1) / 1000).toFixed(1)}s, ${l1.manh.length} mẩu` : loi(l1),
      )
      if (!ok1) return 1
      console.log(`   LIVA: ${String(l1.data?.text ?? '').slice(0, 160)}`)
    }

    // Phép kiểm TẤT ĐỊNH 1: DB cô lập chứa "Bún" trong owner-local.
    const thayBun = conversationMemoryContains(dbPath, 'Bún', 'memory_owner:local', cfg.khoa)
    ghi(
      'DB chứa ký ức owner-local sau nhánh stream (tất định)',
      thayBun,
      thayBun ? 'conversation_turn chứa "Bún"' : 'KHÔNG thấy "Bún" trong owner-local',
    )

    // Tùy chọn `--restart`: đóng lõi, mở lại tiến trình mới trên cùng DB cô lập.
    if (cfg.restart) {
      console.log('\n↻ --restart: đóng lõi và khởi động lại tiến trình mới trên cùng DB cô lập...')
      allStderr += core.stderr()
      await core.dong()
      core = null
      lan = await moLoi({ bin, cwd: cfg.cwd, dbPath, khoa: cfg.khoa })
      if (!lan.ok || !lan.coModel) {
        ghi('Khởi động lại lõi thành công', false, lan.lyDo || 'không nạp lại được model')
        return 1
      }
      core = lan.core
    }

    // Lượt 2 nhánh stream: chỉ gửi câu hỏi, KHÔNG kèm lịch sử lượt 1.
    console.log(`\n→ Nhánh stream — Lượt 2: "${CAU_HOI_STREAM}"`)
    const t2 = Date.now()
    const l2 = await core.goi(
      'chat:completion',
      { messages: [{ role: 'user', content: CAU_HOI_STREAM }], stream: true },
      cfg.hanLuotMs,
    )
    const ok2 = laCauTraLoiThat(l2)
    ghi(
      'chat:completion (stream) lượt 2 có hồi âm thật',
      ok2,
      ok2 ? `${((Date.now() - t2) / 1000).toFixed(1)}s, ${l2.manh.length} mẩu` : loi(l2),
    )
    if (ok2) {
      const traLoi = String(l2.data?.text ?? '')
      console.log(`   LIVA: ${traLoi.slice(0, 220)}`)
      const nho = /bún/i.test(traLoi)
      console.log(
        nho
          ? '✅ (mềm) Câu trả lời nhắc đúng tên "Bún" — LIVA nhớ thật'
          : '⚠️  (mềm) Câu trả lời không nhắc "Bún" — ký ức ĐÃ nằm trong DB (phép kiểm tất định ở trên), model không nêu lại khi diễn đạt.',
      )
    }

    // ── Nhánh 2: chat:completion với stream: false (đường Telegram / API) ────
    if (cfg.chiHoi) {
      console.log('\n(CHI_HOI=1 — bỏ qua lượt kể nhánh non-stream)')
    } else {
      console.log(`\n→ Nhánh non-stream — Lượt 1: "${SU_KIEN_NON_STREAM}"`)
      const t3 = Date.now()
      const c1 = await core.goi(
        'chat:completion',
        { messages: [{ role: 'user', content: SU_KIEN_NON_STREAM }], stream: false },
        cfg.hanLuotMs,
      )
      const ok3 = laCauTraLoiThat(c1)
      ghi(
        'chat:completion (non-stream) lượt 1 có hồi âm thật',
        ok3,
        ok3 ? `${((Date.now() - t3) / 1000).toFixed(1)}s` : loi(c1),
      )
      if (ok3) {
        console.log(`   LIVA: ${String(c1.data?.text ?? '').slice(0, 160)}`)
      }
    }

    // Phép kiểm TẤT ĐỊNH 2: DB cô lập chứa "ORION-7" trong owner-local.
    const thayOrion = conversationMemoryContains(dbPath, 'ORION-7', 'memory_owner:local', cfg.khoa)
    ghi(
      'DB chứa ký ức owner-local sau nhánh non-stream (tất định)',
      thayOrion,
      thayOrion ? 'conversation_turn chứa "ORION-7"' : 'KHÔNG thấy "ORION-7" trong owner-local',
    )

    // Lượt 2 nhánh non-stream: hỏi lại không kèm lịch sử.
    console.log(`\n→ Nhánh non-stream — Lượt 2: "${CAU_HOI_NON_STREAM}"`)
    const t4 = Date.now()
    const c2 = await core.goi(
      'chat:completion',
      { messages: [{ role: 'user', content: CAU_HOI_NON_STREAM }], stream: false },
      cfg.hanLuotMs,
    )
    if (laCauTraLoiThat(c2)) {
      const tl = String(c2.data?.text ?? '')
      console.log(`   (${((Date.now() - t4) / 1000).toFixed(1)}s) LIVA: ${tl.slice(0, 220)}`)
      console.log(
        /orion[\s-]*7/i.test(tl)
          ? '✅ (mềm) Nhánh non-stream nhớ đúng "ORION-7" — bộ nhớ API/Telegram chạy thật'
          : '⚠️  (mềm) không nhắc "ORION-7"; ký ức đã lưu trong DB (tất định ở trên), model không nêu lại khi diễn đạt.',
      )
    } else {
      ghi('chat:completion (non-stream) lượt 2 có hồi âm thật', false, loi(c2))
    }

    allStderr += core.stderr()
    const panicLines = allStderr
      .split('\n')
      .filter((l) => /panicked at|Cannot block the current thread/.test(l))
    if (panicLines.length > 0) {
      ghi('stderr không có panic', false, panicLines[0])
    }

    const truot = ket.filter((x) => !x.dat).length
    console.log(`\n${ket.length - truot}/${ket.length} phép kiểm cứng đạt`)
    return truot > 0 ? 1 : 0
  } finally {
    if (core) await core.dong()
    donDep()
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(THIS_FILE)

if (isDirectRun) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error('LỖI:', e)
      process.exit(1)
    })
}
