#!/usr/bin/env node
/**
 * scripts/avatar-standard-sheet.mjs — Công cụ chụp tờ ảnh chuẩn & đo số liệu avatar VRM (K224)
 * ============================================================================================
 * Công cụ dùng chung cho mọi thẻ 3D theo quyết định `QD-3D-DEP-1312`:
 *   - Nhận đường dẫn tệp `.vrm` qua tham số (`--model <đường-dẫn.vrm>` hoặc tham số vị trí),
 *     tuyệt đối KHÔNG đưa tệp `.vrm` vào repo Git.
 *   - Tái sử dụng máy chủ tĩnh loopback, bộ dò Chrome và bộ tổng hợp FPS từ
 *     `scripts/e2e-ban-thu-ui.mjs` (K218), cùng kỹ thuật chụp đèn app cốc `#327` (KA4).
 *   - Xuất 2 tệp chuẩn trong `--out-dir`:
 *       1. `<prefix>_sheet.png`   — 1 tờ PNG duy nhất gồm:
 *            • Hàng 1: Chính diện (0°), Góc 3/4 (35°), Nghiêng (90°), Cận mặt (0°) dưới đèn `#327`
 *            • Hàng 2: Chuỗi chớp mắt (`0% → 50% → 100% → mở lại 0%`)
 *            • Hàng 3: Chuỗi khẩu hình nói (`sil → aa → oh → ee`)
 *            • Hàng 4: Ba biểu cảm (`happy`, `sad`, `surprised`) + thẻ tóm tắt số đo
 *       2. `<prefix>_metrics.json` — Số đo chuẩn: FPS trên PC (`cup.html`), số tam giác/đỉnh/mesh,
 *          VRAM ước tính (geometry + texture RGBA8/mipmap), bộ đèn `#327`, danh sách biểu cảm.
 *
 * Ví dụ (chạy giống hệt nhau trên macOS và Windows WIN1/WIN2):
 *   node scripts/avatar-standard-sheet.mjs \
 *     --model "/đường/dẫn/toi/avatar.vrm" \
 *     --out-dir "./tmp/avatar-sheet"
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  DEFAULT_VIEWPORT,
  buildStaticServer,
  resolveChromeExecutable,
  sha256Short,
  summarizeFpsSamples,
} from './e2e-ban-thu-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_FPS_SECONDS = 3;
export const DEFAULT_PROFILE = 'pc';
export const DEFAULT_MIN_RAM_GIB = 4.0;
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, '.tmp', 'k224-avatar-standard-sheet');

/**
 * Thông số bộ đèn app cốc `#327` — khớp 1:1 với `liva-ui/src/utils/avatarLighting.ts`
 * (được khóa khớp bằng test đơn vị trong `scripts/avatar-standard-sheet.test.mjs`).
 */
export const CUP_LIGHTING_327 = Object.freeze({
  backgroundHex: '#000000',
  toon: Object.freeze({
    keyIntensity: 2.7,
    ambientIntensity: Math.PI - 2.7,
    keyPosition: Object.freeze([0.5, 1.5, 2]),
  }),
  pbr: Object.freeze({
    ambientIntensity: 0.95,
    hemiIntensity: 0.85,
    hemiGroundColor: 0xd8dee9,
    keyIntensity: 1.75,
    keyColor: 0xfffbf6,
    keyPosition: Object.freeze([0.9, 1.5, 2.4]),
    fillIntensity: 0.7,
    fillColor: 0xf4f7ff,
    fillPosition: Object.freeze([-1.6, 0.5, 1.6]),
    rimIntensity: 0.7,
    rimColor: 0xffffff,
    rimPosition: Object.freeze([0, 2.4, -2.0]),
  }),
});

/** Cấu trúc 4 hàng chuẩn theo `QD-3D-DEP-1312` (15 ô ảnh + 1 thẻ số đo ở ô cuối hàng 4). */
export const STANDARD_SHEET_SECTIONS = Object.freeze([
  Object.freeze({
    id: 'angles',
    title: '1. Bốn góc chuẩn dưới đèn app cốc (#327)',
    tileHeight: 480,
    panels: Object.freeze([
      Object.freeze({ id: 'angle_front', label: 'Chính diện (0°)', sublabel: 'Toàn thân · yaw 0°', kind: 'body', yawDeg: 0 }),
      Object.freeze({ id: 'angle_three_quarter', label: 'Góc 3/4 (35°)', sublabel: 'Toàn thân · yaw 35°', kind: 'body', yawDeg: 35 }),
      Object.freeze({ id: 'angle_side', label: 'Nghiêng (90°)', sublabel: 'Toàn thân · yaw 90°', kind: 'body', yawDeg: 90 }),
      Object.freeze({ id: 'angle_closeup', label: 'Cận mặt (0°)', sublabel: 'Đầu – cổ · trung tính', kind: 'face', yawDeg: 0 }),
    ]),
  }),
  Object.freeze({
    id: 'blink',
    title: '2. Chuỗi khung chớp mắt (blink)',
    tileHeight: 360,
    panels: Object.freeze([
      Object.freeze({ id: 'blink_open', label: 'Mở mắt (0%)', sublabel: 'blink = 0.00', kind: 'face', yawDeg: 0, blinkWeight: 0.0 }),
      Object.freeze({ id: 'blink_mid', label: 'Khép nửa (50%)', sublabel: 'blink = 0.50', kind: 'face', yawDeg: 0, blinkWeight: 0.5 }),
      Object.freeze({ id: 'blink_closed', label: 'Nhắm kín (100%)', sublabel: 'blink = 1.00', kind: 'face', yawDeg: 0, blinkWeight: 1.0 }),
      Object.freeze({ id: 'blink_reopen', label: 'Mở lại (0%)', sublabel: 'Hậu chớp · không kẹt', kind: 'face', yawDeg: 0, blinkWeight: 0.0 }),
    ]),
  }),
  Object.freeze({
    id: 'speak',
    title: '3. Chuỗi khung khẩu hình nói (viseme)',
    tileHeight: 360,
    panels: Object.freeze([
      Object.freeze({ id: 'speak_sil', label: 'Nghỉ (sil)', sublabel: 'Miệng khép tự nhiên', kind: 'face', yawDeg: 0, viseme: null, weight: 0 }),
      Object.freeze({ id: 'speak_aa', label: 'Mở rộng (aa)', sublabel: 'aa = 0.85', kind: 'face', yawDeg: 0, viseme: 'aa', weight: 0.85 }),
      Object.freeze({ id: 'speak_oh', label: 'Môi tròn (oh)', sublabel: 'oh = 0.80', kind: 'face', yawDeg: 0, viseme: 'oh', weight: 0.8 }),
      Object.freeze({ id: 'speak_ee', label: 'Môi ngang (ee)', sublabel: 'ee = 0.75', kind: 'face', yawDeg: 0, viseme: 'ee', weight: 0.75 }),
    ]),
  }),
  Object.freeze({
    id: 'expressions',
    title: '4. Ba biểu cảm chính & Bảng số đo mô hình',
    tileHeight: 360,
    hasMetricsCard: true,
    panels: Object.freeze([
      Object.freeze({ id: 'expr_happy', label: 'Vui (happy)', sublabel: 'intensity = 0.85', kind: 'face', yawDeg: 0, expression: 'happy', weight: 0.85 }),
      Object.freeze({ id: 'expr_sad', label: 'Buồn (sad)', sublabel: 'intensity = 0.85', kind: 'face', yawDeg: 0, expression: 'sad', weight: 0.85 }),
      Object.freeze({ id: 'expr_surprised', label: 'Ngạc nhiên (surprised)', sublabel: 'intensity = 0.85', kind: 'face', yawDeg: 0, expression: 'surprised', weight: 0.85 }),
    ]),
  }),
]);

