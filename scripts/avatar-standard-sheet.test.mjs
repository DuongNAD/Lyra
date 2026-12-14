import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CUP_LIGHTING_327,
  DEFAULT_FPS_SECONDS,
  DEFAULT_PROFILE,
  STANDARD_SHEET_SECTIONS,
  buildStandardSheetPlan,
  computeGeometryAndVramStats,
  drawContactSheetOnContext,
  parseCliArgs,
  parseDarwinVmStatAvailableBytes,
  resolveExpressionNames,
  sanitizeOutputPrefix,
  validatePngBuffer,
} from './avatar-standard-sheet.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

test('parseCliArgs đọc đúng tham số cờ và tham số vị trí trên macOS/Windows', () => {
  const opts = parseCliArgs(
    [
      '--model',
      'models/bellatrix-0.2.3-mieng-to15.vrm',
      '--out-dir',
      'out/k224',
      '--prefix',
      'Bellatrix Mới 0.2.3',
      '--label',
      'Sau — miệng to 15%',
      '--profile',
      'pi',
      '--fps-seconds',
      '5',
      '--skip-fps',
      '--skip-ram-check',
    ],
    {}
  );
  assert.equal(opts.errors.length, 0);
  assert.ok(opts.modelPath.endsWith('bellatrix-0.2.3-mieng-to15.vrm'));
  assert.ok(opts.outDir.endsWith(path.join('out', 'k224')));
  assert.equal(opts.prefix, 'Bellatrix_Moi_0.2.3');
  assert.equal(opts.label, 'Sau — miệng to 15%');
  assert.equal(opts.profile, 'pi');
  assert.equal(opts.fpsSeconds, 5);
  assert.equal(opts.skipFps, true);
  assert.equal(opts.skipRamCheck, true);

  // Tham số vị trí + giá trị mặc định
  const positional = parseCliArgs(['sample/lyra.vrm'], {});
  assert.equal(positional.errors.length, 0);
  assert.equal(positional.profile, DEFAULT_PROFILE);
  assert.equal(positional.fpsSeconds, DEFAULT_FPS_SECONDS);
  assert.equal(positional.prefix, 'lyra');

  // --help không báo lỗi thiếu --model
  const helpOpts = parseCliArgs(['--help'], {});
  assert.equal(helpOpts.help, true);
  assert.equal(helpOpts.errors.length, 0);
});

test('parseCliArgs từ chối thiếu model, sai đuôi .vrm, profile lạ và fpsSeconds âm', () => {
  const missing = parseCliArgs([], {});
  assert.ok(missing.errors.some((e) => e.includes('Thiếu đường dẫn tệp .vrm')));

  const wrongExt = parseCliArgs(['--model', 'avatar.glb'], {});
  assert.ok(wrongExt.errors.some((e) => e.includes('.vrm')));

  const badFlags = parseCliArgs(
    ['--model', 'a.vrm', '--profile', 'mobile', '--fps-seconds', '-2', '--unknown-flag'],
    {}
  );
  assert.ok(badFlags.errors.some((e) => e.includes('--profile')));
  assert.ok(badFlags.errors.some((e) => e.includes('--fps-seconds')));
  assert.ok(badFlags.errors.some((e) => e.includes('--unknown-flag')));

  const missingVal = parseCliArgs(['--model'], {});
  assert.ok(missingVal.errors.some((e) => e.includes('Thiếu giá trị')));
});

test('sanitizeOutputPrefix làm sạch dấu tiếng Việt và ký tự không an toàn', () => {
  assert.equal(sanitizeOutputPrefix('Ảnh Chuẩn (v1.2).vrm'), 'Anh_Chuan_v1.2');
  assert.equal(sanitizeOutputPrefix('///'), 'avatar');
});

test('parseDarwinVmStatAvailableBytes tính đúng RAM khả dụng trên Apple Silicon và Intel', () => {
  const sampleM5 = [
    'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
    'Pages free:                               10000.',
    'Pages active:                            200000.',
    'Pages inactive:                          500000.',
    'Pages speculative:                        14288.',
  ].join('\n');
  const bytes = parseDarwinVmStatAvailableBytes(sampleM5);
  assert.equal(bytes, (10000 + 500000 + 14288) * 16384);
  assert.equal(parseDarwinVmStatAvailableBytes(''), null);
});

