#!/usr/bin/env node
//
// Kiểm chứng bề mặt tương thích OpenAI của LIVA — 0 dependency
// ============================================================
//
// Bộ này dùng `node:http` thuần thay vì gói `openai`. Lý do: kết quả nghiệm thu
// phải tái lập được mà không bắt ai cài thêm gì, và repo không phải gánh một
// dependency chỉ để chạy một bộ kiểm. Bản đo bằng SDK chính chủ đã chạy riêng
// một lần (v7.4.0, 6/6) và ghi trong mục U28 của
// `docs/99-luu-tru/bao-cao-lich-su/05-nang-cap-toan-dien.md`.
//
// ## Chạy
//
//   # Cửa sổ 1 — giữ stdin MỞ (lõi thoát khi gặp EOF trên stdin)
//   $env:LIVA_OPENAI_PORT="8003"
//   $env:LIVA_OPENAI_TOKEN="<chuỗi-ngẫu-nhiên-tối-thiểu-32-ký-tự>"
//   $env:LIVA_DB_IN_MEMORY="1"; $env:LIVA_TTS_VIENEU="1"
//   .\target\debug\liva-native-core.exe
//
//   # Cửa sổ 2
//   $env:LIVA_OPENAI_TOKEN="<cùng-token-ở-cửa-sổ-1>"
//   node examples/openai-api-check.mjs          # mặc định cổng 8003
//   OPENAI_PORT=8003 node examples/openai-api-check.mjs
//
// Thoát 0 nếu mọi mục đạt, 1 nếu có mục trượt.

import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HOST = '127.0.0.1'
const FATAL_CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EADDRNOTAVAIL',
])

/** Kiểm định miền cổng TCP 1..65535 cho `OPENAI_PORT` (mặc định 8003). */
export function parseOpenAiPort(raw = process.env.OPENAI_PORT) {
  if (raw === undefined || String(raw).trim() === '') return 8003
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) {
    throw new RangeError(
      `OPENAI_PORT không hợp lệ (${JSON.stringify(raw)}): cần số nguyên trong miền 1..65535`,
    )
  }
  const port = Number(text)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(
      `OPENAI_PORT không hợp lệ (${JSON.stringify(raw)}): cần số nguyên trong miền 1..65535`,
    )
  }
  return port
}

/** Lấy Bearer token từ `LIVA_OPENAI_TOKEN` (hoặc `OPENAI_API_KEY`). */
export function resolveOpenAiToken(env = process.env) {
  const raw = env.LIVA_OPENAI_TOKEN ?? env.OPENAI_API_KEY ?? ''
  return String(raw).trim()
}

function buildRequestHeaders(payload, token) {
  const headers = {}
  if (payload) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = payload.length
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  return headers
}

function hasFatalConnectCode(err) {
  if (!err || typeof err !== 'object') return false
  if (typeof err.code === 'string' && FATAL_CONNECT_CODES.has(err.code)) return true
  if (Array.isArray(err.errors)) return err.errors.some((sub) => hasFatalConnectCode(sub))
  if (err.cause) return hasFatalConnectCode(err.cause)
  return false
}

/** Trích trường `data:` từ một khối sự kiện SSE (hỗ trợ cả `data:` có và không có dấu cách). */
export function extractSseData(block) {
  const dataLines = []
  for (const line of block.split('\n')) {
    if (line.startsWith('data:')) {
      const value = line.slice(5)
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value)
    }
  }
  return dataLines.length > 0 ? dataLines.join('\n') : null
}

/**
 * Duyệt cấu trúc RIFF/WAVE để xác thực header WAV và tìm đúng chunk `data`,
 * không giả định cứng offset 40 (hỗ trợ các chunk phụ như `fact`, `LIST`, `JUNK`).
 */