export const EXPRESSION_CANDIDATES = Object.freeze({
  blink: Object.freeze(['blink', 'Blink']),
  blinkLeft: Object.freeze(['blinkLeft', 'blink_l', 'Blink_L']),
  blinkRight: Object.freeze(['blinkRight', 'blink_r', 'Blink_R']),
  aa: Object.freeze(['aa', 'a', 'A', 'Fcl_MTH_A']),
  oh: Object.freeze(['oh', 'o', 'O', 'Fcl_MTH_O']),
  ee: Object.freeze(['ee', 'e', 'E', 'Fcl_MTH_E']),
  happy: Object.freeze(['happy', 'joy', 'Joy', 'smile', 'Fcl_ALL_Joy']),
  sad: Object.freeze(['sad', 'sorrow', 'Sorrow', 'Fcl_ALL_Sorrow']),
  surprised: Object.freeze(['surprised', 'Surprised', 'shock', 'Fcl_ALL_Surprised', 'relaxed', 'fun', 'Fun']),
});

export function formatUsageText() {
  return [
    'Cách dùng: node scripts/avatar-standard-sheet.mjs --model <đường-dẫn.vrm> [tuỳ chọn]',
    '',
    'Tuỳ chọn:',
    '  --model <file.vrm>      Đường dẫn tệp .vrm cần chụp (bắt buộc; cũng nhận tham số vị trí)',
    '  --out-dir <dir>         Thư mục ghi tệp PNG và JSON (mặc định: .tmp/k224-avatar-standard-sheet)',
    '  --prefix <slug>         Tiền tố tên tệp đầu ra (mặc định: tên tệp .vrm đã làm sạch)',
    '  --label <chuỗi>         Nhãn hiển thị trên tiêu đề tờ ảnh (vd. "Trước — k184" hoặc "Sau — to15")',
    '  --dist <dir>            Thư mục liva-ui/dist dùng để đo FPS thật trên cup.html',
    '  --profile <pc|pi>       Hồ sơ đo FPS trên cup.html (mặc định: pc)',
    '  --fps-seconds <số>      Thời lượng lấy mẫu FPS trên cup.html (mặc định: 3 giây)',
    '  --skip-fps              Bỏ qua bước mở cup.html đo FPS (chỉ chụp 15 khung + đo tam giác/VRAM)',
    '  --chrome <path>         Đường dẫn trình duyệt Chrome/Chromium/Edge tuỳ chọn',
    '  --skip-ram-check        Bỏ qua kiểm tra RAM trống >= 4 GiB',
    '  -h, --help              Hiện hướng dẫn này',
  ].join('\n');
}

/** Làm sạch tên tệp gốc thành tiền tố an toàn trên cả Windows lẫn macOS/Linux. */
export function sanitizeOutputPrefix(rawName) {
  const rawBase = path.basename(String(rawName || 'avatar'));
  const base = rawBase.replace(/\.vrm$/i, '');
  const cleaned = base
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'avatar';
}

/**
 * Phân tích tham số CLI thuần khiết (không chạm đĩa/hệ thống) để kiểm thử đơn vị độc lập.
 */
export function parseCliArgs(argv, env = process.env) {
  const opts = {
    modelPath: env.LIVA_AVATAR_SHEET_MODEL || '',
    outDir: DEFAULT_OUT_DIR,
    prefix: '',
    label: '',
    distDir: path.join(REPO_ROOT, 'liva-ui', 'dist'),
    profile: DEFAULT_PROFILE,
    fpsSeconds: DEFAULT_FPS_SECONDS,
    skipFps: false,
    chromePath: env.LIVA_CHROME_PATH || '',
    skipRamCheck: false,
    help: false,
    errors: [],
  };

  const requireValue = (flag, idx) => {
    if (idx + 1 >= argv.length || String(argv[idx + 1]).startsWith('--')) {
      opts.errors.push(`Thiếu giá trị cho tham số ${flag}`);
      return null;
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--model' || arg === '-m') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.modelPath = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--out-dir' || arg === '-o') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.outDir = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--prefix') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.prefix = sanitizeOutputPrefix(val);
        i += 1;
      }
    } else if (arg === '--label') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.label = val.trim();
        i += 1;
      }
    } else if (arg === '--dist') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.distDir = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--profile') {
      const val = requireValue(arg, i);
      if (val !== null) {
        const norm = val.trim().toLowerCase();
        if (norm !== 'pc' && norm !== 'pi') {
          opts.errors.push(`--profile chỉ nhận 'pc' hoặc 'pi' (nhận '${val}')`);
        } else {
          opts.profile = norm;
        }
        i += 1;
      }
    } else if (arg === '--fps-seconds') {
      const val = requireValue(arg, i);
      if (val !== null) {
        const n = Number(val);
        if (!Number.isFinite(n) || n <= 0 || n > 60) {
          opts.errors.push(`--fps-seconds phải là số dương trong (0, 60] (nhận '${val}')`);
        } else {
          opts.fpsSeconds = n;
        }
        i += 1;
      }
    } else if (arg === '--skip-fps') {
      opts.skipFps = true;
    } else if (arg === '--chrome') {
      const val = requireValue(arg, i);
      if (val !== null) {
        opts.chromePath = val;
        i += 1;
      }
    } else if (arg === '--skip-ram-check') {
      opts.skipRamCheck = true;
    } else if (arg.startsWith('-')) {
      opts.errors.push(`Tham số không hỗ trợ: ${arg}`);
    } else if (!opts.modelPath) {
      opts.modelPath = path.resolve(arg);
    } else {
      opts.errors.push(`Tham số dư thừa không xác định: ${arg}`);
    }
  }

  if (!opts.help) {
    if (!opts.modelPath) {
      opts.errors.push('Thiếu đường dẫn tệp .vrm (truyền --model <đường-dẫn.vrm>).');
    } else if (path.extname(opts.modelPath).toLowerCase() !== '.vrm') {
      opts.errors.push(`Chỉ nhận tệp đuôi .vrm (nhận '${path.basename(opts.modelPath)}').`);
    }
  }

  if (!opts.prefix && opts.modelPath) {
    opts.prefix = sanitizeOutputPrefix(opts.modelPath);
  }

  return opts;
}

/**
 * Đọc lượng RAM khả dụng (bytes) từ đầu ra `vm_stat` trên macOS (gồm free + inactive + speculative)
 * để tránh `os.freemem()` báo sai cực thấp trên macOS.
 */
