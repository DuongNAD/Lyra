#!/usr/bin/env node
/**
 * Cổng đóng gói model: thư mục đi vào bộ cài chỉ được chứa tệp `.vrm` có tên VÀ sha256 nằm trong
 * danh sách dưới đây, và không được chứa symlink. Tên đúng mà nội dung khác (bản chỉ dùng tại máy)
 * cũng bị chặn. Chạy trước `tauri build` (release.yml, `build:ui:goi`, `installer:windows*`).
 *
 * Dùng: node scripts/kiem-goi-vrm.mjs [--hook] [--phai-co] [thư-mục-gốc-kho]. Thoát 0 = cho đóng gói,
 * 1 = chặn. `--phai-co` (bộ cài gửi người dùng): thiếu bản mặc định ở `TEP_BAT_BUOC` cũng chặn.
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
  'bellatrix-0.2.6.vrm': '2f013f285c52fabd0856969caef67f7f9c03ca5851a754f8e9b2d797f6490d79',
});

/** `public` là nguồn vite chép sang `dist`; hai thư mục cuối là tài nguyên Tauri đóng kèm. */
export const THU_MUC_DONG_GOI = Object.freeze([
  'liva-ui/public',
  'liva-ui/dist',
  'liva-desktop/src-tauri/cuda-redist',
  'liva-desktop/src-tauri/vc-runtime',
]);

function duyet(dir, loi, choPhep, dem) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      loi.push(`${full}: symlink trong thư mục đóng gói`);
    } else if (entry.isDirectory()) {
      duyet(full, loi, choPhep, dem);
    } else if (entry.name.toLowerCase().endsWith('.vrm')) {
      const bam = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (!Object.hasOwn(choPhep, entry.name)) {
        loi.push(`${full}: tệp .vrm ngoài danh sách được phép (bản chỉ dùng tại máy không được đóng gói)`);
      } else if (choPhep[entry.name] !== bam) {
        loi.push(`${full}: đúng tên nhưng sai sha256 (bản chỉ dùng tại máy không được đóng gói)`);
      } else {
        dem.push(full);
      }
    }
  }
}

/** Đường dẫn app nạp bản mặc định; `--phai-co` đòi đúng tệp này. */
export const TEP_BAT_BUOC = 'liva-ui/public/models/vrm/bellatrix-0.2.6.vrm';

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
  if (args.includes('--phai-co') && !dat.includes(path.join(goc, TEP_BAT_BUOC))) {
    loi.push(
      `thiếu nhân vật 3D mặc định: đặt tệp đúng sha256 vào ${path.join(goc, TEP_BAT_BUOC)} rồi dựng lại`,
    );
  }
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
