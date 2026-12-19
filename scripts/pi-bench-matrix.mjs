#!/usr/bin/env node
/**
 * scripts/pi-bench-matrix.mjs — Gói buổi đo Raspberry Pi 5 (~75 phút) thành một lệnh (KA20)
 * =========================================================================================
 * Điều phối toàn bộ buổi đo trên Raspberry Pi 5 qua đường hầm CDP loopback (`127.0.0.1:9222`)
 * và SSH tới Pi, hoặc chạy khô (`--dry-run`) hoàn toàn trên PC (`cup.html?mock=1`) mà
 * KHÔNG bật Pi / KHÔNG gọi SSH.
 *
 * Bao phủ 4 phần yêu cầu (`pool_2026-12-14_3d.md` Phần 2–5):
 *   1. Ma trận đầy đủ (`--preset staged` hoặc `--preset cartesian`):
 *      model (`to15`, `k184`, `ka10-1k-pi`/`ka2-1k-pi`) × AA (`off|msaa|fxaa`) × scale (`1|0.85|0.75`)
 *      × khung (`full|bust`) × nhép môi (`rms|phoneme`), gọi `scripts/cup-frame-trace.mjs` và
 *      `deploy/cup/soak.sh`, tự ghi báo cáo Markdown, tự đề xuất cấu hình thắng theo Cổng 1–3.
 *   2. Lớp tự kiểm avatar (`--with-avatar-qa`): chạy `scripts/avatar-qa.mjs` (KA22) và
 *      `scripts/avatar-visual-qa.mjs` (KA23, nếu đã có), gộp tóm tắt vào cùng báo cáo.
 *   3. Bài kiểm nạp lại trang 10 lần (`--reload-test 10`, KA24): đo `gpuBusy`, `__LIVA_CUP_FPS__`,
 *      và số worker còn sống qua CDP `Target.getTargets`, cảnh báo khi lệch > 10% so với lần 1.
 *   4. Ma trận chốt trần khung & MSAA (`--preset ka25-matrix`, KA25):
 *      `maxfps ∈ {30, 50}` × `aa ∈ {msaa, off}`, khởi động lại Chromium + xoá `Default/Cache` mỗi ô,
 *      kiểm nạp VRM thật bằng `drawCalls > 0`, chạy bền 10 phút kèm 2 nhân CPU 100%, ghi nhiệt mỗi 30 s,
 *      dừng cứng ở 80 °C, đề xuất ô thắng đạt Cổng 1/2 và nhiệt ≤ 75 °C.
 *
 * Chịu lỗi giữa chừng: lưu trạng thái nguyên tử `state.json` sau từng bước để `--resume` chạy tiếp.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  KA20_SCHEMA_VERSION,
  MODEL_LOADED_LOG_MARKER,
  MODEL_MISMATCH_LABEL,
  MODEL_MISMATCH_STATUS,
  buildCupQueryString,
  buildMatrixCells,
  buildPiModelSwapCommand,
  checkThermalSafety,
  computeRunConfigHash,
  evaluateGate1,
  evaluateGate2,
  evaluateModelIdentity,
  evaluateReloadLeak,
  extractLoadedModelPath,
  loadResumeState,
  parseCliArgs,
  parseSha256SumOutput,
  parseSoakSummary,
  parseVcGenCmdStats,
  percentile,
  recommendWinner,
  renderMarkdownReport,
  resolveAppDefaultModelFilename,
  round2,
  saveResumeStateAtomic,
  summarizeKa22Report,
  validateLoopbackUrl,
  validateModelFilename,
} from './lib/pi-bench-matrix-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = Object.freeze({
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
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.vrm': 'model/gltf-binary',
  '.vrma': 'model/gltf-binary',
  '.glb': 'model/gltf-binary',
  '.ico': 'image/x-icon',
});

export function printHelp() {
  console.log(`Sử dụng: node scripts/pi-bench-matrix.mjs [tuỳ chọn]

Chế độ chạy:
  --dry-run                       Chạy khô hoàn toàn trên PC bằng cup.html?mock=1 (KHÔNG bật/SSH Pi)
  --preset <staged|ka25-matrix|cartesian>
                                  Bộ ô đo (mặc định: staged ~75 phút; ka25-matrix = 4 ô trần/MSAA)
  --resume                        Đọc state.json trong --work-dir và chạy tiếp các ô chưa xong

Kết nối Pi thật (chỉ dùng khi KHÔNG có --dry-run):
  --cdp <http://127.0.0.1:9222>   Địa chỉ hầm CDP loopback (từ chối địa chỉ không phải loopback)
  --cup-url <http://127.0.0.1:9555/cup.html>
                                  URL trang Cốc đang phục vụ trên Pi (mặc định: http://127.0.0.1:9555/cup.html)
  --pi-host <user@host>           Đích SSH tới Pi 5 để đọc vcgencmd, đổi model, chạy soak.sh
  --pi-bench-dir </tmp/td11-bench> Thư mục tạm chứa web/ & models/ trên Pi
  --pi-soak-script </tmp/td11-bench/soak.sh>
                                  Đường dẫn script soak.sh trên Pi

Lọc ma trận & thời lượng:
  --models <ds>                   Danh sách model (vd: to15,k184,ka10-1k-pi hoặc id=duong_dan.vrm khi dry-run)
  --aa <off,msaa,fxaa>            Các chế độ khử răng cưa
  --scale <1,0.85,0.75>           Các tỉ lệ điểm ảnh
  --frame <full,bust>             Các chế độ khung hình
  --lipsync <rms,phoneme>         Các chế độ nhép môi
  --maxfps <30,50>                Trần FPS cho preset ka25-matrix
  --hz <50|60>                    Tần số màn hình đích (Pi thật = 50, dry-run PC = 60)
  --cell-seconds <giây>           Thời lượng trace mỗi ô (mặc định: 60 Pi / 3 dry-run)
  --gate2-seconds <giây>          Thời lượng Cổng 2 (mặc định: 180 Pi / 4 dry-run)
  --soak-minutes <phút>           Thời lượng Cổng 3 soak.sh (mặc định: 30 Pi / 1 dry-run)
  --soak-seconds <giây>           Thời lượng mỗi ô ka25-matrix (mặc định: 600 Pi / 4 dry-run)
  --cpu-stress <số_nhân>          Số nhân CPU bận 100% cho ka25-matrix (mặc định: 2)
  --reload-test <N>               Số lần nạp lại kiểm rò GPU KA24 (mặc định: 10; 0 để bỏ)
  --skip-reload                   Bỏ qua bước kiểm nạp lại 10 lần
  --skip-soak                     Bỏ qua bước Cổng 3 Soak

An toàn nhiệt & lớp kiểm avatar:
  --thermal-stop-c <°C>           Dừng khẩn cấp ngay khi SoC >= ngưỡng này (mặc định: 80)
  --thermal-pass-c <°C>           Ngưỡng nhiệt khuyến nghị cho ô thắng (mặc định: 75)
  --with-avatar-qa                Chạy thêm KA22 (avatar-qa.mjs) & KA23 (avatar-visual-qa.mjs nếu có)
  --avatar-qa-golden-dir <dir>    Thư mục ảnh chuẩn cho KA23 (trên Hub)

Đầu ra & đường dẫn cục bộ:
  --web-dir <dir>                 Thư mục liva-ui/dist cho --dry-run (mặc định: liva-ui/dist)
  --work-dir <dir>                Thư mục lưu state.json, trace JSON/MD, ảnh (mặc định: .tmp/ka20-pi-bench)
  --out-report <file.md>          Tệp báo cáo Markdown đầu ra
  --chrome <đường_dẫn>            Trình duyệt Chromium/Chrome tuỳ chọn cho --dry-run
  -h, --help                      In hướng dẫn này
`);
}

function getGitShortCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

function loadPlaywright() {
  const require = createRequire(path.join(REPO_ROOT, 'package.json'));
  return require('playwright');
}

function resolveLocalChromePath(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(`Không tìm thấy trình duyệt tại --chrome: ${explicitPath}`);
    }
    return explicitPath;
  }
  const candidates =
    process.platform === 'win32'
      ? [
          process.env.LIVA_CHROME_PATH,
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            process.env.LIVA_CHROME_PATH,
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            process.env.LIVA_CHROME_PATH,
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
            '/usr/bin/google-chrome',
          ];

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** Khởi động máy chủ tĩnh loopback cho `--dry-run`, hỗ trợ đổi tệp VRM linh hoạt theo từng ô mà không sửa dist. */
async function startDryRunStaticServer(webDir, initialVrmPath = null) {
  if (!fs.existsSync(path.join(webDir, 'cup.html'))) {
    throw new Error(
      `Không tìm thấy '${path.join(webDir, 'cup.html')}'. Hãy chạy 'npm run build:ui' hoặc truyền --web-dir.`,
    );
  }
  let activeVrmOverride = initialVrmPath;
  const vrmRequests = [];

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    const decoded = decodeURIComponent(urlPath);
    const rel = decoded === '/' ? 'cup.html' : decoded.replace(/^\/+/, '');
    if (rel.toLowerCase().endsWith('.vrm')) {
      vrmRequests.push({ ts: Date.now(), url: decoded, override: activeVrmOverride ? path.basename(activeVrmOverride) : null });
    }

    let filePath = path.resolve(webDir, rel);
    const rootWithSep = webDir.endsWith(path.sep) ? webDir : `${webDir}${path.sep}`;
    if (filePath !== webDir && !filePath.startsWith(rootWithSep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    if (activeVrmOverride && /^models\/vrm\/[^/]+\.vrm$/i.test(rel.replace(/\\/g, '/'))) {
      filePath = activeVrmOverride;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}/cup.html`,
    setVrmOverride(localVrmPath) {
      activeVrmOverride = localVrmPath || null;
    },
    getVrmRequestCount() {
      return vrmRequests.length;
    },
    getVrmRequestsSince(idx) {
      return vrmRequests.slice(idx);
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function runCommandAsync(cmd, args, { cwd = REPO_ROOT, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeoutMs);
    }
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut });
    });
  });
}

function sha256OfLocalFile(filePath) {
  if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** Tạo bộ điều khiển phần cứng Pi qua SSH (tuyệt đối không được tạo khi `--dry-run`). */
function createLivePiController(opts, targetModelFilename) {
  if (!opts.piHost) {
    throw new Error('Chế độ Pi thật bắt buộc truyền --pi-host <user@host> (hoặc dùng --dry-run trên PC)');
  }

  const sshSync = (remoteCmd, timeoutMs = 60_000) =>
    execFileSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', opts.piHost, remoteCmd], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    }).trim();

  let currentModelFile = null;
  let currentIdentity = null;

  return {
    isDryRun: false,
    readStats() {
      const raw = sshSync(
        'vcgencmd measure_temp; vcgencmd get_throttled; ' +
          'printf "rss_kib=%s\\n" "$(ps -C chromium -o rss= 2>/dev/null | awk \'{s+=$1} END {print s+0}\')"; ' +
          'printf "load=%s\\n" "$(cut -d" " -f1 /proc/loadavg)"',
      );
      return parseVcGenCmdStats(raw);
    },
    /** Chép model vào tên đích của app (KA75) và trả SHA-256 nguồn/đích đọc trên Pi sau khi chép. */
    swapModel(cell) {
      const cleanName = validateModelFilename(cell.modelFile);
      if (cleanName === currentModelFile && currentIdentity) return currentIdentity;
      const swap = buildPiModelSwapCommand({
        piBenchDir: opts.piBenchDir,
        modelFile: cleanName,
        targetFilename: targetModelFilename,
      });
      const sums = parseSha256SumOutput(sshSync(swap.command));
      currentModelFile = cleanName;
      currentIdentity = {
        targetFilename: targetModelFilename,
        sourceSha256: sums.get(swap.src) ?? null,
        targetSha256: sums.get(swap.dst) ?? null,
      };
      return currentIdentity;
    },
    restartBrowserClean() {
      const dir = opts.piBenchDir;
      const cupUrl = opts.cupBaseUrl;
      const cmd = [
        'export XDG_RUNTIME_DIR=/run/user/$(id -u) WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-wayland-0}"',
        `if [ -f "${dir}/chrome.pid" ]; then kill "$(cut -d= -f2 "${dir}/chrome.pid")" 2>/dev/null || true; fi`,
        'sleep 3',
        `rm -rf "${dir}/profile/Default/Cache" "${dir}/profile/Default/Code Cache"`,
        `nohup setsid /usr/bin/chromium --use-angle=gles --kiosk --ozone-platform=wayland --noerrdialogs --disable-infobars --disable-session-crashed-bubble --autoplay-policy=no-user-gesture-required --check-for-update-interval=31536000 --password-store=basic --no-first-run --user-data-dir="${dir}/profile" --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 "${cupUrl}?profile=pi&mock=1" > "${dir}/chromium.log" 2>&1 &`,
        `echo "CHROME_PID=$!" > "${dir}/chrome.pid"`,
        'for i in $(seq 1 30); do ss -ltn | grep -q "127.0.0.1:9222" && break; sleep 1; done',
        'sleep 8',
      ].join('; ');
      sshSync(cmd, 90_000);
    },
    startCpuStress(cores) {
      if (!cores || cores <= 0) return [];
      const out = sshSync(
        `for i in $(seq 1 ${cores}); do nohup python3 -I -c "while True: pass" >/dev/null 2>&1 & echo "$!"; done`,
      );
      return out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => /^\d+$/.test(s));
    },
    stopCpuStress(pids) {
      const clean = (pids || []).filter((p) => /^\d+$/.test(String(p)));
      if (clean.length === 0) return;
      try {
        sshSync(`kill ${clean.join(' ')} 2>/dev/null || true`);
      } catch {
        // Bỏ qua nếu tiến trình đã kết thúc
      }
    },
    async runSoak(minutes, outCsvRemote) {
      const args = [
        '-o',
        'BatchMode=yes',
        opts.piHost,
        `"${opts.piSoakScript}" --minutes ${minutes} --interval 10 --output "${outCsvRemote}" --fail-on-throttle`,
      ];
      const res = await runCommandAsync('ssh', args, {
        timeoutMs: (minutes * 60 + 180) * 1000,
      });
      let csvText = '';
      try {
        csvText = sshSync(`cat "${outCsvRemote}"`, 30_000);
      } catch {
        csvText = '';
      }
      const parsed = parseSoakSummary(res.stdout, csvText);
      return {
        exitCode: res.code,
        ...parsed,
        rawStdoutTail: res.stdout.split(/\r?\n/).slice(-20).join('\n'),
      };
    },
  };
}

/** Bộ mô phỏng telemetry nhiệt Pi cho chế độ `--dry-run` trên PC (0 chạm Pi / 0 SSH). */
function createDryRunController(staticServer, targetModelFilename, webDir) {
  let stepCounter = 0;
  return {
    isDryRun: true,
    readStats() {
      stepCounter += 1;
      const tempC = round2(54.2 + (stepCounter % 6) * 1.1);
      return {
        tempC,
        throttled: '0x0',
        chromiumRssMiB: round2(310 + (stepCounter % 5) * 4),
        load1: round2(0.85 + (stepCounter % 3) * 0.15),
        simulated: true,
      };
    },
    swapModel(cell) {
      staticServer.setVrmOverride(cell.modelLocalPath || null);
      // Dry-run: tệp đích là tệp máy chủ tĩnh trả cho `/models/vrm/<tên đích>`. Có `--models id=đường_dẫn`
      // thì máy chủ trả chính tệp đó cho mọi `.vrm`; không có thì nguồn là `<web-dir>/models/vrm/<tệp của ô>`.
      const vrmDir = path.join(webDir, 'models', 'vrm');
      const sourcePath = cell.modelLocalPath || path.join(vrmDir, validateModelFilename(cell.modelFile));
      const targetPath = cell.modelLocalPath || path.join(vrmDir, targetModelFilename);
      return {
        targetFilename: targetModelFilename,
        sourceSha256: sha256OfLocalFile(sourcePath),
        targetSha256: sha256OfLocalFile(targetPath),
      };
    },
    restartBrowserClean() {
      // Trong dry-run, browser context mới được tạo lại trực tiếp ở vòng chạy PC
    },
    startCpuStress() {
      return [];
    },
    stopCpuStress() {},
    async runSoak(minutes) {
      const samples = Math.max(3, Math.min(6, minutes * 3));
      const syntheticCsv = [
        'timestamp_utc,sample_idx,temp_c,throttled_hex,uv,cap,thr,soft,uvo,capo,thro,softo,ch_cpu,ch_rss,br_cpu,br_rss,mem_avail,mem_free,v3d,pmic',
        ...Array.from({ length: samples }, (_, i) => {
          const t = (56.0 + i * 0.8).toFixed(1);
          return `2026-12-14T15:00:0${i}Z,${i + 1},${t},0x0,0,0,0,0,0,0,0,0,42.0,327680,3.2,24576,6120,4096,910.0,55.0`;
        }),
      ].join('\n');
      const parsed = parseSoakSummary('', syntheticCsv);
      return {
        exitCode: 0,
        simulated: true,
        ...parsed,
        rawStdoutTail: '[dry-run PC] Mô phỏng soak.sh (0 bật Pi)',
      };
    },
  };
}

async function connectCdpPage(chromium, cdpUrl) {
  const browser = await chromium.connectOverCDP(cdpUrl);
  const ctx = browser.contexts()[0];
  if (!ctx) {
    await browser.close();
    throw new Error(`Không tìm thấy BrowserContext trên CDP ${cdpUrl}`);
  }
  const page = ctx.pages().find((p) => p.url().includes('cup.html')) ?? ctx.pages()[0];
  if (!page) {
    await browser.close();
    throw new Error(`Không tìm thấy tab đang mở trên CDP ${cdpUrl}`);
  }
  return { browser, ctx, page };
}

async function probeWebGlCapabilities(chromium, cdpUrl, cupBaseUrl) {
  const { browser, page } = await connectCdpPage(chromium, cdpUrl);
  try {
    if (!page.url().includes('cup.html')) {
      await page.goto(`${cupBaseUrl}?profile=pi&mock=1`, {
        waitUntil: 'domcontentloaded',
        timeout: 45_000,
      });
    }
    return await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      if (!gl) return { webgl2: false };
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
      const exts = gl.getSupportedExtensions() ?? [];
      return {
        webgl2: true,
        vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
        renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        maxSamples: gl.getParameter(gl.MAX_SAMPLES),
        maxTexture: gl.getParameter(gl.MAX_TEXTURE_SIZE),
        maxAnisotropy: aniso ? gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) : null,
        astc: exts.includes('WEBGL_compressed_texture_astc'),
        etc: exts.includes('WEBGL_compressed_texture_etc'),
        s3tc: exts.includes('WEBGL_compressed_texture_s3tc'),
        dpr: window.devicePixelRatio,
        viewport: [window.innerWidth, window.innerHeight],
      };
    });
  } finally {
    await browser.close(); // Chỉ ngắt CDP, không đóng trình duyệt
  }
}

async function runCupFrameTraceCdp(cdpUrl, seconds, hz, outJson, outMd) {
  const traceScript = path.join(REPO_ROOT, 'scripts', 'cup-frame-trace.mjs');
  const args = [
    traceScript,
    '--cdp',
    cdpUrl,
    '--seconds',
    String(seconds),
    '--warmup',
    '1',
    '--hz',
    String(hz),
    '--no-fps-window',
    '--out-json',
    outJson,
    '--out-md',
    outMd,
  ];
  const res = await runCommandAsync(process.execPath, args, {
    cwd: REPO_ROOT,
    timeoutMs: Math.max(60_000, (seconds + 45) * 1000),
  });
  let report = null;
  if (fs.existsSync(outJson)) {
    try {
      report = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    } catch {
      report = null;
    }
  }
  return { exitCode: res.code, report, stderr: res.stderr };
}

async function countWorkerTargetsViaCdp(ctx, page) {
  const session = await ctx.newCDPSession(page);
  try {
    const res = await session.send('Target.getTargets');
    const targets = Array.isArray(res?.targetInfos) ? res.targetInfos : [];
    const workers = targets.filter(
      (t) => t.type === 'worker' || t.type === 'dedicated_worker' || t.type === 'service_worker',
    );
    return { totalTargets: targets.length, workerTargets: workers.length };
  } finally {
    await session.detach().catch(() => {});
  }
}

async function executeCell({
  cell,
  opts,
  chromium,
  cdpUrl,
  cupBaseUrl,
  controller,
  workDir,
  onRestartDryRunBrowser,
}) {
  let activeCdpUrl = cdpUrl;
  const swapIdentity = controller.swapModel(cell) ?? {};
  if (cell.freshBrowser) {
    if (opts.dryRun && typeof onRestartDryRunBrowser === 'function') {
      activeCdpUrl = (await onRestartDryRunBrowser()) || activeCdpUrl;
    } else if (!opts.dryRun) {
      controller.restartBrowserClean();
    }
  }

  const before = controller.readStats();
  const preThermal = checkThermalSafety(before.tempC, opts.thermalStopC, opts.thermalPassC);
  if (preThermal.shouldAbort) {
    return {
      ...cell,
      status: 'aborted_thermal',
      abortedReason: preThermal.reason,
      tempBeforeC: before.tempC,
      maxTempC: before.tempC,
      throttledAfter: before.throttled,
    };
  }

  const targetUrl = `${cupBaseUrl}?${cell.query}`;
  const traceJson = path.join(workDir, 'traces', `${cell.id}.json`);
  const traceMd = path.join(workDir, 'traces', `${cell.id}.md`);
  fs.mkdirSync(path.dirname(traceJson), { recursive: true });

  const { browser, page } = await connectCdpPage(chromium, activeCdpUrl);
  const errors = [];
  const fpsSamples = [];
  const tempSeries = [{ tSec: 0, ...before }];
  let stressPids = [];
  let abortedReason = null;
  let loadedModelPath = null;

  try {
    const onConsole = (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text().slice(0, 200)}`);
      }
      if (msg.text().includes(MODEL_LOADED_LOG_MARKER)) {
        // KA75: đọc `modelPath` từ đối số log của VRMEngine qua CDP (cùng trang đang đo FPS).
        Promise.all(msg.args().map((a) => a.jsonValue().catch(() => null)))
          .then((vals) => {
            const p = extractLoadedModelPath(vals);
            if (p) loadedModelPath = p;
          })
          .catch(() => {});
      }
    };
    const onPageError = (err) => {
      errors.push(`pageerror: ${String(err).slice(0, 200)}`);
    };
    page.on('console', onConsole);
    page.on('pageerror', onPageError);

    const t0 = Date.now();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // Đợi VRM nạp xong và có drawCalls > 0 (xác minh dựng model thật)
    let readySnap = null;
    const readyDeadline = Date.now() + (opts.dryRun ? 30_000 : 120_000);
    while (Date.now() < readyDeadline) {
      readySnap = await page.evaluate(() => window.__LIVA_CUP_FPS__ ?? null).catch(() => null);
      if (readySnap && readySnap.drawCalls > 0 && readySnap.sampleCount >= 2) {
        break;
      }
      await page.waitForTimeout(500);
    }
    const readyMs = Date.now() - t0;

    // KA75: ô chỉ được ghi số khi tệp đích và model trang báo đã nạp khớp nhau.
    const loadedDeadline = Date.now() + 3000;
    while (!loadedModelPath && Date.now() < loadedDeadline) {
      await page.waitForTimeout(100);
    }
    const modelCheck = evaluateModelIdentity({
      targetFilename: swapIdentity.targetFilename,
      sourceSha256: swapIdentity.sourceSha256 ?? null,
      targetSha256: swapIdentity.targetSha256 ?? null,
      loadedModelPath,
    });
    if (!modelCheck.ok) {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
      console.warn(`[ka20]    -> ${MODEL_MISMATCH_LABEL}: ${modelCheck.reasons.join('; ')}`);
      return {
        ...cell,
        status: MODEL_MISMATCH_STATUS,
        verdict: MODEL_MISMATCH_LABEL,
        modelCheck,
        readyMs,
        errorCount: errors.length,
        errors: errors.slice(0, 10),
        tempBeforeC: before.tempC,
        maxTempC: before.tempC,
        throttledAfter: before.throttled,
      };
    }
    // Ổn định ngắn trước khi đo
    await page.waitForTimeout(opts.dryRun ? 1000 : 5000);

    if (cell.cpuStress > 0) {
      stressPids = controller.startCpuStress(cell.cpuStress);
    }

    const traceSec = Math.min(cell.seconds, opts.dryRun ? cell.seconds : Math.min(cell.seconds, 180));
    const tracePromise = runCupFrameTraceCdp(activeCdpUrl, traceSec, opts.hz, traceJson, traceMd);

    const measureEnd = Date.now() + cell.seconds * 1000;
    let lastSampleCount = -1;
    let lastTempTs = Date.now();
    const thermalIntervalMs = Math.max(1000, opts.thermalSampleSec * 1000);

    while (Date.now() < measureEnd) {
      const snap = await page.evaluate(() => window.__LIVA_CUP_FPS__ ?? null).catch(() => null);
      if (snap && snap.sampleCount !== lastSampleCount) {
        lastSampleCount = snap.sampleCount;
        fpsSamples.push(snap);
      }

      if (Date.now() - lastTempTs >= thermalIntervalMs) {
        lastTempTs = Date.now();
        const st = controller.readStats();
        tempSeries.push({ tSec: Math.round((Date.now() - t0) / 1000), ...st });
        const check = checkThermalSafety(st.tempC, opts.thermalStopC, opts.thermalPassC);
        if (check.shouldAbort) {
          abortedReason = check.reason;
          break;
        }
      }
      await page.waitForTimeout(500);
    }

    const traceRes = await tracePromise;
    page.off('console', onConsole);
    page.off('pageerror', onPageError);

    const after = controller.readStats();
    tempSeries.push({ tSec: Math.round((Date.now() - t0) / 1000), ...after });
    const postThermal = checkThermalSafety(after.tempC, opts.thermalStopC, opts.thermalPassC);
    if (!abortedReason && postThermal.shouldAbort) {
      abortedReason = postThermal.reason;
    }

    const fpsVals = fpsSamples.map((s) => s.currentFps).filter((v) => typeof v === 'number' && v > 0);
    const p95AppIntervals = fpsSamples
      .map((s) => s.p95FrameIntervalMs ?? s.frameTimeMs)
      .filter((v) => typeof v === 'number' && v > 0);
    const steadyFrameTimes = fpsSamples
      .map((s) => s.frameTimeMs)
      .filter((v) => typeof v === 'number' && v >= 0);
    const p95AppRenders = fpsSamples
      .map((s) => s.p95RenderMs)
      .filter((v) => typeof v === 'number' && v >= 0);
    const dcVals = fpsSamples.map((s) => s.drawCalls).filter((v) => typeof v === 'number' && v > 0);
    const temps = tempSeries.map((s) => s.tempC).filter((v) => typeof v === 'number' && Number.isFinite(v));

    const traceFrames = traceRes.report?.frames ?? null;
    const traceGpu = traceRes.report?.gpuBusy ?? null;
    const fpsAvg =
      fpsVals.length > 0
        ? round2(fpsVals.reduce((a, b) => a + b, 0) / fpsVals.length)
        : traceFrames?.averageFps ?? null;
    // Khi cửa sổ mẫu >= 60 s (Pi thật), dùng trung vị của p95RenderMs;
    // khi cửa sổ ngắn (dry-run PC < 60 mẫu), dùng p95 của frameTimeMs sau warmup để không dính khung biên dịch shader đầu tiên.
    const appP95RenderMs =
      fpsSamples.length >= 60
        ? percentile(p95AppRenders, 50)
        : percentile(steadyFrameTimes, 95) ?? percentile(p95AppRenders, 50) ?? readySnap?.frameTimeMs ?? null;

    return {
      ...cell,
      status: abortedReason ? 'aborted_thermal' : 'done',
      abortedReason,
      modelCheck,
      readyMs,
      sampleCount: fpsVals.length,
      fpsAvg,
      fpsP5: percentile(fpsVals, 5),
      appP95RenderMs,
      appP95IntervalMs: percentile(p95AppIntervals, 50),
      traceAvgFps: traceFrames?.averageFps ?? null,
      traceP95Ms: traceFrames?.intervalMs?.p95 ?? null,
      gpuBusyPct: traceGpu?.busyRatioPct ?? null,
      drawCallsP50: percentile(dcVals, 50) ?? readySnap?.drawCalls ?? 0,
      errorCount: errors.length,
      errors: errors.slice(0, 10),
      tempBeforeC: before.tempC,
      tempAfterC: after.tempC,
      maxTempC: temps.length > 0 ? round2(Math.max(...temps)) : after.tempC,
      throttledAfter: after.throttled,
      chromiumRssMiB: after.chromiumRssMiB,
      traceExitCode: traceRes.exitCode,
      tempSeries,
    };
  } finally {
    controller.stopCpuStress(stressPids);
    await browser.close();
  }
}

