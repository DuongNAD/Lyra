#!/usr/bin/env node
/**
 * scripts/e2e-ban-thu-ui.mjs — Kiểm thử E2E headless cho bản thử nghiệm UI Cốc (K218)
 * ===================================================================================
 * Chạy trực tiếp trên WIN2 (hoặc WIN1/macOS) bằng Node.js + Playwright + Chrome cục bộ,
 * KHÔNG cần `cargo`, KHÔNG sửa mô hình mặc định trong Git.
 *
 * Luồng kiểm tra trên trang thật `cup.html?mock=1&fps=1&profile=pi`:
 *   1. Phục vụ `liva-ui/dist` trên `127.0.0.1:0` (chỉ loopback), trỏ đường dẫn model mặc định
 *      sang `bellatrix-0.2.3-mieng-to15.vrm` (qua `--model` hoặc tự dò từ Hub).
 *   2. Đợi mô hình và bộ clip sẵn sàng, xác nhận `0` lỗi console/page.
 *   3. Phát lần lượt từng clip trong danh mục 3 giây mỗi clip (`--clip-seconds 3`), thu mẫu
 *      `FPS_METRICS` thật và theo dõi `BlinkReopenTracker` (mắt chớp và mở lại, không kẹt nhắm).
 *   4. Chụp khung hình live của từng clip rồi ghép thành một tờ lưới ảnh có nhãn (`PNG`)
 *      ngay trong trình duyệt (không cần Python/Pillow) + xuất báo cáo JSON.
 *
 * Ví dụ chạy trên WIN2:
 *   node scripts/e2e-ban-thu-ui.mjs \
 *     --model "G:\My Drive\LIVA_Agent_Hub\artifacts\bellatrix\k213-mieng-to\bellatrix-0.2.3-mieng-to15.vrm" \
 *     --out-dir "G:\My Drive\LIVA_Agent_Hub\test_runs\dell_K218_e2e"
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_VIEWPORT = Object.freeze({ width: 810, height: 1800 });
export const DEFAULT_CLIP_SECONDS = 3;
export const DEFAULT_MIN_FPS_P50 = 15;
export const DEFAULT_MAX_STUCK_CLOSED_MS = 800;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.vrm': 'model/gltf-binary',
  '.vrma': 'model/gltf-binary',
  '.fbx': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

/** Phân tích tham số CLI đơn giản, thuần khiết để dễ kiểm thử đơn vị. */
export function parseCliArgs(argv, env = process.env) {
  const opts = {
    distDir: path.join(REPO_ROOT, 'liva-ui', 'dist'),
    modelPath: env.LIVA_E2E_MODEL || '',
    clipsDir: '',
    outDir: path.join(REPO_ROOT, '.tmp', 'k218-e2e-ban-thu-ui'),
    profile: 'pi',
    clipSeconds: DEFAULT_CLIP_SECONDS,
    clips: null,
    minFpsP50: DEFAULT_MIN_FPS_P50,
    maxStuckClosedMs: DEFAULT_MAX_STUCK_CLOSED_MS,
    allowDefaultModel: false,
    chromePath: env.LIVA_CHROME_PATH || '',
    skipRamCheck: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? '';
    if (arg === '--dist') opts.distDir = path.resolve(next());
    else if (arg === '--model') opts.modelPath = path.resolve(next());
    else if (arg === '--clips-dir') opts.clipsDir = path.resolve(next());
    else if (arg === '--out-dir') opts.outDir = path.resolve(next());
    else if (arg === '--profile') opts.profile = next() || 'pi';
    else if (arg === '--clip-seconds') {
      const n = Number(next());
      if (Number.isFinite(n) && n > 0) opts.clipSeconds = n;
    } else if (arg === '--clips') {
      const raw = next();
      opts.clips = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--min-fps-p50') {
      const n = Number(next());
      if (Number.isFinite(n) && n >= 0) opts.minFpsP50 = n;
    } else if (arg === '--chrome') opts.chromePath = next();
    else if (arg === '--allow-default-model') opts.allowDefaultModel = true;
    else if (arg === '--skip-ram-check') opts.skipRamCheck = true;
  }

  return opts;
}

