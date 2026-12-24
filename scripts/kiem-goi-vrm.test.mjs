import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { kiemGoiVrm, TEP_BAT_BUOC, TEP_PHAI_CO, thieuTepPhaiCo, VRM_DUOC_DONG_GOI } from './kiem-goi-vrm.mjs';
import { envPhatHanh } from './tauri-build-phat-hanh.mjs';

const SCRIPT = fileURLToPath(new URL('./kiem-goi-vrm.mjs', import.meta.url));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const envSach = () => {
  const env = { ...process.env };
  delete env.CI;
  delete env.GITHUB_ACTIONS;
  delete env.LIVA_BAN_DUNG_TAI_MAY;
  return env;
};
const chay = (args, them = {}) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...envSach(), ...them } });
const choPhep = { 'bellatrix-0.2.7.vrm': sha('dung') };

function kho(files) {
  const goc = fs.mkdtempSync(path.join(os.tmpdir(), 'kiem-vrm-'));
  for (const [rel, noiDung] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(goc, rel)), { recursive: true });
    fs.writeFileSync(path.join(goc, rel), noiDung);
  }
  return goc;
}

test('đúng tên đúng băm thì đạt; không có thư mục nào cũng đạt', () => {
  const goc = kho({ 'liva-ui/public/models/vrm/bellatrix-0.2.7.vrm': 'dung' });
  assert.deepEqual(kiemGoiVrm(goc, { choPhep }).loi, []);
  assert.equal(kiemGoiVrm(goc, { choPhep }).dat.length, 1);
  assert.deepEqual(kiemGoiVrm(kho({}), { choPhep }).loi, []);
});