test('resolveExpressionNames ánh xạ được cả VRM 1.0, VRM 0.x và blinkLeft/blinkRight tách rời', () => {
  const vrm1 = ['aa', 'oh', 'ee', 'blink', 'happy', 'sad', 'surprised'];
  assert.deepEqual(resolveExpressionNames(vrm1, 'blink'), ['blink']);
  assert.deepEqual(resolveExpressionNames(vrm1, 'aa'), ['aa']);
  assert.deepEqual(resolveExpressionNames(vrm1, 'surprised'), ['surprised']);

  const vrm0 = ['A', 'O', 'E', 'blinkLeft', 'blinkRight', 'Joy', 'Sorrow', 'Fun'];
  assert.deepEqual(resolveExpressionNames(vrm0, 'blink'), ['blinkLeft', 'blinkRight']);
  assert.deepEqual(resolveExpressionNames(vrm0, 'aa'), ['A']);
  assert.deepEqual(resolveExpressionNames(vrm0, 'happy'), ['Joy']);
  assert.deepEqual(resolveExpressionNames(vrm0, 'sad'), ['Sorrow']);
  assert.deepEqual(resolveExpressionNames(vrm0, 'surprised'), ['Fun']);

  assert.deepEqual(resolveExpressionNames(['neutral'], 'happy'), []);
});

test('computeGeometryAndVramStats tính đúng số tam giác, đỉnh và VRAM ước tính RGBA8 + mipmap', () => {
  const res = computeGeometryAndVramStats({
    geometries: [
      { triangles: 12000, vertices: 8000, byteLength: 512 * 1024 },
      { triangles: 3000, vertices: 2500, byteLength: 512 * 1024 },
    ],
    textures: [
      { name: 'body_diffuse', width: 2048, height: 2048, generateMipmaps: true },
      { name: 'ui_lut', width: 512, height: 512, generateMipmaps: false },
    ],
  });
  assert.equal(res.triangles, 15000);
  assert.equal(res.vertices, 10500);
  assert.equal(res.geometryCount, 2);
  assert.equal(res.textureCount, 2);
  assert.equal(res.maxTextureDimension, 2048);
  assert.equal(res.vramEstimate.geometryBytes, 1024 * 1024);
  assert.equal(res.vramEstimate.geometryMB, 1);
  // 2048*2048*4*(4/3) = 22369621 B; 512*512*4*1 = 1048576 B
  assert.equal(res.vramEstimate.textureBytes, Math.round(2048 * 2048 * 4 * (4 / 3)) + 512 * 512 * 4);
  assert.equal(res.vramEstimate.totalBytes, res.vramEstimate.geometryBytes + res.vramEstimate.textureBytes);
  assert.ok(res.vramEstimate.totalMB > 23 && res.vramEstimate.totalMB < 24);
});

test('buildStandardSheetPlan dựng lưới 4 hàng (15 khung + 1 thẻ số đo) không chồng lấn, không tràn biên', () => {
  const plan = buildStandardSheetPlan();
  assert.equal(plan.sections.length, 4);
  assert.ok(plan.metricsCardRect, 'Phải có thẻ tóm tắt số đo ở ô cuối hàng 4');

  const allBoxes = [];
  for (const sec of plan.sections) {
    assert.ok(sec.labelX >= 0 && sec.labelY >= plan.headerRect.h);
    for (const p of sec.panels) {
      const fullBox = { id: p.id, x: p.x, y: p.y, w: p.w, h: p.h + p.captionH };
      assert.ok(fullBox.x >= 0 && fullBox.x + fullBox.w <= plan.width, `${p.id} tràn ngang`);
      assert.ok(fullBox.y >= plan.headerRect.h && fullBox.y + fullBox.h <= plan.height, `${p.id} tràn dọc`);
      allBoxes.push(fullBox);
    }
  }
  assert.equal(allBoxes.length, 15);

  const card = { id: 'metrics_card', ...plan.metricsCardRect };
  assert.ok(card.x + card.w <= plan.width && card.y + card.h <= plan.height);
  allBoxes.push(card);

  // Kiểm tra mọi cặp ô đều tách biệt (0 chồng lấn)
  for (let i = 0; i < allBoxes.length; i++) {
    for (let j = i + 1; j < allBoxes.length; j++) {
      const a = allBoxes[i];
      const b = allBoxes[j];
      const overlap =
        a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlap, false, `Ô ${a.id} chồng lấn với ${b.id}`);
    }
  }
});

