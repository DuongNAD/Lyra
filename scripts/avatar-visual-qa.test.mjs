import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  compareWithGoldenRgba,
  composeFaultSheetRgba,
  computeRegionSsim,
  decodePngToRgba,
  drawFaultBoxesOnRgba,
  encodeRgbaToPng,
  evaluateTemporalFlicker,
  evaluateVisualFrame,
  mergeVisualIntoKa22ReportHtml,
  renderStandaloneVisualQaHtml,
} from './lib/avatar-visual-qa-metrics.mjs';
import {
  applySyntheticCalibrationOverlay,
  isExecutedAsMain,
  parseVisualCliArgs,
} from './avatar-visual-qa.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./avatar-visual-qa.mjs', import.meta.url));
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href;

/** Tạo khung avatar sạch giả lập (nền đen, nhân vật bán thân/toàn thân có da ấm có gradient tự nhiên). */
function makeCleanAvatarFrame(width = 180, height = 400, { bust = true } = {}) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;

  const faceBox = bust
    ? { x: 52, y: 36, w: 76, h: 96 }
    : { x: 68, y: 34, w: 44, h: 52 };
  const bodyTop = faceBox.y + faceBox.h;
  const bodyBottom = bust ? height - 10 : height - 24;
  const bodyLeft = bust ? 36 : 56;
  const bodyRight = bust ? width - 36 : width - 56;

  // Vẽ đầu + mặt da đào có sắc độ & đổ bóng mịn (không xám phẳng, không viền sáng)
  for (let y = faceBox.y; y < faceBox.y + faceBox.h; y += 1) {
    for (let x = faceBox.x; x < faceBox.x + faceBox.w; x += 1) {
      const idx = (y * width + x) * 4;
      const nx = (x - (faceBox.x + faceBox.w / 2)) / (faceBox.w / 2);
      const ny = (y - (faceBox.y + faceBox.h / 2)) / (faceBox.h / 2);
      const shade = Math.max(0.75, 1 - 0.2 * (nx * nx + ny * ny));
      rgba[idx] = Math.round(236 * shade);
      rgba[idx + 1] = Math.round(202 * shade);
      rgba[idx + 2] = Math.round(182 * shade);
    }
  }
  // Vẽ thân áo có hoa văn kẻ nhẹ để có chi tiết texture tự nhiên
  for (let y = bodyTop; y < bodyBottom; y += 1) {
    for (let x = bodyLeft; x < bodyRight; x += 1) {
      const idx = (y * width + x) * 4;
      const stripe = ((x + y) % 12) < 6 ? 18 : 0;
      rgba[idx] = 150 + stripe;
      rgba[idx + 1] = 175 + stripe;
      rgba[idx + 2] = 220;
    }
  }

  return {
    rgba,
    width,
    height,
    landmarks: {
      crownYpx: faceBox.y,
      chinYpx: faceBox.y + faceBox.h - 4,
      faceBoxPx: faceBox,
    },
  };
}