/** Tính phân vị nearest-rank trên mảng số hữu hạn. */
export function percentile(values, p) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (clean.length === 0) return 0;
  clean.sort((a, b) => a - b);
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((p / 100) * clean.length) - 1));
  return Math.round(clean[idx] * 100) / 100;
}

/** Tổng hợp mẫu FPS_METRICS thực tế từ `cup.html?mock=1&fps=1`. */
export function summarizeFpsSamples(samples) {
  const valid = samples.filter(
    (s) => s && typeof s.currentFps === 'number' && Number.isFinite(s.currentFps) && s.currentFps > 0
  );
  if (valid.length === 0) {
    return {
      sampleCount: 0,
      fpsP50: 0,
      fpsP05: 0,
      fpsMean: 0,
      fpsMin: 0,
      fpsMax: 0,
      frameTimeP95Ms: 0,
      drawCallsP50: 0,
    };
  }
  const fpsVals = valid.map((s) => s.currentFps);
  const frameMsVals = valid.map((s) => s.frameTimeMs ?? 0);
  const dcVals = valid.map((s) => s.drawCalls ?? 0);
  const sumFps = fpsVals.reduce((a, b) => a + b, 0);

  return {
    sampleCount: valid.length,
    fpsP50: percentile(fpsVals, 50),
    fpsP05: percentile(fpsVals, 5),
    fpsMean: Math.round((sumFps / valid.length) * 100) / 100,
    fpsMin: Math.min(...fpsVals),
    fpsMax: Math.max(...fpsVals),
    frameTimeP95Ms: percentile(frameMsVals, 95),
    drawCallsP50: percentile(dcVals, 50),
  };
}

/**
 * Đánh giá cổng chống kẹt nhắm mắt sau chớp (`K212` / `K218`):
 * - Phải ghi nhận ít nhất `minReopened` lần chớp rồi mở lại hoàn toàn (`<= 0.05`);
 * - Không bao giờ kẹt nhắm quá `maxStuckClosedMs`;
 * - Cuối phiên mắt đang ở trạng thái mở (`currentWeight <= 0.15`) hoặc đã mở lại đầy đủ.
 */
export function evaluateBlinkReopenGate(
  blink,
  { minReopened = 1, maxStuckClosedMs = DEFAULT_MAX_STUCK_CLOSED_MS } = {}
) {
  if (!blink || typeof blink !== 'object') {
    return { passed: false, reasons: ['Thiếu dữ liệu blink telemetry từ avatarWorker/use3DModel'] };
  }
  const reasons = [];
  if ((blink.sampleCount ?? 0) < 30) {
    reasons.push(`Số khung mẫu blink quá ít (${blink.sampleCount ?? 0} < 30)`);
  }
  if ((blink.reopenedCount ?? 0) < minReopened) {
    reasons.push(
      `Chưa ghi nhận đủ chu kỳ chớp và mở lại mắt (${blink.reopenedCount ?? 0} < ${minReopened})`
    );
  }
  if (blink.isStuckClosed === true || (blink.maxConsecutiveClosedMs ?? 0) >= maxStuckClosedMs) {
    reasons.push(
      `Phát hiện mắt kẹt nhắm (${blink.maxConsecutiveClosedMs ?? 0} ms >= ${maxStuckClosedMs} ms)`
    );
  }
  if ((blink.closedCount ?? 0) > (blink.reopenedCount ?? 0) && (blink.consecutiveClosedMs ?? 0) >= 400) {
    reasons.push(
      `Mắt vẫn đang nhắm kéo dài ở cuối phiên (${blink.consecutiveClosedMs} ms)`
    );
  }
  return { passed: reasons.length === 0, reasons };
}

