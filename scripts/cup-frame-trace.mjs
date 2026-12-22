#!/usr/bin/env node
/**
 * cup-frame-trace.mjs — Đo nhịp từng khung hình `cup.html` qua Chrome DevTools Trace (K128)
 * =========================================================================================
 * Đo từ bên ngoài trình duyệt bằng CDP `Tracing` (không sửa `avatarWorker.ts`, `use3DModel.ts`,
 * `useAvatarWorkerBridge.ts`, `VRMEngine.vue`, hay `CupApp.vue`).
 *
 * Bốn chế độ hoạt động:
 *   1. Mặc định: tự phục vụ `liva-ui/dist` trên `127.0.0.1:0`, mở `cup.html?profile=pi&mock=1`
 *      (kèm `&fps=1&fpswin=<seconds>` để đối chiếu FPS trung bình), chạy Chromium bằng Playwright.
 *   2. `--url <http://...>`: mở trực tiếp URL có sẵn (ví dụ `liva-cup-bridge`).
 *   3. `--cdp <http://127.0.0.1:9222>`: nối vào Chromium đang chạy (ví dụ trên Raspberry Pi 5
 *      qua đường hầm SSH `ssh -N -L 9222:127.0.0.1:9222 <user>@<pi-ip>`), không đóng trình duyệt đích.
 *   4. `--synthetic`: chạy trang thử tổng hợp WebGL2 trong `OffscreenCanvas` Worker vẽ đều 25 FPS
 *      và cố ý bỏ đúng 1 trên 10 khung để xác minh bộ đo báo tỉ lệ khung lỡ 10 % ± 1 %.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_DISPLAY_HZ,
  analyzeChromeTrace,
  formatTraceReportMarkdown,
  round2,
} from './lib/cup-frame-trace-parser.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const DEFAULT_TRACE_SECONDS = 180;
export const DEFAULT_SYNTHETIC_SECONDS = 20;
export const DEFAULT_CUP_WARMUP_SECONDS = 5;
export const DEFAULT_SYNTHETIC_WARMUP_SECONDS = 1.5;
export const DEFAULT_VIEWPORT_WIDTH = 1080;
export const DEFAULT_VIEWPORT_HEIGHT = 2400;

export const TRACE_CATEGORIES = Object.freeze([
  'viz',
  'gpu',
  'benchmark',
  'disabled-by-default-display.framedisplayed',
  'disabled-by-default-devtools.timeline.frame',
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wasm': 'application/wasm',
  '.vrm': 'model/gltf-binary',
  '.glb': 'model/gltf-binary',
  '.fbx': 'application/octet-stream',
  '.ico': 'image/x-icon',
};

function parsePositiveNumber(raw, flag, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) {
    throw new Error(`${flag} phải là số trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  return num;
}

function parsePositiveInt(raw, flag, min, max) {
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`${flag} phải là số nguyên trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${flag} phải nằm trong khoảng ${min}..${max} (nhận '${raw}')`);
  }
  return num;
}

/** Kiểm tra endpoint CDP chỉ trỏ loopback để tránh lộ cổng gỡ lỗi ra LAN. */
export function validateLoopbackEndpoint(rawUrl, flagName) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${flagName} không phải URL hợp lệ: '${rawUrl}'`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error(`${flagName} chỉ hỗ trợ http/https/ws/wss (nhận '${parsed.protocol}')`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`${flagName} bắt buộc trỏ về loopback (127.0.0.1 / localhost), nhận '${parsed.hostname}'`);
  }
  return parsed.toString();
}

export function parseArgs(argv, rootDir = ROOT) {
  let secondsExplicit = false;
  let hzExplicit = false;
  let warmupExplicit = false;

  const opts = {
    help: false,
    seconds: DEFAULT_TRACE_SECONDS,
    warmupSec: DEFAULT_CUP_WARMUP_SECONDS,
    hz: DEFAULT_DISPLAY_HZ,
    missMs: null,
    url: null,
    cdp: null,
    webDir: path.join(rootDir, 'liva-ui', 'dist'),
    vrm: null,
    profile: 'pi',
    compareFpsWindow: true,
    synthetic: false,
    headed: false,
    width: DEFAULT_VIEWPORT_WIDTH,
    height: DEFAULT_VIEWPORT_HEIGHT,
    frameEvent: 'auto',
    outJson: null,
    outMd: null,
    saveTrace: null,
    executablePath: null,
  };

  const readVal = (idx, flag) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Thiếu giá trị cho ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--synthetic') {
      opts.synthetic = true;
    } else if (arg === '--headed') {
      opts.headed = true;
    } else if (arg === '--no-fps-window') {
      opts.compareFpsWindow = false;
    } else if (arg === '--seconds' || arg.startsWith('--seconds=')) {
      const raw = arg === '--seconds' ? readVal(i, arg) : arg.slice('--seconds='.length);
      if (arg === '--seconds') i += 1;
      opts.seconds = parsePositiveInt(raw, '--seconds', 1, 3600);
      secondsExplicit = true;
    } else if (arg === '--warmup' || arg.startsWith('--warmup=')) {
      const raw = arg === '--warmup' ? readVal(i, arg) : arg.slice('--warmup='.length);
      if (arg === '--warmup') i += 1;
      opts.warmupSec = parsePositiveNumber(raw, '--warmup', 0, 120);
      warmupExplicit = true;
    } else if (arg === '--hz' || arg.startsWith('--hz=')) {
      const raw = arg === '--hz' ? readVal(i, arg) : arg.slice('--hz='.length);
      if (arg === '--hz') i += 1;
      opts.hz = parsePositiveNumber(raw, '--hz', 1, 240);
      hzExplicit = true;
    } else if (arg === '--miss-ms' || arg.startsWith('--miss-ms=')) {
      const raw = arg === '--miss-ms' ? readVal(i, arg) : arg.slice('--miss-ms='.length);
      if (arg === '--miss-ms') i += 1;
      opts.missMs = parsePositiveNumber(raw, '--miss-ms', 1, 1000);
    } else if (arg === '--url' || arg.startsWith('--url=')) {
      const raw = arg === '--url' ? readVal(i, arg) : arg.slice('--url='.length);
      if (arg === '--url') i += 1;
      opts.url = validateLoopbackEndpoint(raw, '--url');
    } else if (arg === '--cdp' || arg.startsWith('--cdp=')) {
      const raw = arg === '--cdp' ? readVal(i, arg) : arg.slice('--cdp='.length);
      if (arg === '--cdp') i += 1;
      opts.cdp = validateLoopbackEndpoint(raw, '--cdp');
    } else if (arg === '--web-dir' || arg.startsWith('--web-dir=')) {
      const raw = arg === '--web-dir' ? readVal(i, arg) : arg.slice('--web-dir='.length);
      if (arg === '--web-dir') i += 1;
      opts.webDir = path.resolve(rootDir, raw);
    } else if (arg === '--vrm' || arg.startsWith('--vrm=')) {
      const raw = arg === '--vrm' ? readVal(i, arg) : arg.slice('--vrm='.length);
      if (arg === '--vrm') i += 1;
      opts.vrm = path.resolve(rootDir, raw);
    } else if (arg === '--profile' || arg.startsWith('--profile=')) {
      const raw = arg === '--profile' ? readVal(i, arg) : arg.slice('--profile='.length);
      if (arg === '--profile') i += 1;
      if (raw !== 'pi' && raw !== 'default') {
        throw new Error(`--profile chỉ nhận 'pi' hoặc 'default' (nhận '${raw}')`);
      }
      opts.profile = raw;
    } else if (arg === '--width' || arg.startsWith('--width=')) {
      const raw = arg === '--width' ? readVal(i, arg) : arg.slice('--width='.length);
      if (arg === '--width') i += 1;
      opts.width = parsePositiveInt(raw, '--width', 160, 4096);
    } else if (arg === '--height' || arg.startsWith('--height=')) {
      const raw = arg === '--height' ? readVal(i, arg) : arg.slice('--height='.length);
      if (arg === '--height') i += 1;
      opts.height = parsePositiveInt(raw, '--height', 160, 4096);
    } else if (arg === '--frame-event' || arg.startsWith('--frame-event=')) {
      const raw = arg === '--frame-event' ? readVal(i, arg) : arg.slice('--frame-event='.length);
      if (arg === '--frame-event') i += 1;
      opts.frameEvent = raw;
    } else if (arg === '--out-json' || arg.startsWith('--out-json=')) {
      const raw = arg === '--out-json' ? readVal(i, arg) : arg.slice('--out-json='.length);
      if (arg === '--out-json') i += 1;
      opts.outJson = path.resolve(rootDir, raw);
    } else if (arg === '--out-md' || arg.startsWith('--out-md=')) {
      const raw = arg === '--out-md' ? readVal(i, arg) : arg.slice('--out-md='.length);
      if (arg === '--out-md') i += 1;
      opts.outMd = path.resolve(rootDir, raw);
    } else if (arg === '--save-trace' || arg.startsWith('--save-trace=')) {
      const raw = arg === '--save-trace' ? readVal(i, arg) : arg.slice('--save-trace='.length);
      if (arg === '--save-trace') i += 1;
      opts.saveTrace = path.resolve(rootDir, raw);
    } else if (arg === '--executable-path' || arg.startsWith('--executable-path=')) {
      const raw = arg === '--executable-path' ? readVal(i, arg) : arg.slice('--executable-path='.length);
      if (arg === '--executable-path') i += 1;
      opts.executablePath = path.resolve(rootDir, raw);
    } else {
      throw new Error(`Tham số không hỗ trợ: ${arg}`);
    }
  }

  if (opts.synthetic) {
    if (opts.url || opts.cdp) {
      throw new Error('Không dùng --synthetic chung với --url hoặc --cdp');
    }
    if (!secondsExplicit) opts.seconds = DEFAULT_SYNTHETIC_SECONDS;
    if (!hzExplicit) opts.hz = 25;
    if (!warmupExplicit) opts.warmupSec = DEFAULT_SYNTHETIC_WARMUP_SECONDS;
    opts.compareFpsWindow = false;
  }

  if (opts.url && opts.cdp) {
    throw new Error('Không dùng đồng thời --url và --cdp');
  }

  return opts;
}

export function printHelp() {
  console.log(`Sử dụng: node scripts/cup-frame-trace.mjs [tuỳ chọn]