export function parseDarwinVmStatAvailableBytes(vmStatOutput) {
  if (typeof vmStatOutput !== 'string' || !vmStatOutput.trim()) return null;
  const pageMatch = vmStatOutput.match(/page size of (\d+) bytes/i);
  const pageSize = pageMatch ? Number(pageMatch[1]) : 16384;
  if (!Number.isFinite(pageSize) || pageSize <= 0) return null;

  let pages = 0;
  let foundAny = false;
  for (const key of ['Pages free', 'Pages inactive', 'Pages speculative']) {
    const re = new RegExp(`${key}:\\s+(\\d+)`, 'i');
    const m = vmStatOutput.match(re);
    if (m) {
      pages += Number(m[1]);
      foundAny = true;
    }
  }
  return foundAny ? pages * pageSize : null;
}

/** Đọc RAM khả dụng đa nền tảng (macOS / Linux / Windows). */
export function getAvailableRamGiB(platform = process.platform) {
  try {
    if (platform === 'darwin') {
      const out = execFileSync('vm_stat', { encoding: 'utf8', timeout: 3000 });
      const bytes = parseDarwinVmStatAvailableBytes(out);
      if (bytes !== null) return bytes / 1024 ** 3;
    } else if (platform === 'linux' && fs.existsSync('/proc/meminfo')) {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const m = text.match(/^MemAvailable:\s+(\d+)\s+kB/im);
      if (m) return (Number(m[1]) * 1024) / 1024 ** 3;
    }
  } catch {
    // Rơi về os.freemem()
  }
  return os.freemem() / 1024 ** 3;
}

/**
 * Tìm tên biểu cảm khớp nhất trong danh sách tên biểu cảm của VRM (hỗ trợ cả VRM 1.0 và VRM 0.x).
 */
export function resolveExpressionNames(availableNames, key) {
  const avail = Array.isArray(availableNames) ? availableNames : [];
  const lowerMap = new Map(avail.map((n) => [String(n).toLowerCase(), String(n)]));
  const pickOne = (list) => {
    for (const candidate of list || []) {
      const hit = lowerMap.get(candidate.toLowerCase());
      if (hit) return hit;
    }
    return null;
  };

  if (key === 'blink') {
    const direct = pickOne(EXPRESSION_CANDIDATES.blink);
    if (direct) return [direct];
    const left = pickOne(EXPRESSION_CANDIDATES.blinkLeft);
    const right = pickOne(EXPRESSION_CANDIDATES.blinkRight);
    return [left, right].filter(Boolean);
  }

  const found = pickOne(EXPRESSION_CANDIDATES[key]);
  return found ? [found] : [];
}

/**
 * Tính số tam giác, đỉnh và VRAM ước tính (geometry + texture RGBA8 có mipmap) — hàm thuần
 * dùng được cả ở trình duyệt lẫn test đơn vị Node.
 */
export function computeGeometryAndVramStats({ geometries = [], textures = [] }) {
  let triangles = 0;
  let vertices = 0;
  let geometryBytes = 0;

  for (const g of geometries) {
    if (!g) continue;
    const tri = Number(g.triangles) || 0;
    const vert = Number(g.vertices) || 0;
    const bytes = Number(g.byteLength) || 0;
    triangles += Math.max(0, Math.round(tri));
    vertices += Math.max(0, Math.round(vert));
    geometryBytes += Math.max(0, Math.round(bytes));
  }

  let textureBytes = 0;
  let maxTextureDimension = 0;
  const textureBreakdown = [];

  for (const tex of textures) {
    if (!tex) continue;
    const width = Math.max(0, Math.round(Number(tex.width) || 0));
    const height = Math.max(0, Math.round(Number(tex.height) || 0));
    const hasMipmaps = tex.generateMipmaps !== false;
    const mipFactor = hasMipmaps ? 4 / 3 : 1;
    const bytes = Math.round(width * height * 4 * mipFactor);
    textureBytes += bytes;
    maxTextureDimension = Math.max(maxTextureDimension, width, height);
    textureBreakdown.push({
      name: String(tex.name || 'unnamed'),
      width,
      height,
      mipmaps: hasMipmaps,
      estimatedBytes: bytes,
    });
  }

  const totalBytes = geometryBytes + textureBytes;
  const toMB = (b) => Math.round((b / (1024 * 1024)) * 100) / 100;

  return {
    triangles,
    vertices,
    geometryCount: geometries.length,
    textureCount: textures.length,
    maxTextureDimension,
    vramEstimate: {
      formula: 'geometry_buffers + sum(width * height * 4 * mipFactor) [RGBA8 uncompressed]',
      geometryBytes,
      textureBytes,
      totalBytes,
      geometryMB: toMB(geometryBytes),
      textureMB: toMB(textureBytes),
      totalMB: toMB(totalBytes),
    },
    textures: textureBreakdown,
  };
}

/**
 * Lập bản đồ bố cục tất định cho tờ ảnh PNG chuẩn (4 cột x 4 hàng, 0 chồng lấn, 0 tràn khung).
 */
export function buildStandardSheetPlan({
  sections = STANDARD_SHEET_SECTIONS,
  columns = 4,
  tileWidth = 360,
  pad = 16,
  headerHeight = 104,
  sectionLabelHeight = 32,
  captionHeight = 46,
} = {}) {
  const totalWidth = pad * (columns + 1) + columns * tileWidth;
  let cursorY = headerHeight + pad;
  const plannedSections = [];
  let metricsCardRect = null;

  for (const section of sections) {
    const labelY = cursorY;
    const tilesTop = labelY + sectionLabelHeight;
    const tileH = Number(section.tileHeight) || 360;
    const panels = [];

    for (let i = 0; i < section.panels.length; i++) {
      const panel = section.panels[i];
      const col = i % columns;
      const row = Math.floor(i / columns);
      const x = pad + col * (tileWidth + pad);
      const y = tilesTop + row * (tileH + captionHeight + pad);
      panels.push({
        ...panel,
        col,
        row,
        x,
        y,
        w: tileWidth,
        h: tileH,
        captionY: y + tileH,
        captionH: captionHeight,
      });
    }

    const panelCount = section.panels.length + (section.hasMetricsCard ? 1 : 0);
    const rowsUsed = Math.max(1, Math.ceil(panelCount / columns));

    if (section.hasMetricsCard) {
      const idx = section.panels.length;
      const col = idx % columns;
      const row = Math.floor(idx / columns);
      metricsCardRect = {
        x: pad + col * (tileWidth + pad),
        y: tilesTop + row * (tileH + captionHeight + pad),
        w: tileWidth,
        h: tileH + captionHeight,
      };
    }

    plannedSections.push({
      id: section.id,
      title: section.title,
      labelX: pad,
      labelY,
      labelH: sectionLabelHeight,
      tileHeight: tileH,
      panels,
    });

    cursorY = tilesTop + rowsUsed * (tileH + captionHeight + pad);
  }

  const totalHeight = cursorY + pad;

  return {
    width: totalWidth,
    height: totalHeight,
    columns,
    pad,
    tileWidth,
    headerRect: { x: 0, y: 0, w: totalWidth, h: headerHeight },
    sections: plannedSections,
    metricsCardRect,
  };
}