/** Lập danh sách clip thử nghiệm từ `avatar-animations.json` (ưu tiên toàn bộ clip `/animations/lyra/`). */
export function resolveClipListFromCatalog(catalogEntries, explicitClips = null) {
  if (Array.isArray(explicitClips) && explicitClips.length > 0) {
    return explicitClips;
  }
  if (!Array.isArray(catalogEntries)) {
    return ['wave', 'nod', 'shake'];
  }
  const lyraKeys = [];
  const seen = new Set();
  for (const entry of catalogEntries) {
    if (
      entry &&
      typeof entry.key === 'string' &&
      typeof entry.clip === 'string' &&
      entry.clip.startsWith('/animations/lyra/') &&
      !seen.has(entry.key)
    ) {
      seen.add(entry.key);
      lyraKeys.push(entry.key);
    }
  }
  if (lyraKeys.length > 0) return lyraKeys;
  // Fallback tối thiểu nếu nhánh chưa gộp K217
  return ['wave', 'nod', 'shake'];
}

/** Kiểm tra containment đường dẫn tệp tĩnh bằng `path.relative` (chặn sibling-prefix và vượt ổ đĩa — LD13-09). */
export function resolveSafeStaticPath(rootDir, reqUrlPath) {
  const safeRoot = path.resolve(rootDir);
  const relReq = reqUrlPath === '/' ? 'cup.html' : String(reqUrlPath || '').replace(/^\/+/, '');
  const resolved = path.resolve(safeRoot, relReq);
  const relToRoot = path.relative(safeRoot, resolved);
  if (
    !relToRoot ||
    relToRoot === '..' ||
    relToRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relToRoot)
  ) {
    return null;
  }
  return resolved;
}

/** Xác định tệp model VRM từ `--model` / `LIVA_E2E_MODEL` (hoặc `--allow-default-model` trong repo; không nhúng đường dẫn ổ đĩa cá nhân cứng — LD13-09). */
export function discoverBellatrixTo15Path(explicitModelPath, allowDefaultModel = false) {
  if (explicitModelPath && fs.existsSync(explicitModelPath)) {
    return { modelPath: explicitModelPath, isBellatrixTo15: explicitModelPath.includes('to15') };
  }
  if (allowDefaultModel) {
    const publicVrmDir = path.join(REPO_ROOT, 'liva-ui', 'public', 'models', 'vrm');
    for (const fname of ['bellatrix-0.2.3-mieng-to15.vrm', 'bellatrix-0.2.0-k184.vrm']) {
      const fallback = path.join(publicVrmDir, fname);
      if (fs.existsSync(fallback)) {
        return { modelPath: fallback, isBellatrixTo15: fname.includes('to15') };
      }
    }
  }
  return { modelPath: null, isBellatrixTo15: false };
}

/** Tự dò trình duyệt Chrome cục bộ trên Windows/macOS để không phụ thuộc `chrome-headless-shell`. */
export function resolveChromeExecutable(explicitPath = '') {
  if (explicitPath && fs.existsSync(explicitPath)) return explicitPath;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return undefined;
}

export function sha256Short(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').slice(0, 16);
}