Tuỳ chọn:
  --seconds <giây>        Thời gian ghi trace (mặc định: 180; với --synthetic: 20)
  --warmup <giây>         Chờ ổn định trước khi ghi trace (mặc định: 5; --synthetic: 1.5)
  --hz <tần-số>           Tần số khung/màn hình đích để tính ngưỡng khung lỡ 1,5 × (1000/hz)
                          (mặc định: 50 → ngưỡng 30 ms; --synthetic: 25 → ngưỡng 60 ms)
  --miss-ms <ms>          Ghi đè ngưỡng khung lỡ (ms) thay vì 1,5 × (1000/hz)
  --web-dir <thư-mục>     Thư mục liva-ui/dist đã build (mặc định: liva-ui/dist)
  --vrm <đường-dẫn>       Ánh xạ /models/vrm/Liva.vrm tới tệp VRM cục bộ nếu dist chưa có
  --profile <pi|default>  Hồ sơ cup.html (mặc định: pi)
  --no-fps-window         Tắt gắn ?fps=1&fpswin=<seconds> khi đo cup.html
  --url <url>             Đo một URL có sẵn thay vì tự mở máy chủ tĩnh liva-ui/dist
  --cdp <http://127.0.0.1:9222>
                          Nối vào Chromium sẵn có (ví dụ Pi 5 qua đường hầm SSH loopback)
  --synthetic             Chạy trang thử tổng hợp 25 FPS bỏ 1/10 khung (kiểm 10 % ± 1 %)
  --headed                Chạy Chromium có cửa sổ thay vì headless
  --width <px>            Chiều rộng viewport (mặc định: 1080)
  --height <px>           Chiều cao viewport (mặc định: 2400)
  --frame-event <tên>     auto | Display::FrameDisplayed | Graphics.Pipeline.DrawAndSwap | Display::DrawAndSwap
  --out-json <tệp>        Ghi báo cáo JSON ra tệp
  --out-md <tệp>          Ghi báo cáo Markdown ra tệp
  --save-trace <tệp>      Lưu toàn bộ trace JSON thô ra tệp
  --executable-path <tệp> Chỉ định thẳng binary Chrome/Chromium
  --help, -h              Hiện hướng dẫn này`);
}

/**
 * Tìm binary Chromium đầy đủ (ưu tiên full Chrome/Chromium có GPU tăng tốc phần cứng
 * trước `chrome-headless-shell`, vì `chrome-headless-shell` mặc định dùng SoftwareRenderer).
 */
export function resolveFullChromiumExecutable({
  explicitPath = null,
  env = process.env,
  platform = process.platform,
  homeDir = os.homedir(),
  playwrightExecutablePath = null,
  existsSync = fs.existsSync,
  readdirSync = fs.readdirSync,
} = {}) {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`--executable-path không tồn tại: ${explicitPath}`);
    }
    return explicitPath;
  }

  const envPath = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envPath) {
    if (!existsSync(envPath)) {
      throw new Error(`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH không tồn tại: ${envPath}`);
    }
    return envPath;
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const cacheRoots = [];
  if (env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    cacheRoots.push(env.PLAYWRIGHT_BROWSERS_PATH);
  }
  if (platform === 'darwin') {
    cacheRoots.push(pathApi.join(homeDir, 'Library', 'Caches', 'ms-playwright'));
  } else if (platform === 'win32') {
    if (env.LOCALAPPDATA) cacheRoots.push(pathApi.join(env.LOCALAPPDATA, 'ms-playwright'));
    cacheRoots.push(pathApi.join(homeDir, 'AppData', 'Local', 'ms-playwright'));
  } else {
    cacheRoots.push(pathApi.join(homeDir, '.cache', 'ms-playwright'));
  }

  const fullRelCandidates =
    platform === 'darwin'
      ? [
          pathApi.join('chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          pathApi.join('chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
          pathApi.join('chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        ]
      : platform === 'win32'
        ? [pathApi.join('chrome-win64', 'chrome.exe'), pathApi.join('chrome-win', 'chrome.exe')]
        : [pathApi.join('chrome-linux64', 'chrome'), pathApi.join('chrome-linux', 'chrome')];

  const shellRelCandidates =
    platform === 'darwin'
      ? [
          pathApi.join('chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
          pathApi.join('chrome-headless-shell-mac', 'chrome-headless-shell'),
        ]
      : platform === 'win32'
        ? [pathApi.join('chrome-headless-shell-win64', 'chrome-headless-shell.exe')]
        : [pathApi.join('chrome-headless-shell-linux64', 'chrome-headless-shell')];

  // 1. Ưu tiên full Chromium trong cache Playwright (chromium-<rev>, KHÔNG chọn headless-shell trước)
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith('chromium-')) continue;
      const base = pathApi.join(root, entry);
      for (const rel of fullRelCandidates) {
        const full = pathApi.join(base, rel);
        if (existsSync(full)) return full;
      }
    }
  }

  // 2. Binary Playwright mặc định
  if (playwrightExecutablePath && existsSync(playwrightExecutablePath)) {
    return playwrightExecutablePath;
  }

  // 3. Chrome / Chromium hệ thống
  const systemCandidates =
    platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        ]
      : platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];

  for (const cand of systemCandidates) {
    if (existsSync(cand)) return cand;
  }

  // 4. Cuối cùng mới rơi về chrome-headless-shell
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith('chromium_headless_shell')) continue;
      const base = pathApi.join(root, entry);
      for (const rel of shellRelCandidates) {
        const full = pathApi.join(base, rel);
        if (existsSync(full)) return full;
      }
    }
  }

  return null;
}

/** Tạo trang thử tổng hợp WebGL2 trong OffscreenCanvas Worker vẽ đều 25 FPS và cố ý bỏ 1/10 khung. */
export function buildSyntheticTestHtml(targetFps = 25, dropEveryN = 10) {
  const periodMs = 1000 / targetFps;
  return `<!doctype html>
