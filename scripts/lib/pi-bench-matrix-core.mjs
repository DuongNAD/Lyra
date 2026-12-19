/**
 * scripts/lib/pi-bench-matrix-core.mjs — Lõi thuần khiết cho bộ đo Pi 5 một lệnh (KA20)
 * ====================================================================================
 * Không phụ thuộc trình duyệt hay mạng để kiểm thử đơn vị tất định bằng `node --test`.
 * Bao phủ đủ 4 phần yêu cầu của KA20 (`pool_2026-12-14_3d.md` Phần 2–5):
 *   - Phần 2: Ma trận model × AA × scale × khung (full/bust) × nhép môi (rms/phoneme),
 *             cổng 1–3, dừng cứng ở 80 °C, `--resume` nguyên tử, tự đề xuất cấu hình thắng.
 *   - Phần 3: Tóm tắt gộp lớp kiểm avatar tự động (KA22 số + KA23 ảnh) vào chung báo cáo.
 *   - Phần 4: Bài kiểm nạp lại trang 10 lần (`reload-10x`) bắt lỗi rò GPU/worker (`KA24`).
 *   - Phần 5: Ma trận chốt trần khung & MSAA (`ka25-matrix`: `maxfps ∈ {30,50} × aa ∈ {msaa,off}`,
 *             khởi động lại Chromium + xoá `Default/Cache`, kiểm model thật bằng drawCalls,
 *             chạy bền 10 phút kèm 2 nhân CPU 100%, ghi nhiệt mỗi 30 s, thắng khi ≤ 75 °C).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const KA20_SCHEMA_VERSION = 'ka20-v1';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const DEFAULT_THERMAL_STOP_C = 80.0;
export const DEFAULT_THERMAL_PASS_C = 75.0;
export const MAX_ALLOWED_THERMAL_STOP_C = 85.0;

export const GATE1_MAX_P95_MS = 33.0;
export const GATE2_MIN_FPS_30 = 24.5;
export const GATE2_MAX_P95_MS_30 = 42.0;
export const GATE2_MIN_FPS_50 = 48.0;
export const GATE2_MAX_P95_MS_50 = 24.0;
export const RELOAD_DRIFT_MAX_PCT = 10.0;

export const ALLOWED_PRESETS = Object.freeze(['staged', 'ka25-matrix', 'cartesian']);
export const ALLOWED_AA_MODES = Object.freeze(['off', 'msaa', 'fxaa']);
export const ALLOWED_SCALES = Object.freeze([1, 0.85, 0.75]);
export const ALLOWED_FRAMES = Object.freeze(['full', 'bust']);
export const ALLOWED_LIPSYNC_MODES = Object.freeze(['rms', 'phoneme']);
export const ALLOWED_MAX_FPS = Object.freeze([25, 30, 50, 60]);

export const DEFAULT_MODELS = Object.freeze([
  Object.freeze({
    id: 'to15',
    label: 'Bellatrix 0.2.3 to15',
    file: 'bellatrix-0.2.3-mieng-to15.vrm',
  }),
  Object.freeze({
    id: 'k184',
    label: 'Bellatrix 0.2.0 k184',
    file: 'bellatrix-0.2.0-k184.vrm',
  }),
  Object.freeze({
    id: 'ka10-1k-pi',
    label: 'KA10 1K-Pi',
    file: 'lyra-thay-do-ka10-1k-pi.vrm',
  }),
]);

export function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

export function percentile(values, p) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (clean.length === 0) return null;
  clean.sort((a, b) => a - b);
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((p / 100) * clean.length) - 1));
  return round2(clean[idx]);
}

/** Kiểm tra endpoint CDP chỉ trỏ loopback để tuyệt đối không mở/gọi cổng gỡ lỗi ra LAN. */
export function validateLoopbackUrl(rawUrl, flagName = '--cdp') {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error(`${flagName} không phải URL hợp lệ: '${rawUrl}'`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`${flagName} chỉ hỗ trợ http/https/ws/wss (nhận '${parsed.protocol}')`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `${flagName} bắt buộc trỏ về loopback (127.0.0.1 / localhost / ::1), từ chối '${parsed.hostname}'`,
    );
  }
  return parsed.toString().replace(/\/$/, '');
}

/** Kiểm tra mục tiêu SSH dạng `user@host` hoặc `host`, cấm ký tự điều khiển shell. */
export function validateSshTarget(rawTarget) {
  const target = String(rawTarget ?? '').trim();
  if (!target || target.startsWith('-')) {
    throw new Error(`--pi-host không hợp lệ: '${rawTarget}'`);
  }
  if (!/^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._:-]+)?$/.test(target)) {
    throw new Error(
      `--pi-host chứa ký tự không được phép (chỉ nhận user@host an toàn): '${rawTarget}'`,
    );
  }
  return target;
}

/** Kiểm tra tên tệp model trên Pi (chỉ 1 đoạn tên tệp, không có dấu ngăn cách thư mục hay ký tự shell). */
export function validateModelFilename(rawFile) {
  const name = String(rawFile ?? '').trim();
  if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
    throw new Error(`Tên tệp model không hợp lệ (cấm đường dẫn tương đối): '${rawFile}'`);
  }
  if (!/^[A-Za-z0-9._-]+\.vrm$/i.test(name)) {
    throw new Error(`Tên tệp model phải khớp ^[A-Za-z0-9._-]+\\.vrm$ (nhận '${rawFile}')`);
  }
  return name;
}

/** Kiểm tra đường dẫn POSIX trên Pi (không có khoảng trắng hay ký tự shell). */
export function validatePiPosixPath(rawPath, flagName) {
  const value = String(rawPath ?? '').trim();
  if (!value.startsWith('/') || value.includes('..') || !/^\/[A-Za-z0-9._/-]+$/.test(value)) {
    throw new Error(`${flagName} phải là đường dẫn tuyệt đối POSIX an toàn trên Pi (nhận '${rawPath}')`);
  }
  return value;
}

/**
 * KA75 (N82 phần 2–3): tên tệp đích trên trang Cốc phải đi theo cùng nguồn với app.
 * Bộ đo chép model cần đo vào đúng tên app nạp đầu tiên (`BELLATRIX_VRM_FILENAME` trong
 * `avatarDefaultModel.ts`), và mỗi ô kiểm lại tệp đích + model trang báo đã nạp.
 */
export const APP_DEFAULT_MODEL_SOURCE = 'liva-ui/src/utils/avatarDefaultModel.ts';
export const MODEL_MISMATCH_STATUS = 'model_mismatch';
export const MODEL_MISMATCH_LABEL = 'FAIL model-mismatch';
export const MODEL_LOADED_LOG_MARKER = 'Model loaded successfully';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