/**
 * Vẽ tờ ảnh chuẩn lên bất kỳ CanvasRenderingContext2D nào (chạy được cả trong Chromium lẫn
 * test đơn vị Node với mock context).
 */
export async function drawContactSheetOnContext(
  ctx,
  plan,
  { framesById, metrics, title, subtitle, loadImage }
) {
  ctx.fillStyle = '#090d16';
  ctx.fillRect(0, 0, plan.width, plan.height);

  // Header
  ctx.fillStyle = '#111827';
  ctx.fillRect(plan.headerRect.x, plan.headerRect.y, plan.headerRect.w, plan.headerRect.h);
  ctx.fillStyle = '#1f2c42';
  ctx.fillRect(0, plan.headerRect.h - 2, plan.width, 2);

  ctx.fillStyle = '#f1f5ff';
  ctx.font = 'bold 23px "Segoe UI", Arial, sans-serif';
  ctx.fillText(title, plan.pad, 36);

  ctx.fillStyle = '#b6c7e2';
  ctx.font = '15px "Segoe UI", Arial, sans-serif';
  ctx.fillText(subtitle, plan.pad, 64);

  const fpsLine = metrics.pcFps?.skipped
    ? `FPS PC: bỏ qua (--skip-fps)`
    : `FPS PC (${metrics.pcFps?.measuredProfile || 'pc'}): p50=${metrics.pcFps?.fpsP50 ?? 0} (TB=${metrics.pcFps?.fpsMean ?? 0}, min=${metrics.pcFps?.fpsMin ?? 0}, dc=${metrics.pcFps?.drawCallsP50 ?? 0})`;
  const statsBar = `${fpsLine}  |  Tam giác: ${(metrics.geometry?.triangles ?? 0).toLocaleString('en-US')}  |  VRAM ước: ${metrics.vramEstimate?.totalMB ?? 0} MB (geo ${metrics.vramEstimate?.geometryMB ?? 0} + tex ${metrics.vramEstimate?.textureMB ?? 0})  |  Đèn #327: ${metrics.model?.lightRig || 'pbr'}  |  Lỗi console: ${metrics.consoleErrorCount ?? 0}`;
  ctx.fillStyle = (metrics.consoleErrorCount ?? 0) === 0 ? '#7ee787' : '#ff7b72';
  ctx.font = 'bold 14px "Segoe UI", Arial, sans-serif';
  ctx.fillText(statsBar, plan.pad, 90);

  let drawnPanels = 0;

  for (const section of plan.sections) {
    ctx.fillStyle = '#9ec5fe';
    ctx.font = 'bold 16px "Segoe UI", Arial, sans-serif';
    ctx.fillText(section.title, section.labelX, section.labelY + 21);

    for (const panel of section.panels) {
      const frame = framesById[panel.id];
      ctx.fillStyle = '#000000';
      ctx.fillRect(panel.x, panel.y, panel.w, panel.h);

      if (frame && frame.pngBase64 && typeof loadImage === 'function') {
        const img = await loadImage(frame.pngBase64);
        ctx.drawImage(img, panel.x, panel.y, panel.w, panel.h);
        drawnPanels += 1;
      }

      ctx.strokeStyle = '#2d3b54';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(panel.x, panel.y, panel.w, panel.h);

      ctx.fillStyle = '#121926';
      ctx.fillRect(panel.x, panel.captionY, panel.w, panel.captionH);
      ctx.fillStyle = '#eef4ff';
      ctx.font = 'bold 14px "Segoe UI", Arial, sans-serif';
      ctx.fillText(panel.label, panel.x + 10, panel.captionY + 19);

      const note = frame?.note || panel.sublabel || '';
      ctx.fillStyle = frame?.missingExpression ? '#fbbf24' : '#94a9c9';
      ctx.font = '12px "Segoe UI", Arial, sans-serif';
      ctx.fillText(note, panel.x + 10, panel.captionY + 37);
    }
  }

  // Thẻ tóm tắt số đo ở ô cuối hàng 4
  if (plan.metricsCardRect) {
    const r = plan.metricsCardRect;
    ctx.fillStyle = '#101826';
    ctx.fillRect(r.x, r.y, r.w, r.h);
    ctx.strokeStyle = '#3b82f6';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(r.x, r.y, r.w, r.h);

    ctx.fillStyle = '#93c5fd';
    ctx.font = 'bold 16px "Segoe UI", Arial, sans-serif';
    ctx.fillText('Tóm tắt số đo chuẩn (K224)', r.x + 14, r.y + 30);

    const rows = [
      ['Tệp VRM', metrics.model?.file || '—'],
      ['SHA-256 (16)', metrics.model?.sha256Short || '—'],
      ['Phiên bản VRM', metrics.model?.vrmVersion || '—'],
      ['Bộ đèn #327', `${metrics.model?.lightRig || 'pbr'} (PBR ${metrics.model?.materialBreakdown?.pbr ?? 0} / MToon ${metrics.model?.materialBreakdown?.mtoon ?? 0})`],
      ['FPS trên PC', metrics.pcFps?.skipped ? 'Bỏ qua (--skip-fps)' : `p50=${metrics.pcFps?.fpsP50 ?? 0} · TB=${metrics.pcFps?.fpsMean ?? 0} · min=${metrics.pcFps?.fpsMin ?? 0}`],
      ['Draw calls (p50)', metrics.pcFps?.skipped ? `${metrics.geometry?.meshes ?? 0} mesh` : `${metrics.pcFps?.drawCallsP50 ?? 0} (${metrics.geometry?.meshes ?? 0} mesh)`],
      ['Số tam giác', (metrics.geometry?.triangles ?? 0).toLocaleString('en-US')],
      ['Số đỉnh', (metrics.geometry?.vertices ?? 0).toLocaleString('en-US')],
      ['VRAM ước tính', `${metrics.vramEstimate?.totalMB ?? 0} MB`],
      ['  • Hình học', `${metrics.vramEstimate?.geometryMB ?? 0} MB`],
      ['  • Texture', `${metrics.vramEstimate?.textureMB ?? 0} MB (${metrics.vramEstimate?.textureCount ?? 0} tex, max ${metrics.vramEstimate?.maxTextureDimension ?? 0}px)`],
      ['Biểu cảm VRM', `${metrics.expressions?.availableNames?.length ?? 0} tên sẵn có`],
      ['Nền tảng đo', `${metrics.platform || process.platform} / ${metrics.arch || process.arch}`],
    ];

    let rowY = r.y + 58;
    for (const [k, v] of rows) {
      ctx.fillStyle = '#8da4c8';
      ctx.font = '12px "Segoe UI", Arial, sans-serif';
      ctx.fillText(k, r.x + 14, rowY);
      ctx.fillStyle = '#edf3ff';
      ctx.font = 'bold 12px "Segoe UI", Arial, sans-serif';
      const valStr = String(v);
      const clipped = valStr.length > 31 ? `${valStr.slice(0, 30)}…` : valStr;
      ctx.fillText(clipped, r.x + 124, rowY);
      rowY += 25;
    }
  }

  return { drawnPanels, width: plan.width, height: plan.height };
}

