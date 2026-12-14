/**
 * scripts/lib/avatar-visual-qa-metrics.mjs — Bộ kiểm ảnh thuần Node cho lớp QA hình ảnh avatar (KA23)
 * ===================================================================================================
 * Không phụ thuộc gói npm ngoài (chỉ dùng `node:zlib` có sẵn).
 * Bao gồm:
 *  - Bộ mã hoá/giải mã PNG RGBA8 thuần (phục vụ so sánh ảnh chuẩn SSIM & vẽ khung đỏ khoanh vùng lỗi).
 *  - 7 bộ phát hiện lỗi nhìn thấy được trên khung hình đã vẽ thật trong Chromium:
 *      1. `black_or_blank_frame`: khung đen hoặc trống.
 *      2. `head_clipped_or_oob`: hình tràn khung, đầu bị cắt ở mép trên/hai bên.
 *      3. `missing_texture`: mảng hồng thiếu texture (`#FF00FF`) hoặc mảng xám phẳng bất thường.
 *      4. `temporal_flicker`: nhấp nháy theo thời gian trên vùng đứng yên giữa 2 khung liên tiếp.
 *      5. `face_patch_halo`: viền sáng quanh mảng mặt 2.5D (độ chênh độ sáng tại mép mảng mặt).
 *      6. `mouth_past_chin`: lòng miệng tràn xuống quá đường cằm chiếu từ xương hàm/đầu.
 *      7. `face_size_px`: cỡ mặt theo pixel (quy đổi theo khung cốc chuẩn 810×1800).
 *  - So sánh ảnh chuẩn theo 4 vùng bằng SSIM (`full`, `face`, `upper_body`, `lower_body`).
 *  - Vẽ khung đỏ quanh vùng lỗi + ghép tờ ảnh lỗi + xuất mục HTML offline gộp chung trang báo cáo KA22.
 */

import zlib from 'node:zlib';

export const KA23_SCHEMA_VERSION = 'ka23-visual-qa/1.0';
export const REFERENCE_CUP_HEIGHT_PX = 1800;

/** 18 biểu cảm tiêu chuẩn VRM 1.0 (khớp chuẩn kiểm cận mặt & KA23). */
export const STANDARD_18_EXPRESSIONS = Object.freeze([
  'neutral',
  'happy',
  'angry',
  'sad',
  'relaxed',
  'surprised',
  'aa',
  'ih',
  'ou',
  'ee',
  'oh',
  'blink',
  'blinkLeft',
  'blinkRight',
  'lookUp',
  'lookDown',
  'lookLeft',
  'lookRight',
]);

/** 5 khẩu hình nguyên âm chuẩn. */
export const STANDARD_5_VISEMES = Object.freeze(['aa', 'ih', 'ou', 'ee', 'oh']);

/** Bảng ngưỡng mặc định cho 8 hạng mục kiểm ảnh KA23. */
export const VISUAL_QA_THRESHOLDS = Object.freeze({
  // 1. Khung đen/trống
  minMeanLuma: 3.5,
  minForegroundRatio: 0.015,
  minLumaStd: 2.0,
  bgLumaCutoff: 8,

  // 2. Cắt đầu / tràn khung
  maxTopEdgeFgRatio: 0.015,
  maxSideEdgeFgRatio: 0.035,
  maxBustHeadSideEdgeFgRatio: 0.08,
  minCrownMarginPx: 3,
  minBboxHeightRatio: 0.14,

  // 3. Thiếu texture (hồng magenta hoặc xám phẳng)
  magentaFailRatio: 0.004,
  magentaWarnRatio: 0.001,
  flatGrayFailRatio: 0.38,
  flatGrayWarnRatio: 0.24,

  // 4. Nhấp nháy vùng đứng yên
  flickerMadFail: 3.5,
  flickerMadWarn: 1.8,
  flickerChangedRatioFail: 0.035,

  // 5. Viền sáng quanh mảng mặt 2.5D
  faceHaloJumpFail: 38.0,
  faceHaloJumpWarn: 24.0,

  // 6. Lòng miệng vượt đường cằm
  mouthPastChinDarkRatioFail: 0.14,
  mouthPastChinDarkRatioWarn: 0.07,
  mouthDarkLumaCutoff: 58,

  // 7. Cỡ mặt theo px (quy đổi về chiều cao cốc chuẩn 1800 px)
  minFacePxFullBody: 90,
  minFacePxBust: 220,

  // 8. So sánh ảnh chuẩn SSIM theo vùng
  ssimFaceFail: 0.85,
  ssimFaceWarn: 0.93,
  ssimFullFail: 0.85,
  ssimFullWarn: 0.92,
});