export function buildStaticServer({ distDir, modelPath, clipsDir, stats, extraHandler = null }) {
  const safeDist = path.resolve(distDir);
  const safeClips = clipsDir ? path.resolve(clipsDir) : null;

  return http.createServer((req, res) => {
    const reqUrl = (req.url || '/').split('?')[0];
    if (extraHandler && extraHandler(req, res, reqUrl) === true) {
      return;
    }
    if (reqUrl === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Phục vụ model thử nghiệm cho cả đường dẫn mặc định mới (0.2.3-mieng-to15) và đường dẫn cũ (k184)
    if (
      (reqUrl === '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm' ||
        reqUrl === '/models/vrm/bellatrix-0.2.0-k184.vrm') &&
      modelPath
    ) {
      stats.modelRequests += 1;
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'no-store' });
      fs.createReadStream(modelPath).pipe(res);
      return;
    }

    if (reqUrl.startsWith('/animations/lyra/')) {
      stats.lyraClipRequests.add(reqUrl);
      const fname = path.basename(reqUrl);
      const fromDist = path.join(safeDist, 'animations', 'lyra', fname);
      if (fs.existsSync(fromDist)) {
        res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
        fs.createReadStream(fromDist).pipe(res);
        return;
      }
      if (safeClips) {
        const fromClips = path.join(safeClips, fname);
        if (fs.existsSync(fromClips)) {
          res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
          fs.createReadStream(fromClips).pipe(res);
          return;
        }
      }
    }

    const resolved = resolveSafeStaticPath(safeDist, reqUrl);
    if (!resolved || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(resolved).pipe(res);
  });
}