export function inspectWav(wav) {
  if (!Buffer.isBuffer(wav) || wav.length < 12) {
    return { isWav: false, valid: false, reason: 'buffer ngắn hơn 12 byte' }
  }
  if (wav.subarray(0, 4).toString('ascii') !== 'RIFF' || wav.subarray(8, 12).toString('ascii') !== 'WAVE') {
    return { isWav: false, valid: false, reason: 'thiếu chữ ký RIFF/WAVE' }
  }

  const riffSize = wav.readUInt32LE(4)
  if (riffSize !== wav.length - 8) {
    return { isWav: true, valid: false, reason: `RIFF size=${riffSize} khác file.length-8=${wav.length - 8}` }
  }

  let offset = 12
  let channels = null
  let sampleRate = null
  let bitsPerSample = null
  let dataSize = null

  while (offset + 8 <= wav.length) {
    const id = wav.subarray(offset, offset + 4).toString('ascii')
    const size = wav.readUInt32LE(offset + 4)
    const payloadStart = offset + 8
    const payloadEnd = payloadStart + size
    if (payloadEnd > wav.length) {
      return {
        isWav: true,
        valid: false,
        reason: `chunk '${id}' khai báo ${size} byte vượt phần còn lại (${wav.length - payloadStart})`,
      }
    }
    if (id === 'fmt ' && size >= 16) {
      channels = wav.readUInt16LE(payloadStart + 2)
      sampleRate = wav.readUInt32LE(payloadStart + 4)
      bitsPerSample = wav.readUInt16LE(payloadStart + 14)
    } else if (id === 'data') {
      dataSize = size
    }
    // Các chunk RIFF có kích thước lẻ được đệm thêm 1 byte để căn lề chẵn.
    offset = payloadEnd + (size % 2)
  }

  if (offset !== wav.length) {
    return { isWav: true, valid: false, reason: `còn dư ${wav.length - offset} byte không hợp lệ ở cuối RIFF` }
  }
  if (channels === null || dataSize === null || dataSize <= 0) {
    return { isWav: true, valid: false, reason: 'thiếu chunk fmt hoặc chunk data rỗng' }
  }

  return {
    isWav: true,
    valid: true,
    channels,
    sampleRate,
    bitsPerSample,
    dataSize,
  }
}

/** Một request HTTP. `raw: true` trả Buffer thô (dùng cho WAV). */
export function goi(method, reqPath, body, { raw = false, hanGio = 180_000, port = 8003, token = '' } = {}) {
  return new Promise((xong, hong) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        host: HOST,
        port,
        path: reqPath,
        method,
        headers: buildRequestHeaders(payload, token),
        timeout: hanGio,
      },
      (res) => {
        const mieng = []
        res.on('data', (c) => mieng.push(c))
        res.on('end', () => {
          const buf = Buffer.concat(mieng)
          if (raw) return xong({ status: res.statusCode, headers: res.headers, buf })
          try {
            xong({ status: res.statusCode, headers: res.headers, json: JSON.parse(buf.toString('utf8')) })
          } catch {
            xong({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8') })
          }
        })
      },
    )
    req.on('error', hong)
    req.on('timeout', () => { req.destroy(); hong(new Error(`quá hạn ${hanGio}ms`)) })
    if (payload) req.write(payload)
    req.end()
  })
}

/** Gom một luồng SSE thành danh sách sự kiện đã tách (hỗ trợ CRLF và sự kiện cuối không có dòng trống). */
export function goiSse(reqPath, body, { hanGio = 180_000, port = 8003, token = '' } = {}) {
  return new Promise((xong, hong) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        host: HOST,
        port,
        path: reqPath,
        method: 'POST',
        headers: buildRequestHeaders(payload, token),
        timeout: hanGio,
      },
      (res) => {
        let dem = ''
        const su = []
        const xaDem = (ketThuc) => {
          let duoi = ''
          let lam = dem
          if (!ketThuc && lam.endsWith('\r')) {
            duoi = '\r'
            lam = lam.slice(0, -1)
          }
          lam = lam.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
          // Sự kiện SSE ngăn nhau bằng một dòng trống.
          let cat
          while ((cat = lam.indexOf('\n\n')) >= 0) {
            const khoi = lam.slice(0, cat)
            lam = lam.slice(cat + 2)
            const data = extractSseData(khoi)
            if (data !== null) su.push(data)
          }
          if (ketThuc && lam.trim().length > 0) {
            const data = extractSseData(lam)
            if (data !== null) su.push(data)
            lam = ''
          }
          dem = lam + duoi
        }

        res.setEncoding('utf8')
        res.on('data', (c) => {
          dem += c
          xaDem(false)
        })
        res.on('end', () => {
          xaDem(true)
          xong({ status: res.statusCode, headers: res.headers, su })
        })
      },
    )
    req.on('error', hong)
    req.on('timeout', () => { req.destroy(); hong(new Error(`quá hạn ${hanGio}ms`)) })
    req.write(payload)
    req.end()
  })
}

