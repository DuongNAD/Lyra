const $ = (id) => document.getElementById(id)
const dinhDangThapPhan = (so, le) => so.toFixed(le).replace('.', ',')
const chuanHoaSoTrongChuoi = (chuoi) =>
  String(chuoi ?? '').replace(/(\d+)\.(\d+)(\s*(?:GB|MB|KB|GiB|MiB|%))/g, '$1,$2$3')
const co = (n) => {
  if (n >= 1024 ** 3) return dinhDangThapPhan(n / 1024 ** 3, 2) + ' GB'
  if (n >= 1024 ** 2) return dinhDangThapPhan(n / 1024 ** 2, 1) + ' MB'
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
    broken: 'Chưa có giọng Trúc Ly. Nếu cũng không có giọng tiêu chuẩn thì Lyra chỉ trả lời bằng chữ.',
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
  if (bytesPerSec >= 1024 ** 3) return dinhDangThapPhan(bytesPerSec / 1024 ** 3, 2) + ' GB/s'
  if (bytesPerSec >= 1024 ** 2) return dinhDangThapPhan(bytesPerSec / 1024 ** 2, 1) + ' MB/s'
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

const tenProfile = (id) => {
  if (id === 'minimal') return 'Cơ bản'
  if (id === 'gọn') return 'Gọn'
  if (id === 'full') return 'Đầy đủ'
  return String(id || 'Cơ bản')
}

const moTaProfile = (id) => {
  if (id === 'minimal')
    return 'Cơ bản — đủ trò chuyện, nghe (Nemotron), nói bằng giọng Trúc Ly và bộ nhớ dài hạn'
  if (id === 'gọn')
    return 'Gọn — như gói Cơ bản nhưng không tải giọng Trúc Ly; Lyra nói bằng giọng tiêu chuẩn (chỉ dùng phi thương mại)'
  if (id === 'full')
    return 'Đầy đủ — gói Cơ bản, thêm nhìn màn hình và nghe tiếng Việt chất lượng cao (Parakeet)'
  return 'Gói ' + id
}

const moTaYeuCauProfile = (id) => {
  if (id === 'minimal')
    return 'Khuyến nghị: 16 GB RAM · Ổ trống từ 10 GB · Phù hợp đa số máy (có card NVIDIA hoặc chạy CPU).'
  if (id === 'gọn')
    return 'Khuyến nghị: 16 GB RAM · Tải nhẹ hơn gói Cơ bản · Cần espeak-ng, giọng tiêu chuẩn chỉ dùng phi thương mại.'
  if (id === 'full')
    return 'Khuyến nghị: 16 GB RAM · Ổ trống dư hơn 10 GB · Nên có card NVIDIA nếu dùng tính năng Nhìn màn hình.'
  return 'Khuyến nghị: 16 GB RAM.'
}

const GIB = 1024 ** 3

const goiYProfileTheoCauHinh = (hardware, disk, profiles) => {
  const dsId = Array.isArray(profiles) ? profiles.map((p) => p.id) : []
  const coProfile = (id) => dsId.includes(id)
  const oTrongText =
    disk && typeof disk.resourceFreeBytes === 'number' && Number.isFinite(disk.resourceFreeBytes)
      ? 'Ổ còn trống: ' + co(disk.resourceFreeBytes)
      : ''

  if (!hardware || typeof hardware !== 'object') {
    return {
      recommendedId: coProfile('minimal') ? 'minimal' : (dsId[0] ?? null),
      coPhanCungTuDong: false,
      tomTatPhanCung:
        'Lyra chưa đọc được RAM và card đồ hoạ của máy này' +
        (oTrongText ? ' (' + oTrongText + ')' : '') +
        '. Bạn so với bảng bên dưới nhé.',
      canhBaoRam: '',
    }
  }

  const totalRam =
    typeof hardware.totalRamBytes === 'number' && Number.isFinite(hardware.totalRamBytes) && hardware.totalRamBytes > 0
      ? hardware.totalRamBytes
      : null
  const availRam =
    typeof hardware.availableRamBytes === 'number' && Number.isFinite(hardware.availableRamBytes) && hardware.availableRamBytes >= 0
      ? hardware.availableRamBytes
      : null
  const vramTotal =
    typeof hardware.vramTotalBytes === 'number' && Number.isFinite(hardware.vramTotalBytes) && hardware.vramTotalBytes > 0
      ? hardware.vramTotalBytes
      : null
  const vramFree =
    typeof hardware.vramFreeBytes === 'number' && Number.isFinite(hardware.vramFreeBytes) && hardware.vramFreeBytes >= 0
      ? hardware.vramFreeBytes
      : null
  const gpuName = typeof hardware.gpuName === 'string' && hardware.gpuName.trim() ? hardware.gpuName.trim() : ''
  const gpuVendor = typeof hardware.gpuVendor === 'string' ? hardware.gpuVendor.trim().toLowerCase() : ''
  const laNvidia = gpuVendor.includes('nvidia') || /nvidia|geforce|rtx|gtx|quadro/i.test(gpuName)
  const laBanCuda = hardware.cudaBuild === true
  const laBanCpu = hardware.cudaBuild === false

  const phan = []
  if (totalRam !== null) {
    phan.push('RAM máy: ' + co(totalRam) + (availRam !== null ? ' (đang trống ' + co(availRam) + ')' : ''))
  }
  if (gpuName || vramTotal !== null) {
    const tenGpu = gpuName || (laNvidia ? 'Card NVIDIA' : 'Card đồ hoạ')
    const vramText =
      vramTotal !== null
        ? ' (VRAM ' + co(vramTotal) + (vramFree !== null ? ', trống ' + co(vramFree) : '') + ')'
        : ''
    phan.push('Card đồ hoạ: ' + tenGpu + vramText)
  } else {
    phan.push('Card đồ hoạ: không thấy card NVIDIA rời (chạy bằng CPU)')
  }
  if (oTrongText) phan.push(oTrongText)

  let recommendedId = coProfile('minimal') ? 'minimal' : (dsId[0] ?? null)
  let lyDo = 'Gợi ý bắt đầu với gói Cơ bản.'
  let canhBaoRam = ''

  if (totalRam !== null && totalRam < 12 * GIB) {
    canhBaoRam =
      'Cảnh báo RAM: máy dưới 16 GB RAM (máy 8 GB chưa được thử và nhiều khả năng thiếu bộ nhớ). Nên đóng bớt ứng dụng nền và chỉ dùng gói Cơ bản.'
    lyDo = 'Gợi ý gói Cơ bản vì RAM máy dưới mức khuyến nghị 16 GB.'
  } else if (laNvidia && laBanCpu) {
    canhBaoRam =
      'Phát hiện card NVIDIA nhưng bạn đang dùng bản cài CPU. Bạn vẫn tải gói Cơ bản để dùng được, hoặc chuyển sang bản cài CUDA để tận dụng card nhanh hơn.'
    lyDo = 'Gợi ý gói Cơ bản (hoặc chuyển sang bản CUDA nếu muốn dùng thêm Nhìn màn hình).'
  } else if (laNvidia && laBanCuda && vramTotal !== null && vramTotal >= 8 * GIB) {
    const duDiaFull = !(disk && disk.enough === false)
    if (coProfile('full') && duDiaFull) {
      recommendedId = 'full'
      lyDo = 'Máy có đủ RAM và card NVIDIA dung lượng VRAM lớn: hợp gói Đầy đủ (hoặc chọn Cơ bản nếu muốn tải gọn hơn).'
    } else {
      lyDo = 'Gợi ý gói Cơ bản để tiết kiệm dung lượng ổ đĩa.'
    }
  } else if (laNvidia && vramTotal !== null && vramTotal < 8 * GIB) {
    lyDo = 'Máy có card NVIDIA 4–6 GB VRAM: nên bắt đầu với gói Cơ bản để chạy ổn định hơn.'
  } else if (!laNvidia) {
    lyDo = 'Máy chạy bằng CPU: nên chọn gói Cơ bản (gói Đầy đủ thêm Nhìn màn hình nặng hơn khi không có card NVIDIA).'
  }

  return {
    recommendedId,
    coPhanCungTuDong: true,
    tomTatPhanCung: phan.join(' · ') + '. ' + lyDo,
    canhBaoRam,
  }
}

function veGoiYMay(st, goiY) {
  const cauHinhEl = $('goi-y-cauhinh')
  const canhBaoEl = $('goi-y-canhbao')
  if (cauHinhEl) {
    cauHinhEl.textContent = goiY.tomTatPhanCung
  }
  if (canhBaoEl) {
    canhBaoEl.textContent = goiY.canhBaoRam || ''
    canhBaoEl.hidden = !goiY.canhBaoRam
  }
}

const TEN_GIAY_PHEP = {
  'LicenseRef-OpenMDW-1.1': 'OpenMDW 1.1',
  'LicenseRef-NVIDIA-Open-Model-License': 'NVIDIA Open Model License',
  'CC-BY-4.0': 'CC BY 4.0',
  'CC-BY-4.0 AND LicenseRef-Lessac-Blizzard-2013': 'CC BY 4.0 và giấy phép dữ liệu Lessac',
}

const laPhiThuongMai = (license) => /Lessac|-NC(-|$)|non-?commercial/i.test(String(license ?? ''))

// Trang chủ của kho chứa tệp, để người dùng đọc giới thiệu trước khi tải.
const trangKho = (url) => {
  const [, may, chu, kho] = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)/.exec(String(url ?? '')) ?? []
  if (!may) return null
  const goc = may === 'raw.githubusercontent.com' ? 'github.com' : may
  return { url: 'https://' + goc + '/' + chu + '/' + kho, ten: chu + '/' + kho }
}

