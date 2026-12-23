const $ = (id) => document.getElementById(id)
const co = (n) => {
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB'
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB'
  return (n / 1024).toFixed(0) + ' KB'
}

const thoatHtml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

const THONG_TIN_NHOM_THAN_THIEN = {
  chat: {
    name: 'Trò chuyện AI',
    broken: 'Chưa trò chuyện được vì chưa có mô hình ngôn ngữ.',
  },
  vision: {
    name: 'Nhìn màn hình (tuỳ chọn)',
    broken: 'Chưa hỏi được về nội dung màn hình cho tới khi tải gói này.',
  },
  stt: {
    name: 'Nghe giọng nói (Nemotron)',
    broken: 'Chưa nhận diện được giọng nói cho tới khi tải gói này.',
  },
  'tts-vi': {
    name: 'Nói tiếng Việt',
    broken: 'Chưa có giọng đọc tiếng Việt.',
  },
  'tts-en': {
    name: 'Nói tiếng Anh (tuỳ chọn)',
    broken: 'Chưa có giọng đọc tiếng Anh; tiếng Việt vẫn hoạt động bình thường.',
  },
  'tts-kokoro': {
    name: 'Giọng đọc tiếng Anh mở rộng (Kokoro)',
    broken: 'Chưa bật giọng Kokoro; giọng mặc định vẫn hoạt động bình thường.',
  },
  'tts-premium': {
    name: 'Giọng đọc tiếng Việt tự nhiên (VieNeu)',
    broken: 'Chưa bật giọng VieNeu; Lyra sẽ dùng giọng tiếng Việt tiêu chuẩn.',
  },
  'tts-voice-clone': {
    name: 'Nhân bản giọng nói cá nhân (tuỳ chọn)',
    broken: 'Chưa bật tạo giọng mới từ tệp ghi âm; các giọng có sẵn vẫn dùng bình thường.',
  },
  rag: {
    name: 'Bộ nhớ dài hạn',
    broken: 'Lyra tạm thời chưa ghi nhớ được giữa các cuộc trò chuyện cho tới khi tải xong mô hình này.',
  },
  vad: {
    name: 'Tự nhận biết khi bạn nói xong',
    broken: 'Chưa tự ngắt lượt nói khi trò chuyện rảnh tay.',
  },
  denoise: {
    name: 'Lọc tiếng ồn micro',
    broken: 'Chưa lọc tiếng ồn micro — chất lượng nghe trong phòng ồn có thể kém hơn.',
  },
  'turn-shadow': {
    name: 'Ngắt lượt nói thông minh (tuỳ chọn)',
    broken: 'Chưa bật ngắt lượt thông minh; Lyra sẽ tự chuyển sang ngắt lượt theo khoảng lặng.',
  },
  wake: {
    name: 'Gọi tên đánh thức ("Hey Lyra")',
    broken: 'Chưa có tệp đánh thức riêng — Lyra vẫn hỗ trợ nhận lệnh bằng giọng nói.',
  },
  'stt-vi-hq': {
    name: 'Nghe tiếng Việt chất lượng cao (Parakeet)',
    broken: 'Chưa tải gói nghe tiếng Việt chất lượng cao — Lyra sẽ tạm dùng gói nghe cơ bản.',
  },
  'chat-alt': {
    name: 'Trò chuyện AI dự phòng (tuỳ chọn)',
    broken: 'Không ảnh hưởng khi chưa tải: đây là mô hình dự phòng tuỳ chọn.',
  },
  'vision-alt': {
    name: 'Nhìn màn hình dự phòng (tuỳ chọn)',
    broken: 'Không ảnh hưởng khi chưa tải: đi kèm mô hình trò chuyện dự phòng.',
  },
}

const MAU_THUAT_NGU_DEV =
  /\bLIVA\b|Bo nho dai han|\blog WARN\b|lúc boot|no model loaded|voice:stt_|vision:ask|LIVA_TTS_VIENEU|LIVA_WAKE_MODE|full-duplex|\bWER\b|\bprofile full\b|\bruntime\b|\bopt-in\b|\basr_prefix\b|\bclassifier\b/i