// ═══════════════════════════════════════════════════════════════════════════
// 1. Bộ mã hoá / giải mã PNG RGBA8 thuần Node (không cần gói native/npm)
// ═══════════════════════════════════════════════════════════════════════════

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, data) {
  const type = Buffer.from(typeStr, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([type, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Mã hoá bộ đệm RGBA8 thành Buffer PNG chuẩn. */
export function encodeRgbaToPng(rgba, width, height) {
  if (!(rgba instanceof Uint8Array) && !Buffer.isBuffer(rgba)) {
    throw new TypeError('rgba phải là Uint8Array hoặc Buffer');
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`Kích thước ảnh không hợp lệ: ${width}x${height}`);
  }
  if (rgba.length < width * height * 4) {
    throw new RangeError(`Độ dài RGBA (${rgba.length}) nhỏ hơn ${width * height * 4}`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOff = y * (stride + 1);
    raw[dstOff] = 0; // filter None
    const srcOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      raw[dstOff + 1 + x] = rgba[srcOff + x];
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    PNG_SIG,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Giải mã Buffer PNG (8-bit RGB hoặc RGBA, không đan xen) thành `{ width, height, rgba }`. */
export function decodePngToRgba(pngBuf) {
  const buf = Buffer.isBuffer(pngBuf) ? pngBuf : Buffer.from(pngBuf);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('Không phải tệp PNG hợp lệ');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const interlace = data[12];
      if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
        throw new Error(
          `PNG không hỗ trợ (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`
        );
      }
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || idatParts.length === 0) {
    throw new Error('PNG thiếu IHDR hoặc IDAT');
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  if (inflated.length < (stride + 1) * height) {
    throw new Error('Dữ liệu giải nén IDAT ngắn hơn kích thước khai báo');
  }

  const recon = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const rawByte = inflated[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[dstRow - stride + x - bpp] : 0;
      let val = rawByte;
      if (filter === 1) val = (rawByte + a) & 0xff;
      else if (filter === 2) val = (rawByte + b) & 0xff;
      else if (filter === 3) val = (rawByte + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (rawByte + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) {
        throw new Error(`Bộ lọc dòng PNG không hợp lệ: ${filter}`);
      }
      recon[dstRow + x] = val;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: recon };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Các bộ kiểm hình ảnh thuần pixel (7 mục kiểm + SSIM 4 vùng)
// ═══════════════════════════════════════════════════════════════════════════

function pixelLuma(rgba, idx) {
  return 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
}

function clampRect(rect, width, height) {
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(rect.x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(rect.y)));
  const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(rect.x + rect.w)));
  const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(rect.y + rect.h)));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Đánh giá một khung hình RGBA đã vẽ từ Chromium với các mốc chiếu 3D->2D tuỳ chọn.
 *
 * @param {Uint8Array} rgba
 * @param {number} width
 * @param {number} height
 * @param {object} [context]
 * @param {'full_body'|'bust'} [context.framing='full_body']
 * @param {{x:number,y:number,w:number,h:number}|null} [context.faceBoxPx]
 * @param {number|null} [context.chinYpx]
 * @param {number|null} [context.crownYpx]
 * @param {boolean} [context.checkMouthOverflow=false]
 * @param {boolean} [context.checkFaceHalo=true]
 * @param {number} [context.referenceHeightPx=1800]
 */
export function evaluateVisualFrame(rgba, width, height, context = {}) {
  const T = VISUAL_QA_THRESHOLDS;
  const framing = context.framing === 'bust' ? 'bust' : 'full_body';
  const refH = Number(context.referenceHeightPx) > 0 ? Number(context.referenceHeightPx) : REFERENCE_CUP_HEIGHT_PX;
  const totalPixels = width * height;

  let lumaSum = 0;
  let lumaSqSum = 0;
  let fgCount = 0;
  let minFgX = width;
  let maxFgX = -1;
  let minFgY = height;
  let maxFgY = -1;
  let topEdgeFg = 0;
  let leftEdgeFg = 0;
  let rightEdgeFg = 0;
  let upperLeftEdgeFg = 0;
  let upperRightEdgeFg = 0;

  let magentaCount = 0;
  let magMinX = width;
  let magMaxX = -1;
  let magMinY = height;
  let magMaxY = -1;

  let flatGrayCount = 0;
  let grayMinX = width;
  let grayMaxX = -1;
  let grayMinY = height;
  let grayMaxY = -1;

  const topBandRows = Math.max(2, Math.round(height * 0.008));
  const sideBandCols = Math.max(2, Math.round(width * 0.008));
  const upperHeadCutoffY = Math.max(topBandRows + 1, Math.round(height * 0.34));

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const idx = rowOff + x * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lumaSum += luma;
      lumaSqSum += luma * luma;

      const isFg = luma > T.bgLumaCutoff || r > 12 || g > 12 || b > 12;
      if (!isFg) continue;

      fgCount += 1;
      if (x < minFgX) minFgX = x;
      if (x > maxFgX) maxFgX = x;
      if (y < minFgY) minFgY = y;
      if (y > maxFgY) maxFgY = y;
      if (y < topBandRows) topEdgeFg += 1;
      if (x < sideBandCols) {
        leftEdgeFg += 1;
        if (y < upperHeadCutoffY) upperLeftEdgeFg += 1;
      }
      if (x >= width - sideBandCols) {
        rightEdgeFg += 1;
        if (y < upperHeadCutoffY) upperRightEdgeFg += 1;
      }

      // Phát hiện hồng magenta thiếu texture (#FF00FF / R cao, B cao, G thấp)
      if (r >= 175 && b >= 175 && g <= 85 && r - g >= 110 && b - g >= 110) {
        magentaCount += 1;
        if (x < magMinX) magMinX = x;
        if (x > magMaxX) magMaxX = x;
        if (y < magMinY) magMinY = y;
        if (y > magMaxY) magMaxY = y;
      } else {
        // Phát hiện vùng xám phẳng vô chi tiết (chỉ xét trong vùng có sắc độ thấp & độ biến thiên lân cận ~0)
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        if (luma >= 95 && luma <= 185 && maxC - minC <= 6 && x + 1 < width && y + 1 < height) {
          const rightL = pixelLuma(rgba, idx + 4);
          const downL = pixelLuma(rgba, idx + width * 4);
          if (Math.abs(luma - rightL) <= 0.8 && Math.abs(luma - downL) <= 0.8) {
            flatGrayCount += 1;
            if (x < grayMinX) grayMinX = x;
            if (x > grayMaxX) grayMaxX = x;
            if (y < grayMinY) grayMinY = y;
            if (y > grayMaxY) grayMaxY = y;
          }
        }
      }
    }
  }

  const meanLuma = totalPixels > 0 ? lumaSum / totalPixels : 0;
  const variance = totalPixels > 0 ? Math.max(0, lumaSqSum / totalPixels - meanLuma * meanLuma) : 0;
  const lumaStd = Math.sqrt(variance);
  const fgRatio = totalPixels > 0 ? fgCount / totalPixels : 0;
  const checks = [];

  // 1. Khung đen hoặc trống
  const isBlank =
    meanLuma < T.minMeanLuma || fgRatio < T.minForegroundRatio || lumaStd < T.minLumaStd;
  checks.push({
    id: 'black_or_blank_frame',
    label: 'Khung đen / trống',
    status: isBlank ? 'fail' : 'pass',
    value: Number(meanLuma.toFixed(2)),
    threshold: `luma >= ${T.minMeanLuma}, fg >= ${(T.minForegroundRatio * 100).toFixed(1)}%`,
    message: isBlank
      ? `Khung gần như đen/trống (luma TB=${meanLuma.toFixed(1)}, độ phủ=${(fgRatio * 100).toFixed(2)}%, std=${lumaStd.toFixed(1)})`
      : `Khung có hình rõ (luma TB=${meanLuma.toFixed(1)}, độ phủ=${(fgRatio * 100).toFixed(1)}%)`,
    faultBoxPx: isBlank ? { x: 4, y: 4, w: width - 8, h: height - 8 } : null,
  });

  // 2. Hình ra ngoài khung / đầu bị cắt
  const topEdgeFgRatio = topEdgeFg / Math.max(1, width * topBandRows);
  const sideEdgeFgRatio =
    Math.max(leftEdgeFg, rightEdgeFg) / Math.max(1, height * sideBandCols);
  const upperSideEdgeFgRatio =
    Math.max(upperLeftEdgeFg, upperRightEdgeFg) / Math.max(1, upperHeadCutoffY * sideBandCols);
  const bboxHeightRatio = maxFgY >= minFgY ? (maxFgY - minFgY + 1) / height : 0;
  const projectedCrownClipped =
    typeof context.crownYpx === 'number' && Number.isFinite(context.crownYpx)
      ? context.crownYpx < T.minCrownMarginPx
      : false;
  const projectedFaceSideClipped =
    context.faceBoxPx &&
    Number.isFinite(context.faceBoxPx.x) &&
    Number.isFinite(context.faceBoxPx.w)
      ? context.faceBoxPx.x < 3 || context.faceBoxPx.x + context.faceBoxPx.w > width - 3
      : false;
  const headClipped = !isBlank && (topEdgeFgRatio > T.maxTopEdgeFgRatio || projectedCrownClipped);
  // Ở khung bán thân trên cốc hẹp 9:20, tay áo/váy ở nửa dưới chạm mép là bình thường;
  // chỉ tính tràn ngang khi vùng đầu/mặt bị cắt ở mép ngang. Khung toàn thân kiểm đủ cả thân & tay.
  const sideOob =
    !isBlank &&
    (framing === 'bust'
      ? upperSideEdgeFgRatio > T.maxBustHeadSideEdgeFgRatio || projectedFaceSideClipped
      : sideEdgeFgRatio > T.maxSideEdgeFgRatio);
  const reportedSideRatio = framing === 'bust' ? upperSideEdgeFgRatio : sideEdgeFgRatio;
  const tinySubject = !isBlank && bboxHeightRatio < T.minBboxHeightRatio;
  const oobStatus = headClipped || sideOob || tinySubject ? 'fail' : 'pass';
  let oobBox = null;
  if (headClipped) {
    oobBox = {
      x: Math.max(0, minFgX - 8),
      y: 2,
      w: Math.max(40, Math.min(width, (maxFgX >= minFgX ? maxFgX - minFgX + 16 : width))),
      h: Math.round(height * 0.14),
    };
  } else if (sideOob) {
    const isLeft =
      framing === 'bust' ? upperLeftEdgeFg >= upperRightEdgeFg : leftEdgeFg >= rightEdgeFg;
    const yStart = Math.max(0, minFgY);
    const yEnd = framing === 'bust' ? Math.min(height - 1, upperHeadCutoffY) : maxFgY;
    oobBox = {
      x: isLeft ? 2 : Math.max(2, width - Math.round(width * 0.12)),
      y: yStart,
      w: Math.round(width * 0.12),
      h: Math.max(40, yEnd - yStart + 1),
    };
  } else if (tinySubject && maxFgY >= minFgY) {
    oobBox = { x: minFgX, y: minFgY, w: Math.max(24, maxFgX - minFgX), h: Math.max(24, maxFgY - minFgY) };
  }
  checks.push({
    id: 'head_clipped_or_oob',
    label: 'Cắt đầu / tràn khung',
    status: oobStatus,
    value: Number((topEdgeFgRatio * 100).toFixed(2)),
    threshold: `mép trên <= ${(T.maxTopEdgeFgRatio * 100).toFixed(1)}%, crownY >= ${T.minCrownMarginPx}px`,
    message: headClipped
      ? `Đầu bị cắt ở mép trên (mép trên=${(topEdgeFgRatio * 100).toFixed(2)}%, crownY=${context.crownYpx ?? 'n/a'}px)`
      : sideOob
        ? framing === 'bust'
          ? `Vùng đầu/mặt tràn mép ngang ở khung bán thân (${(reportedSideRatio * 100).toFixed(2)}%)`
          : `Hình tràn mép ngang (${(reportedSideRatio * 100).toFixed(2)}%)`
        : tinySubject
          ? `Avatar quá nhỏ hoặc lệch ra khỏi khung (cao ${(bboxHeightRatio * 100).toFixed(1)}%)`
          : `Đầu và thân nằm gọn trong khung (cao ${(bboxHeightRatio * 100).toFixed(1)}%, mép trên ${(topEdgeFgRatio * 100).toFixed(2)}%)`,
    faultBoxPx: oobBox ? clampRect(oobBox, width, height) : null,
  });

  // 3. Vùng thiếu texture (hồng magenta hoặc xám phẳng)
  const magentaRatio = fgCount > 0 ? magentaCount / fgCount : 0;
  const flatGrayRatio = fgCount > 0 ? flatGrayCount / fgCount : 0;
  let texStatus = 'pass';
  let texBox = null;
  let texMsg = `Texture bình thường (hồng=${(magentaRatio * 100).toFixed(3)}%, xám phẳng=${(flatGrayRatio * 100).toFixed(1)}%)`;
  if (magentaRatio >= T.magentaFailRatio) {
    texStatus = 'fail';
    texMsg = `Phát hiện vùng thiếu texture hồng #FF00FF (${(magentaRatio * 100).toFixed(2)}% diện tích nhân vật)`;
    texBox = clampRect(
      { x: magMinX - 4, y: magMinY - 4, w: magMaxX - magMinX + 8, h: magMaxY - magMinY + 8 },
      width,
      height
    );
  } else if (flatGrayRatio >= T.flatGrayFailRatio) {
    texStatus = 'fail';
    texMsg = `Phát hiện mảng xám phẳng bất thường nghi thiếu texture (${(flatGrayRatio * 100).toFixed(1)}%)`;
    texBox = clampRect(
      { x: grayMinX - 4, y: grayMinY - 4, w: grayMaxX - grayMinX + 8, h: grayMaxY - grayMinY + 8 },
      width,
      height
    );
  } else if (magentaRatio >= T.magentaWarnRatio || flatGrayRatio >= T.flatGrayWarnRatio) {
    texStatus = 'warn';
    texMsg = `Cảnh báo vùng nghi thiếu texture (hồng=${(magentaRatio * 100).toFixed(2)}%, xám phẳng=${(flatGrayRatio * 100).toFixed(1)}%)`;
  }
  checks.push({
    id: 'missing_texture',
    label: 'Thiếu texture (hồng/xám)',
    status: texStatus,
    value: Number((Math.max(magentaRatio, flatGrayRatio) * 100).toFixed(2)),
    threshold: `hồng < ${(T.magentaFailRatio * 100).toFixed(1)}%, xám phẳng < ${(T.flatGrayFailRatio * 100).toFixed(0)}%`,
    message: texMsg,
    faultBoxPx: texBox,
  });

  // Ước lượng vùng mặt (ưu tiên faceBoxPx chiếu 3D từ Three.js; dự phòng theo hộp bao silhouette)
  const faceBox = context.faceBoxPx
    ? clampRect(context.faceBoxPx, width, height)
    : maxFgY > minFgY
      ? clampRect(
          {
            x: minFgX + (maxFgX - minFgX) * 0.28,
            y: minFgY + (maxFgY - minFgY) * (framing === 'bust' ? 0.08 : 0.03),
            w: Math.max(20, (maxFgX - minFgX) * 0.44),
            h: Math.max(20, (maxFgY - minFgY) * (framing === 'bust' ? 0.34 : 0.14)),
          },
          width,
          height
        )
      : null;

  // 5. Viền sáng quanh mảng mặt (so sánh độ sáng vành ngoài của mảng mặt trung tâm với vùng da lân cận)
  if (context.checkFaceHalo !== false && faceBox && !isBlank) {
    const haloResult = detectFacePatchHalo(rgba, width, height, faceBox);
    const haloStatus =
      haloResult.maxHaloJump >= T.faceHaloJumpFail
        ? 'fail'
        : haloResult.maxHaloJump >= T.faceHaloJumpWarn
          ? 'warn'
          : 'pass';
    checks.push({
      id: 'face_patch_halo',
      label: 'Viền sáng mảng mặt',
      status: haloStatus,
      value: Number(haloResult.maxHaloJump.toFixed(1)),
      threshold: `chênh mép < ${T.faceHaloJumpFail} luma`,
      message:
        haloStatus === 'fail'
          ? `Phát hiện viền sáng quanh mảng mặt (chênh sáng mép=${haloResult.maxHaloJump.toFixed(1)} luma >= ${T.faceHaloJumpFail})`
          : `Mép mảng mặt êm (chênh sáng mép=${haloResult.maxHaloJump.toFixed(1)} luma)`,
      faultBoxPx: haloStatus === 'fail' ? haloResult.ringBox : null,
    });
  }

  // 6. Lòng miệng tràn qua đường cằm (chỉ kích khi khẩu hình/biểu cảm miệng mở hoặc yêu cầu kiểm)
  if (context.checkMouthOverflow === true && faceBox && !isBlank) {
    const chinY =
      typeof context.chinYpx === 'number' && Number.isFinite(context.chinYpx)
        ? Math.round(context.chinYpx)
        : Math.round(faceBox.y + faceBox.h * 0.94);
    const mouthRes = detectMouthPastChin(rgba, width, height, faceBox, chinY);
    const mouthStatus =
      mouthRes.belowChinDarkRatio >= T.mouthPastChinDarkRatioFail
        ? 'fail'
        : mouthRes.belowChinDarkRatio >= T.mouthPastChinDarkRatioWarn
          ? 'warn'
          : 'pass';
    checks.push({
      id: 'mouth_past_chin',
      label: 'Miệng tràn đường cằm',
      status: mouthStatus,
      value: Number((mouthRes.belowChinDarkRatio * 100).toFixed(1)),
      threshold: `tối dưới cằm < ${(T.mouthPastChinDarkRatioFail * 100).toFixed(0)}%`,
      message:
        mouthStatus === 'fail'
          ? `Nghi lòng miệng tràn xuống dưới đường cằm (vùng tối dưới cằm=${(mouthRes.belowChinDarkRatio * 100).toFixed(1)}% >= ${(T.mouthPastChinDarkRatioFail * 100).toFixed(0)}%)`
          : `Lòng miệng nằm gọn trên đường cằm (${(mouthRes.belowChinDarkRatio * 100).toFixed(1)}%)`,
      faultBoxPx: mouthStatus === 'fail' ? mouthRes.bandBox : null,
    });
  }

  // 7. Cỡ mặt theo px (quy đổi về chiều cao chuẩn cốc 1800 px)
  if (faceBox && !isBlank) {
    const scaleToRef = refH / Math.max(1, height);
    const faceHeightRefPx = Math.round(faceBox.h * scaleToRef);
    const minPx = framing === 'bust' ? T.minFacePxBust : T.minFacePxFullBody;
    const faceSizeStatus = faceHeightRefPx < minPx ? 'fail' : 'pass';
    checks.push({
      id: 'face_size_px',
      label: 'Cỡ mặt theo px',
      status: faceSizeStatus,
      value: faceHeightRefPx,
      threshold: `>= ${minPx} px (quy đổi 810×1800)`,
      message:
        faceSizeStatus === 'fail'
          ? `Mặt quá nhỏ trong khung ${framing} (${faceHeightRefPx} px < ${minPx} px)`
          : `Cỡ mặt đạt (${faceHeightRefPx} px tại khung ${framing} 810×1800)`,
      faultBoxPx: faceSizeStatus === 'fail' ? faceBox : null,
    });
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');

  return {
    status: hasFail ? 'fail' : hasWarn ? 'warn' : 'pass',
    summary: {
      meanLuma: Number(meanLuma.toFixed(2)),
      lumaStd: Number(lumaStd.toFixed(2)),
      fgRatio: Number(fgRatio.toFixed(4)),
      bboxPx: maxFgY >= minFgY ? { x: minFgX, y: minFgY, w: maxFgX - minFgX + 1, h: maxFgY - minFgY + 1 } : null,
      faceBoxPx: faceBox,
    },
    checks,
  };
}

/**
 * Phát hiện viền sáng quanh mảng mặt (2.5D eye/mouth patch halo):
 * So sánh độ sáng trên dải biên mỏng xung quanh vùng giữa mặt với dải da ngay bên trong & ngoài.
 * Viền sáng nhân tạo (ví dụ vệt trắng alpha-premultiply) sẽ tạo đỉnh luma đột ngột trên vành biên
 * cao hơn rõ rệt cả 2 bên trong và ngoài (> 38 luma).
 */
function detectFacePatchHalo(rgba, width, height, faceBox) {
  const cx = faceBox.x + faceBox.w * 0.5;
  const cy = faceBox.y + faceBox.h * 0.52;
  const rx = Math.max(6, faceBox.w * 0.34);
  const ry = Math.max(6, faceBox.h * 0.32);

  let maxHaloJump = 0;
  let peakSamples = 0;
  const angles = 24;
  for (let i = 0; i < angles; i += 1) {
    const theta = (i / angles) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);

    const sampleAt = (scale) => {
      const px = Math.round(cx + cos * rx * scale);
      const py = Math.round(cy + sin * ry * scale);
      if (px < 0 || px >= width || py < 0 || py >= height) return null;
      const idx = (py * width + px) * 4;
      const l = pixelLuma(rgba, idx);
      // Bỏ qua nếu rơi vào nền đen hoàn toàn
      if (l <= 10) return null;
      return l;
    };

    const inner = sampleAt(0.76);
    const ring = sampleAt(1.0);
    const outer = sampleAt(1.22);
    if (inner === null || ring === null || outer === null) continue;
    // Chỉ tính là "viền sáng" khi vành sáng hơn ĐỒNG THỜI cả mặt trong và da ngoài
    const jump = ring - Math.max(inner, outer);
    if (jump > 20) peakSamples += 1;
    if (jump > maxHaloJump) maxHaloJump = jump;
  }

  // Yêu cầu tối thiểu 8/24 góc (~1/3 chu vi vành) đều có gờ sáng liên tục
  // (tránh nhiễu cục bộ từ lọn tóc mái trắng hoặc tay giơ lướt qua má)
  const effectiveJump = peakSamples >= 8 ? maxHaloJump : Math.min(maxHaloJump, 18);
  const ringBox = clampRect(
    { x: cx - rx * 1.15, y: cy - ry * 1.15, w: rx * 2.3, h: ry * 2.3 },
    width,
    height
  );
  return { maxHaloJump: effectiveJump, peakSamples, ringBox };
}

/**
 * Phát hiện lòng miệng tràn qua đường cằm:
 * Xét dải ngang vùng miệng ngay bên dưới `chinY` (`chinY + 1 .. chinY + bandH`) so với vùng da cằm.
 * Chỉ tính điểm tối có sắc độ ấm/đỏ/đen thuộc lòng miệng chứ không phải bóng nền đen (yêu cầu có da hai bên).
 */
function detectMouthPastChin(rgba, width, height, faceBox, chinY) {
  const T = VISUAL_QA_THRESHOLDS;
  const x0 = Math.max(0, Math.round(faceBox.x + faceBox.w * 0.28));
  const x1 = Math.min(width, Math.round(faceBox.x + faceBox.w * 0.72));
  const bandH = Math.max(4, Math.round(faceBox.h * 0.14));
  const y0 = Math.max(0, Math.min(height - 1, chinY + 1));
  const y1 = Math.min(height, y0 + bandH);

  // Kiểm có sắc tối bất thường (lòng miệng mở quá cỡ tràn qua cằm) so với 2 cột má/cổ hai bên
  let total = 0;
  let darkMouthLike = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const idx = (y * width + x) * 4;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      total += 1;
      // Lòng miệng thường tối + hơi ngả đỏ/nâu (r >= b) hoặc đen sâu nằm giữa cổ/cằm
      if (luma <= T.mouthDarkLumaCutoff && (luma > 3 || (r >= b && r + g + b > 6))) {
        darkMouthLike += 1;
      }
    }
  }
  const ratio = total > 0 ? darkMouthLike / total : 0;
  return {
    belowChinDarkRatio: ratio,
    bandBox: clampRect({ x: x0 - 4, y: y0 - 2, w: Math.max(16, x1 - x0 + 8), h: bandH + 4 }, width, height),
  };
}