test('drawContactSheetOnContext vẽ đủ 15 khung ảnh, tiêu đề số đo và đánh dấu thiếu biểu cảm', async () => {
  const plan = buildStandardSheetPlan();
  const draws = [];
  const texts = [];
  const fillStyles = [];
  const mockCtx = {
    _fillStyle: '',
    get fillStyle() {
      return this._fillStyle;
    },
    set fillStyle(v) {
      this._fillStyle = v;
      fillStyles.push(v);
    },
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    fillRect() {},
    strokeRect() {},
    drawImage(img, x, y, w, h) {
      draws.push({ img, x, y, w, h });
    },
    fillText(text, x, y) {
      texts.push({ text: String(text), x, y, color: this._fillStyle });
    },
  };

  const framesById = {};
  for (const sec of STANDARD_SHEET_SECTIONS) {
    for (const p of sec.panels) {
      framesById[p.id] = {
        pngBase64: `FAKE_${p.id}`,
        note: p.id === 'expr_surprised' ? 'Thiếu biểu cảm surprised' : p.sublabel,
        missingExpression: p.id === 'expr_surprised',
      };
    }
  }

  const metrics = {
    platform: 'darwin',
    arch: 'arm64',
    model: {
      file: 'bellatrix-0.2.3-mieng-to15.vrm',
      sha256Short: '90a96a3d12345678',
      vrmVersion: '1.0',
      lightRig: 'pbr',
      materialBreakdown: { pbr: 14, mtoon: 1, other: 0 },
    },
    pcFps: {
      skipped: false,
      measuredProfile: 'pc',
      fpsP50: 60,
      fpsMean: 59.4,
      fpsMin: 55,
      drawCallsP50: 19,
    },
    geometry: { triangles: 45120, vertices: 31200, meshes: 12 },
    vramEstimate: {
      geometryMB: 3.2,
      textureMB: 28.4,
      totalMB: 31.6,
      textureCount: 6,
      maxTextureDimension: 2048,
    },
    expressions: { availableNames: ['aa', 'oh', 'ee', 'blink', 'happy', 'sad'] },
    consoleErrorCount: 0,
  };

  const result = await drawContactSheetOnContext(mockCtx, plan, {
    framesById,
    metrics,
    title: 'Tờ ảnh chuẩn K224',
    subtitle: 'Model thử nghiệm',
    loadImage: async (b64) => ({ tag: b64 }),
  });

  assert.equal(result.drawnPanels, 15);
  assert.equal(draws.length, 15);
  assert.equal(draws[0].img.tag, 'FAKE_angle_front');
  assert.equal(draws[14].img.tag, 'FAKE_expr_surprised');
  assert.ok(texts.some((t) => t.text.includes('FPS PC (pc): p50=60')));
  assert.ok(texts.some((t) => t.text.includes('45,120')));
  assert.ok(texts.some((t) => t.text.includes('31.6 MB')));
  // Cảnh báo màu hổ phách cho biểu cảm bị thiếu
  assert.ok(
    texts.some((t) => t.text.includes('Thiếu biểu cảm surprised') && t.color === '#fbbf24')
  );
});

test('validatePngBuffer nhận diện PNG hợp lệ và chặn tệp hỏng (Negative Control)', () => {
  const validPng = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(validPng, 0);
  validPng.writeUInt32BE(13, 8);
  validPng.write('IHDR', 12, 'ascii');
  validPng.writeUInt32BE(1520, 16);
  validPng.writeUInt32BE(2064, 20);

  const ok = validatePngBuffer(validPng);
  assert.equal(ok.valid, true);
  assert.equal(ok.width, 1520);
  assert.equal(ok.height, 2064);

  assert.equal(validatePngBuffer(Buffer.from('not a png')).valid, false);
  const zeroDim = Buffer.from(validPng);
  zeroDim.writeUInt32BE(0, 16);
  assert.equal(validatePngBuffer(zeroDim).valid, false);
});

test('Thông số đèn #327 trong CUP_LIGHTING_327 khớp 1:1 với liva-ui/src/utils/avatarLighting.ts', () => {
  const src = fs.readFileSync(
    path.join(REPO_ROOT, 'liva-ui', 'src', 'utils', 'avatarLighting.ts'),
    'utf8'
  );
  const extractNum = (name) => {
    const m = src.match(new RegExp(`export const ${name} = ([0-9.]+);`));
    assert.ok(m, `Không tìm thấy hằng số ${name} trong avatarLighting.ts`);
    return Number(m[1]);
  };
  assert.equal(CUP_LIGHTING_327.toon.keyIntensity, extractNum('TOON_KEY_INTENSITY'));
  assert.equal(CUP_LIGHTING_327.pbr.ambientIntensity, extractNum('PBR_AMBIENT_INTENSITY'));
  assert.equal(CUP_LIGHTING_327.pbr.hemiIntensity, extractNum('PBR_HEMI_INTENSITY'));
  assert.equal(CUP_LIGHTING_327.pbr.keyIntensity, extractNum('PBR_KEY_INTENSITY'));
  assert.equal(CUP_LIGHTING_327.pbr.fillIntensity, extractNum('PBR_FILL_INTENSITY'));
  assert.equal(CUP_LIGHTING_327.pbr.rimIntensity, extractNum('PBR_RIM_INTENSITY'));
});