const nhanNhomThanThien = (g) => {
  if (!g) return ''
  const khoa = typeof g.key === 'string' ? g.key : ''
  const map = khoa ? THONG_TIN_NHOM_THAN_THIEN[khoa] : null
  if (map) return map.name
  const tenGoc = typeof g.name === 'string' ? g.name : ''
  return tenGoc.replace(/\bLIVA\b/g, 'Lyra')
}

const moTaThieuThanThien = (g) => {
  if (!g || g.ready || !g.broken) return ''
  const broken = String(g.broken)
  const khoa = typeof g.key === 'string' ? g.key : ''
  const map = khoa ? THONG_TIN_NHOM_THAN_THIEN[khoa] : null
  if (map) {
    return map.broken
  }
  if (MAU_THUAT_NGU_DEV.test(broken)) {
    return broken
      .replace(/LIVA KHÔNG NHỚ GÌ\.[^.]*\.?/gi, 'Lyra tạm thời chưa ghi nhớ được giữa các cuộc trò chuyện.')
      .replace(/Bo nho dai han TAT/gi, 'Bộ nhớ dài hạn đang tắt')
      .replace(/\bLIVA\b/g, 'Lyra')
      .replace(/\blog WARN\b/gi, 'cảnh báo hệ thống')
      .replace(/lúc boot/gi, 'khi khởi động')
      .replace(/no model loaded/gi, 'chưa có mô hình')
      .replace(/voice:stt_\*/gi, 'nhận diện giọng nói')
  }
  return broken
}

const coTocDo = (bytesPerSec) => {
  if (typeof bytesPerSec !== 'number' || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) {
    return null
  }
  if (bytesPerSec === 0) return '0 KB/s'
  if (bytesPerSec >= 1024 ** 3) return (bytesPerSec / 1024 ** 3).toFixed(2) + ' GB/s'
  if (bytesPerSec >= 1024 ** 2) return (bytesPerSec / 1024 ** 2).toFixed(1) + ' MB/s'
  if (bytesPerSec >= 1024) return (bytesPerSec / 1024).toFixed(0) + ' KB/s'
  return Math.round(bytesPerSec) + ' B/s'
}

const dinhDangEta = (etaSeconds) => {
  if (typeof etaSeconds !== 'number' || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return null
  }
  const tongGiay = Math.round(etaSeconds)
  if (tongGiay < 60) return tongGiay + ' giây'
  if (tongGiay < 3600) {
    const phut = Math.floor(tongGiay / 60)
    const giay = tongGiay % 60
    return giay > 0 ? phut + ' phút ' + giay + ' giây' : phut + ' phút'
  }
  const gio = Math.floor(tongGiay / 3600)
  const phut = Math.floor((tongGiay % 3600) / 60)
  return phut > 0 ? gio + ' giờ ' + phut + ' phút' : gio + ' giờ'
}

const chuoiTocDoVaEta = (p) => {
  const coTruongTocDo =
    typeof p.speed_bytes_per_sec === 'number' && Number.isFinite(p.speed_bytes_per_sec)
  const coTruongEta = Object.prototype.hasOwnProperty.call(p, 'eta_seconds')
  if (!coTruongTocDo && !coTruongEta) return ''

  const phan = []
  const tocDoText = coTruongTocDo ? coTocDo(p.speed_bytes_per_sec) : null
  if (tocDoText) phan.push('Tốc độ: ' + tocDoText)

  const etaText = dinhDangEta(p.eta_seconds)
  if (etaText) {
    phan.push('Còn lại: ~' + etaText)
  } else {
    const khongRoTong = !(p.overall_total > 0)
    const dungYen = coTruongTocDo && p.speed_bytes_per_sec === 0
    phan.push(
      khongRoTong
        ? 'Còn lại: chưa rõ tổng dung lượng'
        : dungYen
          ? 'Còn lại: đang tính…'
          : 'Còn lại: --'
    )
  }
  return phan.join(' · ')
}

function capNhatDongTocDo(chuoi) {
  const dongTocDo = $('tiendo-tocdo')
  if (!dongTocDo) return
  dongTocDo.textContent = chuoi
  dongTocDo.hidden = !chuoi
}