async function composeGridContactSheet(browser, { frames, meta, outPngPath }) {
  const cols = frames.length <= 4 ? frames.length : frames.length <= 9 ? 3 : 5;
  const rows = Math.ceil(frames.length / cols);
  // Cắt gọn vùng nhân vật (y = 660..1800 trong khung cốc thật 810x1800) để soi rõ mặt, mắt, miệng và cử chỉ
  const cropY = 660;
  const cropH = DEFAULT_VIEWPORT.height - cropY; // 1140
  const cellW = 290;
  const cellH = Math.round((cellW * cropH) / DEFAULT_VIEWPORT.width); // 408
  const capH = 54;
  const pad = 14;
  const hdrH = 128;
  const minGridW = 1080;
  const gridContentW = cols * cellW + (cols + 1) * pad;
  const totalW = Math.max(minGridW, gridContentW);
  const offsetX = Math.floor((totalW - gridContentW) / 2);
  const totalH = hdrH + rows * (cellH + capH + pad) + pad;

  const page = await browser.newPage({ viewport: { width: Math.min(totalW, 1920), height: 1080 } });
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#0e121a"><canvas id="c" width="${totalW}" height="${totalH}"></canvas></body></html>`);

  const gridBase64 = await page.evaluate(
    async ({
      framesData,
      metaInfo,
      cols,
      cellW,
      cellH,
      capH,
      pad,
      hdrH,
      totalW,
      totalH,
      offsetX,
      cropY,
      cropH,
      srcW,
    }) => {
      const canvas = document.getElementById('c');
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#0e121a';
      ctx.fillRect(0, 0, totalW, totalH);

      // Header (đủ rộng >= 1080px, không bao giờ bị cắt chữ)
      ctx.fillStyle = '#141a26';
      ctx.fillRect(0, 0, totalW, hdrH);
      ctx.fillStyle = '#f1f5ff';
      ctx.font = 'bold 24px "Segoe UI", Arial, sans-serif';
      ctx.fillText(
        `K218 E2E BAN THU UI — cup.html?mock=1 (${framesData.length} clip x ${metaInfo.clipSeconds}s | cắt vùng nhân vật từ 810x1800)`,
        20,
        34
      );
      ctx.fillStyle = '#b9c9e4';
      ctx.font = '17px "Segoe UI", Arial, sans-serif';
      ctx.fillText(
        `Model: ${metaInfo.modelFile} (${metaInfo.modelSha}) | FPS p50=${metaInfo.fps.fpsP50} (TB=${metaInfo.fps.fpsMean}, min=${metaInfo.fps.fpsMin}, p95=${metaInfo.fps.frameTimeP95Ms}ms, dc=${metaInfo.fps.drawCallsP50})`,
        20,
        66
      );
      ctx.fillStyle = metaInfo.blinkGate.passed ? '#7ee787' : '#ff7b72';
      ctx.fillText(
        `Chớp mắt (K212): ${metaInfo.blinkGate.passed ? 'ĐẠT' : 'LỖI'} — đóng=${metaInfo.blink?.closedCount ?? 0}, mở lại=${metaInfo.blink?.reopenedCount ?? 0}, nhắm dài nhất=${metaInfo.blink?.maxConsecutiveClosedMs ?? 0} ms, cuối=${metaInfo.blink?.currentWeight ?? -1} | Lỗi console: ${metaInfo.consoleErrorCount}`,
        20,
        98
      );

      for (let i = 0; i < framesData.length; i++) {
        const f = framesData[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = offsetX + pad + col * (cellW + pad);
        const y = hdrH + pad + row * (cellH + capH + pad);

        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = 'data:image/png;base64,' + f.pngBase64;
        });
        ctx.drawImage(img, 0, cropY, srcW, cropH, x, y, cellW, cellH);

        ctx.strokeStyle = '#33425c';
        ctx.lineWidth = 2;
        ctx.strokeRect(x, y, cellW, cellH);

        ctx.fillStyle = '#141923';
        ctx.fillRect(x, y + cellH, cellW, capH);
        ctx.fillStyle = '#e8f0ff';
        ctx.font = 'bold 16px "Segoe UI", Arial, sans-serif';
        ctx.fillText(`${i + 1}. ${f.clip}`, x + 8, y + cellH + 22);
        ctx.fillStyle = '#9ec5fe';
        ctx.font = '14px "Segoe UI", Arial, sans-serif';
        ctx.fillText(
          `FPS=${f.fpsP50} | chớp=${f.blinkReopened}/${f.blinkClosed}`,
          x + 8,
          y + cellH + 44
        );
      }
      return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
    },
    {
      framesData: frames,
      metaInfo: meta,
      cols,
      cellW,
      cellH,
      capH,
      pad,
      hdrH,
      totalW,
      totalH,
      offsetX,
      cropY,
      cropH,
      srcW: DEFAULT_VIEWPORT.width,
    }
  );

  await page.close();
  fs.writeFileSync(outPngPath, Buffer.from(gridBase64, 'base64'));
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (!opts.skipRamCheck) {
    const freeGB = os.freemem() / (1024 ** 3);
    console.log(`[K218] FreeRAM = ${freeGB.toFixed(2)} GB (ngưỡng >= 4.0 GB)`);
    if (freeGB < 4.0) {
      console.error('[K218] FAIL: RAM trống dưới 4 GB (QD-DELL-RAM). Dừng để tránh OOM.');
      process.exit(2);
    }
  }

  if (!fs.existsSync(path.join(opts.distDir, 'cup.html'))) {
    console.error(`[K218] FAIL: Không thấy ${path.join(opts.distDir, 'cup.html')}. Hãy chạy vite build trước.`);
    process.exit(1);
  }

  const { modelPath, isBellatrixTo15 } = discoverBellatrixTo15Path(
    opts.modelPath,
    opts.allowDefaultModel
  );
  if (!modelPath) {
    console.error(
      '[K218] FAIL: Không thấy bellatrix-0.2.3-mieng-to15.vrm. Truyền --model <đường dẫn> hoặc --allow-default-model.'
    );
    process.exit(1);
  }

  const catalogPath = path.join(REPO_ROOT, 'liva-ui', 'src', 'assets', 'avatar-animations.json');
  const catalogEntries = fs.existsSync(catalogPath)
    ? JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
    : [];
  const clips = resolveClipListFromCatalog(catalogEntries, opts.clips);

  fs.mkdirSync(opts.outDir, { recursive: true });
  const stats = { modelRequests: 0, lyraClipRequests: new Set() };
  const server = buildStaticServer({
    distDir: opts.distDir,
    modelPath,
    clipsDir: opts.clipsDir,
    stats,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const targetUrl = `http://127.0.0.1:${port}/cup.html?mock=1&fps=1&profile=${encodeURIComponent(opts.profile)}`;
  console.log(`[K218] Server: ${targetUrl}`);
  console.log(`[K218] Model : ${path.basename(modelPath)} (to15=${isBellatrixTo15}, sha=${sha256Short(modelPath)})`);
  console.log(`[K218] Clips : ${clips.length} clip x ${opts.clipSeconds}s`);

  const require = createRequire(path.join(REPO_ROOT, 'package.json'));
  const { chromium } = require('playwright');
  const executablePath = resolveChromeExecutable(opts.chromePath);
  let browser = null;
  const consoleErrors = [];
  const pageErrors = [];
  let loadedClips = [];
  const allFpsSamples = [];
  const clipResults = [];
  const capturedFrames = [];
  let finalBlink = null;
  let fpsSummary = null;
  let blinkGate = null;
  const gridPngPath = path.join(opts.outDir, 'e2e_ban_thu_ui_grid.png');

  try {
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      headless: true,
      args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--no-sandbox'],
    });

    const page = await browser.newPage({ viewport: DEFAULT_VIEWPORT });
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    // Đợi __LIVA_CUP_MOCK__ & model sẵn sàng + có mẫu FPS đầu tiên
    await page.waitForFunction(
      () => {
        const m = window.__LIVA_CUP_MOCK__;
        return Boolean(m && m.isModelReady() && m.getFpsSnapshot()?.sampleCount >= 1);
      },
      { timeout: 45_000 }
    );

    // Cho app chạy ổn định thêm 1.5 s để mọi clip preload xong
    await page.waitForTimeout(1500);

    loadedClips = await page.evaluate(() => window.__LIVA_CUP_MOCK__?.getLoadedClips() ?? []);

    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      await page.evaluate((name) => window.__LIVA_CUP_MOCK__?.playGesture(name), clip);

      const clipFps = [];
      const totalMs = Math.round(opts.clipSeconds * 1000);
      const captureAtMs = Math.round(totalMs * 0.45);
      const stepMs = 250;
      let shotBase64 = null;

      for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) {
        await page.waitForTimeout(stepMs);
        const snap = await page.evaluate(() => ({
          fps: window.__LIVA_CUP_MOCK__?.getFpsSnapshot() ?? null,
          blink: window.__LIVA_CUP_MOCK__?.getBlinkTelemetry() ?? null,
        }));
        if (snap.fps && snap.fps.currentFps > 0) {
          clipFps.push(snap.fps);
          allFpsSamples.push(snap.fps);
        }
        if (!shotBase64 && elapsed + stepMs >= captureAtMs) {
          const buf = await page.screenshot({ type: 'png' });
          shotBase64 = buf.toString('base64');
        }
      }

      const endBlink = await page.evaluate(() => window.__LIVA_CUP_MOCK__?.getBlinkTelemetry() ?? null);
      const clipFpsSummary = summarizeFpsSamples(clipFps);
      clipResults.push({
        index: i + 1,
        clip,
        durationSec: opts.clipSeconds,
        fpsP50: clipFpsSummary.fpsP50,
        fpsMean: clipFpsSummary.fpsMean,
        drawCallsP50: clipFpsSummary.drawCallsP50,
        blinkClosedCount: endBlink?.closedCount ?? 0,
        blinkReopenedCount: endBlink?.reopenedCount ?? 0,
        blinkMaxClosedMs: endBlink?.maxConsecutiveClosedMs ?? 0,
      });
      capturedFrames.push({
        clip,
        pngBase64: shotBase64,
        fpsP50: clipFpsSummary.fpsP50,
        blinkClosed: endBlink?.closedCount ?? 0,
        blinkReopened: endBlink?.reopenedCount ?? 0,
      });
      console.log(
        `[K218] [${String(i + 1).padStart(2, '0')}/${clips.length}] ${clip.padEnd(16)} FPS p50=${clipFpsSummary.fpsP50} | blink=${endBlink?.reopenedCount ?? 0}/${endBlink?.closedCount ?? 0} (max=${endBlink?.maxConsecutiveClosedMs ?? 0}ms)`
      );
    }

    // Nếu phiên chạy quá ngắn chưa kịp xảy ra 1 nhịp chớp tự nhiên (trung bình ~3,5s), chờ tối đa 6s để bắt nhịp chớp & mở lại
    finalBlink = await page.evaluate(() => window.__LIVA_CUP_MOCK__?.getBlinkTelemetry() ?? null);
    for (let w = 0; w < 12 && (finalBlink?.reopenedCount ?? 0) < 1; w++) {
      await page.waitForTimeout(500);
      finalBlink = await page.evaluate(() => window.__LIVA_CUP_MOCK__?.getBlinkTelemetry() ?? null);
    }

    fpsSummary = summarizeFpsSamples(allFpsSamples);
    blinkGate = evaluateBlinkReopenGate(finalBlink, {
      minReopened: 1,
      maxStuckClosedMs: opts.maxStuckClosedMs,
    });

    await composeGridContactSheet(browser, {
      frames: capturedFrames,
      meta: {
        clipSeconds: opts.clipSeconds,
        modelFile: path.basename(modelPath),
        modelSha: sha256Short(modelPath),
        fps: fpsSummary,
        blink: finalBlink,
        blinkGate,
        consoleErrorCount: consoleErrors.length + pageErrors.length,
      },
      outPngPath: gridPngPath,
    });
  } finally {
    await browser?.close();
    server.close();
  }

  const failures = [];
  if (stats.modelRequests < 1) failures.push('cup.html không tải model mục tiêu');
  if (consoleErrors.length + pageErrors.length > 0) {
    failures.push(`Có ${consoleErrors.length + pageErrors.length} lỗi console/page`);
  }
  if (fpsSummary.sampleCount === 0 || fpsSummary.fpsP50 < opts.minFpsP50) {
    failures.push(`FPS p50 (${fpsSummary.fpsP50}) thấp hơn ngưỡng (${opts.minFpsP50})`);
  }
  if (!blinkGate.passed) {
    failures.push(...blinkGate.reasons);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    url: targetUrl,
    viewport: DEFAULT_VIEWPORT,
    model: {
      file: path.basename(modelPath),
      path: modelPath,
      sha256Short: sha256Short(modelPath),
      isBellatrixTo15,
      httpRequests: stats.modelRequests,
    },
    clipsRequested: clips,
    clipsLoadedByApp: loadedClips,
    lyraClipUrlsFetched: Array.from(stats.lyraClipRequests).sort(),
    clipSeconds: opts.clipSeconds,
    fpsSummary,
    blinkTelemetry: finalBlink,
    blinkGate,
    consoleErrorCount: consoleErrors.length,
    pageErrorCount: pageErrors.length,
    consoleErrors,
    pageErrors,
    gridPngPath,
    perClip: clipResults,
    passed: failures.length === 0,
    failures,
  };

  const reportJsonPath = path.join(opts.outDir, 'e2e_ban_thu_ui_report.json');
  fs.writeFileSync(reportJsonPath, JSON.stringify(report, null, 2), 'utf8');

  console.log(`[K218] Grid PNG  : ${gridPngPath}`);
  console.log(`[K218] Report    : ${reportJsonPath}`);
  console.log(
    `[K218] VERDICT   : ${report.passed ? 'PASS' : 'FAIL'} | FPS p50=${fpsSummary.fpsP50}, blink=${finalBlink?.reopenedCount ?? 0}/${finalBlink?.closedCount ?? 0} (maxClosed=${finalBlink?.maxConsecutiveClosedMs ?? 0}ms), errors=${consoleErrors.length + pageErrors.length}`
  );
  if (!report.passed) {
    for (const f of failures) console.error('  -', f);
    process.exit(1);
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error('[K218] Lỗi không mong đợi:', err);
    process.exit(1);
  });
}