<html lang="vi">
<head><meta charset="utf-8"><title>LIVA K128 Synthetic 25fps Drop-1-in-10</title></head>
<body style="margin:0;background:#000;overflow:hidden">
<canvas id="c" width="540" height="960" style="width:540px;height:960px;display:block"></canvas>
<script>
const canvas = document.getElementById('c');
const off = canvas.transferControlToOffscreen();
const workerSrc = \`
self.onmessage = (ev) => {
  const c = ev.data.canvas;
  const gl = c.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false });
  const periodMs = ${periodMs};
  const dropEveryN = ${dropEveryN};
  let slot = 0;
  let drawn = 0;
  let skipped = 0;
  const start = performance.now();
  function step() {
    slot += 1;
    if (slot % dropEveryN === 0) {
      skipped += 1;
    } else {
      drawn += 1;
      const r = (drawn % 25) / 25;
      gl.viewport(0, 0, c.width, c.height);
      gl.clearColor(r, 0.12, 0.28, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.flush();
    }
    self.postMessage({ slot, drawn, skipped });
    const nextAt = start + (slot + 1) * periodMs;
    setTimeout(step, Math.max(0, nextAt - performance.now()));
  }
  setTimeout(step, periodMs);
};
\`;
const worker = new Worker(URL.createObjectURL(new Blob([workerSrc], { type: 'application/javascript' })));
window.__LIVA_SYNTH_STATS__ = { slot: 0, drawn: 0, skipped: 0 };
worker.onmessage = (e) => { window.__LIVA_SYNTH_STATS__ = e.data; };
worker.postMessage({ canvas: off }, [off]);
</script>
</body>
</html>`;
}