/** Kiểm tra header PNG chuẩn (8 byte chữ ký + chunk IHDR chiều rộng/cao). */
export function validatePngBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) {
    return { valid: false, reason: 'Bộ đệm quá ngắn để là PNG hợp lệ' };
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) {
    return { valid: false, reason: 'Sai chữ ký đầu tệp PNG' };
  }
  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType !== 'IHDR') {
    return { valid: false, reason: `Chunk đầu tiên không phải IHDR (${chunkType})` };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) {
    return { valid: false, reason: `Kích thước PNG không hợp lệ (${width}x${height})` };
  }
  return { valid: true, width, height };
}

function resolveThreePackageDirs() {
  const uiRequire = createRequire(path.join(REPO_ROOT, 'liva-ui', 'package.json'));
  const threeEntry = uiRequire.resolve('three');
  const threeDir = path.resolve(path.dirname(threeEntry), '..');
  const threeVrmDir = path.dirname(uiRequire.resolve('@pixiv/three-vrm/package.json'));
  return { threeDir, threeVrmDir };
}

function buildStudioHtml() {
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <title>K224 Avatar Standard Sheet Studio</title>
  <style>
    html, body { margin: 0; padding: 0; background: #000000; overflow: hidden; }
    #stage { display: block; width: 100vw; height: 100vh; }
  </style>
  <script type="importmap">
  {
    "imports": {
      "three": "/__k224/vendor/three/build/three.module.js",
      "three/examples/jsm/": "/__k224/vendor/three/examples/jsm/",
      "@pixiv/three-vrm": "/__k224/vendor/three-vrm/lib/three-vrm.module.js"
    }
  }
  </script>
</head>
<body>
  <canvas id="stage"></canvas>
  <script type="module">
    import * as THREE from 'three';
    import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
    import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

    const LIGHTING = ${JSON.stringify(CUP_LIGHTING_327)};
    const EXPR_CANDIDATES = ${JSON.stringify(EXPRESSION_CANDIDATES)};

    function resolveExprNames(available, key) {
      const lowerMap = new Map(available.map((n) => [n.toLowerCase(), n]));
      const pick = (arr) => {
        for (const c of arr || []) {
          const hit = lowerMap.get(c.toLowerCase());
          if (hit) return hit;
        }
        return null;
      };
      if (key === 'blink') {
        const direct = pick(EXPR_CANDIDATES.blink);
        if (direct) return [direct];
        return [pick(EXPR_CANDIDATES.blinkLeft), pick(EXPR_CANDIDATES.blinkRight)].filter(Boolean);
      }
      const hit = pick(EXPR_CANDIDATES[key]);
      return hit ? [hit] : [];
    }

    function detectLightRig(root) {
      const seen = new Set();
      let mtoon = 0;
      let pbr = 0;
      let other = 0;
      root.traverse((obj) => {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (!m || typeof m !== 'object' || seen.has(m)) continue;
          seen.add(m);
          if (m.isMToonMaterial === true) mtoon += 1;
          else if (m.isMeshStandardMaterial === true || m.isMeshPhysicalMaterial === true) pbr += 1;
          else other += 1;
        }
      });
      const rig = mtoon > 0 && mtoon >= pbr ? 'toon' : 'pbr';
      return { rig, materialBreakdown: { mtoon, pbr, other } };
    }

    function addCupLights327(scene, rig) {
      const toonKey = new THREE.DirectionalLight(0xffffff, LIGHTING.toon.keyIntensity);
      toonKey.position.set(...LIGHTING.toon.keyPosition);
      const toonAmb = new THREE.AmbientLight(0xffffff, LIGHTING.toon.ambientIntensity);
      toonKey.visible = rig === 'toon';
      toonAmb.visible = rig === 'toon';
      scene.add(toonKey, toonAmb);

      const pbrAmb = new THREE.AmbientLight(0xffffff, LIGHTING.pbr.ambientIntensity);
      const pbrHemi = new THREE.HemisphereLight(0xffffff, LIGHTING.pbr.hemiGroundColor, LIGHTING.pbr.hemiIntensity);
      const pbrKey = new THREE.DirectionalLight(LIGHTING.pbr.keyColor, LIGHTING.pbr.keyIntensity);
      pbrKey.position.set(...LIGHTING.pbr.keyPosition);
      const pbrFill = new THREE.DirectionalLight(LIGHTING.pbr.fillColor, LIGHTING.pbr.fillIntensity);
      pbrFill.position.set(...LIGHTING.pbr.fillPosition);
      const pbrRim = new THREE.DirectionalLight(LIGHTING.pbr.rimColor, LIGHTING.pbr.rimIntensity);
      pbrRim.position.set(...LIGHTING.pbr.rimPosition);
      for (const l of [pbrAmb, pbrHemi, pbrKey, pbrFill, pbrRim]) {
        l.visible = rig === 'pbr';
        scene.add(l);
      }
    }

    function applyNaturalArmsPose(vrm) {
      const hum = vrm.humanoid;
      if (!hum) return;
      const getBone = (name) => hum.getNormalizedBoneNode?.(name) || hum.getRawBoneNode?.(name) || null;
      const leftArm = getBone('leftUpperArm');
      const rightArm = getBone('rightUpperArm');
      const leftHand = getBone('leftHand') || getBone('leftLowerArm');
      const rightHand = getBone('rightHand') || getBone('rightLowerArm');

      const dropArm = (arm, hand, angleRad) => {
        if (!arm || !hand) return;
        const posA = new THREE.Vector3();
        const posB = new THREE.Vector3();
        arm.rotation.z = angleRad;
        vrm.update(0);
        vrm.scene.updateMatrixWorld(true);
        hand.getWorldPosition(posA);
        arm.rotation.z = -angleRad;
        vrm.update(0);
        vrm.scene.updateMatrixWorld(true);
        hand.getWorldPosition(posB);
        arm.rotation.z = posA.y <= posB.y ? angleRad : -angleRad;
      };

      dropArm(leftArm, leftHand, 1.08);
      dropArm(rightArm, rightHand, 1.08);
      vrm.update(0);
      vrm.scene.updateMatrixWorld(true);
    }

    function collectSceneStats(root) {
      const seenGeom = new Set();
      const seenTex = new Set();
      const geometries = [];
      const textures = [];
      let meshes = 0;
      let skinnedMeshes = 0;

      const addTexture = (tex, fallbackName) => {
        if (!tex || !tex.isTexture || seenTex.has(tex)) return;
        seenTex.add(tex);
        const img = tex.image;
        const width = img?.naturalWidth || img?.videoWidth || img?.width || 0;
        const height = img?.naturalHeight || img?.videoHeight || img?.height || 0;
        textures.push({
          name: tex.name || fallbackName || 'texture',
          width,
          height,
          generateMipmaps: tex.generateMipmaps !== false,
        });
      };

      root.traverse((obj) => {
        if (obj.isMesh || obj.isSkinnedMesh) {
          meshes += 1;
          if (obj.isSkinnedMesh) skinnedMeshes += 1;
          const geom = obj.geometry;
          if (geom && !seenGeom.has(geom)) {
            seenGeom.add(geom);
            const pos = geom.getAttribute('position');
            const vertCount = pos ? pos.count : 0;
            const triCount = geom.index ? Math.floor(geom.index.count / 3) : Math.floor(vertCount / 3);
            let byteLength = 0;
            if (geom.index?.array) byteLength += geom.index.array.byteLength;
            for (const attr of Object.values(geom.attributes || {})) {
              if (attr?.array) byteLength += attr.array.byteLength;
            }
            for (const morphList of Object.values(geom.morphAttributes || {})) {
              if (Array.isArray(morphList)) {
                for (const ma of morphList) {
                  if (ma?.array) byteLength += ma.array.byteLength;
                }
              }
            }
            geometries.push({ triangles: triCount, vertices: vertCount, byteLength });
          }
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (!mat || typeof mat !== 'object') continue;
            for (const key of Object.keys(mat)) {
              const val = mat[key];
              if (val && val.isTexture) addTexture(val, (mat.name || 'mat') + '.' + key);
            }
            if (mat.uniforms && typeof mat.uniforms === 'object') {
              for (const [uk, uv] of Object.entries(mat.uniforms)) {
                if (uv?.value?.isTexture) addTexture(uv.value, (mat.name || 'mat') + '.' + uk);
              }
            }
          }
        }
      });

      return { meshes, skinnedMeshes, geometries, textures };
    }

    const canvas = document.getElementById('stage');
    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(1);
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.setClearColor(0x000000, 1);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(LIGHTING.backgroundHex);
    const camera = new THREE.PerspectiveCamera(24, 360 / 480, 0.05, 50);

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    window.__K224_STUDIO__ = {
      async loadAndCapture(sections, tileWidth) {
        const gltf = await loader.loadAsync('/__k224/model.vrm');
        const vrm = gltf.userData.vrm;
        if (!vrm) throw new Error('Tệp không chứa đối tượng VRM hợp lệ (userData.vrm rỗng)');

        const metaVersion = vrm.meta?.metaVersion === '1' ? '1.0' : '0.x';
        if (metaVersion === '0.x' && typeof VRMUtils.rotateVRM0 === 'function') {
          VRMUtils.rotateVRM0(vrm);
        }

        scene.add(vrm.scene);
        applyNaturalArmsPose(vrm);

        const { rig, materialBreakdown } = detectLightRig(vrm.scene);
        addCupLights327(scene, rig);

        vrm.scene.updateMatrixWorld(true);
        const bbox = new THREE.Box3().setFromObject(vrm.scene);
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        bbox.getSize(size);
        bbox.getCenter(center);

        const hum = vrm.humanoid;
        const headNode = hum?.getNormalizedBoneNode?.('head') || hum?.getRawBoneNode?.('head');
        const neckNode = hum?.getNormalizedBoneNode?.('neck') || hum?.getRawBoneNode?.('neck');
        const headWorld = new THREE.Vector3(center.x, bbox.max.y - size.y * 0.11, center.z);
        if (headNode) headNode.getWorldPosition(headWorld);
        const neckWorld = new THREE.Vector3(headWorld.x, headWorld.y - size.y * 0.06, headWorld.z);
        if (neckNode) neckNode.getWorldPosition(neckWorld);

        const rawStats = collectSceneStats(vrm.scene);
        const exprManager = vrm.expressionManager;
        const availableNames = exprManager
          ? Array.from(exprManager.expressionMap ? Object.keys(exprManager.expressionMap) : [])
          : [];

        const resetExpressions = () => {
          if (!exprManager) return;
          for (const name of availableNames) {
            exprManager.setValue(name, 0);
          }
          vrm.update(0.016);
        };

        const setCameraForPanel = (panel, width, height) => {
          const fovDeg = panel.kind === 'face' ? 22 : 24;
          camera.fov = fovDeg;
          camera.aspect = width / height;
          camera.updateProjectionMatrix();
          const halfFovRad = THREE.MathUtils.degToRad(fovDeg * 0.5);
          const yawRad = THREE.MathUtils.degToRad(panel.yawDeg || 0);

          let target;
          let dist;
          if (panel.kind === 'face') {
            // Khung cận mặt: lấy từ đỉnh tóc tới phần trên ngực để soi mắt, miệng, biểu cảm
            const headSpan = Math.max(0.24, (bbox.max.y - neckWorld.y) * 1.38);
            const focusY = (bbox.max.y + neckWorld.y) * 0.5 - headSpan * 0.03;
            target = new THREE.Vector3(center.x, focusY, center.z);
            dist = (headSpan * 0.5) / Math.tan(halfFovRad) * 1.16;
          } else {
            // Khung toàn thân chuẩn cốc với biên trên/dưới ~8%
            target = new THREE.Vector3(center.x, center.y, center.z);
            dist = (Math.max(size.y, 1.0) * 0.5) / Math.tan(halfFovRad) * 1.14;
          }

          camera.position.set(
            target.x + Math.sin(yawRad) * dist,
            target.y,
            target.z + Math.cos(yawRad) * dist
          );
          camera.lookAt(target);
          camera.updateMatrixWorld(true);
          return {
            fov: fovDeg,
            pos: camera.position.toArray().map((n) => Math.round(n * 1000) / 1000),
            lookAt: target.toArray().map((n) => Math.round(n * 1000) / 1000),
          };
        };

        const framesById = {};
        const panelReports = [];

        for (const section of sections) {
          const tileH = section.tileHeight || 360;
          renderer.setSize(tileWidth, tileH, false);

          for (const panel of section.panels) {
            resetExpressions();
            const applied = {};
            let missingExpression = false;
            let note = panel.sublabel || '';

            if (typeof panel.blinkWeight === 'number') {
              const names = resolveExprNames(availableNames, 'blink');
              if (names.length === 0) {
                missingExpression = true;
                note = 'Thiếu blendshape blink';
              } else {
                for (const n of names) {
                  exprManager.setValue(n, panel.blinkWeight);
                  applied[n] = panel.blinkWeight;
                }
                note = names.join('+') + ' = ' + panel.blinkWeight.toFixed(2);
              }
            } else if (panel.viseme) {
              const names = resolveExprNames(availableNames, panel.viseme);
              if (names.length === 0) {
                missingExpression = true;
                note = 'Thiếu khẩu hình ' + panel.viseme;
              } else {
                for (const n of names) {
                  exprManager.setValue(n, panel.weight);
                  applied[n] = panel.weight;
                }
                note = names.join('+') + ' = ' + panel.weight.toFixed(2);
              }
            } else if (panel.expression) {
              const names = resolveExprNames(availableNames, panel.expression);
              if (names.length === 0) {
                missingExpression = true;
                note = 'Thiếu biểu cảm ' + panel.expression;
              } else {
                for (const n of names) {
                  exprManager.setValue(n, panel.weight);
                  applied[n] = panel.weight;
                }
                note = names.join('+') + ' = ' + panel.weight.toFixed(2);
              }
            }

            // Gọi 2 nhịp update để springBone và expression ổn định
            vrm.update(0.016);
            vrm.update(0.016);
            const camInfo = setCameraForPanel(panel, tileWidth, tileH);
            renderer.render(scene, camera);

            const dataUrl = canvas.toDataURL('image/png');
            const pngPrefix = 'data:image/png;base64,';
            const pngBase64 = dataUrl.startsWith(pngPrefix) ? dataUrl.slice(pngPrefix.length) : dataUrl;
            framesById[panel.id] = {
              pngBase64,
              note,
              missingExpression,
            };
            panelReports.push({
              id: panel.id,
              sectionId: section.id,
              label: panel.label,
              note,
              camera: camInfo,
              appliedExpressions: applied,
              missingExpression,
            });
          }
        }

        return {
          vrmVersion: metaVersion,
          lightRig: rig,
          materialBreakdown,
          availableExpressions: availableNames.sort(),
          rawStats,
          framesById,
          panelReports,
        };
      },
    };
  </script>