/**
 * 4. Kiểm nhấp nháy theo thời gian (`temporal_flicker`) trên 2 khung đứng yên liên tiếp.
 */
export function evaluateTemporalFlicker(rgbaA, rgbaB, width, height, roiRect = null) {
  const T = VISUAL_QA_THRESHOLDS;
  const roi = roiRect
    ? clampRect(roiRect, width, height)
    : { x: 0, y: 0, w: width, h: height };

  let sumAbs = 0;
  let changed = 0;
  let count = 0;
  let fMinX = width;
  let fMaxX = -1;
  let fMinY = height;
  let fMaxY = -1;

  for (let y = roi.y; y < roi.y + roi.h; y += 1) {
    for (let x = roi.x; x < roi.x + roi.w; x += 1) {
      const idx = (y * width + x) * 4;
      const diff =
        (Math.abs(rgbaA[idx] - rgbaB[idx]) +
          Math.abs(rgbaA[idx + 1] - rgbaB[idx + 1]) +
          Math.abs(rgbaA[idx + 2] - rgbaB[idx + 2])) /
        3;
      sumAbs += diff;
      count += 1;
      if (diff >= 12) {
        changed += 1;
        if (x < fMinX) fMinX = x;
        if (x > fMaxX) fMaxX = x;
        if (y < fMinY) fMinY = y;
        if (y > fMaxY) fMaxY = y;
      }
    }
  }

  const mad = count > 0 ? sumAbs / count : 0;
  const changedRatio = count > 0 ? changed / count : 0;
  const status =
    mad >= T.flickerMadFail || changedRatio >= T.flickerChangedRatioFail
      ? 'fail'
      : mad >= T.flickerMadWarn
        ? 'warn'
        : 'pass';

  return {
    id: 'temporal_flicker',
    label: 'Nhấp nháy khung tĩnh',
    status,
    value: Number(mad.toFixed(2)),
    threshold: `MAD < ${T.flickerMadFail}, đổi < ${(T.flickerChangedRatioFail * 100).toFixed(1)}%`,
    message:
      status === 'fail'
        ? `Phát hiện nhấp nháy ở vùng tĩnh (MAD=${mad.toFixed(2)}, ${(changedRatio * 100).toFixed(2)}% pixel đổi)`
        : `Khung tĩnh ổn định (MAD=${mad.toFixed(2)}, ${(changedRatio * 100).toFixed(2)}% pixel đổi)`,
    faultBoxPx:
      status === 'fail' && fMaxY >= fMinY
        ? clampRect(
            { x: fMinX - 4, y: fMinY - 4, w: fMaxX - fMinX + 8, h: fMaxY - fMinY + 8 },
            width,
            height
          )
        : null,
  };
}