const DEFAULT_TRACE_COMPLETE_TIMEOUT_MS = 30_000;

/**
 * Kiểm tra `targetPath` có nằm trong `rootDir` hay không; so khớp không phân biệt
 * hoa/thường trên Windows (LD36-02).
 */
export function isPathInsideDir(targetPath, rootDir, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolvedRoot = pathApi.resolve(rootDir);
  const resolvedTarget = pathApi.resolve(targetPath);
  const cmpRoot = platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const cmpTarget = platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  if (cmpTarget === cmpRoot) return true;
  const prefix = cmpRoot.endsWith(pathApi.sep) ? cmpRoot : cmpRoot + pathApi.sep;
  return cmpTarget.startsWith(prefix);
}

/** Khởi chạy máy chủ HTTP tĩnh cục bộ (chỉ nghe 127.0.0.1) phục vụ `liva-ui/dist` hoặc trang tổng hợp. */
export function startStaticServer({ webDir, vrmPath = null, syntheticHtml = null }) {
  return new Promise((resolve, reject) => {
    let realWebDir = null;
    if (!syntheticHtml) {
      try {
        realWebDir = fs.realpathSync(path.resolve(webDir));
      } catch (err) {
        reject(err);
        return;
      }
    }
    const server = http.createServer((req, res) => {
      if (syntheticHtml) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(syntheticHtml);
        return;
      }

      let pathname;
      try {
        pathname = decodeURIComponent(new URL(req.url || '/', 'http://127.0.0.1').pathname);
      } catch {
        res.writeHead(400);
        res.end('Bad Request');
        return;
      }

      if (pathname === '/') pathname = '/cup.html';
      const isVrmOverride = Boolean(vrmPath && pathname === '/models/vrm/Liva.vrm');
      let filePath = null;
      if (isVrmOverride) {
        filePath = vrmPath;
      } else {
        const candidate = path.resolve(realWebDir, `.${pathname}`);
        if (!isPathInsideDir(candidate, realWebDir)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        filePath = candidate;
      }

      const resolveTarget = isVrmOverride
        ? Promise.resolve(filePath)
        : fs.promises.realpath(filePath).then((realFile) => {
            if (!isPathInsideDir(realFile, realWebDir)) {
              const err = new Error('Forbidden');
              err.code = 'E_OUTSIDE_WEB_DIR';
              throw err;
            }
            return realFile;
          });

      resolveTarget
        .then((safePath) =>
          fs.promises.readFile(safePath).then((buf) => ({ safePath, buf })),
        )
        .then(({ safePath, buf }) => {
          const ext = path.extname(safePath).toLowerCase();
          res.writeHead(200, {
            'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
            'cache-control': 'no-store',
          });
          res.end(buf);
        })
        .catch((err) => {
          if (err?.code === 'E_OUTSIDE_WEB_DIR') {
            res.writeHead(403);
            res.end('Forbidden');
            return;
          }
          res.writeHead(404);
          res.end('Not Found');
        });
    });

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

/** Đọc toàn bộ Chrome trace trả về qua `Tracing.tracingComplete` (stream `IO.read` hoặc chunk fallback). */
export async function collectChromeTrace(
  cdp,
  durationMs,
  onTick,
  { completeTimeoutMs = DEFAULT_TRACE_COMPLETE_TIMEOUT_MS } = {},
) {
  const inlineEvents = [];
  const onData = (params) => {
    if (Array.isArray(params?.value)) {
      inlineEvents.push(...params.value);
    }
  };
  cdp.on('Tracing.dataCollected', onData);

  let onComplete = null;
  let completeTimer = null;
  const completePromise = new Promise((resolve, reject) => {
    onComplete = (payload) => {
      if (completeTimer !== null) {
        clearTimeout(completeTimer);
        completeTimer = null;
      }
      resolve(payload);
    };
    cdp.once('Tracing.tracingComplete', onComplete);
  });

  try {
    await cdp.send('Tracing.start', {
      transferMode: 'ReturnAsStream',
      streamFormat: 'json',
      traceConfig: {
        recordMode: 'recordUntilFull',
        traceBufferSizeInKb: 262144,
        includedCategories: [...TRACE_CATEGORIES],
      },
    });

    const startedAt = Date.now();
    while (Date.now() - startedAt < durationMs) {
      const remaining = durationMs - (Date.now() - startedAt);
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(10, remaining))));
      if (onTick) {
        await onTick();
      }
    }

    await cdp.send('Tracing.end');
    const complete = await Promise.race([
      completePromise,
      new Promise((_, reject) => {
        completeTimer = setTimeout(() => {
          reject(new Error(`Quá hạn ${completeTimeoutMs} ms chờ Tracing.tracingComplete`));
        }, completeTimeoutMs);
      }),
    ]);

    if (complete?.stream) {
      const chunks = [];
      while (true) {
        const res = await cdp.send('IO.read', { handle: complete.stream, size: 1024 * 1024 });
        if (res.data) {
          chunks.push(res.base64Encoded ? Buffer.from(res.data, 'base64').toString('utf8') : res.data);
        }
        if (res.eof) break;
      }
      await cdp.send('IO.close', { handle: complete.stream }).catch(() => {});
      const rawText = chunks.join('');
      return { rawText, parsed: JSON.parse(rawText) };
    }

    const parsed = { traceEvents: inlineEvents };
    return { rawText: JSON.stringify(parsed), parsed };
  } finally {
    if (completeTimer !== null) {
      clearTimeout(completeTimer);
      completeTimer = null;
    }
    cdp.off?.('Tracing.dataCollected', onData);
    if (onComplete) cdp.off?.('Tracing.tracingComplete', onComplete);
  }
}