function hienThongBaoThuMuc(chuoi) {
  const el = $('thongbao-thumuc')
  if (!el) return
  el.textContent = chuoi || ''
  el.hidden = !chuoi
}

const layTauri = () => window.__TAURI__
const goi = (command, payload = {}) =>
  layTauri().core.invoke('native_ipc_call', { command, payload })

const moTaProfile = (id) => {
  if (id === 'minimal')
    return 'Cơ bản — đủ trò chuyện, nghe (Nemotron), nói bằng giọng Trúc Ly và bộ nhớ dài hạn'
  if (id === 'gọn')
    return 'Gọn — như gói Cơ bản nhưng không tải giọng Trúc Ly; Lyra nói bằng giọng tiêu chuẩn'
  if (id === 'full')
    return 'Đầy đủ — gói Cơ bản, thêm nhìn màn hình và nghe tiếng Việt chất lượng cao (Parakeet)'
  return 'Gói ' + id
}

let dangTai = false
let profileDangChon = 'minimal'
// Khối `router` của lượt `setup:fetch` gần nhất có thử nạp model. `setup:status`
// không trả nó, nên `null` nghĩa là "chưa biết model đã nạp hay chưa".
let router = null
// Khối `voice` của cùng lượt tải; lõi cũ không gửi thì giữ `null`.
let giongNoi = null
// Bộ nhớ dài hạn vừa tải chỉ được bật ở lần mở Lyra sau.
let nhoCanMoLai = false
// Câu kết của lượt tải bị huỷ/hỏng — làm mới trạng thái không được ghi đè.
let ketQuaLuot = null

function moTaTrangThai(st) {
  if (ketQuaLuot) return ketQuaLuot
  const chatDuoc = Boolean(router && router.chatReady === true)
  const napLoi = Boolean(router && router.attempted && !chatDuoc)
  if (napLoi) {
    const lyDo = router.reason ? String(router.reason) : 'không rõ lý do'
    return {
      html:
        '<span class="loi">Đã tải xong nhưng chưa nạp được mô hình trò chuyện: ' +
        thoatHtml(lyDo) +
        '. Hãy thoát hẳn rồi mở lại Lyra để thử nạp lại.</span>',
    }
  }
  if (st.blocking) {
    return {
      text: 'Lyra còn thiếu mô hình bắt buộc. Ứng dụng vẫn mở để bạn tải lại hoặc trỏ tới thư mục có sẵn; các tính năng ở nhóm chưa có sẽ tạm chưa dùng được.',
    }
  }
  const conThieu = st.missing.length
    ? ' Phần còn thiếu của gói ' + profileDangChon + ' là tính năng tuỳ chọn.'
    : ''
  if (chatDuoc) {
    let giong = ''
    if (giongNoi) {
      if (!giongNoi.ready) giong = ' Chưa nạp được giọng đọc — hãy thoát hẳn rồi mở lại Lyra.'
      else if (giongNoi.name === 'Piper') giong = ' Giọng đọc: giọng tiêu chuẩn.'
      else giong = ' Giọng đọc: ' + giongNoi.name + '.'
    }
    const nho = nhoCanMoLai ? ' Bộ nhớ dài hạn sẽ bật từ lần mở Lyra sau.' : ''
    return { text: 'Đã nạp xong mô hình trò chuyện. Lyra sẵn sàng trò chuyện.' + giong + nho + conThieu }
  }
  const daTai = st.missing.length
    ? 'Đã tải đủ mô hình bắt buộc.'
    : 'Đã tải đủ mô hình cho gói ' + profileDangChon + '.'
  return {
    text:
      daTai +
      ' Màn hình này chưa biết mô hình trò chuyện đã nạp xong chưa — hãy mở Lyra và gửi thử một tin nhắn để xác nhận.' +
      conThieu,
  }
}

function veMoTa({ text, html }) {
  if (html) $('mota').innerHTML = html
  else $('mota').textContent = text
}