/**
 * 8. Tính chỉ số tương đồng cấu trúc SSIM trên 1 vùng ảnh (cửa sổ 8×8, theo Wang et al. 2004).
 */
export function computeRegionSsim(rgbaA, rgbaB, width, height, rect = null) {
  if (rgbaA.length !== rgbaB.length) {
    throw new Error('Hai bộ đệm RGBA không cùng kích thước để tính SSIM');
  }
  const r = rect ? clampRect(rect, width, height) : { x: 0, y: 0, w: width, h: height };
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const block = 8;

  let ssimSum = 0;
  let blockCount = 0;

  for (let by = r.y; by < r.y + r.h; by += block) {
    const bh = Math.min(block, r.y + r.h - by);
    if (bh < 2) continue;
    for (let bx = r.x; bx < r.x + r.w; bx += block) {
      const bw = Math.min(block, r.x + r.w - bx);
      if (bw < 2) continue;
      const n = bw * bh;
      let sumX = 0;
      let sumY = 0;
      let sumXX = 0;
      let sumYY = 0;
      let sumXY = 0;

      for (let y = by; y < by + bh; y += 1) {
        const row = y * width * 4;
        for (let x = bx; x < bx + bw; x += 1) {
          const idx = row + x * 4;
          const lx = pixelLuma(rgbaA, idx);
          const ly = pixelLuma(rgbaB, idx);
          sumX += lx;
          sumY += ly;
          sumXX += lx * lx;
          sumYY += ly * ly;
          sumXY += lx * ly;
        }
      }
      const muX = sumX / n;
      const muY = sumY / n;
      const varX = Math.max(0, sumXX / n - muX * muX);
      const varY = Math.max(0, sumYY / n - muY * muY);
      const covXY = sumXY / n - muX * muY;
      const num = (2 * muX * muY + C1) * (2 * covXY + C2);
      const den = (muX * muX + muY * muY + C1) * (varX + varY + C2);
      ssimSum += den > 0 ? num / den : 1;
      blockCount += 1;
    }
  }

  return blockCount > 0 ? Math.max(0, Math.min(1, ssimSum / blockCount)) : 1;
}