describe('KA23 — avatar-visual-qa-metrics.mjs (PNG, 7 mục kiểm, SSIM, khung đỏ & HTML)', () => {
  it('mã hoá và giải mã PNG RGBA8 bảo toàn từng byte không mất dữ liệu', () => {
    const w = 24;
    const h = 18;
    const src = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i += 1) {
      src[i * 4] = (i * 17) & 0xff;
      src[i * 4 + 1] = (i * 41) & 0xff;
      src[i * 4 + 2] = (i * 73) & 0xff;
      src[i * 4 + 3] = 255;
    }
    const png = encodeRgbaToPng(src, w, h);
    const decoded = decodePngToRgba(png);
    assert.equal(decoded.width, w);
    assert.equal(decoded.height, h);
    assert.deepEqual(decoded.rgba, src);
  });

  it('khung avatar sạch đạt XANH trên toàn bộ mục kiểm', () => {
    const f = makeCleanAvatarFrame(180, 400, { bust: true });
    const res = evaluateVisualFrame(f.rgba, f.width, f.height, {
      framing: 'bust',
      faceBoxPx: f.landmarks.faceBoxPx,
      chinYpx: f.landmarks.chinYpx,
      crownYpx: f.landmarks.crownYpx,
      checkMouthOverflow: true,
      checkFaceHalo: true,
    });
    assert.equal(res.status, 'pass', JSON.stringify(res.checks, null, 2));
    assert.ok(res.checks.every((c) => c.status === 'pass'));
  });

  it('bắt chính xác 6 lỗi khung đơn: đen/trống, cắt đầu, thiếu texture hồng, viền sáng mặt, miệng vượt cằm, cỡ mặt nhỏ', () => {
    // 1. Khung đen hoàn toàn
    const black = new Uint8Array(180 * 400 * 4);
    for (let i = 3; i < black.length; i += 4) black[i] = 255;
    const rBlack = evaluateVisualFrame(black, 180, 400, { framing: 'full_body' });
    assert.equal(
      rBlack.checks.find((c) => c.id === 'black_or_blank_frame')?.status,
      'fail'
    );

    // 2. Đầu bị cắt ở mép trên
    const fClip = makeCleanAvatarFrame(180, 400, { bust: true });
    for (let y = 0; y < 8; y += 1) {
      for (let x = 50; x < 130; x += 1) {
        const idx = (y * 180 + x) * 4;
        fClip.rgba[idx] = 220;
        fClip.rgba[idx + 1] = 190;
        fClip.rgba[idx + 2] = 175;
      }
    }
    const rClip = evaluateVisualFrame(fClip.rgba, 180, 400, {
      framing: 'bust',
      crownYpx: -6,
      faceBoxPx: fClip.landmarks.faceBoxPx,
    });
    assert.equal(
      rClip.checks.find((c) => c.id === 'head_clipped_or_oob')?.status,
      'fail'
    );

    // 3. Thiếu texture hồng #FF00FF
    const fMag = makeCleanAvatarFrame(180, 400, { bust: true });
    for (let y = 140; y < 220; y += 1) {
      for (let x = 60; x < 120; x += 1) {
        const idx = (y * 180 + x) * 4;
        fMag.rgba[idx] = 255;
        fMag.rgba[idx + 1] = 0;
        fMag.rgba[idx + 2] = 255;
      }
    }
    const rMag = evaluateVisualFrame(fMag.rgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: fMag.landmarks.faceBoxPx,
      crownYpx: fMag.landmarks.crownYpx,
    });
    assert.equal(rMag.checks.find((c) => c.id === 'missing_texture')?.status, 'fail');

    // 4. Viền sáng quanh mảng mặt (qua applySyntheticCalibrationOverlay)
    const fHalo = makeCleanAvatarFrame(180, 400, { bust: true });
    const haloRgba = applySyntheticCalibrationOverlay(
      fHalo.rgba,
      180,
      400,
      'face_halo',
      fHalo.landmarks
    );
    const rHalo = evaluateVisualFrame(haloRgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: fHalo.landmarks.faceBoxPx,
      crownYpx: fHalo.landmarks.crownYpx,
      checkFaceHalo: true,
    });
    assert.equal(rHalo.checks.find((c) => c.id === 'face_patch_halo')?.status, 'fail');

    // 5. Lòng miệng tràn qua đường cằm
    const fMouth = makeCleanAvatarFrame(180, 400, { bust: true });
    const mouthRgba = applySyntheticCalibrationOverlay(
      fMouth.rgba,
      180,
      400,
      'mouth_overflow',
      fMouth.landmarks
    );
    const rMouth = evaluateVisualFrame(mouthRgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: fMouth.landmarks.faceBoxPx,
      chinYpx: fMouth.landmarks.chinYpx,
      crownYpx: fMouth.landmarks.crownYpx,
      checkMouthOverflow: true,
    });
    assert.equal(rMouth.checks.find((c) => c.id === 'mouth_past_chin')?.status, 'fail');

    // 6. Cỡ mặt quá nhỏ trong khung bán thân
    const fSmallFace = makeCleanAvatarFrame(180, 400, { bust: true });
    const rSmall = evaluateVisualFrame(fSmallFace.rgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: { x: 80, y: 40, w: 20, h: 22 }, // 22 * (1800/400) = 99 px < 220 px
      crownYpx: 40,
    });
    assert.equal(rSmall.checks.find((c) => c.id === 'face_size_px')?.status, 'fail');
  });

  it('bắt lỗi nhấp nháy khung tĩnh (temporal_flicker) và phân biệt với khung ổn định', () => {
    const f = makeCleanAvatarFrame(180, 400, { bust: true });
    const ok = evaluateTemporalFlicker(f.rgba, new Uint8Array(f.rgba), 180, 400);
    assert.equal(ok.status, 'pass');
    assert.equal(ok.value, 0);

    const noisy = new Uint8Array(f.rgba);
    for (let y = 100; y < 220; y += 1) {
      for (let x = 40; x < 140; x += 1) {
        const idx = (y * 180 + x) * 4;
        noisy[idx] = (noisy[idx] + 90) & 0xff;
      }
    }
    const fail = evaluateTemporalFlicker(f.rgba, noisy, 180, 400);
    assert.equal(fail.status, 'fail');
    assert.ok(fail.faultBoxPx !== null);
  });

  it('SSIM theo 4 vùng đạt 1.0 khi trùng ảnh chuẩn và báo ĐỎ khi vùng mặt lệch mạnh', () => {
    const f = makeCleanAvatarFrame(180, 400, { bust: true });
    const exact = compareWithGoldenRgba(f.rgba, f.rgba, 180, 400, f.landmarks.faceBoxPx);
    assert.equal(exact.status, 'pass');
    assert.equal(exact.scores.face, 1);
    assert.equal(exact.scores.full, 1);

    const altered = new Uint8Array(f.rgba);
    const fb = f.landmarks.faceBoxPx;
    for (let y = fb.y; y < fb.y + fb.h; y += 1) {
      for (let x = fb.x; x < fb.x + fb.w; x += 1) {
        const idx = (y * 180 + x) * 4;
        altered[idx] = ((x * 37 + y * 53) & 0xff);
        altered[idx + 1] = 10;
        altered[idx + 2] = 240;
      }
    }
    const diff = compareWithGoldenRgba(altered, f.rgba, 180, 400, fb);
    assert.equal(diff.status, 'fail');
    assert.ok(diff.scores.face < 0.85, `face SSIM=${diff.scores.face} phải < 0.85`);
    assert.equal(computeRegionSsim(f.rgba, f.rgba, 180, 400), 1);
  });

  it('vẽ khung đỏ khoanh vùng lỗi, ghép tờ ảnh lỗi PNG và gộp sạch vào HTML KA22 (chống XSS)', () => {
    const f = makeCleanAvatarFrame(120, 200, { bust: true });
    const annotated = drawFaultBoxesOnRgba(f.rgba, 120, 200, [{ x: 20, y: 30, w: 40, h: 50 }]);
    const cornerIdx = (30 * 120 + 20) * 4;
    assert.equal(annotated[cornerIdx], 255);
    assert.equal(annotated[cornerIdx + 1], 32);
    assert.equal(annotated[cornerIdx + 2], 48);

    const sheet = composeFaultSheetRgba([
      { rgba: f.rgba, width: 120, height: 200, faultBoxes: [{ x: 20, y: 30, w: 40, h: 50 }] },
    ]);
    const sheetPng = encodeRgbaToPng(sheet.rgba, sheet.width, sheet.height);
    const round = decodePngToRgba(sheetPng);
    assert.equal(round.width, sheet.width);
    assert.equal(round.height, sheet.height);

    const mockReport = {
      overallStatus: 'fail',
      durationSec: 12.3,
      viewport: { width: 270, height: 600 },
      goldenDir: '<script>alert(1)</script>',
      artifacts: { faultSheetRelPath: 'visual_faults_sheet.png' },
      calibration: {
        caught: 5,
        total: 5,
        cases: [{ id: 'cal_1', expectedCheckId: 'missing_texture', caught: true, detail: 'ok' }],
      },
      models: [
        {
          modelId: 'to15',
          status: 'fail',
          counts: { pass: 1, warn: 0, fail: 1 },
          shots: [
            {
              shotId: 'clip_test',
              framing: 'bust',
              category: 'clip VRMA',
              status: 'fail',
              checks: [{ id: 'missing_texture', status: 'fail', value: 12.5, message: 'magenta' }],
              ssim: { face: 0.99, full: 0.98 },
              webmRelPath: 'fault_clips/to15_clip_test.webm',
            },
          ],
        },
      ],
    };

    const standalone = renderStandaloneVisualQaHtml(mockReport);
    assert.ok(!standalone.includes('<script>alert(1)</script>'));
    assert.ok(standalone.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(standalone.includes('fault_clips/to15_clip_test.webm'));

    const merged = mergeVisualIntoKa22ReportHtml('<html><body><h1>KA22</h1></body></html>', mockReport);
    assert.ok(merged.includes('<h1>KA22</h1>'));
    assert.ok(merged.includes('id="ka23-visual-qa"'));
    assert.ok(merged.indexOf('id="ka23-visual-qa"') < merged.lastIndexOf('</body>'));
    const mergedTwice = mergeVisualIntoKa22ReportHtml(merged, mockReport);
    assert.equal(mergedTwice.split('id="ka23-visual-qa"').length - 1, 1);
  });

  it('khung bán thân cho phép tay áo nửa dưới chạm mép nhưng vẫn bắt ĐỎ nếu vùng đầu tràn mép ngang hoặc tay toàn thân tràn mép', () => {
    // 1. Khung bán thân: tay áo chạm mép ở y >= 45% chiều cao -> vẫn XANH
    const bustWideArms = makeCleanAvatarFrame(180, 400, { bust: true });
    for (let y = 190; y < 380; y += 1) {
      for (let x = 0; x < 18; x += 1) {
        const iL = (y * 180 + x) * 4;
        const iR = (y * 180 + (179 - x)) * 4;
        bustWideArms.rgba[iL] = 180;
        bustWideArms.rgba[iL + 1] = 190;
        bustWideArms.rgba[iL + 2] = 215;
        bustWideArms.rgba[iR] = 180;
        bustWideArms.rgba[iR + 1] = 190;
        bustWideArms.rgba[iR + 2] = 215;
      }
    }
    const rBustOk = evaluateVisualFrame(bustWideArms.rgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: bustWideArms.landmarks.faceBoxPx,
      crownYpx: bustWideArms.landmarks.crownYpx,
    });
    assert.equal(rBustOk.checks.find((c) => c.id === 'head_clipped_or_oob')?.status, 'pass');

    // 2. Khung bán thân: đầu lệch tràn mép trái -> BẮT ĐỎ
    const bustHeadClip = makeCleanAvatarFrame(180, 400, { bust: true });
    for (let y = 30; y < 120; y += 1) {
      for (let x = 0; x < 12; x += 1) {
        const idx = (y * 180 + x) * 4;
        bustHeadClip.rgba[idx] = 220;
        bustHeadClip.rgba[idx + 1] = 190;
        bustHeadClip.rgba[idx + 2] = 175;
      }
    }
    const rBustHeadFail = evaluateVisualFrame(bustHeadClip.rgba, 180, 400, {
      framing: 'bust',
      faceBoxPx: { x: 1, y: 36, w: 76, h: 96 },
      crownYpx: 36,
    });
    assert.equal(rBustHeadFail.checks.find((c) => c.id === 'head_clipped_or_oob')?.status, 'fail');

    // 3. Khung toàn thân: cánh tay giơ ra bị cắt mép trái -> BẮT ĐỎ
    const fullArmClip = makeCleanAvatarFrame(180, 400, { bust: false });
    for (let y = 110; y < 160; y += 1) {
      for (let x = 0; x < 14; x += 1) {
        const idx = (y * 180 + x) * 4;
        fullArmClip.rgba[idx] = 230;
        fullArmClip.rgba[idx + 1] = 200;
        fullArmClip.rgba[idx + 2] = 185;
      }
    }
    const rFullArmFail = evaluateVisualFrame(fullArmClip.rgba, 180, 400, {
      framing: 'full_body',
      faceBoxPx: fullArmClip.landmarks.faceBoxPx,
      crownYpx: fullArmClip.landmarks.crownYpx,
    });
    assert.equal(rFullArmFail.checks.find((c) => c.id === 'head_clipped_or_oob')?.status, 'fail');
  });
});