async function executeReloadTest({ opts, chromium, cdpUrl, cupBaseUrl, controller, workDir }) {
  const samples = [];
  const targetUrl = `${cupBaseUrl}?profile=pi&mock=1&fps=1`;
  let abortedReason = null;

  for (let idx = 1; idx <= opts.reloadCount; idx += 1) {
    const st = controller.readStats();
    const thermal = checkThermalSafety(st.tempC, opts.thermalStopC, opts.thermalPassC);
    if (thermal.shouldAbort) {
      abortedReason = thermal.reason;
      break;
    }

    const { browser, ctx, page } = await connectCdpPage(chromium, cdpUrl);
    const errors = [];
    try {
      const onErr = (e) => errors.push(String(e).slice(0, 180));
      page.on('pageerror', onErr);
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
      const deadline = Date.now() + (opts.dryRun ? 15_000 : 45_000);
      let snap = null;
      while (Date.now() < deadline) {
        snap = await page.evaluate(() => window.__LIVA_CUP_FPS__ ?? null).catch(() => null);
        if (snap && snap.drawCalls > 0 && snap.sampleCount >= 2) break;
        await page.waitForTimeout(400);
      }

      const traceJson = path.join(workDir, 'reload', `reload_${idx}.json`);
      const traceMd = path.join(workDir, 'reload', `reload_${idx}.md`);
      fs.mkdirSync(path.dirname(traceJson), { recursive: true });
      const traceRes = await runCupFrameTraceCdp(cdpUrl, opts.reloadTraceSeconds, opts.hz, traceJson, traceMd);
      const afterSnap = await page.evaluate(() => window.__LIVA_CUP_FPS__ ?? null).catch(() => snap);
      const targetCounts = await countWorkerTargetsViaCdp(ctx, page);
      page.off('pageerror', onErr);

      samples.push({
        reloadIndex: idx,
        fpsAvg: afterSnap?.currentFps ?? traceRes.report?.frames?.averageFps ?? null,
        appP95IntervalMs: afterSnap?.p95FrameIntervalMs ?? afterSnap?.frameTimeMs ?? null,
        traceP95Ms: traceRes.report?.frames?.intervalMs?.p95 ?? null,
        gpuBusyPct: traceRes.report?.gpuBusy?.busyRatioPct ?? null,
        drawCallsP50: afterSnap?.drawCalls ?? 0,
        workerTargets: targetCounts.workerTargets,
        totalTargets: targetCounts.totalTargets,
        errorCount: errors.length,
        tempC: st.tempC,
      });
    } finally {
      await browser.close();
    }
  }

  return {
    samples,
    evaluation: evaluateReloadLeak(samples),
    abortedReason,
  };
}