/** Đọc hằng `BELLATRIX_VRM_FILENAME` từ mã nguồn app. Không thấy hằng thì ném lỗi, không lùi về tên cứng. */
export function parseAppDefaultModelFilename(sourceText, sourceLabel = APP_DEFAULT_MODEL_SOURCE) {
  const match = /export\s+const\s+BELLATRIX_VRM_FILENAME\s*(?::\s*string\s*)?=\s*(['"`])([^'"`\r\n]+)\1/.exec(
    String(sourceText ?? ''),
  );
  if (!match) {
    throw new Error(
      `Không tìm thấy hằng BELLATRIX_VRM_FILENAME trong ${sourceLabel}; bộ đo dừng, không lùi về tên model cứng.`,
    );
  }
  return validateModelFilename(match[2]);
}

/** Đọc tên tệp model đích của app từ `<rootDir>/liva-ui/src/utils/avatarDefaultModel.ts` (chỉ đọc). */
export function resolveAppDefaultModelFilename(rootDir) {
  const sourcePath = path.join(rootDir, APP_DEFAULT_MODEL_SOURCE);
  let text;
  try {
    text = fs.readFileSync(sourcePath, 'utf8');
  } catch (err) {
    throw new Error(
      `Không đọc được ${sourcePath} để lấy tên model đích của app: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return parseAppDefaultModelFilename(text, sourcePath);
}

/** Lệnh shell chạy trên Pi: chép model vào tên đích của app rồi in SHA-256 của nguồn và đích. */
export function buildPiModelSwapCommand({ piBenchDir, modelFile, targetFilename }) {
  const dir = validatePiPosixPath(piBenchDir, '--pi-bench-dir');
  const src = `${dir}/models/${validateModelFilename(modelFile)}`;
  const dst = `${dir}/web/models/vrm/${validateModelFilename(targetFilename)}`;
  return { src, dst, command: `cp -- "${src}" "${dst}" && sha256sum -- "${src}" "${dst}"` };
}

/** Đọc output `sha256sum` thành bảng đường dẫn → SHA-256 (chữ thường). */
export function parseSha256SumOutput(rawOutput) {
  const out = new Map();
  for (const line of String(rawOutput ?? '').split(/\r?\n/)) {
    const m = /^\\?([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m) out.set(m[2].trim(), m[1].toLowerCase());
  }
  return out;
}

/** Lấy `modelPath` từ đối số log `[VRMEngine] Model loaded successfully { modelPath }` (giá trị đã chuyển JSON). */
export function extractLoadedModelPath(logValues) {
  if (!Array.isArray(logValues)) return null;
  const hasMarker = logValues.some((v) => typeof v === 'string' && v.includes(MODEL_LOADED_LOG_MARKER));
  if (!hasMarker) return null;
  for (const v of logValues) {
    if (v && typeof v === 'object' && typeof v.modelPath === 'string' && v.modelPath.trim()) {
      return v.modelPath.trim();
    }
  }
  return null;
}

function urlPathBasename(rawPath) {
  const clean = String(rawPath).split(/[?#]/, 1)[0].replace(/\\/g, '/');
  return clean.slice(clean.lastIndexOf('/') + 1);
}

/**
 * So tệp đích với model trang báo đã nạp. Không khớp thì ô ghi `FAIL model-mismatch`, không ghi FPS.
 * - tệp đích phải có SHA-256 sau khi chép và trùng SHA-256 của tệp model nguồn của ô;
 * - trang phải báo đã nạp đúng tên tệp đích (không phải một ứng viên lùi như `Liva.vrm`).
 */
export function evaluateModelIdentity({
  targetFilename,
  sourceSha256 = null,
  targetSha256 = null,
  loadedModelPath = null,
} = {}) {
  const expectedFilename = validateModelFilename(targetFilename);
  const reasons = [];
  if (!targetSha256 || !SHA256_HEX_RE.test(targetSha256)) {
    reasons.push('thiếu SHA-256 của tệp đích sau khi chép');
  } else if (!sourceSha256 || !SHA256_HEX_RE.test(sourceSha256)) {
    reasons.push('thiếu SHA-256 của tệp model nguồn cần đo');
  } else if (sourceSha256.toLowerCase() !== targetSha256.toLowerCase()) {
    reasons.push(
      `SHA-256 tệp đích ${targetSha256.slice(0, 8)} khác tệp nguồn ${sourceSha256.slice(0, 8)}`,
    );
  }
  if (!loadedModelPath) {
    reasons.push(`trang không báo đã nạp model (không thấy log "${MODEL_LOADED_LOG_MARKER}")`);
  } else if (urlPathBasename(loadedModelPath) !== expectedFilename) {
    reasons.push(`trang nạp ${loadedModelPath}, không phải tệp đích ${expectedFilename}`);
  }
  return {
    ok: reasons.length === 0,
    expectedFilename,
    loadedModelPath: loadedModelPath ?? null,
    targetSha256: targetSha256 ? targetSha256.toLowerCase() : null,
    sourceSha256: sourceSha256 ? sourceSha256.toLowerCase() : null,
    reasons,
  };
}

function parsePositiveInt(raw, flag, min, max) {
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`${flag} phải là số nguyên trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${flag} phải nằm trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  return n;
}

function parseNumberInRange(raw, flag, min, max) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new Error(`${flag} phải là số trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  return n;
}

function parseCsvSubset(raw, allowed, flag, transform = (v) => v) {
  const items = String(raw)
    .split(',')
    .map((s) => transform(s.trim()))
    .filter((v) => v !== '' && !Number.isNaN(v));
  if (items.length === 0) {
    throw new Error(`${flag} không được để trống`);
  }
  const unique = [];
  for (const item of items) {
    if (!allowed.includes(item)) {
      throw new Error(`${flag} không hỗ trợ '${item}' (chỉ nhận: ${allowed.join(', ')})`);
    }
    if (!unique.includes(item)) unique.push(item);
  }
  return unique;
}

/**
 * Phân tích danh sách model `--models`:
 * Hỗ trợ dạng `id=file.vrm` hoặc `id=C:\path\to\model.vrm` (dry-run cục bộ) hoặc mã ngắn `to15,k184,ka10-1k-pi`.
 */
export function parseModelSpecs(raw, { allowLocalPaths = false } = {}) {
  const byId = new Map(DEFAULT_MODELS.map((m) => [m.id, m]));
  const parts = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error('--models không được để trống');
  }

  const out = [];
  const seen = new Set();
  for (const part of parts) {
    let spec;
    const eq = part.indexOf('=');
    if (eq > 0) {
      const id = part.slice(0, eq).trim();
      const target = part.slice(eq + 1).trim();
      if (!/^[A-Za-z0-9._-]+$/.test(id)) {
        throw new Error(`Mã model không hợp lệ trong --models: '${id}'`);
      }
      if (allowLocalPaths) {
        if (!target.toLowerCase().endsWith('.vrm')) {
          throw new Error(`Đường dẫn model cục bộ phải có đuôi .vrm: '${target}'`);
        }
        spec = {
          id,
          label: `${id} (${path.basename(target)})`,
          file: path.basename(target),
          localPath: target,
        };
      } else {
        const cleanFile = validateModelFilename(target);
        spec = { id, label: `${id} (${cleanFile})`, file: cleanFile, localPath: null };
      }
    } else if (byId.has(part)) {
      const preset = byId.get(part);
      spec = { ...preset, localPath: null };
    } else if (part === 'ka2-1k-pi') {
      spec = {
        id: 'ka2-1k-pi',
        label: 'KA2 1K-Pi',
        file: 'lyra-thay-do-ka2-1k-pi.vrm',
        localPath: null,
      };
    } else {
      throw new Error(
        `Không nhận diện được mã model '${part}'. Dùng to15, k184, ka10-1k-pi, ka2-1k-pi hoặc dạng ma=ten-tep.vrm`,
      );
    }

    if (!seen.has(spec.id)) {
      seen.add(spec.id);
      out.push(spec);
    }
  }
  return out;
}

export function parseCliArgs(argv, rootDir = process.cwd()) {
  let cellSecondsExplicit = false;
  let gate2SecondsExplicit = false;
  let soakMinutesExplicit = false;
  let soakSecondsExplicit = false;
  let hzExplicit = false;
  let rawModels = null;

  const opts = {
    help: false,
    dryRun: false,
    preset: 'staged',
    cdp: 'http://127.0.0.1:9222',
    cupBaseUrl: 'http://127.0.0.1:9555/cup.html',
    piHost: null,
    piBenchDir: '/tmp/td11-bench',
    piSoakScript: '/tmp/td11-bench/soak.sh',
    webDir: path.join(rootDir, 'liva-ui', 'dist'),
    workDir: path.join(rootDir, '.tmp', 'ka20-pi-bench'),
    outReport: path.join(rootDir, '.tmp', 'ka20-pi-bench', 'liva-case_K232_PI_report.md'),
    resume: false,
    models: DEFAULT_MODELS.map((m) => ({ ...m, localPath: null })),
    aaModes: [...ALLOWED_AA_MODES],
    scales: [...ALLOWED_SCALES],
    frames: [...ALLOWED_FRAMES],
    lipsyncModes: [...ALLOWED_LIPSYNC_MODES],
    maxFpsList: [30, 50],
    hz: 50,
    cellSeconds: 60,
    gate2Seconds: 180,
    soakMinutes: 30,
    ka25SoakSeconds: 600,
    thermalSampleSec: 30,
    thermalStopC: DEFAULT_THERMAL_STOP_C,
    thermalPassC: DEFAULT_THERMAL_PASS_C,
    cpuStress: 2,
    reloadCount: 10,
    reloadTraceSeconds: 12,
    skipReload: false,
    skipSoak: false,
    withAvatarQa: false,
    avatarQaGoldenDir: null,
    chromePath: null,
    width: 810,
    height: 1800,
  };

  const readVal = (idx, flag) => {
    const v = argv[idx + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new Error(`Thiếu giá trị cho ${flag}`);
    }
    return v;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--resume') {
      opts.resume = true;
    } else if (arg === '--skip-reload') {
      opts.skipReload = true;
    } else if (arg === '--skip-soak') {
      opts.skipSoak = true;
    } else if (arg === '--with-avatar-qa') {
      opts.withAvatarQa = true;
    } else if (arg === '--skip-avatar-qa') {
      opts.withAvatarQa = false;
    } else if (arg === '--preset' || arg.startsWith('--preset=')) {
      const val = arg === '--preset' ? readVal(i, arg) : arg.slice('--preset='.length);
      if (arg === '--preset') i += 1;
      if (!ALLOWED_PRESETS.includes(val)) {
        throw new Error(`--preset chỉ nhận ${ALLOWED_PRESETS.join(' | ')} (nhận '${val}')`);
      }
      opts.preset = val;
    } else if (arg === '--cdp' || arg.startsWith('--cdp=')) {
      const val = arg === '--cdp' ? readVal(i, arg) : arg.slice('--cdp='.length);
      if (arg === '--cdp') i += 1;
      opts.cdp = validateLoopbackUrl(val, '--cdp');
    } else if (arg === '--cup-url' || arg.startsWith('--cup-url=')) {
      const val = arg === '--cup-url' ? readVal(i, arg) : arg.slice('--cup-url='.length);
      if (arg === '--cup-url') i += 1;
      opts.cupBaseUrl = validateLoopbackUrl(val, '--cup-url');
    } else if (arg === '--pi-host' || arg.startsWith('--pi-host=')) {
      const val = arg === '--pi-host' ? readVal(i, arg) : arg.slice('--pi-host='.length);
      if (arg === '--pi-host') i += 1;
      opts.piHost = validateSshTarget(val);
    } else if (arg === '--pi-bench-dir' || arg.startsWith('--pi-bench-dir=')) {
      const val = arg === '--pi-bench-dir' ? readVal(i, arg) : arg.slice('--pi-bench-dir='.length);
      if (arg === '--pi-bench-dir') i += 1;
      opts.piBenchDir = validatePiPosixPath(val, '--pi-bench-dir');
    } else if (arg === '--pi-soak-script' || arg.startsWith('--pi-soak-script=')) {
      const val = arg === '--pi-soak-script' ? readVal(i, arg) : arg.slice('--pi-soak-script='.length);
      if (arg === '--pi-soak-script') i += 1;
      opts.piSoakScript = validatePiPosixPath(val, '--pi-soak-script');
    } else if (arg === '--web-dir' || arg.startsWith('--web-dir=')) {
      const val = arg === '--web-dir' ? readVal(i, arg) : arg.slice('--web-dir='.length);
      if (arg === '--web-dir') i += 1;
      opts.webDir = path.resolve(rootDir, val);
    } else if (arg === '--work-dir' || arg.startsWith('--work-dir=')) {
      const val = arg === '--work-dir' ? readVal(i, arg) : arg.slice('--work-dir='.length);
      if (arg === '--work-dir') i += 1;
      opts.workDir = path.resolve(rootDir, val);
    } else if (arg === '--out-report' || arg.startsWith('--out-report=')) {
      const val = arg === '--out-report' ? readVal(i, arg) : arg.slice('--out-report='.length);
      if (arg === '--out-report') i += 1;
      opts.outReport = path.resolve(rootDir, val);
    } else if (arg === '--models' || arg.startsWith('--models=')) {
      rawModels = arg === '--models' ? readVal(i, arg) : arg.slice('--models='.length);
      if (arg === '--models') i += 1;
    } else if (arg === '--aa' || arg.startsWith('--aa=')) {
      const val = arg === '--aa' ? readVal(i, arg) : arg.slice('--aa='.length);
      if (arg === '--aa') i += 1;
      opts.aaModes = parseCsvSubset(val, ALLOWED_AA_MODES, '--aa', (s) => s.toLowerCase());
    } else if (arg === '--scale' || arg.startsWith('--scale=')) {
      const val = arg === '--scale' ? readVal(i, arg) : arg.slice('--scale='.length);
      if (arg === '--scale') i += 1;
      opts.scales = parseCsvSubset(val, ALLOWED_SCALES, '--scale', (s) => Number(s));
    } else if (arg === '--frame' || arg.startsWith('--frame=')) {
      const val = arg === '--frame' ? readVal(i, arg) : arg.slice('--frame='.length);
      if (arg === '--frame') i += 1;
      opts.frames = parseCsvSubset(val, ALLOWED_FRAMES, '--frame', (s) => s.toLowerCase());
    } else if (arg === '--lipsync' || arg.startsWith('--lipsync=')) {
      const val = arg === '--lipsync' ? readVal(i, arg) : arg.slice('--lipsync='.length);
      if (arg === '--lipsync') i += 1;
      opts.lipsyncModes = parseCsvSubset(val, ALLOWED_LIPSYNC_MODES, '--lipsync', (s) => s.toLowerCase());
    } else if (arg === '--maxfps' || arg.startsWith('--maxfps=')) {
      const val = arg === '--maxfps' ? readVal(i, arg) : arg.slice('--maxfps='.length);
      if (arg === '--maxfps') i += 1;
      opts.maxFpsList = parseCsvSubset(val, ALLOWED_MAX_FPS, '--maxfps', (s) => Number(s));
    } else if (arg === '--hz' || arg.startsWith('--hz=')) {
      const val = arg === '--hz' ? readVal(i, arg) : arg.slice('--hz='.length);
      if (arg === '--hz') i += 1;
      opts.hz = parseNumberInRange(val, '--hz', 20, 240);
      hzExplicit = true;
    } else if (arg === '--cell-seconds' || arg.startsWith('--cell-seconds=')) {
      const val = arg === '--cell-seconds' ? readVal(i, arg) : arg.slice('--cell-seconds='.length);
      if (arg === '--cell-seconds') i += 1;
      opts.cellSeconds = parsePositiveInt(val, '--cell-seconds', 1, 3600);
      cellSecondsExplicit = true;
    } else if (arg === '--gate2-seconds' || arg.startsWith('--gate2-seconds=')) {
      const val = arg === '--gate2-seconds' ? readVal(i, arg) : arg.slice('--gate2-seconds='.length);
      if (arg === '--gate2-seconds') i += 1;
      opts.gate2Seconds = parsePositiveInt(val, '--gate2-seconds', 1, 3600);
      gate2SecondsExplicit = true;
    } else if (arg === '--soak-minutes' || arg.startsWith('--soak-minutes=')) {
      const val = arg === '--soak-minutes' ? readVal(i, arg) : arg.slice('--soak-minutes='.length);
      if (arg === '--soak-minutes') i += 1;
      opts.soakMinutes = parsePositiveInt(val, '--soak-minutes', 1, 240);
      soakMinutesExplicit = true;
    } else if (arg === '--soak-seconds' || arg.startsWith('--soak-seconds=')) {
      const val = arg === '--soak-seconds' ? readVal(i, arg) : arg.slice('--soak-seconds='.length);
      if (arg === '--soak-seconds') i += 1;
      opts.ka25SoakSeconds = parsePositiveInt(val, '--soak-seconds', 2, 7200);
      soakSecondsExplicit = true;
    } else if (arg === '--thermal-stop-c' || arg.startsWith('--thermal-stop-c=')) {
      const val = arg === '--thermal-stop-c' ? readVal(i, arg) : arg.slice('--thermal-stop-c='.length);
      if (arg === '--thermal-stop-c') i += 1;
      opts.thermalStopC = parseNumberInRange(val, '--thermal-stop-c', 55, MAX_ALLOWED_THERMAL_STOP_C);
    } else if (arg === '--thermal-pass-c' || arg.startsWith('--thermal-pass-c=')) {
      const val = arg === '--thermal-pass-c' ? readVal(i, arg) : arg.slice('--thermal-pass-c='.length);
      if (arg === '--thermal-pass-c') i += 1;
      opts.thermalPassC = parseNumberInRange(val, '--thermal-pass-c', 50, 80);
    } else if (arg === '--cpu-stress' || arg.startsWith('--cpu-stress=')) {
      const val = arg === '--cpu-stress' ? readVal(i, arg) : arg.slice('--cpu-stress='.length);
      if (arg === '--cpu-stress') i += 1;
      opts.cpuStress = parsePositiveInt(val, '--cpu-stress', 0, 8);
    } else if (arg === '--reload-test' || arg.startsWith('--reload-test=')) {
      const val = arg === '--reload-test' ? readVal(i, arg) : arg.slice('--reload-test='.length);
      if (arg === '--reload-test') i += 1;
      opts.reloadCount = parsePositiveInt(val, '--reload-test', 0, 50);
      if (opts.reloadCount === 0) opts.skipReload = true;
    } else if (arg === '--reload-seconds' || arg.startsWith('--reload-seconds=')) {
      const val = arg === '--reload-seconds' ? readVal(i, arg) : arg.slice('--reload-seconds='.length);
      if (arg === '--reload-seconds') i += 1;
      opts.reloadTraceSeconds = parsePositiveInt(val, '--reload-seconds', 1, 120);
    } else if (arg === '--avatar-qa-golden-dir' || arg.startsWith('--avatar-qa-golden-dir=')) {
      const val = arg === '--avatar-qa-golden-dir' ? readVal(i, arg) : arg.slice('--avatar-qa-golden-dir='.length);
      if (arg === '--avatar-qa-golden-dir') i += 1;
      opts.avatarQaGoldenDir = path.resolve(rootDir, val);
    } else if (arg === '--chrome' || arg.startsWith('--chrome=')) {
      const val = arg === '--chrome' ? readVal(i, arg) : arg.slice('--chrome='.length);
      if (arg === '--chrome') i += 1;
      opts.chromePath = path.resolve(rootDir, val);
    } else if (arg === '--width' || arg.startsWith('--width=')) {
      const val = arg === '--width' ? readVal(i, arg) : arg.slice('--width='.length);
      if (arg === '--width') i += 1;
      opts.width = parsePositiveInt(val, '--width', 240, 4096);
    } else if (arg === '--height' || arg.startsWith('--height=')) {
      const val = arg === '--height' ? readVal(i, arg) : arg.slice('--height='.length);
      if (arg === '--height') i += 1;
      opts.height = parsePositiveInt(val, '--height', 320, 4096);
    } else {
      throw new Error(`Tham số không hỗ trợ: ${arg}`);
    }
  }

  if (opts.thermalPassC >= opts.thermalStopC) {
    throw new Error(
      `--thermal-pass-c (${opts.thermalPassC} °C) phải nhỏ hơn --thermal-stop-c (${opts.thermalStopC} °C)`,
    );
  }

  if (rawModels !== null) {
    opts.models = parseModelSpecs(rawModels, { allowLocalPaths: opts.dryRun });
  }

  if (opts.dryRun) {
    if (!cellSecondsExplicit) opts.cellSeconds = 3;
    if (!gate2SecondsExplicit) opts.gate2Seconds = 4;
    if (!soakMinutesExplicit) opts.soakMinutes = 1;
    if (!soakSecondsExplicit) opts.ka25SoakSeconds = 4;
    if (!hzExplicit) opts.hz = 60;
    if (opts.reloadTraceSeconds === 12) opts.reloadTraceSeconds = 2;
  }

  return opts;
}

/** Tạo chuỗi query hợp lệ cho `cup.html` khớp hợp đồng `cupRenderProfile.ts` (K202/KA12/KA13/KA25). */
export function buildCupQueryString(cell) {
  const params = new URLSearchParams();
  params.set('profile', cell.profile || 'pi');
  params.set('aa', cell.aa);
  params.set('scale', String(cell.scale));
  if (cell.maxfps) {
    params.set('maxfps', String(cell.maxfps));
  }
  if (cell.frame && cell.frame !== 'full') {
    params.set('frame', cell.frame);
  }
  if (cell.lipsync) {
    params.set('lipsync', cell.lipsync);
  }
  params.set('mock', '1');
  params.set('fps', '1');
  if (cell.fpswin) {
    params.set('fpswin', String(cell.fpswin));
  }
  return params.toString();
}

function formatScaleSlug(scale) {
  return String(scale).replace('.', '');
}

function makeCell({
  stage,
  model,
  profile = 'pi',
  aa,
  scale,
  frame = 'full',
  lipsync = 'phoneme',
  maxfps = 30,
  seconds = 60,
  freshBrowser = false,
  cpuStress = 0,
  fpswin = null,
}) {
  const slug = [
    stage,
    model.id,
    aa,
    `s${formatScaleSlug(scale)}`,
    frame,
    lipsync,
    maxfps ? `fps${maxfps}` : 'fpsdef',
  ].join('_');

  const cell = {
    id: slug,
    stage,
    modelId: model.id,
    modelLabel: model.label,
    modelFile: model.file,
    modelLocalPath: model.localPath || null,
    profile,
    aa,
    scale,
    frame,
    lipsync,
    maxfps,
    seconds,
    freshBrowser,
    cpuStress,
    fpswin,
  };
  return {
    ...cell,
    query: buildCupQueryString(cell),
  };
}

/**
 * Xây danh sách ô ma trận theo preset:
 * - `staged`: bám `liva-case_PI_SAN_SANG_1412.md` §3 + `KA20` (~75 phút trên Pi thật):
 *     + Stage 1 (Bảng 6.2A): mọi model × `aa` tại `scale=0.75, frame=full, lipsync=phoneme`
 *     + Stage 2 (Bảng 6.2B): mọi model × `scale ∈ {1, 0.85}` tại `aa=off, frame=full, lipsync=phoneme`
 *     + Stage 3 (Bảng 6.2C): model chính (`to15` + model cuối như `ka10-1k-pi`) × khung `bust` & `lipsync=rms`
 * - `ka25-matrix`: Phần 5 (`pool_2026-12-14_3d.md`):
 *     + `maxfps ∈ {30, 50}` × `aa ∈ {msaa, off}` tại `scale=0.75`, `profile=pi`,
 *       khởi động lại Chromium + xoá Cache từng ô, chạy bền 10 phút + 2 nhân CPU 100%.
 * - `cartesian`: Tích Descartes đầy đủ mọi trục được chọn.
 */
export function buildMatrixCells(opts) {
  const cells = [];
  const seen = new Set();
  const pushUnique = (cell) => {
    if (!seen.has(cell.id)) {
      seen.add(cell.id);
      cells.push(cell);
    }
  };

  if (opts.preset === 'ka25-matrix') {
    const targetModel = opts.models[0];
    const aaList = ['msaa', 'off'].filter((a) => opts.aaModes.includes(a));
    const finalAa = aaList.length > 0 ? aaList : ['msaa', 'off'];
    const fpsList = opts.maxFpsList.length > 0 ? opts.maxFpsList : [30, 50];
    for (const maxfps of fpsList) {
      for (const aa of finalAa) {
        pushUnique(
          makeCell({
            stage: 'ka25',
            model: targetModel,
            profile: 'pi',
            aa,
            scale: 0.75,
            frame: 'full',
            lipsync: 'phoneme',
            maxfps,
            seconds: opts.ka25SoakSeconds,
            freshBrowser: true,
            cpuStress: opts.cpuStress,
          }),
        );
      }
    }
    return cells;
  }

  if (opts.preset === 'cartesian') {
    for (const model of opts.models) {
      for (const aa of opts.aaModes) {
        for (const scale of opts.scales) {
          for (const frame of opts.frames) {
            for (const lipsync of opts.lipsyncModes) {
              pushUnique(
                makeCell({
                  stage: 'matrix',
                  model,
                  profile: 'pi',
                  aa,
                  scale,
                  frame,
                  lipsync,
                  maxfps: 30,
                  seconds: opts.cellSeconds,
                  freshBrowser: false,
                  cpuStress: 0,
                }),
              );
            }
          }
        }
      }
    }
    return cells;
  }

  // Mặc định: `staged` — gọn đúng buổi đo ~75 phút
  const baseScale = opts.scales.includes(0.75) ? 0.75 : opts.scales[opts.scales.length - 1];
  const baseLipsync = opts.lipsyncModes.includes('phoneme') ? 'phoneme' : opts.lipsyncModes[0];
  const altLipsync = opts.lipsyncModes.find((m) => m !== baseLipsync) || null;
  const preferredAa = opts.aaModes.includes('msaa') ? 'msaa' : opts.aaModes[0];

  // Stage 1: Bảng 6.2A — Quét khử răng cưa (off / msaa / fxaa) cho mọi model ở scale=0.75
  for (const model of opts.models) {
    for (const aa of opts.aaModes) {
      pushUnique(
        makeCell({
          stage: 's1_aa',
          model,
          profile: 'pi',
          aa,
          scale: baseScale,
          frame: 'full',
          lipsync: baseLipsync,
          maxfps: 30,
          seconds: opts.cellSeconds,
          freshBrowser: true,
        }),
      );
    }
  }

  // Stage 2: Bảng 6.2B — Fill-rate vs CPU: scale ∈ {1.0, 0.85} tại aa=off
  const extraScales = opts.scales.filter((s) => s !== baseScale);
  const scaleAa = opts.aaModes.includes('off') ? 'off' : opts.aaModes[0];
  for (const model of opts.models) {
    for (const scale of extraScales) {
      pushUnique(
        makeCell({
          stage: 's2_scale',
          model,
          profile: 'pi',
          aa: scaleAa,
          scale,
          frame: 'full',
          lipsync: baseLipsync,
          maxfps: 30,
          seconds: opts.cellSeconds,
          freshBrowser: false,
        }),
      );
    }
  }

  // Stage 3: Bảng 6.2C — Khung bán thân (KA12/KA4) & Nhép môi (rms vs phoneme)
  const stage3Models =
    opts.models.length <= 2 ? opts.models : [opts.models[0], opts.models[opts.models.length - 1]];
  for (const model of stage3Models) {
    if (opts.frames.includes('bust')) {
      pushUnique(
        makeCell({
          stage: 's3_frame',
          model,
          profile: 'pi',
          aa: preferredAa,
          scale: baseScale,
          frame: 'bust',
          lipsync: baseLipsync,
          maxfps: 30,
          seconds: opts.cellSeconds,
          freshBrowser: false,
        }),
      );
    }
    if (altLipsync) {
      pushUnique(
        makeCell({
          stage: 's3_lipsync',
          model,
          profile: 'pi',
          aa: preferredAa,
          scale: baseScale,
          frame: 'full',
          lipsync: altLipsync,
          maxfps: 30,
          seconds: opts.cellSeconds,
          freshBrowser: false,
        }),
      );
    }
  }

  return cells;
}

/** Tạo mã băm cấu hình ổn định để xác minh tệp `--resume` khớp ma trận hiện tại. */
export function computeRunConfigHash(opts, cells) {
  const payload = JSON.stringify({
    schema: KA20_SCHEMA_VERSION,
    preset: opts.preset,
    dryRun: opts.dryRun,
    cellIds: cells.map((c) => c.id),
    reloadCount: opts.skipReload ? 0 : opts.reloadCount,
    skipSoak: opts.skipSoak,
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/** Phân tích kết quả 4 dòng từ `vcgencmd` + `ps` + `/proc/loadavg` trên Pi 5. */
export function parseVcGenCmdStats(rawOutput) {
  const lines = String(rawOutput ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let tempC = null;
  let throttled = 'unknown';
  let chromiumRssMiB = null;
  let load1 = null;

  for (const line of lines) {
    const tempMatch = line.match(/temp=([0-9]+(?:\.[0-9]+)?)/i);
    if (tempMatch) {
      tempC = round2(Number(tempMatch[1]));
      continue;
    }
    const thrMatch = line.match(/throttled=(0x[0-9a-f]+)/i);
    if (thrMatch) {
      throttled = thrMatch[1].toLowerCase();
      continue;
    }
    const rssMatch = line.match(/^rss_kib=(\d+)$/i);
    if (rssMatch) {
      chromiumRssMiB = round2(Number(rssMatch[1]) / 1024);
      continue;
    }
    const loadMatch = line.match(/^load=([0-9]+(?:\.[0-9]+)?)/i);
    if (loadMatch) {
      load1 = round2(Number(loadMatch[1]));
      continue;
    }
    // Hỗ trợ định dạng 4 dòng không nhãn kiểu `pi-bench-run.mjs.txt`
    if (chromiumRssMiB === null && /^\d+$/.test(line)) {
      chromiumRssMiB = round2(Number(line) / 1024);
      continue;
    }
    if (load1 === null && /^\d+\.\d+\s+\d+\.\d+\s+\d+\.\d+/.test(line)) {
      load1 = round2(Number(line.split(/\s+/)[0]));
    }
  }

  return { tempC, throttled, chromiumRssMiB, load1 };
}

/** Phân tích tóm tắt từ `deploy/cup/soak.sh` (stdout và/hoặc CSV). */
export function parseSoakSummary(stdoutText = '', csvText = '') {
  const out = {
    samples: 0,
    minTempC: null,
    avgTempC: null,
    maxTempC: null,
    throttledHex: '0x0',
    anyThrottleOrUv: false,
    chromiumP95CpuPct: null,
    chromiumMaxRssMiB: null,
    minMemAvailMiB: null,
  };

  if (csvText && csvText.trim().length > 0) {
    const lines = csvText.trim().split(/\r?\n/);
    const temps = [];
    let maxRssKiB = 0;
    let minAvail = Infinity;
    for (let i = 1; i < lines.length; i += 1) {
      const cols = lines[i].split(',');
      if (cols.length < 18) continue;
      out.samples += 1;
      const t = Number(cols[2]);
      if (Number.isFinite(t)) temps.push(t);
      const hex = (cols[3] || '0x0').trim().toLowerCase();
      if (hex !== '0x0') {
        out.anyThrottleOrUv = true;
        out.throttledHex = hex;
      }
      const rss = Number(cols[13]);
      if (Number.isFinite(rss) && rss > maxRssKiB) maxRssKiB = rss;
      const avail = Number(cols[16]);
      if (Number.isFinite(avail) && avail < minAvail) minAvail = avail;
    }
    if (temps.length > 0) {
      out.minTempC = round2(Math.min(...temps));
      out.maxTempC = round2(Math.max(...temps));
      out.avgTempC = round2(temps.reduce((a, b) => a + b, 0) / temps.length);
    }
    if (maxRssKiB > 0) out.chromiumMaxRssMiB = round2(maxRssKiB / 1024);
    if (Number.isFinite(minAvail)) out.minMemAvailMiB = minAvail;
  }

  if (stdoutText) {
    const tempMatch = stdoutText.match(
      /Nhiệt độ SoC \(min\/avg\/max\)\s*:\s*([0-9.]+)°C\s*\/\s*([0-9.]+)°C\s*\/\s*([0-9.]+)°C/,
    );
    if (tempMatch) {
      out.minTempC = round2(Number(tempMatch[1]));
      out.avgTempC = round2(Number(tempMatch[2]));
      out.maxTempC = round2(Number(tempMatch[3]));
    }
    const sampleMatch = stdoutText.match(/Số mẫu đã ghi\s*:\s*(\d+)/);
    if (sampleMatch && out.samples === 0) {
      out.samples = Number(sampleMatch[1]);
    }
    if (/KHÔNG ĐẠT 0x0/i.test(stdoutText)) {
      out.anyThrottleOrUv = true;
      if (out.throttledHex === '0x0') out.throttledHex = 'non-zero';
    }
    const chMatch = stdoutText.match(/chromium p95 %CPU \/ max RSS\s*:\s*([0-9.]+)%\s*\/\s*([0-9.]+)\s*MiB/);
    if (chMatch) {
      out.chromiumP95CpuPct = round2(Number(chMatch[1]));
      out.chromiumMaxRssMiB = round2(Number(chMatch[2]));
    }
    const ramMatch = stdoutText.match(/RAM khả dụng thấp nhất\s*:\s*(\d+)\s*MiB/);
    if (ramMatch) {
      out.minMemAvailMiB = Number(ramMatch[1]);
    }
  }

  return out;
}

/** Đánh giá an toàn nhiệt SoC (dừng cứng ở `stopC` = 80 °C, đạt khuyến nghị ở `<= passC` = 75 °C). */
export function checkThermalSafety(
  tempC,
  stopC = DEFAULT_THERMAL_STOP_C,
  passC = DEFAULT_THERMAL_PASS_C,
) {
  if (typeof tempC !== 'number' || !Number.isFinite(tempC)) {
    return {
      status: 'unknown',
      shouldAbort: false,
      withinPassLimit: false,
      reason: 'Không có mẫu nhiệt độ hợp lệ',
    };
  }
  if (tempC >= stopC) {
    return {
      status: 'abort',
      shouldAbort: true,
      withinPassLimit: false,
      reason: `Nhiệt SoC ${round2(tempC)} °C >= ngưỡng dừng khẩn cấp ${stopC} °C`,
    };
  }
  if (tempC > passC) {
    return {
      status: 'warn',
      shouldAbort: false,
      withinPassLimit: false,
      reason: `Nhiệt SoC ${round2(tempC)} °C vượt mức khuyến nghị ${passC} °C`,
    };
  }
  return {
    status: 'ok',
    shouldAbort: false,
    withinPassLimit: true,
    reason: null,
  };
}

/** Cổng 1 (`PI_SAN_SANG_1412.md` §3): thời gian vẽ/khung p95 <= 33 ms, 0 lỗi WebGL/console, throttled = 0x0, drawCalls > 0. */
export function evaluateGate1(cellResult) {
  const reasons = [];
  const isCappedPi = (cellResult.profile ?? 'pi') === 'pi' && (cellResult.maxfps ?? 30) <= 30;
  const p95Ms =
    isCappedPi && typeof cellResult.appP95RenderMs === 'number' && Number.isFinite(cellResult.appP95RenderMs)
      ? cellResult.appP95RenderMs
      : cellResult.traceP95Ms ?? cellResult.appP95IntervalMs ?? null;
  const metricLabel =
    isCappedPi && typeof cellResult.appP95RenderMs === 'number' && Number.isFinite(cellResult.appP95RenderMs)
      ? 'vẽ p95'
      : 'nhịp p95';
  const drawCalls = cellResult.drawCallsP50 ?? 0;
  const webglErrors = cellResult.errorCount ?? 0;
  const throttled = (cellResult.throttledAfter ?? '0x0').toLowerCase();

  if (drawCalls <= 0) {
    reasons.push('drawCalls = 0 (VRM chưa dựng thật)');
  }
  if (p95Ms === null || p95Ms > GATE1_MAX_P95_MS) {
    reasons.push(`${metricLabel} = ${p95Ms ?? 'N/A'} ms > ${GATE1_MAX_P95_MS} ms`);
  }
  if (webglErrors > 0) {
    reasons.push(`có ${webglErrors} lỗi WebGL/console`);
  }
  if (throttled !== '0x0') {
    reasons.push(`throttled = ${throttled} != 0x0`);
  }
  return { passed: reasons.length === 0, metricUsed: metricLabel, p95Ms, reasons };
}

/** Tổng hợp số ô Xanh/Vàng/Đỏ từ `report.json` của `scripts/avatar-qa.mjs` (KA22). */
export function summarizeKa22Report(reportObj) {
  if (!reportObj || typeof reportObj !== 'object') {
    return { green: null, yellow: null, red: null, total: 0 };
  }
  if (Array.isArray(reportObj.models) && reportObj.models.length > 0) {
    let green = 0;
    let yellow = 0;
    let red = 0;
    for (const model of reportObj.models) {
      for (const clip of model?.clips ?? []) {
        const st = String(clip?.status ?? '').toLowerCase();
        if (st === 'pass' || st === 'green') green += 1;
        else if (st === 'warn' || st === 'yellow') yellow += 1;
        else if (st === 'fail' || st === 'red') red += 1;
      }
    }
    return { green, yellow, red, total: green + yellow + red };
  }
  const src = reportObj.summary ?? reportObj.totals ?? null;
  if (src && typeof src === 'object') {
    const green = typeof src.green === 'number' ? src.green : null;
    const yellow = typeof src.yellow === 'number' ? src.yellow : null;
    const red = typeof src.red === 'number' ? src.red : null;
    const total = (green ?? 0) + (yellow ?? 0) + (red ?? 0);
    return { green, yellow, red, total };
  }
  return { green: null, yellow: null, red: null, total: 0 };
}

/** Cổng 2: FPS trung bình & p95 theo trần mục tiêu (30 FPS → >= 24.5 FPS / p95 <= 42 ms; 50 FPS → >= 48 FPS / p95 <= 24 ms). */
export function evaluateGate2(cellResult) {
  const reasons = [];
  const targetMaxFps = cellResult.maxfps ?? 30;
  const is50 = targetMaxFps >= 50;
  const minFps = is50 ? GATE2_MIN_FPS_50 : GATE2_MIN_FPS_30;
  const maxP95 = is50 ? GATE2_MAX_P95_MS_50 : GATE2_MAX_P95_MS_30;

  const fpsAvg = cellResult.fpsAvg ?? null;
  const p95Ms = cellResult.traceP95Ms ?? cellResult.appP95IntervalMs ?? null;
  const drawCalls = cellResult.drawCallsP50 ?? 0;
  const throttled = (cellResult.throttledAfter ?? '0x0').toLowerCase();

  if (drawCalls <= 0) {
    reasons.push('drawCalls = 0 (VRM chưa dựng thật)');
  }
  if (fpsAvg === null || fpsAvg < minFps) {
    reasons.push(`FPS TB = ${fpsAvg ?? 'N/A'} < ${minFps}`);
  }
  if (p95Ms === null || p95Ms > maxP95) {
    reasons.push(`p95 = ${p95Ms ?? 'N/A'} ms > ${maxP95} ms`);
  }
  if (throttled !== '0x0') {
    reasons.push(`throttled = ${throttled} != 0x0`);
  }
  return { passed: reasons.length === 0, minFps, maxP95, reasons };
}

/** Cổng 3 (Soak): exitCode = 0, throttled = 0x0, maxTempC <= 75 °C (dừng khẩn cấp >= 80 °C). */
export function evaluateGate3Soak(soakResult, passC = DEFAULT_THERMAL_PASS_C, stopC = DEFAULT_THERMAL_STOP_C) {
  if (!soakResult) {
    return { passed: false, reasons: ['Chưa chạy bước Soak (Cổng 3)'] };
  }
  const reasons = [];
  if (soakResult.exitCode !== 0) {
    reasons.push(`soak exitCode = ${soakResult.exitCode} != 0`);
  }
  if (soakResult.anyThrottleOrUv || (soakResult.throttledHex && soakResult.throttledHex.toLowerCase() !== '0x0')) {
    reasons.push(`phát hiện throttle/under-voltage (${soakResult.throttledHex ?? 'non-zero'})`);
  }
  const thermal = checkThermalSafety(soakResult.maxTempC, stopC, passC);
  if (!thermal.withinPassLimit) {
    reasons.push(thermal.reason);
  }
  return { passed: reasons.length === 0, thermalStatus: thermal.status, reasons };
}

/**
 * Đánh giá bài kiểm nạp lại trang 10 lần (`KA24`, `pool_2026-12-14_3d.md` Phần 4):
 * - So sánh lần cuối & đỉnh xấu nhất với lần 1:
 *   + Độ tăng `gpuBusyPct` không quá `maxDriftPct` (tính theo tỉ lệ tương đối nếu baseline >= 10%, hoặc +maxDriftPct điểm phần trăm khi baseline nhỏ);
 *   + Độ giảm `fpsAvg` không quá `maxDriftPct`%;
 *   + Số worker WebGL (`workerTargets`) ở lần cuối không tăng quá +1 so với lần 1 (chống rò worker).
 */
export function evaluateReloadLeak(samples, maxDriftPct = RELOAD_DRIFT_MAX_PCT) {
  if (!Array.isArray(samples) || samples.length < 2) {
    return {
      passed: false,
      baseline: samples?.[0] ?? null,
      last: samples?.[samples.length - 1] ?? null,
      maxGpuBusyPct: null,
      minFpsAvg: null,
      gpuDriftPct: null,
      fpsDropPct: null,
      workerGrowth: null,
      reasons: ['Cần tối thiểu 2 lần nạp lại để đánh giá rò GPU/worker'],
    };
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const gpuValues = samples.map((s) => s.gpuBusyPct).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const fpsValues = samples.map((s) => s.fpsAvg).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const workerValues = samples
    .map((s) => s.workerTargets)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const maxGpuBusyPct = gpuValues.length ? round2(Math.max(...gpuValues)) : null;
  const minFpsAvg = fpsValues.length ? round2(Math.min(...fpsValues)) : null;

  let gpuDriftPct = null;
  if (typeof first.gpuBusyPct === 'number' && Number.isFinite(first.gpuBusyPct) && maxGpuBusyPct !== null) {
    if (first.gpuBusyPct >= 10) {
      gpuDriftPct = round2(((maxGpuBusyPct - first.gpuBusyPct) / first.gpuBusyPct) * 100);
    } else {
      gpuDriftPct = round2(maxGpuBusyPct - first.gpuBusyPct);
    }
  }

  let fpsDropPct = null;
  if (typeof first.fpsAvg === 'number' && Number.isFinite(first.fpsAvg) && first.fpsAvg > 0 && minFpsAvg !== null) {
    fpsDropPct = round2(((first.fpsAvg - minFpsAvg) / first.fpsAvg) * 100);
  }

  let workerGrowth = null;
  if (typeof first.workerTargets === 'number' && typeof last.workerTargets === 'number') {
    workerGrowth = last.workerTargets - first.workerTargets;
  }

  const reasons = [];
  if (gpuDriftPct !== null && gpuDriftPct > maxDriftPct) {
    reasons.push(
      `GPU bận tăng ${gpuDriftPct}% (lần 1: ${first.gpuBusyPct}% -> đỉnh: ${maxGpuBusyPct}%, ngưỡng <= ${maxDriftPct}%)`,
    );
  }
  if (fpsDropPct !== null && fpsDropPct > maxDriftPct) {
    reasons.push(
      `FPS giảm ${fpsDropPct}% (lần 1: ${first.fpsAvg} -> đáy: ${minFpsAvg}, ngưỡng <= ${maxDriftPct}%)`,
    );
  }
  if (workerGrowth !== null && workerGrowth > 1) {
    reasons.push(
      `Rò tiến trình worker sau ${samples.length} lần nạp (${first.workerTargets} -> ${last.workerTargets}, tăng +${workerGrowth})`,
    );
  }
  if (workerValues.length > 0 && Math.max(...workerValues) > (first.workerTargets ?? 1) + 2) {
    reasons.push(`Số worker đạt đỉnh ${Math.max(...workerValues)} (nghi không dọn worker cũ khi pagehide)`);
  }

  return {
    passed: reasons.length === 0,
    count: samples.length,
    baseline: first,
    last,
    maxGpuBusyPct,
    minFpsAvg,
    gpuDriftPct,
    fpsDropPct,
    workerGrowth,
    reasons,
  };
}

const AA_RANK = Object.freeze({ msaa: 3, fxaa: 2, off: 1 });

/**
 * Tự động chọn cấu hình thắng theo Cổng 1, Cổng 2 và giới hạn nhiệt ≤ `thermalPassC` (75 °C).
 * Ưu tiên (khi đều đạt ngưỡng):
 *   1. `ka25-matrix`: đạt cả Cổng 2 & nhiệt ≤ 75 °C & `throttled=0x0`; ưu tiên `maxfps` cao hơn nếu nhiệt ≤ 75 °C,
 *      rồi ưu tiên `msaa > fxaa > off`, rồi `p95` nhỏ hơn, rồi nhiệt thấp hơn.
 *   2. `staged` / `cartesian`: đạt Cổng 1 & Cổng 2 & nhiệt ≤ 75 °C; ưu tiên `msaa > fxaa > off`, `scale` cao hơn,
 *      `p95` nhỏ hơn, nhiệt thấp hơn.
 */
export function recommendWinner(cellResults, soakResult = null, opts = {}) {
  const passC = opts.thermalPassC ?? DEFAULT_THERMAL_PASS_C;
  const stopC = opts.thermalStopC ?? DEFAULT_THERMAL_STOP_C;
  const preset = opts.preset ?? 'staged';

  const candidates = (cellResults || []).filter((r) => {
    if (!r || r.status !== 'done') return false;
    const g1 = evaluateGate1(r);
    const g2 = evaluateGate2(r);
    const maxTemp = r.maxTempC ?? r.tempAfterC ?? null;
    const tempOk = maxTemp === null ? true : checkThermalSafety(maxTemp, stopC, passC).withinPassLimit;
    if (preset === 'ka25-matrix') {
      return g2.passed && tempOk && (r.throttledAfter ?? '0x0').toLowerCase() === '0x0';
    }
    return g1.passed && g2.passed && tempOk;
  });

  if (candidates.length === 0) {
    return {
      winner: null,
      gate3Passed: soakResult ? evaluateGate3Soak(soakResult, passC, stopC).passed : null,
      rationale:
        'Chưa có ô nào đạt đồng thời Cổng 1/2 và giới hạn nhiệt <= ' +
        `${passC} °C (throttled=0x0). Cần xem bảng chi tiết để giảm scale hoặc tắt MSAA.`,
    };
  }

  const ranked = [...candidates].sort((a, b) => {
    if (preset === 'ka25-matrix') {
      const fpsDiff = (b.maxfps ?? 30) - (a.maxfps ?? 30);
      if (fpsDiff !== 0) return fpsDiff;
    }
    const aaDiff = (AA_RANK[b.aa] ?? 0) - (AA_RANK[a.aa] ?? 0);
    if (aaDiff !== 0) return aaDiff;
    const scaleDiff = (b.scale ?? 0) - (a.scale ?? 0);
    if (scaleDiff !== 0) return scaleDiff;
    const p95A = a.traceP95Ms ?? a.appP95IntervalMs ?? 999;
    const p95B = b.traceP95Ms ?? b.appP95IntervalMs ?? 999;
    if (p95A !== p95B) return p95A - p95B;
    const tA = a.maxTempC ?? a.tempAfterC ?? 99;
    const tB = b.maxTempC ?? b.tempAfterC ?? 99;
    return tA - tB;
  });

  const winner = ranked[0];
  const gate3 = soakResult ? evaluateGate3Soak(soakResult, passC, stopC) : null;
  const p95 = winner.traceP95Ms ?? winner.appP95IntervalMs;
  const temp = winner.maxTempC ?? winner.tempAfterC;
  const rationale = [
    `Đề xuất cấu hình thắng: model=${winner.modelId}, aa=${winner.aa}, scale=${winner.scale}, frame=${winner.frame}, lipsync=${winner.lipsync}, maxfps=${winner.maxfps}`,
    `(FPS TB=${winner.fpsAvg ?? 'N/A'}, p95=${p95 ?? 'N/A'} ms, GPU bận=${winner.gpuBusyPct ?? 'N/A'}%, nhiệt đỉnh=${temp ?? 'N/A'} °C <= ${passC} °C, throttled=${winner.throttledAfter ?? '0x0'}).`,
    gate3
      ? gate3.passed
        ? 'Cổng 3 Soak ĐẠT.'
        : `Lưu ý Cổng 3 Soak CHƯA ĐẠT: ${gate3.reasons.join('; ')}.`
      : 'Chưa gắn kết quả Cổng 3 Soak.',
  ].join(' ');

  return {
    winner,
    gate3Passed: gate3 ? gate3.passed : null,
    rationale,
  };
}

/** Đọc trạng thái `--resume` (trả null nếu chưa có). */
export function loadResumeState(statePath) {
  if (!fs.existsSync(statePath)) return null;
  const raw = fs.readFileSync(statePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.schemaVersion !== KA20_SCHEMA_VERSION) {
    throw new Error(`Tệp state không tương thích schema (${parsed?.schemaVersion ?? 'trống'})`);
  }
  return parsed;
}

/** Ghi trạng thái `--resume` nguyên tử (write `.tmp` + `rename`) để không hỏng JSON khi đứt SSH/điện. */
export function saveResumeStateAtomic(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function fmtNum(val, suffix = '') {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '—';
  return `${round2(val)}${suffix}`;
}

/** Sinh báo cáo Markdown đầy đủ (`test_runs/liva-case_K232_PI_report.md` hoặc bản dry-run). */
export function renderMarkdownReport(runData) {
  const {
    meta = {},
    gpuInfo = null,
    cells = [],
    reloadTest = null,
    gate2Result = null,
    soakResult = null,
    avatarQa = null,
    recommendation = null,
    abortedReason = null,
  } = runData;

  const lines = [];
  const titlePrefix = meta.dryRun
    ? 'Báo cáo CHẠY KHÔ (DRY-RUN PC) — Ma trận đo Cốc một lệnh (KA20)'
    : 'Báo cáo đo Raspberry Pi 5 — Cốc Lyra một lệnh (K232 / KA20)';

  lines.push(`# ${titlePrefix}`);
  lines.push('');

  if (meta.dryRun) {
    lines.push(
      '> **[CẢNH BÁO DRY-RUN PC]** Phiên chạy này thực hiện trên PC (`cup.html?mock=1`), **KHÔNG bật Pi / KHÔNG SSH Pi**. ' +
        'Số đo nhiệt SoC & `throttled` là dữ liệu mô phỏng để kiểm chứng đường ống đo, báo cáo, `--resume` và cổng kiểm; ' +
        '**KHÔNG** dùng số này để chốt phần cứng Pi 5.',
    );
    lines.push('');
  }

  if (abortedReason) {
    lines.push(`> **[DỪNG KHẨN CẤP]** Phiên đo đã dừng sớm: \`${abortedReason}\`.`);
    lines.push('');
  }

  lines.push('## 1. Thông tin phiên đo');
  lines.push('');
  lines.push(`- **Thời điểm tạo:** \`${meta.generatedAt || new Date().toISOString()}\``);
  lines.push(`- **Chế độ:** \`${meta.dryRun ? 'dry-run (PC local Chromium)' : 'live-pi (CDP tunnel)'}\``);
  lines.push(`- **Preset:** \`${meta.preset || 'staged'}\``);
  lines.push(`- **Commit git:** \`${meta.gitCommit || 'unknown'}\``);
  lines.push(`- **Máy chạy điều phối:** \`${meta.host || 'unknown'}\``);
  lines.push(`- **Tần số màn mục tiêu:** \`${meta.hz ?? 50} Hz\``);
  lines.push(`- **Ngưỡng nhiệt:** đạt khuyến nghị \`<= ${meta.thermalPassC ?? DEFAULT_THERMAL_PASS_C} °C\`, dừng khẩn cấp \`>= ${meta.thermalStopC ?? DEFAULT_THERMAL_STOP_C} °C\``);
  lines.push(`- **Số ô hoàn thành:** \`${cells.filter((c) => c.status === 'done').length}/${cells.length}\``);
  if (meta.targetModelFilename) {
    lines.push(
      `- **Tên tệp đích trên trang (theo \`BELLATRIX_VRM_FILENAME\` của app):** \`${meta.targetModelFilename}\``,
    );
  }
  const mismatchCount = cells.filter((c) => c.status === MODEL_MISMATCH_STATUS).length;
  if (mismatchCount > 0) {
    lines.push(`- **Ô ${MODEL_MISMATCH_LABEL}:** \`${mismatchCount}\` (không ghi số FPS cho các ô này)`);
  }
  lines.push('');

  lines.push('## 2. Năng lực WebGL2 (`K8-CAP1..6`)');
  lines.push('');
  if (gpuInfo) {
    const isSoftware = /swiftshader|llvmpipe|software/i.test(String(gpuInfo.renderer || ''));
    lines.push('| Chỉ số | Giá trị |');
    lines.push('|---|---|');
    lines.push(`| WebGL2 | \`${gpuInfo.webgl2 ? 'CÓ' : 'KHÔNG'}\` |`);
    lines.push(`| Vendor | \`${gpuInfo.vendor ?? 'N/A'}\` |`);
    lines.push(`| Renderer | \`${gpuInfo.renderer ?? 'N/A'}\`${isSoftware ? ' **(CẢNH BÁO: phần mềm)**' : ''} |`);
    lines.push(`| MAX_SAMPLES (MSAA) | \`${gpuInfo.maxSamples ?? 'N/A'}\` |`);
    lines.push(`| MAX_TEXTURE_SIZE | \`${gpuInfo.maxTexture ?? 'N/A'}\` |`);
    lines.push(`| maxAnisotropy | \`${gpuInfo.maxAnisotropy ?? 'N/A'}\` |`);
    lines.push(`| ASTC / ETC2 / S3TC | \`ASTC=${Boolean(gpuInfo.astc)}, ETC=${Boolean(gpuInfo.etc)}, S3TC=${Boolean(gpuInfo.s3tc)}\` |`);
    lines.push(`| Viewport / DPR | \`${Array.isArray(gpuInfo.viewport) ? gpuInfo.viewport.join('×') : 'N/A'} @ DPR=${gpuInfo.dpr ?? 'N/A'}\` |`);
  } else {
    lines.push('_Chưa có dữ liệu khảo sát WebGL2._');
  }
  lines.push('');

  lines.push('## 3. Bảng kết quả ma trận');
  lines.push('');
  lines.push(
    '| Ô | Model | AA | Scale | Khung | LipSync | MaxFPS | FPS TB | Vẽ p95 (ms) | Nhịp p95 (ms) | GPU bận (%) | Draw calls | Nhiệt đỉnh (°C) | Throttled | Model trang nạp | SHA-256 đích | Cổng 1 | Cổng 2 |',
  );
  lines.push(
    '|---|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|---|---|',
  );
  for (const c of cells) {
    const statusLabel = c.status === MODEL_MISMATCH_STATUS ? MODEL_MISMATCH_LABEL : c.status;
    const g1 = c.status === 'done' ? (evaluateGate1(c).passed ? 'ĐẠT' : 'KHÔNG') : statusLabel;
    const g2 = c.status === 'done' ? (evaluateGate2(c).passed ? 'ĐẠT' : 'KHÔNG') : statusLabel;
    const p95Interval = c.traceP95Ms ?? c.appP95IntervalMs;
    const maxT = c.maxTempC ?? c.tempAfterC;
    const loaded = c.modelCheck?.loadedModelPath ? `\`${c.modelCheck.loadedModelPath}\`` : '—';
    const sha8 = c.modelCheck?.targetSha256 ? `\`${c.modelCheck.targetSha256.slice(0, 8)}\`` : '—';
    lines.push(
      `| \`${c.id}\` | \`${c.modelId}\` | \`${c.aa}\` | ${c.scale} | \`${c.frame}\` | \`${c.lipsync}\` | ${c.maxfps ?? '—'} | ${fmtNum(c.fpsAvg)} | ${fmtNum(c.appP95RenderMs)} | ${fmtNum(p95Interval)} | ${fmtNum(c.gpuBusyPct)} | ${fmtNum(c.drawCallsP50)} | ${fmtNum(maxT)} | \`${c.throttledAfter ?? '—'}\` | ${loaded} | ${sha8} | ${g1} | ${g2} |`,
    );
  }
  const mismatchCells = cells.filter((c) => c.status === MODEL_MISMATCH_STATUS);
  if (mismatchCells.length > 0) {
    lines.push('');
    for (const c of mismatchCells) {
      lines.push(
        `- \`${c.id}\`: **${MODEL_MISMATCH_LABEL}** — ${(c.modelCheck?.reasons ?? []).join('; ') || 'không rõ lý do'}`,
      );
    }
  }
  lines.push('');

  lines.push('## 4. Kiểm tra nạp lại trang 10 lần (`KA24` — `reload-10x`)');
  lines.push('');
  if (reloadTest && Array.isArray(reloadTest.samples) && reloadTest.samples.length > 0) {
    const verdict = reloadTest.evaluation ?? evaluateReloadLeak(reloadTest.samples);
    lines.push(
      `- **Kết luận:** **${verdict.passed ? 'ĐẠT' : 'KHÔNG ĐẠT'}** ` +
        `(lệch GPU bận: \`${fmtNum(verdict.gpuDriftPct, '%')}\`, giảm FPS: \`${fmtNum(verdict.fpsDropPct, '%')}\`, tăng worker: \`${verdict.workerGrowth ?? '—'}\`)`,
    );
    if (verdict.reasons?.length) {
      lines.push(`- **Lý do:** ${verdict.reasons.join('; ')}`);
    }
    lines.push('');
    lines.push('| Lần nạp | FPS TB | p95 (ms) | GPU bận (%) | Worker còn sống | Draw calls | Lỗi |');
    lines.push('|---:|---:|---:|---:|---:|---:|---:|');
    for (const s of reloadTest.samples) {
      lines.push(
        `| ${s.reloadIndex} | ${fmtNum(s.fpsAvg)} | ${fmtNum(s.traceP95Ms ?? s.appP95IntervalMs)} | ${fmtNum(s.gpuBusyPct)} | ${s.workerTargets ?? '—'} | ${fmtNum(s.drawCallsP50)} | ${s.errorCount ?? 0} |`,
      );
    }
  } else {
    lines.push('_Bỏ qua hoặc chưa chạy bước `reload-10x`._');
  }
  lines.push('');

  lines.push('## 5. Cổng 2 (180 s) và Cổng 3 Soak (30 phút)');
  lines.push('');
  if (gate2Result) {
    const g2 = evaluateGate2(gate2Result);
    lines.push(
      `- **Cổng 2 (\`${gate2Result.id}\`):** **${g2.passed ? 'ĐẠT' : 'KHÔNG ĐẠT'}** ` +
        `(FPS TB=\`${fmtNum(gate2Result.fpsAvg)}\`, p95=\`${fmtNum(gate2Result.traceP95Ms ?? gate2Result.appP95IntervalMs, ' ms')}\`, ` +
        `GPU bận=\`${fmtNum(gate2Result.gpuBusyPct, '%')}\`, nhiệt đỉnh=\`${fmtNum(gate2Result.maxTempC ?? gate2Result.tempAfterC, ' °C')}\`, ` +
        `throttled=\`${gate2Result.throttledAfter ?? '—'}\`)`,
    );
  } else {
    lines.push('- **Cổng 2:** _Chưa chạy riêng (xem cột Cổng 2 trong bảng ma trận)._');
  }
  if (soakResult) {
    const g3 = evaluateGate3Soak(
      soakResult,
      meta.thermalPassC ?? DEFAULT_THERMAL_PASS_C,
      meta.thermalStopC ?? DEFAULT_THERMAL_STOP_C,
    );
    lines.push(
      `- **Cổng 3 Soak:** **${g3.passed ? 'ĐẠT' : 'KHÔNG ĐẠT'}** ` +
        `(exit=\`${soakResult.exitCode}\`, số mẫu=\`${soakResult.samples}\`, ` +
        `SoC min/TB/đỉnh=\`${fmtNum(soakResult.minTempC)} / ${fmtNum(soakResult.avgTempC)} / ${fmtNum(soakResult.maxTempC)} °C\`, ` +
        `throttled=\`${soakResult.throttledHex}\`, Chromium max RSS=\`${fmtNum(soakResult.chromiumMaxRssMiB, ' MiB')}\`)`,
    );
    if (g3.reasons.length > 0) {
      lines.push(`  - Chi tiết: ${g3.reasons.join('; ')}`);
    }
  } else {
    lines.push('- **Cổng 3 Soak:** _Bỏ qua hoặc chưa chạy._');
  }
  lines.push('');

  lines.push('## 6. Lớp tự kiểm avatar (`KA22` số + `KA23` ảnh)');
  lines.push('');
  if (avatarQa) {
    if (avatarQa.ka22) {
      lines.push(
        `- **KA22 (kiểm bằng số):** \`exit=${avatarQa.ka22.exitCode}\`, ` +
          `Xanh=\`${avatarQa.ka22.green ?? '—'}\`, Vàng=\`${avatarQa.ka22.yellow ?? '—'}\`, Đỏ=\`${avatarQa.ka22.red ?? '—'}\` ` +
          `(báo cáo: \`${avatarQa.ka22.reportPath ?? '—'}\`)`,
      );
    } else {
      lines.push('- **KA22 (kiểm bằng số):** _Không chạy._');
    }
    if (avatarQa.ka23) {
      lines.push(
        `- **KA23 (kiểm bằng ảnh):** \`exit=${avatarQa.ka23.exitCode}\`, ` +
          `trạng thái=\`${avatarQa.ka23.status ?? 'done'}\` (báo cáo: \`${avatarQa.ka23.reportPath ?? '—'}\`)`,
      );
    } else {
      lines.push('- **KA23 (kiểm bằng ảnh):** _Chưa có trên nhánh hoặc bỏ qua._');
    }
  } else {
    lines.push('_Không bật `--with-avatar-qa` trong phiên này._');
  }
  lines.push('');

  lines.push('## 7. Đề xuất cấu hình thắng cuộc');
  lines.push('');
  const rec = recommendation ?? recommendWinner(cells, soakResult, meta);
  if (rec.winner) {
    lines.push(`- **Ô thắng:** \`${rec.winner.id}\``);
    lines.push(`- **Chuỗi tham số Cốc đề xuất:** \`?${rec.winner.query}\``);
  }
  lines.push(`- **Nhận định:** ${rec.rationale}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}