function veDanhSachProfile(profiles) {
  const host = $('profile-list')
  if (!host || !Array.isArray(profiles) || !profiles.length) return

  if (!profiles.some((p) => p.id === profileDangChon)) {
    profileDangChon = profiles[0].id
  }

  host.innerHTML = profiles
    .map((p) => {
      const chon = p.id === profileDangChon ? ' checked' : ''
      const khoa = dangTai ? ' disabled' : ''
      const conThieu = p.missingBytes > 0
        ? 'cần tải thêm ~' + co(p.missingBytes) + ' (' + p.missingDownloadableFiles + '/' + p.downloadableFiles + ' file)'
        : 'đã đủ toàn bộ file tải được'
      const thuCong = p.manualFiles > 0 ? ' · ' + p.manualFiles + ' file tự chuẩn bị' : ''
      return (
        '<label class="profile-opt">' +
        '<input type="radio" name="setup-profile" value="' + thoatHtml(p.id) + '"' + chon + khoa + ' />' +
        '<div class="profile-meta">' +
        '<span class="profile-title">' + thoatHtml(moTaProfile(p.id)) + '</span>' +
        '<span class="profile-size">Tổng dung lượng: ~' + co(p.totalBytes) + ' · ' + conThieu + thuCong + '</span>' +
        '</div></label>'
      )
    })
    .join('')

  host.querySelectorAll('input[name="setup-profile"]').forEach((input) => {
    input.addEventListener('change', (ev) => {
      if (dangTai) return
      profileDangChon = ev.target.value
      ketQuaLuot = null
      void veTrangThai()
    })
  })
}

async function veTrangThai() {
  let st
  try {
    st = await goi('setup:status', { profile: profileDangChon })
  } catch (e) {
    const loi = '<span class="loi">Không đọc được danh sách model: ' + thoatHtml(e) + '</span>'
    if (ketQuaLuot) {
      veMoTa(ketQuaLuot)
      $('mota').insertAdjacentHTML('beforeend', ' ' + loi)
    } else {
      $('mota').innerHTML = loi
    }
    return
  }

  // Lõi cũ không gửi trường này — chỉ cảnh báo khi lõi nói rõ là không thấy.
  const canhBaoEspeak = $('canhbao-espeak')
  if (canhBaoEspeak) canhBaoEspeak.hidden = st.espeakFound !== false

  if (st.profile) {
    profileDangChon = st.profile
  }
  veDanhSachProfile(st.profiles)

  $('danhsach').innerHTML = st.groups
    .map((g) => {
      const lop = g.ready ? 'ok' : g.required ? 'thieu' : 'tuychon'
      const nhan = g.ready ? 'sẵn sàng' : g.required ? 'CHƯA CÓ' : 'chưa bật'
      const tenHienThi = nhanNhomThanThien(g)
      const moTaLoi = moTaThieuThanThien(g)
      const hong = moTaLoi ? '<div class="hong">' + thoatHtml(moTaLoi) + '</div>' : ''
      return (
        '<div class="nhom"><span class="cham ' + lop + '"></span>' +
        '<span class="ten">' + thoatHtml(tenHienThi) + '</span>' +
        '<span class="trangthai">' + nhan + '</span></div>' + hong
      )
    })
    .join('')

  const taiDuoc = st.missing.filter((f) => f.downloadable)
  const soByte = taiDuoc.reduce((s, f) => s + f.bytes, 0)

  const canhBaoDia = $('canhbao-dia')
  const thieuChoDia = Boolean(st.disk && st.disk.enough === false)
  if (canhBaoDia) {
    if (thieuChoDia) {
      canhBaoDia.hidden = false
      canhBaoDia.textContent =
        st.disk.warning || 'Không đủ chỗ trống trên ổ đĩa để tải gói mô hình này.'
    } else {
      canhBaoDia.hidden = true
      canhBaoDia.textContent = ''
    }
  }

  veMoTa(moTaTrangThai(st))
  if (!st.missing.length) {
    $('tai').disabled = true
    $('tai').textContent = 'Đã đủ model'
    $('bo').textContent = 'Đóng'
  } else {
    $('bo').textContent = 'Bỏ qua, dùng luôn'
  }

  if (taiDuoc.length && !dangTai) {
    $('tai').disabled = thieuChoDia
    $('tai').textContent = 'Tải ' + taiDuoc.length + ' file gói ' + profileDangChon + ' (~' + co(soByte) + ')'
  } else if (!taiDuoc.length && !dangTai) {
    $('tai').disabled = true
  }

  const tuTay = st.missing.filter((f) => !f.downloadable)
  $('ghichu').textContent = tuTay.length
    ? tuTay.length + ' file phải tự chuẩn bị (không có nguồn tải công khai).'
    : ''

  try {
    const p = await goi('setup:paths')
    const freeNote = st.disk && typeof st.disk.resourceFreeBytes === 'number'
      ? '\nỔ còn trống: ' + co(st.disk.resourceFreeBytes)
      : ''
    $('duongdan').textContent =
      'Model     : ' + p.resourceRoot + '\n' +
      'Model LLM : ' + p.llmDir + '\n' +
      'Dữ liệu   : ' + p.dataDir + '\n' +
      'Cấu hình  : ' + p.configFile + freeNote
  } catch { /* không quan trọng bằng phần trên */ }
}

