#!/usr/bin/env node
/**
 * Cổng đóng gói model: thư mục đi vào bộ cài chỉ được chứa tệp `.vrm` có tên VÀ sha256 nằm trong
 * danh sách dưới đây, và không được chứa symlink. Tên đúng mà nội dung khác (bản chỉ dùng tại máy)
 * cũng bị chặn. Chạy trước `tauri build` (release.yml, `build:ui:goi`, `installer:windows*`).
 *
 * Dùng: node scripts/kiem-goi-vrm.mjs [--hook] [--phai-co] [thư-mục-gốc-kho]. Thoát 0 = cho đóng gói,
 * 1 = chặn. `--phai-co` (bộ cài gửi người dùng): thiếu tệp nào trong `TEP_PHAI_CO` cũng chặn.
 *
 * `--hook` chỉ dành cho `beforeBuildCommand` (mọi `tauri build`). Khi đó, và chỉ khi đó,
 * `LIVA_BAN_DUNG_TAI_MAY=1` cho dựng bản thử trên máy chủ dự án kèm cảnh báo. Máy CI
 * (`CI` hoặc `GITHUB_ACTIONS` có giá trị) luôn bỏ qua biến này.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const VRM_DUOC_DONG_GOI = Object.freeze({
  'bellatrix-0.2.7.vrm': '1db007e6e9bf2199ea1e20f4bcaffda04f7677b30cfdaadeb1950e811d5b0769',
});

/** `public` là nguồn vite chép sang `dist`; hai thư mục cuối là tài nguyên Tauri đóng kèm. */
export const THU_MUC_DONG_GOI = Object.freeze([
  'liva-ui/public',
  'liva-ui/dist',
  'liva-desktop/src-tauri/cuda-redist',
  'liva-desktop/src-tauri/vc-runtime',
]);

/**
 * Thư mục nhân vật còn chứa đồ riêng của từng máy (`tu-do.json`, ảnh nhỏ, VRM đổi đuôi `.glb`), đều
 * ngoài git. Ngoài nhân vật được phép, chỉ tệp đã có trong git ở đây được vào bộ cài.
 */
const THU_MUC_NHAN_VAT = path.join('models', 'vrm');
const TEP_KEM_NHAN_VAT = new Set(['tu-do.mau.json']);

/** Đúng thư mục nhân vật hay bất kỳ thư mục con nào của nó. */
const trongThuMucNhanVat = (dir) =>
  `${dir}${path.sep}`.includes(path.sep + THU_MUC_NHAN_VAT + path.sep);

const bamTep = (tep) => crypto.createHash('sha256').update(fs.readFileSync(tep)).digest('hex');

function duyet(dir, loi, choPhep, dem) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      loi.push(`${full}: symlink trong thư mục đóng gói`);
    } else if (entry.isDirectory()) {
      duyet(full, loi, choPhep, dem);
    } else if (entry.name.toLowerCase().endsWith('.vrm')) {
      const bam = bamTep(full);
      if (!Object.hasOwn(choPhep, entry.name)) {
        loi.push(`${full}: tệp .vrm ngoài danh sách được phép (bản chỉ dùng tại máy không được đóng gói)`);
      } else if (choPhep[entry.name] !== bam) {
        loi.push(`${full}: đúng tên nhưng sai sha256 (bản chỉ dùng tại máy không được đóng gói)`);
      } else {
        dem.push(full);
      }
    } else if (trongThuMucNhanVat(dir) && !TEP_KEM_NHAN_VAT.has(entry.name)) {
      loi.push(`${full}: tệp riêng của máy này trong thư mục nhân vật`);
    }
  }
}

/** Đường dẫn app nạp bản mặc định. */
export const TEP_BAT_BUOC = 'liva-ui/public/models/vrm/bellatrix-0.2.7.vrm';

/**
 * Tệp ngoài git mà bộ cài gửi người dùng phải có, kèm sha256. Thiếu một động tác thì app lặng lẽ
 * dùng bản cũ trong git, nên chỉ cổng này báo được.
 */
export const TEP_PHAI_CO = Object.freeze({
  [TEP_BAT_BUOC]: VRM_DUOC_DONG_GOI[path.posix.basename(TEP_BAT_BUOC)],
  'liva-ui/public/animations/tripo/walk.vrma':
    'ef0c0da4011b2c97485c7293aae8c4e150d679bc04f5d4d0a8ff4bd79c999359',
  'liva-ui/public/animations/tripo/bow.vrma':
    '8cf321ddbf899061e4cb78e88d35c530d9ccd58f5e438733ee55304be5d5363d',
  'liva-ui/public/animations/tripo/standing_relax.vrma':
    'fb0706b6a41f92bf6be44083ce101928290f1ff6571358e7fb5450ec1a477e36',
});

export function thieuTepPhaiCo(goc, phaiCo = TEP_PHAI_CO) {
  return Object.entries(phaiCo)
    .map(([rel, bam]) => ({ tep: path.join(goc, rel), bam }))
    .filter(({ tep, bam }) => !fs.existsSync(tep) || bamTep(tep) !== bam)
    .map(({ tep }) => `thiếu hoặc sai bản: đặt tệp đúng sha256 vào ${tep} rồi dựng lại`);
}

export const BIEN_TAI_MAY = 'LIVA_BAN_DUNG_TAI_MAY';

export function choBanTaiMay(hook, env) {
  return hook && env[BIEN_TAI_MAY] === '1' && !env.CI && !env.GITHUB_ACTIONS;
}

export function kiemGoiVrm(goc, { choPhep = VRM_DUOC_DONG_GOI, thuMuc = THU_MUC_DONG_GOI } = {}) {
  const loi = [];
  const dat = [];
  for (const rel of thuMuc) {
    const dir = path.join(goc, rel);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) loi.push(`${dir}: thư mục đóng gói là symlink`);
    else duyet(dir, loi, choPhep, dat);
  }
  return { loi, dat };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const hook = args.includes('--hook');
  const goc = path.resolve(
    args.find((a) => !a.startsWith('--')) ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
  );
  const { loi, dat } = kiemGoiVrm(goc);
  if (args.includes('--phai-co')) loi.push(...thieuTepPhaiCo(goc));
  const dong = (ds) => ds.map((l) => `  - ${l}`).join('\n');
  if (choBanTaiMay(hook, process.env)) {
    process.stderr.write(
      `kiem-goi-vrm: CẢNH BÁO: bản này chỉ dùng tại máy, không được gửi cho người khác (${BIEN_TAI_MAY}=1)\n` +
        `${dong([...dat, ...loi])}\n`,
    );
  } else if (loi.length > 0) {
    process.stderr.write(`kiem-goi-vrm: CHẶN đóng gói (${loi.length} lỗi)\n${dong(loi)}\n`);
    process.exit(1);
  } else if (dat.length === 0) {
    process.stderr.write('kiem-goi-vrm: CẢNH BÁO: không thấy tệp .vrm nào, bộ cài sẽ không kèm nhân vật 3D\n');
  } else {
    process.stdout.write(`kiem-goi-vrm: đạt, ${dat.length} tệp .vrm được phép trong thư mục đóng gói\n`);
  }
}