/**
 * So sánh ảnh thực tế với ảnh chuẩn đã duyệt qua SSIM 4 vùng (`full`, `face`, `upper_body`, `lower_body`).
 */
export function compareWithGoldenRgba(actualRgba, goldenRgba, width, height, faceBoxPx = null) {
  const T = VISUAL_QA_THRESHOLDS;
  const fullRect = { x: 0, y: 0, w: width, h: height };
  const faceRect = faceBoxPx
    ? clampRect(faceBoxPx, width, height)
    : { x: Math.round(width * 0.25), y: Math.round(height * 0.05), w: Math.round(width * 0.5), h: Math.round(height * 0.22) };
  const upperRect = { x: 0, y: 0, w: width, h: Math.round(height * 0.52) };
  const lowerRect = { x: 0, y: Math.round(height * 0.52), w: width, h: height - Math.round(height * 0.52) };

  const scores = {
    full: Number(computeRegionSsim(actualRgba, goldenRgba, width, height, fullRect).toFixed(4)),
    face: Number(computeRegionSsim(actualRgba, goldenRgba, width, height, faceRect).toFixed(4)),
    upper_body: Number(computeRegionSsim(actualRgba, goldenRgba, width, height, upperRect).toFixed(4)),
    lower_body: Number(computeRegionSsim(actualRgba, goldenRgba, width, height, lowerRect).toFixed(4)),
  };

  let status = 'pass';
  let faultBoxPx = null;
  if (scores.face < T.ssimFaceFail || scores.full < T.ssimFullFail) {
    status = 'fail';
    faultBoxPx = scores.face < T.ssimFaceFail ? faceRect : fullRect;
  } else if (scores.face < T.ssimFaceWarn || scores.full < T.ssimFullWarn) {
    status = 'warn';
    faultBoxPx = scores.face < T.ssimFaceWarn ? faceRect : fullRect;
  }

  return {
    id: 'golden_ssim',
    label: 'So ảnh chuẩn (SSIM vùng)',
    status,
    value: scores.face,
    scores,
    threshold: `face >= ${T.ssimFaceWarn} (fail < ${T.ssimFaceFail}), full >= ${T.ssimFullWarn}`,
    message: `SSIM vùng: toàn khung=${scores.full}, mặt=${scores.face}, thân trên=${scores.upper_body}, thân dưới=${scores.lower_body}`,
    faultBoxPx,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. Vẽ khung đỏ khoanh vùng lỗi & ghép tờ ảnh lỗi PNG
// ═══════════════════════════════════════════════════════════════════════════

/** Vẽ khung chữ nhật viền màu dày `thickness` px trực tiếp lên bản sao RGBA. */
export function drawFaultBoxesOnRgba(rgba, width, height, boxes = [], color = [255, 32, 48, 255], thickness = 3) {
  const out = new Uint8Array(rgba);
  const [cr, cg, cb, ca] = color;

  const setPx = (x, y) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    out[idx] = cr;
    out[idx + 1] = cg;
    out[idx + 2] = cb;
    out[idx + 3] = ca;
  };

  for (const rawBox of boxes) {
    if (!rawBox) continue;
    const b = clampRect(rawBox, width, height);
    for (let t = 0; t < thickness; t += 1) {
      const x0 = Math.min(width - 1, b.x + t);
      const y0 = Math.min(height - 1, b.y + t);
      const x1 = Math.max(0, b.x + b.w - 1 - t);
      const y1 = Math.max(0, b.y + b.h - 1 - t);
      for (let x = x0; x <= x1; x += 1) {
        setPx(x, y0);
        setPx(x, y1);
      }
      for (let y = y0; y <= y1; y += 1) {
        setPx(x0, y);
        setPx(x1, y);
      }
    }
  }
  return out;
}

/**
 * Ghép danh sách ô ảnh lỗi (`[{ rgba, width, height, faultBoxes }]`) thành một tờ ảnh PNG lưới có viền đỏ.
 */
export function composeFaultSheetRgba(items, { columns = 4, pad = 12, bgColor = [12, 16, 26, 255] } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    const w = 420;
    const h = 120;
    const out = new Uint8Array(w * h * 4);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 16;
      out[i + 1] = 36;
      out[i + 2] = 28;
      out[i + 3] = 255;
    }
    return { width: w, height: h, rgba: out };
  }

  const tileW = items[0].width;
  const tileH = items[0].height;
  const cols = Math.min(columns, items.length);
  const rows = Math.ceil(items.length / cols);
  const sheetW = pad + cols * (tileW + pad);
  const sheetH = pad + rows * (tileH + pad);
  const out = new Uint8Array(sheetW * sheetH * 4);

  for (let i = 0; i < out.length; i += 4) {
    out[i] = bgColor[0];
    out[i + 1] = bgColor[1];
    out[i + 2] = bgColor[2];
    out[i + 3] = bgColor[3];
  }

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    const ox = pad + col * (tileW + pad);
    const oy = pad + row * (tileH + pad);
    const annotated = drawFaultBoxesOnRgba(
      item.rgba,
      item.width,
      item.height,
      item.faultBoxes || [],
      [255, 32, 48, 255],
      3
    );
    const copyW = Math.min(tileW, item.width);
    const copyH = Math.min(tileH, item.height);
    for (let y = 0; y < copyH; y += 1) {
      const srcRow = y * item.width * 4;
      const dstRow = ((oy + y) * sheetW + ox) * 4;
      out.set(annotated.subarray(srcRow, srcRow + copyW * 4), dstRow);
    }
    // Viền đỏ ngoài ô báo lỗi
    const framed = drawFaultBoxesOnRgba(
      out,
      sheetW,
      sheetH,
      [{ x: ox - 2, y: oy - 2, w: copyW + 4, h: copyH + 4 }],
      [239, 68, 68, 255],
      2
    );
    out.set(framed);
  }

  return { width: sheetW, height: sheetH, rgba: out };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. Xuất HTML offline gộp chung vào trang báo cáo KA22