describe('KA23 — parseVisualCliArgs & isExecutedAsMain (symlink safe)', () => {
  it('phân tích đúng cờ CLI và từ chối cấu hình thiếu model / --update-golden thiếu --golden-dir', () => {
    const empty = parseVisualCliArgs([]);
    assert.ok(empty.errors.length >= 1);

    const badUpdate = parseVisualCliArgs(['--model', 'to15=/tmp/a.vrm', '--update-golden']);
    assert.ok(badUpdate.errors.some((e) => e.includes('--golden-dir')));

    const ok = parseVisualCliArgs([
      '--model',
      'to15=/tmp/a.vrm',
      '--model',
      'ka14=/tmp/b.vrm',
      '--framings',
      'bust',
      '--clips',
      'lyra_greet_cup,lyra_happy_v2',
      '--golden-dir',
      '/tmp/chuan',
      '--update-golden',
      '--strict',
    ]);
    assert.deepEqual(ok.errors, []);
    assert.equal(ok.models.length, 2);
    assert.equal(ok.models[0].id, 'to15');
    assert.deepEqual(ok.framings, ['bust']);
    assert.deepEqual(ok.clipFilter, ['lyra_greet_cup', 'lyra_happy_v2']);
    assert.equal(ok.updateGolden, true);
    assert.equal(ok.strict, true);
  });

  it('isExecutedAsMain hoạt động đúng qua symlink thư mục (/tmp -> /private/tmp)', () => {
    assert.equal(isExecutedAsMain(undefined, SCRIPT_URL), false);
    assert.equal(isExecutedAsMain(SCRIPT_PATH, SCRIPT_URL), true);
    assert.equal(
      isExecutedAsMain(path.join(path.dirname(SCRIPT_PATH), 'avatar-visual-qa.test.mjs'), SCRIPT_URL),
      false
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ka23-sym-'));
    const linkDir = path.join(tmpDir, 'scripts-link');
    try {
      fs.symlinkSync(path.dirname(SCRIPT_PATH), linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      assert.equal(isExecutedAsMain(path.join(linkDir, 'avatar-visual-qa.mjs'), SCRIPT_URL), true);
    } finally {
      fs.rmSync(linkDir, { force: true, recursive: true });
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });
});
