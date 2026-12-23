import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { kiemGoiVrm, VRM_DUOC_DONG_GOI } from './kiem-goi-vrm.mjs';

const SCRIPT = fileURLToPath(new URL('./kiem-goi-vrm.mjs', import.meta.url));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const choPhep = { 'bellatrix-0.2.6.vrm': sha('dung') };

function kho(files) {
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'kiem-vrm-'));
  for (const [rel, noiDung] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(goc, rel)), { recursive: true });
    fs.writeFileSync(path.join(goc, rel), noiDung);
  }
  return goc;
}

test('đúng tên đúng băm thì đạt; không có thư mục nào cũng đạt', () => {
  const goc = kho({ 'liva-ui/public/models/vrm/bellatrix-0.2.6.vrm': 'dung' });
  assert.deepEqual(kiemGoiVrm(goc, { choPhep }).loi, []);
  assert.equal(kiemGoiVrm(goc, { choPhep }).dat.length, 1);
  assert.deepEqual(kiemGoiVrm(kho({}), { choPhep }).loi, []);
});

test('đúng tên sai băm bị chặn, ở cả public lẫn dist', () => {
  const goc = kho({
    'liva-ui/public/models/vrm/bellatrix-0.2.6.vrm': 'khac',
    'liva-ui/dist/models/vrm/bellatrix-0.2.6.vrm': 'khac',
  });
  const { loi } = kiemGoiVrm(goc, { choPhep });
  assert.equal(loi.length, 2);
  assert.match(loi[0], /sai sha256 .*bản chỉ dùng tại máy/);
});

test('tệp ngoài danh sách (kể cả đuôi viết hoa) bị chặn', () => {
  const goc = kho({
    'liva-ui/public/models/vrm/bellatrix-0.2.5-can-mat.vrm': 'dung',
    'liva-ui/dist/sau/KHAC.VRM': 'dung',
  });
  assert.equal(kiemGoiVrm(goc, { choPhep }).loi.length, 2);
});

test('symlink tệp, thư mục con hay chính thư mục đóng gói đều bị chặn', { skip: process.platform === 'win32' }, () => {
  const ngoai = kho({ 'm/bellatrix-0.2.6.vrm': 'dung' });
  const goc = kho({ 'liva-ui/public/models/x.txt': 'x' });
  fs.symlinkSync(path.join(ngoai, 'm/bellatrix-0.2.6.vrm'), path.join(goc, 'liva-ui/public/models/bellatrix-0.2.6.vrm'));
  fs.symlinkSync(path.join(ngoai, 'm'), path.join(goc, 'liva-ui/public/vrm'));
  fs.symlinkSync(path.join(ngoai, 'm'), path.join(goc, 'liva-ui/dist'));
  assert.equal(kiemGoiVrm(goc, { choPhep }).loi.length, 3);
});

test('chạy như lệnh: thoát 1 khi sai, 0 khi sạch', () => {
  const xau = kho({ 'liva-ui/public/models/vrm/bellatrix-0.2.6.vrm': 'khong phai ban that' });
  const r = spawnSync(process.execPath, [SCRIPT, xau], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CHẶN đóng gói/);
  assert.equal(spawnSync(process.execPath, [SCRIPT, kho({})]).status, 0);
});

test('danh sách thật chỉ có bản mặc định của app, băm đủ 64 ký tự', () => {
  const src = fs.readFileSync(new URL('../liva-ui/src/utils/avatarDefaultModel.ts', import.meta.url), 'utf8');
  const ten = /BELLATRIX_VRM_FILENAME = '([^']+)'/.exec(src)[1];
  assert.deepEqual(Object.keys(VRM_DUOC_DONG_GOI), [ten]);
  assert.match(VRM_DUOC_DONG_GOI[ten], /^[0-9a-f]{64}$/);
});
