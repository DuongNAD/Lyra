#!/usr/bin/env node
/**
 * k209-clip-matrix.mjs — Công cụ CLI dựng ma trận clip VRMA × 22 nhân vật (K209)
 * ==============================================================================
 * Phát mỗi clip `.vrma` trong `artifacts/anim-v1/**` trên Bellatrix + 21 nhân vật roster,
 * chụp 3 khung (Đầu, Giữa, Đỉnh động tác), kiểm tra xuyên 3D (bàn tay/cẳng tay đi vào
 * hộp bao thân; khớp tóc đâm qua mặt), ghép 1 tờ ảnh/clip + bản đồ nhiệt tổng hợp 25×22.
 *
 * Ví dụ chạy:
 *   node scripts/k209-clip-matrix.mjs \
 *     --clips "G:\My Drive\LIVA_Agent_Hub\artifacts\anim-v1" \
 *     --bellatrix "G:\My Drive\LIVA_Agent_Hub\artifacts\bellatrix\k200\bellatrix-0.2.3-mieng.vrm" \
 *     --roster "G:\My Drive\LIVA_Agent_Hub\artifacts\roster-k197\out" \
 *     --out "G:\My Drive\LIVA_Agent_Hub\artifacts\anim-v1\ma-tran-k209"
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { discoverCanonicalVrmaClips } from './k209-clip-matrix-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {
    clips: '',
    bellatrix: '',
    roster: '',
    out: '',
    nodeModules: path.resolve(__dirname, '..', 'node_modules'),
    chrome: '',
    includeAll: false,
    limitClips: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--clips') opts.clips = argv[++i] ?? '';
    else if (a === '--bellatrix') opts.bellatrix = argv[++i] ?? '';
    else if (a === '--roster') opts.roster = argv[++i] ?? '';
    else if (a === '--out') opts.out = argv[++i] ?? '';
    else if (a === '--node-modules') opts.nodeModules = argv[++i] ?? opts.nodeModules;
    else if (a === '--chrome') opts.chrome = argv[++i] ?? '';
    else if (a === '--all') opts.includeAll = true;
    else if (a === '--limit-clips') opts.limitClips = Number(argv[++i] ?? '0') || 0;
  }
  return opts;
}

function findChrome(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const candidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        ]
      : [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
        ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Không tìm thấy trình duyệt Chrome/Chromium. Truyền --chrome <đường dẫn>.');
}

function sanitizeId(name) {
  return name.replace(/[^a-zA-Z0-9_-]+/g, '_');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.clips || !opts.out) {
    console.error('Thiếu tham số bắt buộc: --clips <thư mục anim-v1> --out <thư mục đích>');
    process.exit(2);
  }
  if (!fs.existsSync(path.join(opts.nodeModules, 'three'))) {
    console.error(`Không thấy three trong --node-modules (${opts.nodeModules})`);
    process.exit(2);
  }

  let clips = discoverCanonicalVrmaClips(opts.clips, { includeAll: opts.includeAll });
  if (opts.limitClips > 0) clips = clips.slice(0, opts.limitClips);
  if (clips.length === 0) {
    console.error(`Không tìm thấy tệp .vrma nào trong ${opts.clips}`);
    process.exit(2);
  }

  const characters = [];
  if (opts.bellatrix && fs.existsSync(opts.bellatrix)) {
    characters.push({
      id: '00_Bellatrix',
      name: 'Bellatrix 0.2.3',
      fullPath: opts.bellatrix,
    });
  }
  if (opts.roster && fs.existsSync(opts.roster)) {
    const vrms = fs
      .readdirSync(opts.roster)
      .filter((f) => f.toLowerCase().endsWith('.vrm'))
      .sort((a, b) => a.localeCompare(b));
    for (const f of vrms) {
      const display = f.replace(/-k197\.vrm$/i, '').replace(/\.vrm$/i, '');
      characters.push({
        id: sanitizeId(display),
        name: display,
        fullPath: path.join(opts.roster, f),
      });
    }
  }
  if (characters.length === 0) {
    console.error('Không có nhân vật nào (kiểm tra --bellatrix và --roster).');
    process.exit(2);
  }

  fs.mkdirSync(opts.out, { recursive: true });
  const tempCellsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k209-cells-'));
  const viewerPath = path.join(__dirname, 'k209-clip-matrix-viewer.html');
  const libPath = path.join(__dirname, 'k209-clip-matrix-lib.mjs');
  const stitchPath = path.join(__dirname, 'k209-clip-matrix-stitch.py');

  console.log(
    `[K209] Bắt đầu dựng ma trận: ${clips.length} clip × ${characters.length} nhân vật = ${clips.length * characters.length} ô (${clips.length * characters.length * 3} khung hình)`,
  );

  let finishResolve;
  const donePromise = new Promise((r) => {
    finishResolve = r;
  });
  let resultsJson = null;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(viewerPath).pipe(res);
      return;
    }
    if (url.pathname === '/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          clips: clips.map(({ uniqueKey, clipId, group, relPath }) => ({
            uniqueKey,
            clipId,
            group,
            relPath,
          })),
          characters: characters.map(({ id, name }) => ({ id, name })),
        }),
      );
      return;
    }
    if (url.pathname === '/lib/k209-clip-matrix-lib.mjs') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      // Browser-safe copy stripping node:fs / node:path imports not needed in browser
      const src = fs
        .readFileSync(libPath, 'utf8')
        .replace(/^import\s+fs\s+from\s+['"]node:fs['"];?\r?\n/m, '')
        .replace(/^import\s+path\s+from\s+['"]node:path['"];?\r?\n/m, '');
      res.end(src);
      return;
    }
    if (url.pathname.startsWith('/vrm/')) {
      const idx = Number(url.pathname.slice(5));
      const ch = characters[idx];
      if (ch && fs.existsSync(ch.fullPath)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        fs.createReadStream(ch.fullPath).pipe(res);
        return;
      }
    }
    if (url.pathname.startsWith('/vrma/')) {
      const idx = Number(url.pathname.slice(6));
      const c = clips[idx];
      if (c && fs.existsSync(c.fullPath)) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        fs.createReadStream(c.fullPath).pipe(res);
        return;
      }
    }
    if (url.pathname.startsWith('/nm/')) {
      const rel = url.pathname.slice(4);
      const full = path.resolve(opts.nodeModules, rel);
      if (full.startsWith(path.resolve(opts.nodeModules)) && fs.existsSync(full)) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }
    if (url.pathname === '/cell' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const clipKey = sanitizeId(url.searchParams.get('clip') || 'clip');
        const charId = sanitizeId(url.searchParams.get('char') || 'char');
        const b64 = Buffer.concat(chunks)
          .toString('utf8')
          .replace(/^data:image\/jpeg;base64,/, '');
        fs.writeFileSync(path.join(tempCellsDir, `${clipKey}__${charId}.jpg`), Buffer.from(b64, 'base64'));
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    if (url.pathname === '/progress' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        try {
          const p = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          console.log(`[K209] Đã xong ${p.doneChars}/${p.totalChars} nhân vật (${p.char})`);
        } catch {
          // ignore
        }
        res.writeHead(200);
        res.end('ok');
      });
      return;
    }
    if (url.pathname === '/done' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        resultsJson = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200);
        res.end('ok');
        finishResolve();
      });
      return;
    }
    res.writeHead(404);
    res.end('404');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const chromeBin = findChrome(opts.chrome);
  const t0 = performance.now();

  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--window-size=660,300',
      `http://127.0.0.1:${port}/`,
    ],
    { stdio: 'ignore' },
  );

  try {
    await Promise.race([
      donePromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('Hết giờ kết xuất ma trận K209 (240s)')), 240000)),
    ]);
  } finally {
    proc.kill();
    server.close();
  }

  const renderSec = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`[K209] Hoàn tất kết xuất ${resultsJson.length} ô trong ${renderSec}s. Đang ghép tờ ảnh...`);

  const payloadPath = path.join(opts.out, 'ma_tran_ket_qua.json');
  fs.writeFileSync(
    payloadPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        renderSeconds: Number(renderSec),
        clips: clips.map(({ uniqueKey, clipId, group, relPath }) => ({
          uniqueKey,
          clipId,
          group,
          relPath,
        })),
        characters: characters.map(({ id, name }) => ({ id, name })),
        results: resultsJson,
      },
      null,
      2,
    ),
    'utf8',
  );

  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  const outStitch = execFileSync(pyBin, [stitchPath, payloadPath, tempCellsDir, opts.out], {
    encoding: 'utf8',
  });
  console.log(outStitch.trim());

  fs.rmSync(tempCellsDir, { recursive: true, force: true });
  process.exit(0);
}

main().catch((err) => {
  console.error('[K209 ERROR]', err);
  process.exit(1);
});