test('đúng tên sai băm bị chặn, ở cả public lẫn dist', () => {
  const goc = kho({
    'liva-ui/public/models/vrm/bellatrix-0.2.7.vrm': 'khac',
    'liva-ui/dist/models/vrm/bellatrix-0.2.7.vrm': 'khac',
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
  const ngoai = kho({ 'm/bellatrix-0.2.7.vrm': 'dung' });
  const goc = kho({ 'liva-ui/public/models/x.txt': 'x' });
  fs.symlinkSync(path.join(ngoai, 'm/bellatrix-0.2.7.vrm'), path.join(goc, 'liva-ui/public/models/bellatrix-0.2.7.vrm'));
  fs.symlinkSync(path.join(ngoai, 'm'), path.join(goc, 'liva-ui/public/vrm'));
  fs.symlinkSync(path.join(ngoai, 'm'), path.join(goc, 'liva-ui/dist'));
  assert.equal(kiemGoiVrm(goc, { choPhep }).loi.length, 3);
});

test('chạy như lệnh: thoát 1 khi sai, 0 khi sạch', () => {
  const xau = kho({ 'liva-ui/public/models/vrm/bellatrix-0.2.7.vrm': 'khong phai ban that' });
  const r = chay([xau]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /CHẶN đóng gói/);
});

test('chế độ chặt không thấy tệp nào: chỉ cảnh báo, thoát 0', () => {
  const r = chay([kho({})]);
  assert.equal(r.status, 0);
  assert.match(r.stderr, /không thấy tệp \.vrm nào/);
});

test('--phai-co: thiếu bản mặc định thì thoát 1 và chỉ chỗ đặt; có đúng tệp thì 0', () => {
  const r = chay(['--phai-co', kho({})]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /đặt tệp đúng sha256 vào .*liva-ui.public.models.vrm.bellatrix-0\.2\.7\.vrm/);
  // Chỉ có ở dist, hoặc đúng tên sai băm ở đúng chỗ, đều không tính là có.
  assert.equal(chay(['--phai-co', kho({ 'liva-ui/public/models/vrm/bellatrix-0.2.7.vrm': 'x' })]).status, 1);
  const goc = kho({ [TEP_BAT_BUOC]: 'dung' });
  const dat = kiemGoiVrm(goc, { choPhep }).dat;
  assert.deepEqual(dat, [path.join(goc, TEP_BAT_BUOC)]);
});

test('thư mục nhân vật chỉ nhận nhân vật được phép và tệp mẫu', () => {
  const goc = kho({
    [TEP_BAT_BUOC]: 'dung',
    'liva-ui/public/models/vrm/tu-do.mau.json': '{}',
    'liva-ui/public/models/khac.json': '{}',
  });
  assert.deepEqual(kiemGoiVrm(goc, { choPhep }).loi, []);
  const rieng = kho({
    'liva-ui/public/models/vrm/tu-do.json': '{}',
    'liva-ui/dist/models/vrm/lyra-rieng.glb': 'x',
  });
  const { loi } = kiemGoiVrm(rieng, { choPhep });
  assert.equal(loi.length, 2);
  assert.match(loi[0], /tu-do\.json: tệp riêng của máy này/);
});

test('thư mục con của thư mục nhân vật cũng bị soi, thư mục tên gần giống thì không', () => {
  const goc = kho({
    'liva-ui/public/models/vrm/anh/rieng.glb': 'x',
    'liva-ui/dist/models/vrm/a/b/tu-do.json': '{}',
    'liva-ui/public/models/vrm-khac/anh.png': 'x',
  });
  const { loi } = kiemGoiVrm(goc, { choPhep });
  assert.equal(loi.length, 2);
  assert.match(loi.join('\n'), /rieng\.glb: tệp riêng của máy này/);
  assert.match(loi.join('\n'), /b.tu-do\.json: tệp riêng của máy này/);
});

test('--phai-co đòi đủ và đúng từng tệp ngoài git', () => {
  const phaiCo = { 'a/walk.vrma': sha('dung'), 'a/bow.vrma': sha('dung') };
  assert.deepEqual(thieuTepPhaiCo(kho({ 'a/walk.vrma': 'dung', 'a/bow.vrma': 'dung' }), phaiCo), []);
  const thieu = thieuTepPhaiCo(kho({ 'a/walk.vrma': 'cu' }), phaiCo);
  assert.equal(thieu.length, 2);
  assert.match(thieu[0], /walk\.vrma/);
  assert.match(chay(['--phai-co', kho({})]).stderr, /tripo.walk\.vrma/);
});

test('danh sách phải có gồm nhân vật mặc định và mọi động tác ưu tiên của app', () => {
  const nguon = fs.readFileSync(new URL('../liva-ui/src/assets/avatar-animations.json', import.meta.url), 'utf8');
  const uuTien = [...nguon.matchAll(/"preferredClip": "([^"]+)"/g)].map((m) => `liva-ui/public${m[1]}`);
  assert.ok(uuTien.length > 0);
  assert.deepEqual(Object.keys(TEP_PHAI_CO).sort(), [TEP_BAT_BUOC, ...uuTien].sort());
  for (const bam of Object.values(TEP_PHAI_CO)) assert.match(bam, /^[0-9a-f]{64}$/);
});

test('--hook cùng LIVA_BAN_DUNG_TAI_MAY=1: cảnh báo, liệt kê tệp, thoát 0', () => {
  const goc = kho({ 'liva-ui/public/models/vrm/thu.vrm': 'x' });
  const r = chay(['--hook', goc], { LIVA_BAN_DUNG_TAI_MAY: '1' });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /bản này chỉ dùng tại máy, không được gửi cho người khác/);
  assert.match(r.stderr, /thu\.vrm/);
});

test('biến tại máy không có tác dụng khi thiếu --hook, khi thiếu biến, hoặc trên CI', () => {
  const goc = kho({ 'liva-ui/public/models/vrm/thu.vrm': 'x' });
  const bien = { LIVA_BAN_DUNG_TAI_MAY: '1' };
  assert.equal(chay([goc], bien).status, 1);
  assert.equal(chay(['--hook', goc]).status, 1);
  assert.equal(chay(['--hook', goc], { ...bien, CI: 'true' }).status, 1);
  assert.equal(chay(['--hook', goc], { ...bien, GITHUB_ACTIONS: 'true' }).status, 1);
});

test('các lệnh bộ cài gỡ biến tại máy và không dùng --hook', () => {
  assert.deepEqual(envPhatHanh({ LIVA_BAN_DUNG_TAI_MAY: '1', Liva_Ban_Dung_Tai_May: '1', GIU: 'x' }), { GIU: 'x' });
  const doc = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const { scripts } = JSON.parse(doc('package.json'));
  for (const ten of ['installer:windows', 'installer:windows:cuda']) {
    assert.match(scripts[ten], /npm run kiem:vrm:phai-co && node scripts\/tauri-build-phat-hanh\.mjs/);
    assert.doesNotMatch(scripts[ten], /--hook|npx tauri/);
  }
  assert.equal(scripts['kiem:vrm:phai-co'], 'node scripts/kiem-goi-vrm.mjs --phai-co');
  assert.match(doc('scripts/build-windows-cuda-release.mjs'), /'scripts\/kiem-goi-vrm\.mjs', '--phai-co'/);
  assert.doesNotMatch(doc('.github/workflows/release.yml'), /--phai-co|--hook/);
  assert.match(scripts['build:ui:goi'], /kiem:vrm:hook/);
  assert.match(doc('.github/workflows/release.yml'), /run: node scripts\/kiem-goi-vrm\.mjs\r?\n/);
  assert.match(doc('scripts/build-windows-cuda-release.mjs'), /delete buildEnv\.LIVA_BAN_DUNG_TAI_MAY/);
});

test('danh sách thật chỉ có bản mặc định của app, băm đủ 64 ký tự', () => {
  const src = fs.readFileSync(new URL('../liva-ui/src/utils/avatarDefaultModel.ts', import.meta.url), 'utf8');
  const ten = /BELLATRIX_VRM_FILENAME = '([^']+)'/.exec(src)[1];
  assert.deepEqual(Object.keys(VRM_DUOC_DONG_GOI), [ten]);
  assert.match(VRM_DUOC_DONG_GOI[ten], /^[0-9a-f]{64}$/);
});
