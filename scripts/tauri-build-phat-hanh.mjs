#!/usr/bin/env node
/**
 * `tauri build` cho bộ cài gửi đi: gỡ `LIVA_BAN_DUNG_TAI_MAY` để hook kiểm `.vrm` luôn chặt,
 * kể cả khi biến còn sót trong shell. Đối số được chuyển nguyên cho `tauri build`.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BIEN_TAI_MAY } from './kiem-goi-vrm.mjs';

export function envPhatHanh(env) {
  const sach = { ...env };
  // Windows coi tên biến không phân biệt hoa thường.
  for (const ten of Object.keys(sach)) {
    if (ten.toUpperCase() === BIEN_TAI_MAY) delete sach[ten];
  }
  return sach;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = ['tauri', 'build', ...process.argv.slice(2)];
  const options = {
    cwd: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'liva-desktop'),
    env: envPhatHanh(process.env),
    stdio: 'inherit',
  };
  const r =
    process.platform === 'win32'
      ? spawnSync(`npx ${args.join(' ')}`, { ...options, shell: true })
      : spawnSync('npx', args, options);
  process.exit(r.status ?? 1);
}