async function executeAvatarQaStage(opts, workDir) {
  const out = { ka22: null, ka23: null };
  const ka22Script = path.join(REPO_ROOT, 'scripts', 'avatar-qa.mjs');
  const ka22Dir = path.join(workDir, 'avatar-qa');
  fs.mkdirSync(ka22Dir, { recursive: true });

  if (fs.existsSync(ka22Script)) {
    const args = [ka22Script, '--advisory', '--no-calibrate', '--out-dir', ka22Dir];
    for (const m of opts.models) {
      if (m.localPath && fs.existsSync(m.localPath)) {
        args.push('--model', `${m.id}=${m.localPath}`);
      }
    }
    const res = await runCommandAsync(process.execPath, args, { cwd: REPO_ROOT, timeoutMs: 240_000 });
    const reportJsonPath = path.join(ka22Dir, 'report.json');
    let green = null;
    let yellow = null;
    let red = null;
    if (fs.existsSync(reportJsonPath)) {
      try {
        const rep = JSON.parse(fs.readFileSync(reportJsonPath, 'utf8'));
        const counts = summarizeKa22Report(rep);
        green = counts.green;
        yellow = counts.yellow;
        red = counts.red;
      } catch {
        // Bỏ qua lỗi đọc JSON
      }
    }
    out.ka22 = {
      exitCode: res.code,
      green,
      yellow,
      red,
      reportPath: reportJsonPath,
    };
  }

  const ka23Script = path.join(REPO_ROOT, 'scripts', 'avatar-visual-qa.mjs');
  if (fs.existsSync(ka23Script)) {
    const ka23Dir = path.join(workDir, 'avatar-qa-visual');
    fs.mkdirSync(ka23Dir, { recursive: true });
    const args = [ka23Script, '--no-calibrate', '--no-webm', '--out-dir', ka23Dir];
    for (const m of opts.models) {
      if (m.localPath && fs.existsSync(m.localPath)) {
        args.push('--model', `${m.id}=${m.localPath}`);
      }
    }
    if (opts.avatarQaGoldenDir) {
      args.push('--golden-dir', opts.avatarQaGoldenDir);
    }
    const ka22Json = path.join(ka22Dir, 'report.json');
    if (fs.existsSync(ka22Json)) {
      args.push('--merge-ka22-report', ka22Json);
    }
    const res = await runCommandAsync(process.execPath, args, { cwd: REPO_ROOT, timeoutMs: 600_000 });
    out.ka23 = {
      exitCode: res.code,
      status: res.code === 0 ? 'done' : 'failed',
      reportPath: path.join(ka23Dir, 'visual_report.json'),
    };
  }

  return out;
}