function khoaChonProfile(khoa) {
  const host = $('profile-list')
  if (!host) return
  host.querySelectorAll('input[name="setup-profile"]').forEach((input) => {
    input.disabled = khoa
  })
}

async function chonThuMucModel() {
  if (dangTai) return
  const tauri = layTauri()
  if (!tauri) {
    hienThongBaoThuMuc(
      'Hãy mở Cài đặt Lyra → Mô hình AI → bấm nút chọn thư mục ở ô Thư mục chứa model để chọn ổ đĩa đã có mô hình.'
    )
    return
  }

  if (tauri.dialog && typeof tauri.dialog.open === 'function') {
    try {
      const chon = await tauri.dialog.open({
        directory: true,
        multiple: false,
        title: 'Chọn thư mục chứa mô hình AI của Lyra',
      })
      if (!chon) return
      const thuMuc = Array.isArray(chon) ? chon[0] : chon
      if (typeof thuMuc === 'string' && thuMuc.trim()) {
        await goi('setup:set_models_dir', { llmDir: thuMuc.trim() })
        router = null
        ketQuaLuot = null
        hienThongBaoThuMuc(
          'Đã đổi thư mục mô hình sang: ' + thuMuc.trim() + '. Đang kiểm tra lại các tệp có sẵn…'
        )
        await veTrangThai()
        return
      }
    } catch {
      // Lõi hoặc quyền cửa sổ Setup chưa mở chọn thư mục trực tiếp — chuyển sang Cài đặt Lyra
    }
  }

  hienThongBaoThuMuc(
    'Đang mở Cài đặt Lyra — hãy vào mục Mô hình AI → bấm nút chọn thư mục ở ô Thư mục chứa model để trỏ tới ổ đĩa đã có sẵn mô hình rồi bấm Lưu cấu hình.'
  )
  if (tauri.core && typeof tauri.core.invoke === 'function') {
    try {
      await tauri.core.invoke('open_dashboard')
    } catch (e) {
      hienThongBaoThuMuc(
        'Không mở được Cài đặt Lyra: ' + e + '. Hãy thử lại, hoặc mở Lyra từ biểu tượng ở khay hệ thống.'
      )
    }
  }
}

async function huyTai() {
  const btnHuy = $('huy')
  if (btnHuy) {
    btnHuy.disabled = true
    btnHuy.textContent = 'Đang huỷ…'
  }
  try {
    await goi('setup:fetch', { cancel: true })
  } catch (e) {
    $('tiendo').textContent = 'Không gửi được lệnh huỷ: ' + e
  }
}

