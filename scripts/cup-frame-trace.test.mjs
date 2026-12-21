import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  analyzeChromeTrace,
  compareWithCupFpsWindow,
  computeFrameIntervalStats,
  extractGpuBusyStats,
  extractPresentedFrameTimestampsUs,
  formatTraceReportMarkdown,
  mergeIntervalsDuration,
} from './lib/cup-frame-trace-parser.mjs';
import {
  parseArgs,
  resolveFullChromiumExecutable,
  runCupFrameTrace,
  validateLoopbackEndpoint,
} from './cup-frame-trace.mjs';

function makeSynthetic25FpsTrace({ totalSlots = 100, dropEveryN = 10, gpuBusyUsPerFrame = 4200 } = {}) {
  const events = [
    { ph: 'M', pid: 200, tid: 201, name: 'process_name', args: { name: 'GPU Process' } },
    { ph: 'M', pid: 200, tid: 201, name: 'thread_name', args: { name: 'CrGpuMain' } },
    { ph: 'M', pid: 300, tid: 301, name: 'process_name', args: { name: 'Renderer' } },
  ];

  let tsUs = 1_000_000;
  for (let slot = 1; slot <= totalSlots; slot += 1) {
    // Nhiễu VSync 60 Hz và FireAnimationFrame phải bị lọc bỏ
    events.push({
      ph: 'X',
      pid: 200,
      tid: 201,
      cat: 'gpu',
      name: 'CVDisplayLinkCallback',
      ts: tsUs,
      dur: 50,
    });
    events.push({
      ph: 'X',
      pid: 300,
      tid: 301,
      cat: 'devtools.timeline',
      name: 'FireAnimationFrame',
      ts: tsUs,
      dur: 300,
    });

    if (slot % dropEveryN !== 0) {
      events.push({
        ph: 'I',
        pid: 200,
        tid: 202,
        cat: 'benchmark,viz,disabled-by-default-display.framedisplayed',
        name: 'Display::FrameDisplayed',
        ts: tsUs,
      });
      // Slice cha + slice con lồng nhau: hợp khoảng phải cho đúng gpuBusyUsPerFrame, không gấp đôi
      events.push({
        ph: 'X',
        pid: 200,
        tid: 201,
        cat: 'gpu,toplevel.flow',
        name: 'Scheduler::RunTask',
        ts: tsUs - gpuBusyUsPerFrame,
        dur: gpuBusyUsPerFrame,
      });
      events.push({
        ph: 'X',
        pid: 200,
        tid: 201,
        cat: 'gpu',
        name: 'WebGL',
        ts: tsUs - gpuBusyUsPerFrame + 400,
        dur: gpuBusyUsPerFrame - 800,
      });
    }
    tsUs += 40_000; // 25 FPS = 40 ms
  }

  return { traceEvents: events };
}

test('extractPresentedFrameTimestampsUs: ưu tiên Display::FrameDisplayed và lọc sạch nhiễu', () => {
  const trace = makeSynthetic25FpsTrace({ totalSlots: 20, dropEveryN: 10 });
  const extracted = extractPresentedFrameTimestampsUs(trace.traceEvents);
  assert.equal(extracted.eventName, 'Display::FrameDisplayed');
  assert.equal(extracted.eventPh, 'I');
  // 20 slot bỏ slot 10 và 20 -> còn 18 khung
  assert.equal(extracted.timestampsUs.length, 18);
});

test('extractPresentedFrameTimestampsUs: rơi về Graphics.Pipeline.DrawAndSwap:e rồi Display::DrawAndSwap khi thiếu sự kiện chính', () => {
  const fallbackEvents = [
    { ph: 'b', cat: 'viz,benchmark', name: 'Graphics.Pipeline.DrawAndSwap', ts: 100_000 },
    { ph: 'e', cat: 'viz,benchmark', name: 'Graphics.Pipeline.DrawAndSwap', ts: 120_000 },
    { ph: 'e', cat: 'viz,benchmark', name: 'Graphics.Pipeline.DrawAndSwap', ts: 160_000 },
    { ph: 'X', cat: 'viz', name: 'Display::DrawAndSwap', ts: 110_000, dur: 500 },
  ];
  const r1 = extractPresentedFrameTimestampsUs(fallbackEvents);
  assert.equal(r1.eventName, 'Graphics.Pipeline.DrawAndSwap');
  assert.deepEqual(r1.timestampsUs, [120_000, 160_000]);

  const onlyDrawAndSwap = fallbackEvents.filter((e) => e.name === 'Display::DrawAndSwap');
  const r2 = extractPresentedFrameTimestampsUs(onlyDrawAndSwap);
  assert.equal(r2.eventName, 'Display::DrawAndSwap');
  assert.deepEqual(r2.timestampsUs, [110_000]);
});