const linkNgoai = (url, chu) =>
  '<a href="' + thoatHtml(url) + '" data-ngoai>' + thoatHtml(chu) + '</a>'

// Lệnh dán vào dòng lệnh của chính máy này: chỉ các tệp còn thiếu, và so SHA-256 vì
// tệp tải bằng tay không đi qua bộ kiểm của lõi.
const lenhTai = (sources) => {
  const ds = sources.filter((f) => f.url && !f.present)
  if (!ds.length) return ''
  if (ds[0].path.includes('\\')) {
    const q = (s) => "'" + String(s).replace(/'/g, "''") + "'"
    return [
      // curl.exe không nhận đường dẫn có dấu tiếng Việt (tên người dùng Windows), nên vào
      // thư mục trước rồi chỉ đưa tên tệp cho nó.
      'function Tai($u, $p, $h) { $d = Split-Path $p; [void][IO.Directory]::CreateDirectory($d); ' +
        'Push-Location -LiteralPath $d; curl.exe -L --fail -C - -o (Split-Path $p -Leaf) $u; Pop-Location; ' +
        'if ((Test-Path -LiteralPath $p) -and (Get-FileHash -LiteralPath $p).Hash -eq $h) { "OK   $p" } ' +
        'else { "LOI  $p  -> xoa tep nay roi chay lai" } }',
      ...ds.map((f) => 'Tai ' + [f.url, f.path, f.sha256].map(q).join(' ')),
    ].join('\r\n') + '\r\n'
  }
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
  return [
    'tai() { curl -L --fail --create-dirs -C - -o "$2" "$1"; echo "$3  $2" | shasum -a 256 -c - || echo "LOI  $2  -> xoa tep nay roi chay lai"; }',
    ...ds.map((f) => 'tai ' + [f.url, f.path, f.sha256].map(q).join(' ')),
  ].join('\n') + '\n'
}

let nguonHienTai = []

function veNguon(sources) {
  // Lõi cũ không gửi danh sách này: giữ các mục ẩn.
  nguonHienTai = Array.isArray(sources) ? sources.filter((f) => f && f.url && f.path) : []
  const co_ = nguonHienTai.length > 0
  for (const id of ['muc-nguon', 'muc-tu-tai']) $(id).hidden = !co_
  $('dong-y').hidden = !nguonHienTai.some((f) => !f.present)
  $('tim-san').hidden = $('dong-y').hidden
  $('dong-y-phi-thuong-mai').hidden = !nguonHienTai.some((f) => laPhiThuongMai(f.license))
  $('lenh-tai').hidden = true
  if (!co_) return

  const nhom = new Map()
  for (const f of nguonHienTai) {
    if (!nhom.has(f.group)) nhom.set(f.group, [])
    nhom.get(f.group).push(f)
  }
  $('nguon-list').innerHTML = [...nhom]
    .map(([khoa, ds]) => {
      const kho = new Map(ds.map((f) => trangKho(f.url)).filter(Boolean).map((k) => [k.url, k.ten]))
      const phep = new Map(ds.map((f) => [f.license, f.licenseUrl]))
      const phi = ds.some((f) => laPhiThuongMai(f.license))
      return (
        '<div class="nguon-dong"><div class="nguon-ten"><span>' +
        thoatHtml(nhanNhomThanThien({ key: khoa, name: khoa })) +
        '</span><span class="trangthai">' + co(ds.reduce((t, f) => t + f.bytes, 0)) + '</span></div>' +
        '<div class="nguon-link"><span>Nguồn: ' +
        [...kho].map(([u, t]) => linkNgoai(u, t)).join(', ') +
        '</span><span>Giấy phép: ' +
        [...phep]
          .map(([l, u]) => (u ? linkNgoai(u, TEN_GIAY_PHEP[l] ?? l) : thoatHtml(l || 'chưa rõ')))
          .join(', ') +
        '</span></div>' +
        (phi ? '<div class="nguon-canhbao">Chỉ dùng cho mục đích phi thương mại.</div>' : '') +
        '</div>'
      )
    })
    .join('')

  $('ten-dong-lenh').textContent = nguonHienTai[0].path.includes('\\') ? 'PowerShell' : 'Terminal'
  const thieu = nguonHienTai.filter((f) => !f.present)
  $('chep-lenh').disabled = !thieu.length
  $('tu-tai-list').innerHTML = thieu
    .map(
      (f) =>
        '<div class="nguon-dong"><div class="nguon-ten">' +
        linkNgoai(f.url, f.dest.split('/').pop()) +
        '<span class="trangthai">' + co(f.bytes) + '</span></div>' +
        '<code class="cho-dat">' + thoatHtml(f.path) + '</code></div>'
    )
    .join('')
}

async function chepLenhTai() {
  const lenh = lenhTai(nguonHienTai)
  if (!lenh) return
  try {
    await navigator.clipboard.writeText(lenh)
    $('tu-tai-ghichu').textContent = 'Đã sao chép. Dán vào ' + $('ten-dong-lenh').textContent + ' rồi nhấn Enter.'
  } catch {
    $('lenh-tai').textContent = lenh
    $('lenh-tai').hidden = false
    $('tu-tai-ghichu').textContent = 'Không sao chép tự động được. Hãy bôi đen đoạn lệnh dưới đây để chép.'
  }
}

async function kiemLai() {
  $('tu-tai-ghichu').textContent = 'Đang kiểm tra…'
  ketQuaLuot = null
  await veTrangThai()
  const thieu = nguonHienTai.filter((f) => !f.present).length
  $('tu-tai-ghichu').textContent = thieu
    ? 'Còn thiếu ' + thieu + ' tệp, xem danh sách dưới.'
    : 'Đã đủ tệp. Hãy thoát hẳn rồi mở lại Lyra để nạp mô hình.'
}

async function moLinkNgoai(ev) {
  const a = ev.target && ev.target.closest ? ev.target.closest('a[data-ngoai]') : null
  if (!a) return
  // Link phải mở ở trình duyệt; để mặc định thì trang tải chiếm mất cửa sổ này.
  ev.preventDefault()
  const url = a.getAttribute('href')
  try {
    await layTauri().core.invoke('plugin:opener|open_url', { url })
  } catch {
    hienThongBaoThuMuc('Không mở được trình duyệt. Địa chỉ là: ' + url)
  }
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
  const tenGoi = tenProfile(profileDangChon)
  const conThieu = st.missing.length
    ? ' Phần còn thiếu của gói ' + tenGoi + ' là tính năng tuỳ chọn.'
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
    : 'Đã tải đủ mô hình cho gói ' + tenGoi + '.'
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

function veDanhSachProfile(profiles, goiY) {
  const host = $('profile-list')
  if (!host || !Array.isArray(profiles) || !profiles.length) return

  if (!profiles.some((p) => p.id === profileDangChon)) {
    profileDangChon = profiles[0].id
  }

  const goiYId = goiY && goiY.recommendedId ? goiY.recommendedId : null

  host.innerHTML = profiles
    .map((p) => {
      const chon = p.id === profileDangChon ? ' checked' : ''
      const khoa = dangTai ? ' disabled' : ''
      const conThieu = p.missingBytes > 0
        ? 'cần tải thêm ~' + co(p.missingBytes) + ' (' + p.missingDownloadableFiles + '/' + p.downloadableFiles + ' tệp)'
        : 'đã đủ toàn bộ tệp tải được'
      const thuCong = p.manualFiles > 0 ? ' · ' + p.manualFiles + ' tệp tự chuẩn bị' : ''
      const huyHieu = goiYId === p.id ? '<span class="profile-badge">Gợi ý</span>' : ''
      return (
        '<label class="profile-opt">' +
        '<input type="radio" name="setup-profile" value="' + thoatHtml(p.id) + '"' + chon + khoa + ' />' +
        '<div class="profile-meta">' +
        '<span class="profile-title">' + thoatHtml(moTaProfile(p.id)) + huyHieu + '</span>' +
        '<span class="profile-size">Tổng dung lượng: ~' + co(p.totalBytes) + ' · ' + conThieu + thuCong + '</span>' +
        '<span class="profile-hw">' + thoatHtml(moTaYeuCauProfile(p.id)) + '</span>' +
        '</div></label>'
      )
    })
    .join('')

  host.querySelectorAll('input[name="setup-profile"]').forEach((input) => {
    input.addEventListener('change', (ev) => {
      if (dangTai) return
      profileDangChon = ev.target.value
      ketQuaLuot = null
      hienMayNay('')
      void veTrangThai()
    })
  })
}

async function veTrangThai() {
  let st
  try {
    st = await goi('setup:status', { profile: profileDangChon })
  } catch (e) {
    const loi = '<span class="loi">Không đọc được danh sách mô hình: ' + thoatHtml(e) + '</span>'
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
  // Chỉ giọng Piper (gói Gọn) cần espeak-ng; giọng Trúc Ly thì không.
  const dungPiper = st.groups.some((g) => g.key === 'tts-vi')
  if (canhBaoEspeak) canhBaoEspeak.hidden = st.espeakFound !== false || !dungPiper

  if (st.profile) {
    profileDangChon = st.profile
  }
  const goiY = goiYProfileTheoCauHinh(st.hardware, st.disk, st.profiles)
  veDanhSachProfile(st.profiles, goiY)
  veGoiYMay(st, goiY)
  veNguon(st.sources)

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
        chuanHoaSoTrongChuoi(st.disk.warning) || 'Không đủ chỗ trống trên ổ đĩa để tải gói mô hình này.'
    } else {
      canhBaoDia.hidden = true
      canhBaoDia.textContent = ''
    }
  }

  veMoTa(moTaTrangThai(st))
  if (!st.missing.length) {
    $('tai').disabled = true
    $('tai').textContent = 'Đã đủ mô hình'
    $('bo').textContent = 'Đóng'
  } else {
    $('bo').textContent = 'Bỏ qua, dùng luôn'
  }

  if (taiDuoc.length && !dangTai) {
    $('tai').disabled = thieuChoDia
    $('tai').textContent =
      'Tải ' + taiDuoc.length + ' tệp gói ' + tenProfile(profileDangChon) + ' (~' + co(soByte) + ')'
  } else if (!taiDuoc.length && !dangTai) {
    $('tai').disabled = true
  }

  const tuTay = st.missing.filter((f) => !f.downloadable)
  $('ghichu').textContent = tuTay.length
    ? tuTay.length + ' tệp phải tự chuẩn bị (không có nguồn tải công khai).'
    : ''

  try {
    const p = await goi('setup:paths')
    const freeNote = st.disk && typeof st.disk.resourceFreeBytes === 'number'
      ? '\nỔ còn trống: ' + co(st.disk.resourceFreeBytes)
      : ''
    $('duongdan').textContent =
      'Thư mục mô hình    : ' + p.resourceRoot + '\n' +
      'Mô hình trò chuyện : ' + p.llmDir + '\n' +
      'Dữ liệu            : ' + p.dataDir + '\n' +
      'Cấu hình           : ' + p.configFile + freeNote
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

function hienMayNay(chuoi, ds = []) {
  $('may-nay').hidden = !chuoi
  $('may-nay-chu').textContent = chuoi
  $('dung-san').hidden = !ds.length
  $('may-nay-ds').innerHTML = ds
    .map(
      (f) =>
        '<li><span title="' + thoatHtml(f.path) + '">' + thoatHtml(f.dest.split('/').pop()) +
        '</span> <span class="trangthai">' + co(f.bytes) + ', ' + thoatHtml(f.place) + '</span></li>'
    )
    .join('')
}

const NOI_TIM = 'Hugging Face, LM Studio, Ollama và thư mục Tải xuống'

async function timTrenMay() {
  if (dangTai) return
  $('tim-san').disabled = true
  hienMayNay('Đang tìm trong ' + NOI_TIM + '…')
  try {
    const kq = await goi('setup:find_local', { profile: profileDangChon })
    const ds = kq.found
    hienMayNay(
      ds.length
        ? 'Có thể dùng lại ' + ds.length + '/' + kq.missingFiles + ' tệp còn thiếu (' + co(kq.foundBytes) +
            '). Lyra sẽ chép vào thư mục của mình và kiểm từng tệp trước khi dùng; tệp gốc giữ nguyên.'
        : 'Không thấy tệp nào dùng lại được trong ' + NOI_TIM + '.',
      ds
    )
  } catch (e) {
    hienMayNay('Không tìm được: ' + e)
  } finally {
    $('tim-san').disabled = false
  }
}

async function dungTepCoSan() {
  if (dangTai) return
  dangTai = true
  const nut = ['tai', 'tim-san', 'dung-san', 'chon-thu-muc']
  for (const id of nut) $(id).disabled = true
  khoaChonProfile(true)
  $('huy').hidden = false
  $('huy').disabled = false
  $('huy').textContent = 'Huỷ chép'
  $('khoitai').hidden = false
  $('thanh').value = 0
  $('tiendo').textContent = ''
  capNhatDongTocDo('')
  ketQuaLuot = null

  const tauri = layTauri()
  const reqId = 'setup-chep-' + Date.now()
  let un = null
  let loiNhan = ''
  let daChep = 0
  try {
    un = await tauri.event.listen('ipc-stream:' + reqId, (ev) => {
      const p = ev.payload && ev.payload.data && ev.payload.data.progress
      if (!p) return
      $('thanh').value = p.overall_total ? (p.overall_downloaded / p.overall_total) * 100 : 0
      $('tiendo').textContent =
        'Đang chép [' + p.index + '/' + p.total_files + '] ' + p.dest +
        ' — ' + co(p.overall_downloaded) + ' / ' + co(p.overall_total)
    })
    const kq = await tauri.core.invoke('native_ipc_call_stream', {
      command: 'setup:use_local',
      payload: { profile: profileDangChon },
      reqId,
    })
    daChep = kq.copied.length
    loiNhan = kq.cancelled ? 'Đã huỷ. ' : ''
    loiNhan += 'Đã dùng lại ' + daChep + ' tệp có sẵn trên máy.'
    if (kq.failed.length) {
      loiNhan += ' ' + kq.failed.length + ' tệp không dùng được vì nội dung khác bản Lyra cần, hoặc không đọc được; hãy tải các tệp đó.'
    }
  } catch (e) {
    loiNhan = 'Không chép được: ' + e
  } finally {
    if (un) un()
    dangTai = false
    for (const id of nut) $(id).disabled = false
    khoaChonProfile(false)
    $('huy').hidden = true
    $('huy').textContent = 'Huỷ tải'
    $('khoitai').hidden = true
    hienMayNay(loiNhan)
    await veTrangThai()
  }
  // Đủ tệp rồi thì đi tiếp đường nạp mô hình của nút Tải; lượt này không tải gì.
  if (daChep && nguonHienTai.length && nguonHienTai.every((f) => f.present)) await tai()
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
  $('tim-san').disabled = true
  $('dung-san').disabled = true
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
    'Đang tải gói ' + tenProfile(profileDangChon) + '. Có thể đóng cửa sổ hoặc bấm Huỷ tải — phần đã tải được giữ lại để tải tiếp.'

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
          ' tệp tải hỏng. Bấm lại để tải tiếp — phần đã tải được giữ lại.</span>',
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
    $('tim-san').disabled = false
    $('dung-san').disabled = false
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
$('tim-san').addEventListener('click', timTrenMay)
$('dung-san').addEventListener('click', dungTepCoSan)
$('chep-lenh').addEventListener('click', chepLenhTai)
$('kiem-lai').addEventListener('click', kiemLai)
for (const id of ['nguon-list', 'tu-tai-list']) $(id).addEventListener('click', moLinkNgoai)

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
  lenhTai,
  tenProfile,
  co,
  moTaYeuCauProfile,
  goiYProfileTheoCauHinh,
  chonProfile: (p) => {
    profileDangChon = p
  },
  getProfile: () => profileDangChon,
}

if (layTauri()) {
  void veTrangThai()
}