</body>
</html>`;
}

function createExtraStudioHandler({ modelPath, threeDir, threeVrmDir }) {
  const studioHtml = buildStudioHtml();
  const safeThree = path.resolve(threeDir);
  const safeThreeVrm = path.resolve(threeVrmDir);

  const serveFromBase = (res, baseDir, subPath) => {
    const cleanSub = subPath.replace(/^\/+/, '');
    const resolved = path.resolve(baseDir, cleanSub);
    if (!resolved.startsWith(baseDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return true;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime = ext === '.js' || ext === '.mjs' ? 'application/javascript; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(resolved).pipe(res);
    return true;
  };

  return (req, res, reqUrl) => {
    if (reqUrl === '/__k224/studio.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(studioHtml);
      return true;
    }
    if (reqUrl === '/__k224/model.vrm') {
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'no-store' });
      fs.createReadStream(modelPath).pipe(res);
      return true;
    }
    if (reqUrl.startsWith('/__k224/vendor/three/')) {
      return serveFromBase(res, safeThree, reqUrl.slice('/__k224/vendor/three/'.length));
    }
    if (reqUrl.startsWith('/__k224/vendor/three-vrm/')) {
      return serveFromBase(res, safeThreeVrm, reqUrl.slice('/__k224/vendor/three-vrm/'.length));
    }
    return false;
  };
}

async function measurePcFpsInCupApp(browser, { port, profile, fpsSeconds, consoleErrors, pageErrors }) {
  const targetUrl = `http://127.0.0.1:${port}/cup.html?mock=1&fps=1&profile=${encodeURIComponent(profile)}`;
  const page = await browser.newPage({ viewport: DEFAULT_VIEWPORT });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`[cup] ${msg.text()}`);
  });
  page.on('pageerror', (err) => pageErrors.push(`[cup] ${err.message}`));

  await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const m = window.__LIVA_CUP_MOCK__;
      return Boolean(m && m.isModelReady() && m.getFpsSnapshot()?.sampleCount >= 1);
    },
    undefined,
    { timeout: 45_000 }
  );

  // Cho app ổn định 600ms rồi lấy mẫu FPS đều đặn mỗi 200ms
  await page.waitForTimeout(600);
  const samples = [];
  const totalMs = Math.round(fpsSeconds * 1000);
  const stepMs = 200;
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
    await page.waitForTimeout(stepMs);
    const snap = await page.evaluate(() => window.__LIVA_CUP_MOCK__?.getFpsSnapshot() ?? null);
    if (snap && snap.currentFps > 0) samples.push(snap);
  }
  await page.close();

  const summary = summarizeFpsSamples(samples);
  return {
    ...summary,
    measuredProfile: profile,
    durationSeconds: fpsSeconds,
    url: targetUrl,
    skipped: false,
    skipReason: null,
  };
}

