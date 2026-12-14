#!/usr/bin/env node
/**
 * scripts/verify-k237-cup-stage.mjs — Kiểm chứng chống lưu ảnh AMOLED 30 phút tua nhanh (K237)
 * ============================================================================================
 * Chạy trên trình duyệt không giao diện (Chromium + Playwright):
 * - Nạp `cup.html?mock=1&profile=pi` từ `liva-ui/dist` ở khung dọc chuẩn 1080×2400.
 * - Tua nhanh đồng hồ sân khấu từ 0 tới 1 800 giây (30 phút rảnh) theo từng bước 30 giây (61 khung).
 * - Giải mã từng khung ảnh chụp thật sang lưới RGBA 270×600 (phủ 100% khung hình), theo dõi mọi
 *   điểm ảnh sáng (`luma >= 28`) có đứng yên liên tiếp (`max(|ΔR|, |ΔG|, |ΔB|) <= 4`) quá 120 giây
 *   (2 phút) hay không.
 * - Tuỳ chọn `--nc-freeze`: đóng băng đồng hồ tại `t = 0` (đối chứng âm) để chứng minh bộ đo bắt
 *   được lỗi lưu ảnh (`exit 1`) khi tắt trôi sân khấu.
 *
 * Ví dụ:
 *   node scripts/verify-k237-cup-stage.mjs --dist liva-ui/dist
 *   node scripts/verify-k237-cup-stage.mjs --dist liva-ui/dist --nc-freeze
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(path.join(REPO_ROOT, 'package.json'));

function parseArgs(argv) {
  const opts = {
    distDir: path.join(REPO_ROOT, 'liva-ui', 'dist'),
    modelPath: process.env.LIVA_E2E_MODEL || '',
    durationSec: 1800,
    stepSec: 30,
    maxStationarySec: 120,
    brightLumaThreshold: 28,
    rgbDeltaTolerance: 4,
    sampleWidth: 270,
    sampleHeight: 600,
    ncFreeze: false,
    outJson: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i] ?? '';
    if (a === '--dist') opts.distDir = path.resolve(next());
    else if (a === '--model') opts.modelPath = path.resolve(next());
    else if (a === '--duration-sec') opts.durationSec = Number(next()) || 1800;
    else if (a === '--step-sec') opts.stepSec = Number(next()) || 30;
    else if (a === '--max-stationary-sec') opts.maxStationarySec = Number(next()) || 120;
    else if (a === '--nc-freeze') opts.ncFreeze = true;
    else if (a === '--out-json') opts.outJson = path.resolve(next());
  }
  return opts;
}

function resolveChrome() {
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
  return candidates.find((p) => fs.existsSync(p));
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.vrm': 'model/gltf-binary',
  '.vrma': 'model/gltf-binary',
  '.wasm': 'application/wasm',
};

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { chromium } = require('playwright');

  const safeDist = path.resolve(opts.distDir);
  if (!fs.existsSync(path.join(safeDist, 'cup.html'))) {
    console.error(`Không thấy cup.html trong ${safeDist}. Hãy build liva-ui trước.`);
    process.exit(2);
  }

  const fallbackHubModel = path.resolve(
    'G:/My Drive/LIVA_Agent_Hub/artifacts/bellatrix/k213-mieng-to/bellatrix-0.2.3-mieng-to15.vrm',
  );
  const resolvedModel =
    opts.modelPath && fs.existsSync(opts.modelPath)
      ? opts.modelPath
      : fs.existsSync(fallbackHubModel)
        ? fallbackHubModel
        : '';

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (
      (urlPath === '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm' ||
        urlPath === '/models/vrm/bellatrix-0.2.0-k184.vrm') &&
      !fs.existsSync(path.join(safeDist, urlPath.replace(/^\/+/, ''))) &&
      resolvedModel
    ) {
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'no-store' });
      fs.createReadStream(resolvedModel).pipe(res);
      return;
    }
    const rel = urlPath === '/' ? 'cup.html' : urlPath.replace(/^\/+/, '');
    const full = path.resolve(safeDist, rel);
    if (!full.startsWith(safeDist) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const chromePath = resolveChrome();
  const browser = await chromium.launch({
    ...(chromePath ? { executablePath: chromePath } : {}),
    headless: true,
    args: ['--use-gl=angle', '--enable-webgl', '--ignore-gpu-blocklist', '--no-sandbox'],
  });

  const consoleErrors = [];
  const pageErrors = [];

  try {
    const page = await browser.newPage({
      viewport: { width: 1080, height: 2400 },
      deviceScaleFactor: 1,
    });
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => pageErrors.push(String(e)));

    // Trang phụ giải mã PNG thật của Chromium thành lưới RGBA (không cần thư viện ngoài)
    const decPage = await browser.newPage({ viewport: { width: opts.sampleWidth, height: opts.sampleHeight } });
    await decPage.setContent(
      `<!doctype html><html><body><canvas id="c" width="${opts.sampleWidth}" height="${opts.sampleHeight}"></canvas></body></html>`,
    );
    await decPage.evaluate(
      ({ w, h, brightLuma, rgbTol, stepSec }) => {
        const c = document.getElementById('c');
        const ctx = c.getContext('2d', { willReadFrequently: true });
        const n = w * h;
        let prev = null;
        const streak = new Uint16Array(n);
        const maxStreak = new Uint16Array(n);
        let totalSamples = 0;
        let maxBrightPixelsInAnyFrame = 0;

        window.__BURNIN__ = {
          async pushPngBase64(b64) {
            const resp = await fetch('data:image/png;base64,' + b64);
            const bmp = await createImageBitmap(await resp.blob());
            ctx.clearRect(0, 0, w, h);
            ctx.drawImage(bmp, 0, 0, w, h);
            bmp.close();
            const cur = ctx.getImageData(0, 0, w, h).data;
            let brightCount = 0;

            for (let i = 0; i < n; i += 1) {
              const off = i * 4;
              const r = cur[off];
              const g = cur[off + 1];
              const b = cur[off + 2];
              const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
              const isBright = luma >= brightLuma;
              if (isBright) brightCount += 1;

              if (prev !== null && isBright) {
                const pr = prev[off];
                const pg = prev[off + 1];
                const pb = prev[off + 2];
                const pLuma = 0.2126 * pr + 0.7152 * pg + 0.0722 * pb;
                const d = Math.max(Math.abs(r - pr), Math.abs(g - pg), Math.abs(b - pb));
                if (pLuma >= brightLuma && d <= rgbTol) {
                  streak[i] += stepSec;
                  if (streak[i] > maxStreak[i]) maxStreak[i] = streak[i];
                } else {
                  streak[i] = 0;
                }
              } else {
                streak[i] = 0;
              }
            }
            if (brightCount > maxBrightPixelsInAnyFrame) maxBrightPixelsInAnyFrame = brightCount;
            prev = new Uint8ClampedArray(cur);
            totalSamples += 1;
          },
          summary(maxAllowedSec) {
            let worstSec = 0;
            let worstIdx = -1;
            let overLimitCount = 0; let minOx = 9999, maxOx = -1, minOy = 9999, maxOy = -1; const bands = { topHud: 0, avatar: 0, bottomControls: 0 };
            for (let i = 0; i < n; i += 1) {
              if (maxStreak[i] > worstSec) {
                worstSec = maxStreak[i];
                worstIdx = i;
              }
              if (maxStreak[i] > maxAllowedSec) {
                overLimitCount += 1;
                const px = (i % w) * (1080 / w);
                const py = Math.floor(i / w) * (2400 / h);
                if (px < minOx) minOx = px; if (px > maxOx) maxOx = px;
                if (py < minOy) minOy = py; if (py > maxOy) maxOy = py;
                if (py < 200) bands.topHud += 1;
                else if (py >= 2250) bands.bottomControls += 1;
                else bands.avatar += 1;
              }
            }
            const worstX = worstIdx >= 0 ? (worstIdx % w) * (1080 / w) : -1;
            const worstY = worstIdx >= 0 ? Math.floor(worstIdx / w) * (2400 / h) : -1;
            return {
              totalSamples,
              gridPixels: n,
              maxBrightPixelsInAnyFrame,
              maxStationaryBrightSec: worstSec,
              pixelsOverLimit: overLimitCount,
              worstPixelApproxViewportCoord: { x: worstX, y: worstY }, overLimitBounds: overLimitCount ? { minOx, maxOx, minOy, maxOy, bands } : null,
            };
          },
        };
      },
      {
        w: opts.sampleWidth,
        h: opts.sampleHeight,
        brightLuma: opts.brightLumaThreshold,
        rgbTol: opts.rgbDeltaTolerance,
        stepSec: opts.stepSec,
      },
    );

    await page.goto(`http://127.0.0.1:${port}/cup.html?mock=1&profile=pi`, { waitUntil: 'networkidle' });
    await page
      .waitForFunction(() => Boolean(window.__LIVA_CUP_MOCK__ && window.__LIVA_CUP_MOCK__.isModelReady()), {
        timeout: 25000,
      })
      .catch(() => {});
    await page.waitForTimeout(700);

    await page.evaluate(() => {
      window.__LIVA_CUP_MOCK__?.setStageModeOverride?.('idle');
    });

    const driftBounds = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    const totalSteps = Math.floor(opts.durationSec / opts.stepSec);
    for (let step = 0; step <= totalSteps; step += 1) {
      const simMs = opts.ncFreeze ? 0 : step * opts.stepSec * 1000;
      const snap = await page.evaluate((ms) => window.__LIVA_CUP_MOCK__?.setStageTimeMs?.(ms) ?? null, simMs);
      if (snap) {
        driftBounds.minX = Math.min(driftBounds.minX, snap.driftX);
        driftBounds.maxX = Math.max(driftBounds.maxX, snap.driftX);
        driftBounds.minY = Math.min(driftBounds.minY, snap.driftY);
        driftBounds.maxY = Math.max(driftBounds.maxY, snap.driftY);
      }
      // Đợi 1 nhịp compositor để CSS transform + Canvas2D hiển thị xong
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const pngBuf = await page.screenshot({ type: 'png' });
      await decPage.evaluate((b64) => window.__BURNIN__.pushPngBase64(b64), pngBuf.toString('base64'));
    }

    const stats = await decPage.evaluate((limit) => window.__BURNIN__.summary(limit), opts.maxStationarySec);
    const passed =
      consoleErrors.length === 0 &&
      pageErrors.length === 0 &&
      stats.maxBrightPixelsInAnyFrame > 0 &&
      stats.pixelsOverLimit === 0 &&
      stats.maxStationaryBrightSec <= opts.maxStationarySec;

    const report = {
      ncFreeze: opts.ncFreeze,
      durationSec: opts.durationSec,
      stepSec: opts.stepSec,
      maxStationaryAllowedSec: opts.maxStationarySec,
      brightLumaThreshold: opts.brightLumaThreshold,
      rgbDeltaTolerance: opts.rgbDeltaTolerance,
      driftBounds,
      ...stats,
      consoleErrors,
      pageErrors,
      passed,
    };

    if (opts.outJson) {
      fs.mkdirSync(path.dirname(opts.outJson), { recursive: true });
      fs.writeFileSync(opts.outJson, JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
    if (!passed) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