/** Chạy toàn bộ quy trình đo Chrome DevTools Trace theo cấu hình đã phân tích. */
export async function runCupFrameTrace(opts, deps = {}) {
  const chromium = deps.chromium ?? (await import('playwright')).chromium;

  let staticSrv = null;
  let browser = null;
  let page = null;
  let cdp = null;
  let ownsBrowser = false;

  const cleanup = async () => {
    if (cdp) {
      await cdp.detach().catch(() => {});
      cdp = null;
    }
    if (browser) {
      // Luôn gọi: với connectOverCDP, close() chỉ ngắt websocket (trình duyệt đích vẫn chạy),
      // không gọi thì tiến trình không bao giờ thoát. Trình duyệt do script khởi chạy thì bị đóng.
      await browser.close().catch(() => {});
      browser = null;
    }
    if (staticSrv) {
      await new Promise((r) => staticSrv.close(r));
      staticSrv = null;
    }
  };

  try {
    let targetUrl = opts.url;
    let modeLabel = opts.headed ? 'headed' : 'headless-new';
    let chromeVersion = 'unknown';

    if (opts.cdp) {
      modeLabel = `cdp(${opts.cdp})`;
      browser = await chromium.connectOverCDP(opts.cdp);
      chromeVersion = browser.version();
      const contexts = browser.contexts();
      for (const c of contexts) {
        const pages = c.pages();
        const cupPage = pages.find((p) => p.url().includes('cup.html')) ?? pages[0];
        if (cupPage) {
          page = cupPage;
          cdp = await c.newCDPSession(cupPage);
          break;
        }
      }
      if (!page || !cdp) {
        throw new Error(`Không tìm thấy tab đang mở nào tại endpoint CDP ${opts.cdp}`);
      }
      targetUrl = page.url();
    } else {
      if (opts.synthetic) {
        const started = await startStaticServer({ syntheticHtml: buildSyntheticTestHtml(25, 10) });
        staticSrv = started.server;
        targetUrl = `http://127.0.0.1:${started.port}/synthetic-25fps.html`;
      } else if (!targetUrl) {
        if (!fs.existsSync(path.join(opts.webDir, 'cup.html'))) {
          throw new Error(
            `Không thấy ${path.join(opts.webDir, 'cup.html')}. Hãy chạy 'npm run build:ui' hoặc truyền --web-dir / --url.`,
          );
        }
        const started = await startStaticServer({ webDir: opts.webDir, vrmPath: opts.vrm });
        staticSrv = started.server;
        const params = new URLSearchParams({
          profile: opts.profile,
          mock: '1',
        });
        if (opts.compareFpsWindow) {
          params.set('fps', '1');
          params.set('fpswin', String(opts.seconds));
        }
        targetUrl = `http://127.0.0.1:${started.port}/cup.html?${params.toString()}`;
      }

      const executablePath = resolveFullChromiumExecutable({
        explicitPath: opts.executablePath,
        playwrightExecutablePath: chromium.executablePath(),
      });
      if (!executablePath) {
        throw new Error(
          'Không tìm thấy Chrome/Chromium có sẵn trên máy (không tự tải). Hãy đặt PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH hoặc --executable-path.',
        );
      }

      const isHeadlessShell = path.basename(executablePath).includes('headless-shell');
      const launchArgs = [
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
      ];
      if (!opts.headed && !isHeadlessShell) {
        launchArgs.push('--headless=new');
      }
      if (process.platform === 'linux') {
        launchArgs.push('--no-sandbox');
      }

      modeLabel = opts.headed ? 'headed' : isHeadlessShell ? 'headless-shell' : 'headless-new';
      browser = await chromium.launch({
        headless: !opts.headed,
        executablePath,
        args: launchArgs,
      });
      ownsBrowser = true;
      chromeVersion = browser.version();

      const context = await browser.newContext({
        viewport: { width: opts.width, height: opts.height },
      });
      page = await context.newPage();
      cdp = await context.newCDPSession(page);

      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    }

    const fpsSamples = [];
    let lastSampleCount = 0;
    const pollFpsSnapshot = async () => {
      if (!page || opts.synthetic) return;
      try {
        const snap = await page.evaluate(() => ({
          fps: window.__LIVA_CUP_FPS__ ?? null,
          win: window.__LIVA_CUP_FPS_WINDOW__ ?? null,
        }));
        if (snap?.fps && typeof snap.fps.sampleCount === 'number' && snap.fps.sampleCount > lastSampleCount) {
          lastSampleCount = snap.fps.sampleCount;
          if (typeof snap.fps.currentFps === 'number' && Number.isFinite(snap.fps.currentFps)) {
            fpsSamples.push(snap.fps.currentFps);
          }
        }
      } catch {
        // Bỏ qua nếu trang đang điều hướng
      }
    };

    if (!opts.synthetic && opts.compareFpsWindow) {
      // Đợi VRM nạp xong và cửa sổ ?fps=1&fpswin= bắt đầu thu mẫu, sau đó bắt đầu trace ngay
      // để hai cửa sổ thời gian trùng khớp (tránh bị trễ mất đoạn warmup).
      const waitDeadline = Date.now() + 25_000;
      while (Date.now() < waitDeadline) {
        const ready = await page
          .evaluate(() => {
            const w = window.__LIVA_CUP_FPS_WINDOW__;
            return Boolean(w && (w.status === 'collecting' || w.status === 'completed'));
          })
          .catch(() => false);
        if (ready) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      // Bỏ qua mẫu khởi động đầu tiên nếu chưa ổn định, bắt đầu ghi mẫu đối chiếu từ mốc Tracing.start
      const initCount = await page
        .evaluate(() => window.__LIVA_CUP_FPS__?.sampleCount ?? 0)
        .catch(() => 0);
      lastSampleCount = initCount;
    } else if (opts.warmupSec > 0) {
      await new Promise((r) => setTimeout(r, Math.round(opts.warmupSec * 1000)));
    }

    const synthBefore = opts.synthetic
      ? await page.evaluate(() => window.__LIVA_SYNTH_STATS__ ?? null).catch(() => null)
      : null;

    const { rawText, parsed } = await collectChromeTrace(cdp, opts.seconds * 1000, pollFpsSnapshot);

    const synthAfter = opts.synthetic
      ? await page.evaluate(() => window.__LIVA_SYNTH_STATS__ ?? null).catch(() => null)
      : null;

    let cupFpsWindow = null;
    if (!opts.synthetic) {
      // Đợi thêm tối đa 2.5s để cửa sổ ?fpswin chốt 'completed' nếu lệch vài trăm ms
      const waitWinEnd = Date.now() + 2500;
      while (Date.now() < waitWinEnd) {
        await pollFpsSnapshot();
        cupFpsWindow = await page.evaluate(() => window.__LIVA_CUP_FPS_WINDOW__ ?? null).catch(() => null);
        if (!cupFpsWindow || cupFpsWindow.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (cupFpsWindow && fpsSamples.length > 0) {
        const avgFps = fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length;
        cupFpsWindow = { ...cupFpsWindow, avgFps: round2(avgFps), polledSampleCount: fpsSamples.length };
      }
    }

    if (opts.saveTrace) {
      fs.mkdirSync(path.dirname(opts.saveTrace), { recursive: true });
      fs.writeFileSync(opts.saveTrace, rawText, 'utf8');
    }

    const report = analyzeChromeTrace(parsed, {
      hz: opts.hz,
      missThresholdMs: opts.missMs ?? undefined,
      frameEvent: opts.frameEvent,
      cupFpsWindow,
      config: {
        url: targetUrl,
        profile: opts.synthetic ? 'synthetic-25fps-drop10' : opts.profile,
        chromeVersion,
        host: `${os.hostname()} (${os.platform()}/${os.arch()})`,
        mode: modeLabel,
        viewport: `${opts.width}x${opts.height}`,
        seconds: opts.seconds,
        warmupSec: opts.warmupSec,
        vrmOverride: opts.vrm ?? null,
      },
    });

    if (opts.synthetic) {
      const actualPct = report.frames.droppedFrameRatePct;
      const passed = actualPct >= 9.0 && actualPct <= 11.0;
      report.syntheticCheck = {
        passed,
        expectedDropPct: 10.0,
        tolerancePct: 1.0,
        actualDropPct: actualPct,
        workerDelta:
          synthBefore && synthAfter
            ? {
                slots: synthAfter.slot - synthBefore.slot,
                drawn: synthAfter.drawn - synthBefore.drawn,
                skipped: synthAfter.skipped - synthBefore.skipped,
              }
            : null,
      };
    }

    const markdown = formatTraceReportMarkdown(report);
    if (opts.outJson) {
      fs.mkdirSync(path.dirname(opts.outJson), { recursive: true });
      fs.writeFileSync(opts.outJson, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    }
    if (opts.outMd) {
      fs.mkdirSync(path.dirname(opts.outMd), { recursive: true });
      fs.writeFileSync(opts.outMd, markdown, 'utf8');
    }

    return { report, markdown, ownsBrowser };
  } finally {
    await cleanup();
  }
}

function isSameEntryPath(a, b, platform = process.platform) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

const isMain = process.argv[1] && isSameEntryPath(process.argv[1], fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const { report, markdown } = await runCupFrameTrace(opts);
    console.log(markdown);
    if (report.syntheticCheck && !report.syntheticCheck.passed) {
      console.error(
        `[cup-frame-trace] THẤT BẠI kiểm bộ đo tổng hợp: tỉ lệ khung lỡ = ${report.syntheticCheck.actualDropPct}% (yêu cầu 10% ± 1%).`,
      );
      process.exit(1);
    }
  } catch (err) {
    console.error(`[cup-frame-trace] LỖI: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