test('computeFrameIntervalStats: ngưỡng 30 ms ở màn 50 Hz và đếm khung > 60 ms', () => {
  // 6 khung: khoảng cách = [20, 20, 40, 20, 80] ms
  const tsUs = [0, 20_000, 40_000, 80_000, 100_000, 180_000];
  const stats = computeFrameIntervalStats(tsUs, { hz: 50 });
  assert.equal(stats.hz, 50);
  assert.equal(stats.missThresholdMs, 30);
  assert.equal(stats.frameCount, 6);
  assert.equal(stats.intervalCount, 5);
  assert.equal(stats.intervalMs.p50, 20);
  assert.equal(stats.intervalMs.p95, 80);
  assert.equal(stats.intervalMs.p99, 80);
  assert.equal(stats.intervalMs.max, 80);
  // 40 ms (>30, lỡ 1 nhịp) và 80 ms (>30 và >60, lỡ 3 nhịp)
  assert.equal(stats.intervalsOverMissThreshold, 2);
  assert.equal(stats.estimatedDroppedFrames, 4);
  assert.equal(stats.framesOver60ms, 1);
});

test('analyzeChromeTrace: mẫu tổng hợp 25 FPS bỏ 1/10 khung báo tỉ lệ khung lỡ 10 % ± 1 %', () => {
  const trace = makeSynthetic25FpsTrace({ totalSlots: 200, dropEveryN: 10, gpuBusyUsPerFrame: 4200 });
  const report = analyzeChromeTrace(trace, { hz: 25 });
  assert.equal(report.frames.frameCount, 180);
  // 200 slot bỏ 20 slot -> slot 200 là slot cuối nên có 19 khoảng 80 ms bên trong 180 khung (tỉ lệ ~9.55 %)
  assert.equal(report.frames.framesOver60ms, 19);
  assert.ok(
    report.frames.droppedFrameRatePct >= 9.0 && report.frames.droppedFrameRatePct <= 11.0,
    `Tỉ lệ khung lỡ ${report.frames.droppedFrameRatePct}% ngoài khoảng 10% ± 1%`,
  );
  assert.equal(report.gpuBusy.approximate, true);
  // 4.2 ms/khung (nhiều nhất 1 slice nằm ngoài biên đầu nên nằm sát 4.1..4.25 ms)
  assert.ok(
    report.gpuBusy.busyPerFrameMs >= 4.0 && report.gpuBusy.busyPerFrameMs <= 4.3,
    `GPU busy/frame = ${report.gpuBusy.busyPerFrameMs} ms phải ~4.2 ms (không cộng đúp slice con)`,
  );
});

test('mergeIntervalsDuration & extractGpuBusyStats: hợp khoảng chồng lấn và bỏ callback VSync', () => {
  assert.equal(
    mergeIntervalsDuration([
      [100, 500],
      [200, 400],
      [450, 700],
      [900, 1000],
    ]),
    700,
  );

  const events = [
    { ph: 'M', pid: 10, tid: 11, name: 'process_name', args: { name: 'GPU Process' } },
    { ph: 'M', pid: 10, tid: 11, name: 'thread_name', args: { name: 'CrGpuMain' } },
    { ph: 'X', pid: 10, tid: 11, cat: 'gpu', name: 'Scheduler::RunTask', ts: 1000, dur: 5000 },
    { ph: 'X', pid: 10, tid: 11, cat: 'gpu', name: 'WebGL', ts: 1500, dur: 3500 },
    { ph: 'X', pid: 10, tid: 11, cat: 'gpu', name: 'CVDisplayLinkCallback', ts: 9000, dur: 4000 },
  ];
  const gpu = extractGpuBusyStats(events, 2, 1.0);
  assert.equal(gpu.approximate, true);
  assert.equal(gpu.totalBusyMs, 5);
  assert.equal(gpu.busyPerFrameMs, 2.5);
});