async function tai() {
  dangTai = true
  $('tai').disabled = true
  khoaChonProfile(true)
  const btnChonThuMuc = $('chon-thu-muc')
  if (btnChonThuMuc) {
    btnChonThuMuc.disabled = true
  }
  const btnHuy = $('huy')
  if (btnHuy) {
    btnHuy.hidden = false
    btnHuy.disabled = false
    btnHuy.textContent = 'Huỷ tải'
  }
  $('khoitai').hidden = false
  $('thanh').value = 0
  $('tiendo').textContent = ''
  ketQuaLuot = null
  capNhatDongTocDo('')
  $('mota').textContent =
    'Đang tải gói ' + profileDangChon + '. Có thể đóng cửa sổ hoặc bấm Huỷ tải — phần đã tải được giữ lại để tải tiếp.'

  const tauri = layTauri()
  const reqId = 'setup-' + Date.now()
  let un = null
  let daXong = false
  let thanhCong = false
  let dangNghe = false

  try {
    un = await tauri.event.listen('ipc-stream:' + reqId, (ev) => {
      const d = ev.payload && ev.payload.data
      if (!d || daXong) return
      if (d.phase === 'loading_router') {
        $('mota').textContent = 'Đã tải xong. Đang nạp mô hình trò chuyện và giọng nói — có thể mất vài phút…'
        capNhatDongTocDo('')
        if (btnHuy) btnHuy.hidden = true
        return
      }
      if (!d.progress) return
      const p = d.progress
      const pt = p.overall_total ? (p.overall_downloaded / p.overall_total) * 100 : 0
      $('thanh').value = pt
      const tongStr = p.overall_total > 0 ? ' / ' + co(p.overall_total) : ''
      $('tiendo').textContent =
        '[' + p.index + '/' + p.total_files + '] ' + p.dest +
        ' — ' + co(p.overall_downloaded) + tongStr
      capNhatDongTocDo(chuoiTocDoVaEta(p))
    })
    dangNghe = true

    const kq = await tauri.core.invoke('native_ipc_call_stream', {
      command: 'setup:fetch',
      payload: { profile: profileDangChon },
      reqId,
    })
    if (kq && kq.router && kq.router.attempted) router = kq.router
    if (kq && kq.voice) giongNoi = kq.voice
    if (kq) nhoCanMoLai = kq.memoryNeedsRestart === true
    if (kq && kq.cancelled) {
      ketQuaLuot = { text: 'Đã huỷ tải. Phần tải dở được giữ lại để lần sau tải tiếp.' }
    } else if (kq && kq.failed && kq.failed.length) {
      ketQuaLuot = {
        html:
          '<span class="loi">' + kq.failed.length +
          ' file tải hỏng. Bấm lại để tải tiếp — phần đã tải được giữ lại.</span>',
      }
      $('tiendo').innerHTML = '<pre class="loi">' + thoatHtml(kq.failed.join('\n')) + '</pre>'
    } else {
      thanhCong = true
      $('tiendo').textContent = ''
      $('mota').textContent = 'Tải xong.'
    }
  } catch (e) {
    const dau = dangNghe ? 'Tải hỏng: ' : 'Chưa bắt đầu tải được vì không theo dõi được tiến độ: '
    ketQuaLuot = { html: '<span class="loi">' + dau + thoatHtml(e) + '</span>' }
  } finally {
    daXong = true
    dangTai = false
    capNhatDongTocDo('')
    khoaChonProfile(false)
    if (btnChonThuMuc) {
      btnChonThuMuc.disabled = false
    }
    if (btnHuy) {
      btnHuy.hidden = true
      btnHuy.disabled = false
      btnHuy.textContent = 'Huỷ tải'
    }
    if (thanhCong) {
      $('thanh').value = 100
    } else {
      $('tai').disabled = false
    }
    if (ketQuaLuot) veMoTa(ketQuaLuot)
    if (un) un()
    await veTrangThai()
  }
}

async function boQua() {
  hienThongBaoThuMuc('')
  try {
    await layTauri().core.invoke('open_dashboard')
    await layTauri().window.getCurrentWindow().close()
  } catch (e) {
    hienThongBaoThuMuc(
      'Không mở được Lyra: ' + e + '. Cửa sổ này được giữ lại — hãy bấm lại để thử.'
    )
  }
}

$('tai').addEventListener('click', tai)
if ($('huy')) {
  $('huy').addEventListener('click', huyTai)
}
if ($('chon-thu-muc')) {
  $('chon-thu-muc').addEventListener('click', chonThuMucModel)
}
$('bo').addEventListener('click', boQua)

window.__LIVA_SETUP__ = {
  veTrangThai,
  tai,
  huyTai,
  chonThuMucModel,
  nhanNhomThanThien,
  moTaThieuThanThien,
  coTocDo,
  dinhDangEta,
  chuoiTocDoVaEta,
  chonProfile: (p) => {
    profileDangChon = p
  },
  getProfile: () => profileDangChon,
}

if (layTauri()) {
  void veTrangThai()
}