// ═══════════════════════════════════════════════════════════════════════════

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function badgeClass(status) {
  if (status === 'fail') return 'badge-fail';
  if (status === 'warn') return 'badge-warn';
  return 'badge-pass';
}

function statusVi(status) {
  if (status === 'fail') return 'ĐỎ';
  if (status === 'warn') return 'VÀNG';
  return 'XANH';
}

/** Dựng khối HTML kiểm ảnh KA23 để nhúng thẳng vào trang `report.html` của KA22 hoặc xuất độc lập. */
export function renderVisualQaSectionHtml(visualReport) {
  const models = Array.isArray(visualReport?.models) ? visualReport.models : [];
  const cal = visualReport?.calibration || null;
  const faultSheetRel = visualReport?.artifacts?.faultSheetRelPath || null;

  const modelBlocks = models
    .map((m) => {
      const rows = (m.shots || [])
        .map((s) => {
          const checkBadges = (s.checks || [])
            .map(
              (c) =>
                `<span class="ka23-pill ${badgeClass(c.status)}" title="${escapeHtml(c.message)}">${escapeHtml(c.id)}: ${statusVi(c.status)} (${escapeHtml(c.value)})</span>`
            )
            .join(' ');
          const ssimTxt = s.ssim
            ? `mặt=${s.ssim.face} · toàn=${s.ssim.full}`
            : 'chưa có ảnh chuẩn';
          const webmLink = s.webmRelPath
            ? `<a href="${escapeHtml(s.webmRelPath)}">WebM lỗi</a>`
            : '—';
          return `<tr>
            <td><code>${escapeHtml(s.shotId)}</code></td>
            <td>${escapeHtml(s.framing)}</td>
            <td>${escapeHtml(s.category)}</td>
            <td><span class="ka23-pill ${badgeClass(s.status)}">${statusVi(s.status)}</span></td>
            <td>${checkBadges}</td>
            <td>${escapeHtml(ssimTxt)}</td>
            <td>${webmLink}</td>
          </tr>`;
        })
        .join('\n');

      return `<div class="ka23-card">
        <h3>Model <code>${escapeHtml(m.modelId)}</code> — <span class="ka23-pill ${badgeClass(m.status)}">${statusVi(m.status)}</span> (Xanh=${m.counts?.pass ?? 0}, Vàng=${m.counts?.warn ?? 0}, Đỏ=${m.counts?.fail ?? 0})</h3>
        <table class="ka23-table">
          <thead><tr><th>Khung chụp</th><th>Khung hình</th><th>Nhóm</th><th>Kết quả</th><th>Chi tiết 7 mục kiểm</th><th>SSIM ảnh chuẩn</th><th>Video lỗi</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    })
    .join('\n');

  const calRows = cal?.cases
    ? cal.cases
        .map(
          (c) =>
            `<tr><td><code>${escapeHtml(c.id)}</code></td><td>${escapeHtml(c.expectedCheckId)}</td><td><span class="ka23-pill ${c.caught ? 'badge-pass' : 'badge-fail'}">${c.caught ? 'BẮT TRÚNG' : 'BỎ LỌT'}</span></td><td>${escapeHtml(c.detail)}</td></tr>`
        )
        .join('\n')
    : '';

  const faultSheetHtml = faultSheetRel
    ? `<div class="ka23-card"><h3>Tờ ảnh lỗi có khung đỏ khoanh vùng</h3><img src="${escapeHtml(faultSheetRel)}" alt="Tờ ảnh lỗi KA23" style="max-width:100%;border:1px solid #334155;border-radius:6px"/></div>`
    : '';

  return `<section id="ka23-visual-qa" class="ka23-section">
    <h2>Lớp 2: Tự kiểm avatar bằng ảnh thật trong Chromium (KA23) — <span class="ka23-pill ${badgeClass(visualReport?.overallStatus)}">${statusVi(visualReport?.overallStatus)}</span></h2>
    <p class="ka23-meta">Thời lượng: <strong>${escapeHtml(visualReport?.durationSec ?? 0)}s</strong> · Khung vẽ: <code>${escapeHtml(visualReport?.viewport?.width ?? 0)}×${escapeHtml(visualReport?.viewport?.height ?? 0)}</code> · Thư mục ảnh chuẩn: <code>${escapeHtml(visualReport?.goldenDir ?? 'chưa chỉ định')}</code></p>
    ${faultSheetHtml}
    ${cal ? `<div class="ka23-card"><h3>Hiệu chuẩn gây lỗi có chủ đích (${cal.caught}/${cal.total})</h3><table class="ka23-table"><thead><tr><th>Phép tiêm lỗi</th><th>Mục kiểm kỳ vọng</th><th>Kết quả</th><th>Chi tiết</th></tr></thead><tbody>${calRows}</tbody></table></div>` : ''}
    ${modelBlocks}
  </section>`;
}

const KA23_EMBEDDED_CSS = `<style>
.ka23-section{margin-top:28px;padding-top:20px;border-top:2px solid #334155;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#e2e8f0}
.ka23-meta{color:#94a3b8;font-size:13px}
.ka23-card{background:#0f172a;border:1px solid #1e293b;border-radius:8px;padding:14px;margin:12px 0;overflow-x:auto}
.ka23-table{width:100%;border-collapse:collapse;font-size:12px}
.ka23-table th,.ka23-table td{border-bottom:1px solid #1e293b;padding:6px 8px;text-align:left;vertical-align:top}
.ka23-table th{color:#94a3b8;background:#111827}
.ka23-pill{display:inline-block;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;margin:1px 2px}
.badge-pass{background:#14532d;color:#86efac}
.badge-warn{background:#713f12;color:#fde047}
.badge-fail{background:#7f1d1d;color:#fca5a5}
</style>`;

/** Xuất tệp HTML độc lập cho báo cáo kiểm ảnh KA23. */
export function renderStandaloneVisualQaHtml(visualReport) {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8"/>
<title>Báo cáo tự kiểm avatar bằng ảnh (KA23)</title>
${KA23_EMBEDDED_CSS}
<style>body{background:#020617;color:#e2e8f0;margin:20px auto;max-width:1360px;padding:0 16px}</style>
</head>
<body>
${renderVisualQaSectionHtml(visualReport)}
</body>
</html>`;
}

/** Gộp khối kiểm ảnh KA23 trực tiếp vào trang `report.html` đã sinh bởi KA22 (trước `</body>`, có tính luỹ đẳng). */
export function mergeVisualIntoKa22ReportHtml(ka22Html, visualReport) {
  const startMark = '<!-- ka23-visual-qa:start -->';
  const endMark = '<!-- ka23-visual-qa:end -->';
  const injection = `${startMark}\n${KA23_EMBEDDED_CSS}\n${renderVisualQaSectionHtml(visualReport)}\n${endMark}`;
  const startIdx = ka22Html.indexOf(startMark);
  const endIdx = ka22Html.indexOf(endMark);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return `${ka22Html.slice(0, startIdx)}${injection}${ka22Html.slice(endIdx + endMark.length)}`;
  }
  const closeIdx = ka22Html.lastIndexOf('</body>');
  if (closeIdx === -1) {
    return `${ka22Html}\n${injection}`;
  }
  return `${ka22Html.slice(0, closeIdx)}\n${injection}\n${ka22Html.slice(closeIdx)}`;
}