/**
 * Chờ router LLM nạp xong.
 *
 * Cổng HTTP mở NGAY khi boot, còn model thì nạp bất đồng bộ sau đó — nên có một
 * cửa sổ vài chục giây mà mọi request đều trả `"No model loaded"`. Không chờ thì
 * bộ kiểm này báo đỏ vì một lý do không liên quan gì tới bề mặt API, và người
 * chạy sẽ đi tìm lỗi ở đúng chỗ không có lỗi. (Đo 06/08/2026: mở cổng ở giây
 * ~20, model sẵn sàng muộn hơn nhiều.)
 */
export async function doiModel({ hanGio = 420_000, port = 8003, token = '', retryDelayMs = 5_000 } = {}) {
  const batDau = Date.now()
  let daBao = false
  const bao = () => {
    if (daBao) return
    console.log('⏳ Router LLM đang nạp (cổng mở trước, model nạp sau)…')
    daBao = true
  }

  for (;;) {
    // Hạn từng lượt phải RỘNG. Request đầu tiên không "trả lỗi rồi thôi" — nó
    // CHẶN sau khoá của engine tới khi model nạp xong. Đo 06/08/2026 trên máy
    // dev: 95 giây với Qwen3-VL-2B. Đặt hạn 60s ở đây thì bộ kiểm tự đánh
    // trượt mình ngay trước lúc mọi thứ sẵn sàng.
    let thu
    try {
      thu = await goi('POST', '/v1/chat/completions', {
        model: 'liva-local',
        messages: [{ role: 'user', content: 'ping' }],
      }, { hanGio: 240_000, port, token })
    } catch (err) {
      // Lỗi kết nối cứng (ECONNREFUSED, ENOTFOUND…) nghĩa là máy chủ chưa chạy
      // hoặc cổng sai — ném ngay thay vì chờ đủ 7 phút.
      if (hasFatalConnectCode(err)) throw err
      bao() // quá hạn = vẫn đang nạp; thử lại tới khi hết ngân sách chung
      thu = null
    }

    if (thu?.status === 200) {
      if (daBao) console.log(`   sẵn sàng sau ${Math.round((Date.now() - batDau) / 1000)}s\n`)
      return true
    }
    // Lỗi KHÁC "No model loaded" là lỗi thật — để các bài kiểm bên dưới báo cáo
    // đúng chỗ, đừng nuốt ở đây.
    if (thu && !/no model loaded/i.test(thu.json?.error?.message ?? '')) return true

    if (Date.now() - batDau > hanGio) {
      console.log(`⏳ Model vẫn chưa nạp sau ${Math.round(hanGio / 1000)}s — chạy tiếp và để kết quả nói.\n`)
      return false
    }
    bao()
    await new Promise((r) => setTimeout(r, retryDelayMs))
  }
}