async function renderSheetPngInBrowser(browser, { plan, framesById, metrics, title, subtitle }) {
  const page = await browser.newPage({
    viewport: { width: Math.min(plan.width, 1600), height: 1000 },
  });
  await page.setContent(
    `<!doctype html><html><body style="margin:0;background:#090d16"><canvas id="sheet" width="${plan.width}" height="${plan.height}"></canvas></body></html>`
  );

  const drawFnSource = drawContactSheetOnContext.toString();
  const base64 = await page.evaluate(
    async ({ planData, framesData, metricsData, titleText, subtitleText, drawSource }) => {
      const canvas = document.getElementById('sheet');
      const ctx = canvas.getContext('2d');
      const drawFn = new Function(`return (${drawSource});`)();
      const loadImage = (b64) =>
        new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = `data:image/png;base64,${b64}`;
        });
      await drawFn(ctx, planData, {
        framesById: framesData,
        metrics: metricsData,
        title: titleText,
        subtitle: subtitleText,
        loadImage,
      });
      return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    },
    {
      planData: plan,
      framesData: framesById,
      metricsData: metrics,
      titleText: title,
      subtitleText: subtitle,
      drawSource: drawFnSource,
    }
  );

  await page.close();
  return Buffer.from(base64, 'base64');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(formatUsageText());
    return;
  }
  if (opts.errors.length > 0) {
    for (const err of opts.errors) console.error(`[K224] LỖI: ${err}`);
    console.error('\n' + formatUsageText());
    process.exit(1);
  }
  if (!fs.existsSync(opts.modelPath)) {
    console.error(`[K224] LỖI: Không tìm thấy tệp VRM: ${opts.modelPath}`);
    process.exit(1);
  }

  if (!opts.skipRamCheck) {
    const availGiB = getAvailableRamGiB();
    console.log(`[K224] RAM khả dụng = ${availGiB.toFixed(2)} GiB (ngưỡng >= ${DEFAULT_MIN_RAM_GIB.toFixed(1)} GiB)`);
    if (availGiB < DEFAULT_MIN_RAM_GIB) {
      console.error('[K224] LỖI: RAM khả dụng dưới 4 GiB. Dừng để tránh OOM.');
      process.exit(2);
    }
  }

  const cupHtmlPath = path.join(opts.distDir, 'cup.html');
  if (!opts.skipFps && !fs.existsSync(cupHtmlPath)) {
    console.error(
      `[K224] LỖI: Không thấy ${cupHtmlPath} để đo FPS PC. Hãy chạy 'npm run build:ui' trước hoặc truyền '--skip-fps'.`
    );
    process.exit(1);
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const { threeDir, threeVrmDir } = resolveThreePackageDirs();
  const serverStats = { modelRequests: 0, lyraClipRequests: new Set() };
  const server = buildStaticServer({
    distDir: fs.existsSync(opts.distDir) ? opts.distDir : opts.outDir,
    modelPath: opts.modelPath,
    clipsDir: '',
    stats: serverStats,
    extraHandler: createExtraStudioHandler({
      modelPath: opts.modelPath,
      threeDir,
      threeVrmDir,
    }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
  const { chromium } = rootRequire('playwright');
  const executablePath = resolveChromeExecutable(opts.chromePath);
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--no-sandbox'],
  });

  const consoleErrors = [];
  const pageErrors = [];
  const modelSha = sha256Short(opts.modelPath);
  const fileStat = fs.statSync(opts.modelPath);

  console.log(`[K224] Model : ${path.basename(opts.modelPath)} (sha=${modelSha}, ${(fileStat.size / (1024 * 1024)).toFixed(2)} MB)`);

  let pcFps;
  if (opts.skipFps) {
    pcFps = {
      sampleCount: 0,
      fpsP50: 0,
      fpsP05: 0,
      fpsMean: 0,
      fpsMin: 0,
      fpsMax: 0,
      frameTimeP95Ms: 0,
      drawCallsP50: 0,
      measuredProfile: opts.profile,
      durationSeconds: 0,
      url: null,
      skipped: true,
      skipReason: '--skip-fps',
    };
  } else {
    console.log(`[K224] Đo FPS trên cup.html (profile=${opts.profile}, ${opts.fpsSeconds}s)...`);
    pcFps = await measurePcFpsInCupApp(browser, {
      port,
      profile: opts.profile,
      fpsSeconds: opts.fpsSeconds,
      consoleErrors,
      pageErrors,
    });
    console.log(`[K224] FPS PC: p50=${pcFps.fpsP50}, TB=${pcFps.fpsMean}, min=${pcFps.fpsMin}, dc=${pcFps.drawCallsP50}`);
  }

  // Pha 2: Chụp 15 khung chuẩn dưới đèn app cốc #327 + thu thập số đo hình học & VRAM
  const plan = buildStandardSheetPlan();
  const studioPage = await browser.newPage({ viewport: { width: 640, height: 640 } });
  studioPage.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = `[studio] ${msg.text()}`;
      consoleErrors.push(text);
      console.error('[K224]', text);
    }
  });
  studioPage.on('pageerror', (err) => {
    const text = `[studio] ${err.message}`;
    pageErrors.push(text);
    console.error('[K224]', text);
  });

  await studioPage.goto(`http://127.0.0.1:${port}/__k224/studio.html`, { waitUntil: 'domcontentloaded' });
  await studioPage.waitForFunction(() => Boolean(window.__K224_STUDIO__), undefined, { timeout: 20_000 });

  console.log('[K224] Đang chụp 15 khung chuẩn (4 góc + chớp mắt + nói + 3 biểu cảm)...');
  const studioResult = await studioPage.evaluate(
    async ({ sections, tileWidth }) => window.__K224_STUDIO__.loadAndCapture(sections, tileWidth),
    { sections: STANDARD_SHEET_SECTIONS, tileWidth: plan.tileWidth }
  );
  await studioPage.close();

  const geomVram = computeGeometryAndVramStats({
    geometries: studioResult.rawStats.geometries,
    textures: studioResult.rawStats.textures,
  });

  const outPngPath = path.join(opts.outDir, `${opts.prefix}_sheet.png`);
  const outJsonPath = path.join(opts.outDir, `${opts.prefix}_metrics.json`);

  const titleLabel = opts.label ? ` — ${opts.label}` : '';
  const sheetTitle = `Tờ ảnh chuẩn Avatar LIVA (K224 / QD-3D-DEP-1312)${titleLabel}`;
  const sheetSubtitle = `Model: ${path.basename(opts.modelPath)} (sha ${modelSha}, VRM ${studioResult.vrmVersion}, ${(fileStat.size / (1024 * 1024)).toFixed(2)} MB) · Đèn app cốc #327 (${studioResult.lightRig}) · Nền đen #000000`;

  const metrics = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    label: opts.label || null,
    model: {
      file: path.basename(opts.modelPath),
      path: opts.modelPath,
      fileSizeBytes: fileStat.size,
      sha256Short: modelSha,
      vrmVersion: studioResult.vrmVersion,
      lightRig: studioResult.lightRig,
      materialBreakdown: studioResult.materialBreakdown,
      cupHttpRequests: serverStats.modelRequests,
    },
    pcFps,
    geometry: {
      triangles: geomVram.triangles,
      vertices: geomVram.vertices,
      meshes: studioResult.rawStats.meshes,
      skinnedMeshes: studioResult.rawStats.skinnedMeshes,
      uniqueGeometries: geomVram.geometryCount,
    },
    vramEstimate: {
      ...geomVram.vramEstimate,
      textureCount: geomVram.textureCount,
      maxTextureDimension: geomVram.maxTextureDimension,
    },
    textures: geomVram.textures,
    expressions: {
      availableNames: studioResult.availableExpressions,
      resolvedBlink: resolveExpressionNames(studioResult.availableExpressions, 'blink'),
      resolvedSpeak: {
        aa: resolveExpressionNames(studioResult.availableExpressions, 'aa'),
        oh: resolveExpressionNames(studioResult.availableExpressions, 'oh'),
        ee: resolveExpressionNames(studioResult.availableExpressions, 'ee'),
      },
      resolvedExpressions: {
        happy: resolveExpressionNames(studioResult.availableExpressions, 'happy'),
        sad: resolveExpressionNames(studioResult.availableExpressions, 'sad'),
        surprised: resolveExpressionNames(studioResult.availableExpressions, 'surprised'),
      },
    },
    panels: studioResult.panelReports,
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
    consoleErrors,
    pageErrors,
    sheet: {
      pngPath: outPngPath,
      width: plan.width,
      height: plan.height,
      sha256Short: null,
    },
  };

  const pngBuffer = await renderSheetPngInBrowser(browser, {
    plan,
    framesById: studioResult.framesById,
    metrics,
    title: sheetTitle,
    subtitle: sheetSubtitle,
  });

  const pngCheck = validatePngBuffer(pngBuffer);
  if (!pngCheck.valid) {
    throw new Error(`Tờ PNG đầu ra không hợp lệ: ${pngCheck.reason}`);
  }

  fs.writeFileSync(outPngPath, pngBuffer);
  metrics.sheet.sha256Short = sha256Short(outPngPath);
  fs.writeFileSync(outJsonPath, JSON.stringify(metrics, null, 2) + '\n', 'utf8');

  await browser.close();
  server.close();

  console.log(`[K224] Tờ PNG  : ${outPngPath} (${pngCheck.width}x${pngCheck.height}, sha=${metrics.sheet.sha256Short})`);
  console.log(`[K224] Số đo   : ${outJsonPath}`);
  console.log(
    `[K224] TỔNG KẾT: FPS p50=${pcFps.fpsP50} | tam giác=${geomVram.triangles} | VRAM ước=${geomVram.vramEstimate.totalMB} MB | lỗi=${consoleErrors.length + pageErrors.length}`
  );

  if (consoleErrors.length + pageErrors.length > 0) {
    console.error('[K224] FAIL: Phát hiện lỗi console/page trong quá trình chụp.');
    for (const e of [...consoleErrors, ...pageErrors]) console.error('  -', e);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[K224] Lỗi không mong đợi:', err);
    process.exit(1);
  });
}