export async function runPiBenchMatrix(opts) {
  // KA75: tên tệp đích lấy từ cùng nguồn với app; thiếu hằng thì dừng ngay, không lùi về tên cứng.
  const targetModelFilename = opts.targetModelFilename ?? resolveAppDefaultModelFilename(REPO_ROOT);
  fs.mkdirSync(opts.workDir, { recursive: true });
  const statePath = path.join(opts.workDir, 'state.json');
  const cells = buildMatrixCells(opts);
  const configHash = computeRunConfigHash(opts, cells);

  let state = {
    schemaVersion: KA20_SCHEMA_VERSION,
    configHash,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    meta: {
      dryRun: opts.dryRun,
      preset: opts.preset,
      gitCommit: getGitShortCommit(),
      host: `${os.hostname()} (${os.platform()}/${os.arch()})`,
      hz: opts.hz,
      thermalStopC: opts.thermalStopC,
      thermalPassC: opts.thermalPassC,
      targetModelFilename,
    },
    gpuInfo: null,
    cellResults: {},
    reloadTest: null,
    gate2Result: null,
    soakResult: null,
    avatarQa: null,
    abortedReason: null,
  };

  if (opts.resume) {
    const loaded = loadResumeState(statePath);
    if (loaded) {
      if (loaded.configHash !== configHash) {
        console.warn(
          `[ka20] Cảnh báo: state.json có configHash=${loaded.configHash} khác ${configHash}; chỉ tái sử dụng các ô trùng mã ID.`,
        );
      }
      state = {
        ...state,
        ...loaded,
        configHash,
        abortedReason: null,
      };
    }
  }

  const { chromium } = loadPlaywright();
  let staticServer = null;
  let dryRunBrowser = null;
  let cdpUrl = opts.cdp;
  let cupBaseUrl = opts.cupBaseUrl;
  let controller = null;

  const launchDryRunBrowser = async () => {
    if (dryRunBrowser) {
      await dryRunBrowser.close().catch(() => {});
      dryRunBrowser = null;
    }
    const cdpPort = await findFreeLoopbackPort();
    cdpUrl = validateLoopbackUrl(`http://127.0.0.1:${cdpPort}`, '--cdp');
    const chromePath = resolveLocalChromePath(opts.chromePath);
    const launchOpts = {
      headless: true,
      args: [
        `--remote-debugging-address=127.0.0.1`,
        `--remote-debugging-port=${cdpPort}`,
        '--use-gl=angle',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--autoplay-policy=no-user-gesture-required',
      ],
    };
    if (chromePath) launchOpts.executablePath = chromePath;
    dryRunBrowser = await chromium.launch(launchOpts);
    const ctx = await dryRunBrowser.newContext({
      viewport: { width: opts.width, height: opts.height },
    });
    const page = await ctx.newPage();
    await page.goto(`${cupBaseUrl}?profile=pi&mock=1&fps=1`, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });
    return cdpUrl;
  };

  const checkpoint = () => {
    state.updatedAt = new Date().toISOString();
    saveResumeStateAtomic(statePath, state);
  };

  try {
    if (opts.dryRun) {
      staticServer = await startDryRunStaticServer(opts.webDir, opts.models[0]?.localPath || null);
      cupBaseUrl = staticServer.baseUrl;
      controller = createDryRunController(staticServer, targetModelFilename, opts.webDir);
      await launchDryRunBrowser();
    } else {
      cdpUrl = validateLoopbackUrl(opts.cdp, '--cdp');
      controller = createLivePiController(opts, targetModelFilename);
    }

    // Bước 0 & 1: Khảo sát WebGL2 (K8-CAP1..6)
    if (!state.gpuInfo) {
      console.log('[ka20] Bước 1: Khảo sát năng lực WebGL2 (K8-CAP1..6)...');
      state.gpuInfo = await probeWebGlCapabilities(chromium, cdpUrl, cupBaseUrl);
      checkpoint();
      if (!opts.dryRun && /swiftshader|llvmpipe/i.test(String(state.gpuInfo?.renderer || ''))) {
        state.abortedReason = `SWIFTSHADER_DETECTED (${state.gpuInfo.renderer}) — dừng theo TD11 Bước 1`;
        checkpoint();
      }
    }

    // Bước 2–3 (hoặc ka25-matrix): Chạy từng ô ma trận
    for (let i = 0; i < cells.length && !state.abortedReason; i += 1) {
      const cell = cells[i];
      if (state.cellResults[cell.id]?.status === 'done') {
        console.log(`[ka20] [${i + 1}/${cells.length}] Bỏ qua ô đã xong (--resume): ${cell.id}`);
        continue;
      }
      console.log(`[ka20] [${i + 1}/${cells.length}] Đang đo ${cell.id} (${cell.seconds}s)...`);
      const res = await executeCell({
        cell,
        opts,
        chromium,
        cdpUrl,
        cupBaseUrl,
        controller,
        workDir: opts.workDir,
        onRestartDryRunBrowser: opts.dryRun ? launchDryRunBrowser : null,
      });
      state.cellResults[cell.id] = res;
      if (res.abortedReason) {
        state.abortedReason = res.abortedReason;
      }
      checkpoint();
      const g1 = res.status === 'done' ? (evaluateGate1(res).passed ? 'G1=PASS' : 'G1=FAIL') : res.status;
      const g2 = res.status === 'done' ? (evaluateGate2(res).passed ? 'G2=PASS' : 'G2=FAIL') : '';
      console.log(
        `[ka20]    -> FPS=${res.fpsAvg ?? 'N/A'} p95=${res.traceP95Ms ?? res.appP95IntervalMs ?? 'N/A'}ms GPU=${res.gpuBusyPct ?? 'N/A'}% dc=${res.drawCallsP50 ?? 0} T=${res.maxTempC ?? 'N/A'}C ${g1} ${g2}`,
      );
    }

    // Bước 4 (Phần 4 KA24): Kiểm tra nạp lại 10 lần trên cùng tab
    if (!state.abortedReason && !opts.skipReload && !state.reloadTest) {
      console.log(`[ka20] Bước 4 (KA24): Chạy kiểm nạp lại ${opts.reloadCount} lần...`);
      state.reloadTest = await executeReloadTest({
        opts,
        chromium,
        cdpUrl,
        cupBaseUrl,
        controller,
        workDir: opts.workDir,
      });
      if (state.reloadTest.abortedReason) {
        state.abortedReason = state.reloadTest.abortedReason;
      }
      checkpoint();
    }

    // Bước 5: Cổng 2 (180 s) & Cổng 3 Soak (chỉ chạy ở staged/cartesian khi có ô thắng)
    const orderedResults = cells.map(
      (c) => state.cellResults[c.id] ?? { ...c, status: 'pending' },
    );
    const prelimRec = recommendWinner(orderedResults, null, state.meta);

    if (!state.abortedReason && opts.preset !== 'ka25-matrix' && !opts.skipSoak) {
      const winnerCell = prelimRec.winner ?? orderedResults.find((r) => r.status === 'done');
      if (winnerCell && !state.gate2Result) {
        console.log(`[ka20] Bước 5A (Cổng 2, ${opts.gate2Seconds}s): ${winnerCell.id}...`);
        const g2Cell = {
          ...winnerCell,
          id: `gate2_${winnerCell.modelId}_${winnerCell.aa}_s${String(winnerCell.scale).replace('.', '')}`,
          stage: 'gate2',
          seconds: opts.gate2Seconds,
          fpswin: opts.gate2Seconds,
          freshBrowser: true,
        };
        g2Cell.query = buildCupQueryString(g2Cell);
        state.gate2Result = await executeCell({
          cell: g2Cell,
          opts,
          chromium,
          cdpUrl,
          cupBaseUrl,
          controller,
          workDir: opts.workDir,
          onRestartDryRunBrowser: opts.dryRun ? launchDryRunBrowser : null,
        });
        if (state.gate2Result.abortedReason) {
          state.abortedReason = state.gate2Result.abortedReason;
        }
        checkpoint();
      }

      if (!state.abortedReason && !state.soakResult) {
        console.log(`[ka20] Bước 5B (Cổng 3 Soak, ${opts.soakMinutes} phút)...`);
        const remoteCsv = `${opts.piBenchDir}/soak_ka20.csv`;
        state.soakResult = await controller.runSoak(opts.soakMinutes, remoteCsv);
        checkpoint();
      }
    }

    // Bước 6 (Phần 3): Lớp tự kiểm avatar KA22 + KA23
    if (!state.abortedReason && opts.withAvatarQa && !state.avatarQa) {
      console.log('[ka20] Bước 6 (KA22/KA23): Chạy lớp tự kiểm avatar...');
      state.avatarQa = await executeAvatarQaStage(opts, opts.workDir);
      checkpoint();
    }

    // Tổng hợp & xuất báo cáo Markdown + JSON
    const finalCells = cells.map((c) => state.cellResults[c.id] ?? { ...c, status: 'pending' });
    const recommendation = recommendWinner(finalCells, state.soakResult, state.meta);
    const reportData = {
      meta: { ...state.meta, generatedAt: new Date().toISOString() },
      gpuInfo: state.gpuInfo,
      cells: finalCells,
      reloadTest: state.reloadTest,
      gate2Result: state.gate2Result,
      soakResult: state.soakResult,
      avatarQa: state.avatarQa,
      recommendation,
      abortedReason: state.abortedReason,
    };

    const markdown = renderMarkdownReport(reportData);
    fs.mkdirSync(path.dirname(opts.outReport), { recursive: true });
    fs.writeFileSync(opts.outReport, markdown, 'utf8');
    const summaryJsonPath = path.join(opts.workDir, 'summary.json');
    fs.writeFileSync(summaryJsonPath, `${JSON.stringify(reportData, null, 2)}\n`, 'utf8');

    console.log(`[ka20] Đã ghi báo cáo Markdown: ${opts.outReport}`);
    console.log(`[ka20] Đã ghi JSON tổng hợp: ${summaryJsonPath}`);
    return { reportData, markdown, outReport: opts.outReport, summaryJsonPath };
  } finally {
    if (dryRunBrowser) {
      await dryRunBrowser.close().catch(() => {});
    }
    if (staticServer) {
      await staticServer.close().catch(() => {});
    }
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainEntry()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2), REPO_ROOT);
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const { reportData } = await runPiBenchMatrix(opts);
    if (reportData.abortedReason) {
      console.error(`[ka20] Dừng sớm: ${reportData.abortedReason}`);
      process.exit(2);
    }
  } catch (err) {
    console.error(`[ka20] LỖI: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