const main = async () => {
  const port = parseOpenAiPort(process.env.OPENAI_PORT)
  const token = resolveOpenAiToken(process.env)
  const ket = []
  const ghi = (ten, dat, chiTiet = '') => {
    ket.push(dat)
    console.log(`${dat ? '✅' : '❌'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`)
  }

  console.log(`LIVA OpenAI API: http://${HOST}:${port}/v1\n`)
  if (!token) {
    console.warn('⚠️  Chưa đặt LIVA_OPENAI_TOKEN — lõi OpenAI API yêu cầu Bearer token (>= 32 ký tự).')
  }

  await doiModel({ port, token })

  // 1 — /v1/models. SDK gọi đường này đầu tiên để dò kết nối.
  const models = await goi('GET', '/v1/models', undefined, { port, token })
  ghi('GET /v1/models', models.status === 200 && Array.isArray(models.json?.data) && models.json.data.length > 0,
    models.json?.data?.map((m) => m.id).join(', ') ?? String(models.status))

  // 2 — chat không stream.
  const chat = await goi('POST', '/v1/chat/completions', {
    model: 'liva-local',
    messages: [{ role: 'user', content: 'Thủ đô của Việt Nam là thành phố nào?' }],
  }, { port, token })
  const noiDung = chat.json?.choices?.[0]?.message?.content
  ghi('POST /v1/chat/completions', chat.status === 200 && typeof noiDung === 'string' && noiDung.length > 0,
    JSON.stringify(noiDung ?? chat.json))
  ghi('hình dạng hồi âm đúng chuẩn OpenAI',
    chat.json?.object === 'chat.completion' && chat.json?.choices?.[0]?.finish_reason === 'stop')
  ghi('có usage token', (chat.json?.usage?.total_tokens ?? 0) > 0, `${chat.json?.usage?.total_tokens} token`)

  // 3 — tag điều khiển avatar KHÔNG được rò ra API. Đây là hồi quy: lượt đo
  //     đầu tiên ngày 06/08/2026 trả về "[happy][wave] Xin chào bạn nhé."
  ghi('không rò tag điều khiển avatar', typeof noiDung === 'string' && !/^\s*\[[a-z_]+\]/.test(noiDung),
    typeof noiDung === 'string' ? JSON.stringify(noiDung.slice(0, 40)) : '')

  // 4 — SSE.
  const sse = await goiSse('/v1/chat/completions', {
    model: 'liva-local', stream: true,
    messages: [{ role: 'user', content: 'Đếm từ một tới ba.' }],
  }, { port, token })
  const chuoi = sse.su
    .filter((s) => s !== '[DONE]')
    .map((s) => { try { return JSON.parse(s) } catch { return null } })
    .filter(Boolean)
  const chu = chuoi.map((c) => c.choices?.[0]?.delta?.content ?? '').join('')
  ghi('stream: true trả text/event-stream', (sse.headers['content-type'] ?? '').includes('text/event-stream'))
  ghi('luồng SSE có nội dung', chu.length > 0, JSON.stringify(chu))
  ghi('luồng kết đúng cách', sse.su.at(-1) === '[DONE]'
    && chuoi.some((c) => c.choices?.[0]?.finish_reason === 'stop'),
    `${sse.su.length} sự kiện`)

  // 5 — TTS. Kiểm cả header WAV theo cấu trúc chunk RIFF, không chỉ mã trạng thái:
  //     một thân rỗng dán nhãn audio/wav vẫn trả 200.
  const noi = await goi('POST', '/v1/audio/speech', {
    model: 'liva-local', voice: 'default', input: 'Xin chào, mình là Liva.',
  }, { raw: true, port, token })
  const wav = noi.buf ?? Buffer.alloc(0)
  const wavInfo = inspectWav(wav)
  ghi('POST /v1/audio/speech trả WAV', noi.status === 200 && wavInfo.isWav, `${wav.length} byte`)
  if (wavInfo.isWav) {
    ghi(
      'header WAV khớp cỡ file thật',
      wavInfo.valid,
      wavInfo.valid
        ? `${wavInfo.channels} kênh · ${wavInfo.sampleRate} Hz · ${wavInfo.bitsPerSample}-bit`
        : wavInfo.reason,
    )
  }

  // 6 — đường dẫn lạ phải trả lỗi ĐÚNG HÌNH DẠNG OpenAI; SDK đọc error.message.
  const la = await goi('GET', '/v1/khong-ton-tai', undefined, { port, token })
  ghi('đường dẫn lạ trả lỗi hình dạng OpenAI',
    la.status === 404 && typeof la.json?.error?.message === 'string')

  const dat = ket.filter(Boolean).length
  console.log(`\n${dat}/${ket.length} đạt`)
  return dat === ket.length ? 0 : 1
}

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  main().then((ma) => process.exit(ma)).catch((e) => {
    const code = e?.code ? ` (${e.code})` : ''
    console.error(
      `\n❌ ${e?.message || e}${code}\nLIVA chưa chạy, hoặc chưa đặt LIVA_OPENAI_PORT / LIVA_OPENAI_TOKEN? Xem hướng dẫn ở đầu file.`,
    )
    process.exit(1)
  })
}