test('compareWithCupFpsWindow & formatTraceReportMarkdown: đối chiếu biên 1 FPS và đủ mục báo cáo', () => {
  const okCmp = compareWithCupFpsWindow(24.9, {
    status: 'completed',
    avgFps: 25.2,
    stats: { fpsP50: 25.0, fpsMin: 24.0, sampleCount: 180 },
  });
  assert.equal(okCmp.within1Fps, true);
  assert.equal(okCmp.diffFps, 0.3);

  const badCmp = compareWithCupFpsWindow(22.0, {
    status: 'completed',
    avgFps: 25.0,
    stats: { fpsP50: 25.0, fpsMin: 24.0, sampleCount: 180 },
  });
  assert.equal(badCmp.within1Fps, false);
  assert.equal(badCmp.diffFps, 3);

  const trace = makeSynthetic25FpsTrace({ totalSlots: 50, dropEveryN: 10 });
  const report = analyzeChromeTrace(trace, {
    hz: 50,
    cupFpsWindow: { status: 'completed', avgFps: 22.5, stats: { fpsP50: 23, fpsMin: 21, sampleCount: 2 } },
    config: {
      url: 'http://127.0.0.1:9444/cup.html?profile=pi',
      profile: 'pi',
      chromeVersion: '151.0.0.0',
      host: 'test-mac (darwin/arm64)',
      mode: 'headless-new',
    },
  });
  const md = formatTraceReportMarkdown(report);
  assert.match(md, /\*\*Cấu hình:\*\* `url=http:\/\/127\.0\.0\.1:9444\/cup\.html\?profile=pi/);
  assert.match(md, /Display::FrameDisplayed/);
  assert.match(md, /Khoảng cách khung p99/);
  assert.match(md, /Số khung quá 60 ms/);
  assert.match(md, /Gần đúng:/);
  assert.match(md, /Đối chiếu với `\?fps=1&fpswin=`/);
});

test('parseArgs, validateLoopbackEndpoint & resolveFullChromiumExecutable: kiểm tham số và ưu tiên full Chromium', () => {
  const def = parseArgs([]);
  assert.equal(def.seconds, 180);
  assert.equal(def.hz, 50);
  assert.equal(def.profile, 'pi');
  assert.equal(def.compareFpsWindow, true);

  const syn = parseArgs(['--synthetic']);
  assert.equal(syn.synthetic, true);
  assert.equal(syn.seconds, 20);
  assert.equal(syn.hz, 25);
  assert.equal(syn.compareFpsWindow, false);

  assert.throws(() => validateLoopbackEndpoint('http://192.168.1.50:9222', '--cdp'), /loopback/i);
  assert.equal(validateLoopbackEndpoint('http://127.0.0.1:9222', '--cdp'), 'http://127.0.0.1:9222/');

  // Ưu tiên chromium-1234 trước chromium_headless_shell-1234 dù '_' > '-' trong ASCII
  const fullPath =
    '/cache/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
  const shellPath =
    '/cache/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell';
  const resolved = resolveFullChromiumExecutable({
    env: { PLAYWRIGHT_BROWSERS_PATH: '/cache' },
    platform: 'darwin',
    existsSync: (p) => p === '/cache' || p === fullPath || p === shellPath,
    readdirSync: () => ['chromium-1234', 'chromium_headless_shell-1234'],
  });
  assert.equal(resolved, fullPath);
});

test('LD36-01: --url phải đi qua validateLoopbackEndpoint (chặn file:// và LAN/Internet)', () => {
  assert.throws(() => parseArgs(['--url', 'file:///etc/passwd']), /http|loopback|hợp lệ/i);
  assert.throws(() => parseArgs(['--url', 'http://192.168.1.50:9444/cup.html']), /loopback/i);
  assert.throws(() => parseArgs(['--url', 'https://example.com/cup.html']), /loopback/i);
  const ok = parseArgs(['--url', 'http://127.0.0.1:9444/cup.html']);
  assert.equal(ok.url, 'http://127.0.0.1:9444/cup.html');
});

test('LD36-01: collectChromeTrace phải timeout khi Tracing.tracingComplete không bao giờ đến', async () => {
  const mod = await import('./cup-frame-trace.mjs');
  assert.equal(typeof mod.collectChromeTrace, 'function', 'collectChromeTrace phải được export để kiểm đơn vị');
  const handlers = new Map();
  const fakeCdp = {
    on: (ev, fn) => handlers.set(ev, fn),
    once: (ev, fn) => handlers.set(ev, fn),
    off: (ev) => handlers.delete(ev),
    send: async () => ({}),
  };
  await assert.rejects(
    mod.collectChromeTrace(fakeCdp, 10, null, { completeTimeoutMs: 40 }),
    /timeout|hết hạn|tracingComplete/i,
  );
});

test('LD36-01: cleanup() không gọi browser.close() khi kết nối qua --cdp (ownsBrowser=false)', async () => {
  let closeCalled = 0;
  let detachCalled = 0;
  const fakeCdp = {
    on: () => {},
    once: () => {},
    off: () => {},
    send: async () => {
      throw new Error('simulated cdp failure');
    },
    detach: async () => {
      detachCalled += 1;
    },
  };
  const fakePage = {
    url: () => 'http://127.0.0.1:9444/cup.html',
    evaluate: async () => null,
  };
  const fakeContext = {
    pages: () => [fakePage],
    newCDPSession: async () => fakeCdp,
  };
  const fakeBrowser = {
    version: () => 'fake-1.0',
    contexts: () => [fakeContext],
    close: async () => {
      closeCalled += 1;
    },
  };
  const opts = parseArgs(['--cdp', 'http://127.0.0.1:9222', '--seconds', '1', '--warmup', '0']);
  await assert.rejects(
    runCupFrameTrace(opts, {
      chromium: {
        connectOverCDP: async () => fakeBrowser,
      },
    }),
    /simulated cdp failure/,
  );
  assert.equal(detachCalled, 1);
  assert.equal(closeCalled, 0, 'không được đóng trình duyệt đích khi ownsBrowser=false');
});

test('LD36-02: máy chủ tĩnh chặn thoát thư mục qua symlink (realpath) và so khớp không phân biệt hoa/thường trên Windows', async () => {
  const mod = await import('./cup-frame-trace.mjs');
  assert.equal(typeof mod.isPathInsideDir, 'function', 'isPathInsideDir phải được export');
  assert.equal(typeof mod.startStaticServer, 'function', 'startStaticServer phải được export');

  assert.equal(mod.isPathInsideDir('c:\\Web\\dist\\cup.html', 'C:\\web\\dist', 'win32'), true);
  assert.equal(mod.isPathInsideDir('c:\\Web\\dist-evil\\cup.html', 'C:\\web\\dist', 'win32'), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ld36-static-'));
  const webDir = path.join(tmpRoot, 'web');
  const outsideDir = path.join(tmpRoot, 'outside');
  fs.mkdirSync(webDir);
  fs.mkdirSync(outsideDir);
  fs.writeFileSync(path.join(webDir, 'cup.html'), '<h1>ok</h1>', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET', 'utf8');

  // Dùng directory junction trên Windows (không cần quyền admin) hoặc symlink trên Unix.
  const linkDir = path.join(webDir, 'escape');
  fs.symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const { server, port } = await mod.startStaticServer({ webDir });
  try {
    const okRes = await fetch(`http://127.0.0.1:${port}/cup.html`);
    assert.equal(okRes.status, 200);
    const escRes = await fetch(`http://127.0.0.1:${port}/escape/secret.txt`);
    assert.equal(escRes.status, 403, `symlink/junction trỏ ra ngoài webDir phải bị 403, nhận ${escRes.status}`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
