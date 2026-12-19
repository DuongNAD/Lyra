import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  APP_DEFAULT_MODEL_SOURCE,
  DEFAULT_THERMAL_PASS_C,
  DEFAULT_THERMAL_STOP_C,
  KA20_SCHEMA_VERSION,
  MODEL_MISMATCH_LABEL,
  MODEL_MISMATCH_STATUS,
  buildCupQueryString,
  buildMatrixCells,
  buildPiModelSwapCommand,
  checkThermalSafety,
  computeRunConfigHash,
  evaluateGate1,
  evaluateGate2,
  evaluateGate3Soak,
  evaluateModelIdentity,
  evaluateReloadLeak,
  extractLoadedModelPath,
  loadResumeState,
  parseAppDefaultModelFilename,
  parseCliArgs,
  parseSha256SumOutput,
  parseSoakSummary,
  parseVcGenCmdStats,
  recommendWinner,
  renderMarkdownReport,
  resolveAppDefaultModelFilename,
  saveResumeStateAtomic,
  summarizeKa22Report,
  validateLoopbackUrl,
  validateModelFilename,
  validateSshTarget,
} from './lib/pi-bench-matrix-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempRepoWithAppSource(sourceText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ka75-app-'));
  const target = path.join(root, APP_DEFAULT_MODEL_SOURCE);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, sourceText, 'utf8');
  return root;
}

test('KA75: tên đích đi theo hằng BELLATRIX_VRM_FILENAME của app (kể cả khi đổi hằng trong bản sao tạm)', () => {
  const realSource = fs.readFileSync(path.join(REPO_ROOT, APP_DEFAULT_MODEL_SOURCE), 'utf8');
  const realName = resolveAppDefaultModelFilename(REPO_ROOT);
  // Khớp với BELLATRIX_VRM_PATH của chính tệp đó (cùng một nguồn, không chép tên cứng vào test).
  const pathMatch = /export const BELLATRIX_VRM_PATH = '([^']+)'/.exec(realSource);
  assert.ok(pathMatch, 'avatarDefaultModel.ts phải có BELLATRIX_VRM_PATH');
  assert.equal(`/models/vrm/${realName}`, pathMatch[1]);

  const changedName = 'bellatrix-9.9.9-ka75-thu.vrm';
  const changedSource = realSource.replace(
    /export const BELLATRIX_VRM_FILENAME = '[^']+'/,
    `export const BELLATRIX_VRM_FILENAME = '${changedName}'`,
  );
  assert.notEqual(changedSource, realSource);
  const tmpRoot = makeTempRepoWithAppSource(changedSource);
  const resolved = resolveAppDefaultModelFilename(tmpRoot);
  assert.equal(resolved, changedName);

  const swap = buildPiModelSwapCommand({
    piBenchDir: '/tmp/td11-bench',
    modelFile: 'lyra-thay-do-ka10-1k-pi.vrm',
    targetFilename: resolved,
  });
  assert.equal(swap.src, '/tmp/td11-bench/models/lyra-thay-do-ka10-1k-pi.vrm');
  assert.equal(swap.dst, `/tmp/td11-bench/web/models/vrm/${changedName}`);
  assert.match(swap.command, new RegExp(`sha256sum -- "${swap.src}" "${swap.dst}"`));
  assert.ok(!swap.command.includes(realName), 'lệnh chép không được giữ tên cũ khi hằng đổi');
});

test('KA75: thiếu hằng hoặc thiếu tệp nguồn thì báo lỗi rõ, không lùi về tên cứng', () => {
  const noConst = makeTempRepoWithAppSource("export const BELLATRIX_VRM_PATH = '/models/vrm/x.vrm';\n");
  assert.throws(() => resolveAppDefaultModelFilename(noConst), /Không tìm thấy hằng BELLATRIX_VRM_FILENAME/);
  assert.throws(() => parseAppDefaultModelFilename(''), /BELLATRIX_VRM_FILENAME/);
  assert.throws(
    () => parseAppDefaultModelFilename("export const BELLATRIX_VRM_FILENAME = '../evil.vrm';"),
    /không hợp lệ/,
  );
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ka75-empty-'));
  assert.throws(() => resolveAppDefaultModelFilename(empty), /Không đọc được/);
});

test('KA75: đọc modelPath từ log VRMEngine và SHA-256 từ sha256sum', () => {
  assert.equal(
    extractLoadedModelPath([
      '[LIVA][INFO][[VRMEngine]]',
      'Model loaded successfully',
      { modelPath: '/models/vrm/Liva.vrm', currentModelFormat: 'vrm' },
    ]),
    '/models/vrm/Liva.vrm',
  );
  assert.equal(extractLoadedModelPath(['[LIVA][INFO][[VRMEngine]]', 'Loading model', { modelPath: '/a.vrm' }]), null);
  assert.equal(extractLoadedModelPath(null), null);

  const a = 'a'.repeat(64);
  const b = 'B'.repeat(64);
  const sums = parseSha256SumOutput(`${a}  /tmp/td11-bench/models/m.vrm\n${b}  /tmp/td11-bench/web/models/vrm/t.vrm\n`);
  assert.equal(sums.get('/tmp/td11-bench/models/m.vrm'), a);
  assert.equal(sums.get('/tmp/td11-bench/web/models/vrm/t.vrm'), 'b'.repeat(64));
});

test('KA75: model trang nạp khác tệp đích thì ô là FAIL model-mismatch', () => {
  const sha = 'c'.repeat(64);
  const target = 'bellatrix-0.2.5-can-mat.vrm';
  const ok = evaluateModelIdentity({
    targetFilename: target,
    sourceSha256: sha,
    targetSha256: sha,
    loadedModelPath: `/models/vrm/${target}`,
  });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.reasons, []);

  // Trang lùi về Liva.vrm (kịch bản tài liệu 22): phải FAIL dù tệp đích đã chép đúng.
  const fallback = evaluateModelIdentity({
    targetFilename: target,
    sourceSha256: sha,
    targetSha256: sha,
    loadedModelPath: '/models/vrm/Liva.vrm',
  });
  assert.equal(fallback.ok, false);
  assert.match(fallback.reasons.join('; '), /trang nạp \/models\/vrm\/Liva\.vrm/);

  const noLog = evaluateModelIdentity({ targetFilename: target, sourceSha256: sha, targetSha256: sha });
  assert.equal(noLog.ok, false);

  const badCopy = evaluateModelIdentity({
    targetFilename: target,
    sourceSha256: sha,
    targetSha256: 'd'.repeat(64),
    loadedModelPath: `/models/vrm/${target}`,
  });
  assert.equal(badCopy.ok, false);
  assert.match(badCopy.reasons.join('; '), /khác tệp nguồn/);

  const noSha = evaluateModelIdentity({ targetFilename: target, loadedModelPath: `/models/vrm/${target}` });
  assert.equal(noSha.ok, false);

  const noSourceSha = evaluateModelIdentity({
    targetFilename: target,
    targetSha256: sha,
    loadedModelPath: `/models/vrm/${target}`,
  });
  assert.equal(noSourceSha.ok, false);
  assert.match(noSourceSha.reasons.join('; '), /tệp model nguồn/);

  const md = renderMarkdownReport({
    meta: { dryRun: true, preset: 'staged', targetModelFilename: target },
    cells: [
      {
        id: 's1_aa_to15_off',
        modelId: 'to15',
        aa: 'off',
        scale: 0.75,
        frame: 'full',
        lipsync: 'phoneme',
        maxfps: 30,
        status: MODEL_MISMATCH_STATUS,
        verdict: MODEL_MISMATCH_LABEL,
        modelCheck: fallback,
      },
    ],
  });
  assert.match(md, /FAIL model-mismatch/);
  assert.match(md, /bellatrix-0\.2\.5-can-mat\.vrm/);
  const row = md.split('\n').find((l) => l.startsWith('| `s1_aa_to15_off`'));
  assert.ok(row, 'phải có dòng của ô lệch model');
  // Cột FPS TB (cột thứ 8) để trống, không ghi số.
  assert.equal(row.split('|')[8].trim(), '—');
  assert.equal(recommendWinner([{ ...fallback, status: MODEL_MISMATCH_STATUS }]).winner, null);
});

test('validateLoopbackUrl chỉ cho phép loopback và chặn địa chỉ LAN/ngoài', () => {
  assert.equal(validateLoopbackUrl('http://127.0.0.1:9222', '--cdp'), 'http://127.0.0.1:9222');
  assert.equal(validateLoopbackUrl('http://localhost:19222/', '--cdp'), 'http://localhost:19222');
  assert.equal(validateLoopbackUrl('ws://[::1]:9222', '--cdp'), 'ws://[::1]:9222');

  assert.throws(() => validateLoopbackUrl('http://0.0.0.0:9222', '--cdp'), /loopback/);
  assert.throws(() => validateLoopbackUrl('http://192.168.1.50:9222', '--cdp'), /loopback/);
  assert.throws(() => validateLoopbackUrl('https://example.com:9222', '--cdp'), /loopback/);
  assert.throws(() => validateLoopbackUrl('file:///etc/passwd', '--cdp'), /chỉ hỗ trợ/);
});

test('validateSshTarget và validateModelFilename chặn ký tự tiêm shell và path traversal', () => {
  assert.equal(validateSshTarget('lyra@lyra-cup.local'), 'lyra@lyra-cup.local');
  assert.equal(validateModelFilename('bellatrix-0.2.3-mieng-to15.vrm'), 'bellatrix-0.2.3-mieng-to15.vrm');

  assert.throws(() => validateSshTarget('pi@host; rm -rf /'), /ký tự không được phép/);
  assert.throws(() => validateSshTarget('-oProxyCommand=sh'), /không hợp lệ/);
  assert.throws(() => validateModelFilename('../secret.vrm'), /không hợp lệ/);
  assert.throws(() => validateModelFilename('bad;id.vrm'), /phải khớp/);
});

test('buildMatrixCells sinh đủ các trục cho staged, ka25-matrix và cartesian', () => {
  const stagedOpts = parseCliArgs(['--dry-run'], process.cwd());
  const stagedCells = buildMatrixCells(stagedOpts);
  // 3 model × 3 AA (Stage 1) + 3 model × 2 extra scales (Stage 2) + 2 model × (bust + rms) (Stage 3) = 9 + 6 + 4 = 19
  assert.equal(stagedCells.length, 19);
  assert.ok(stagedCells.some((c) => c.stage === 's1_aa' && c.aa === 'fxaa' && c.scale === 0.75));
  assert.ok(stagedCells.some((c) => c.stage === 's2_scale' && c.scale === 1 && c.aa === 'off'));
  assert.ok(stagedCells.some((c) => c.stage === 's3_frame' && c.frame === 'bust'));
  assert.ok(stagedCells.some((c) => c.stage === 's3_lipsync' && c.lipsync === 'rms'));

  const ka25Opts = parseCliArgs(['--preset', 'ka25-matrix', '--pi-host', 'lyra@lyra-cup.local'], process.cwd());
  const ka25Cells = buildMatrixCells(ka25Opts);
  assert.equal(ka25Cells.length, 4);
  assert.deepEqual(
    ka25Cells.map((c) => `${c.maxfps}-${c.aa}`),
    ['30-msaa', '30-off', '50-msaa', '50-off'],
  );
  for (const c of ka25Cells) {
    assert.equal(c.freshBrowser, true);
    assert.equal(c.cpuStress, 2);
    assert.equal(c.seconds, 600);
    assert.equal(c.scale, 0.75);
    assert.match(buildCupQueryString(c), new RegExp(`maxfps=${c.maxfps}`));
  }

  const cartOpts = parseCliArgs(
    ['--dry-run', '--preset', 'cartesian', '--models', 'to15', '--aa', 'off,msaa', '--scale', '1,0.75', '--frame', 'full,bust', '--lipsync', 'rms,phoneme'],
    process.cwd(),
  );
  const cartCells = buildMatrixCells(cartOpts);
  assert.equal(cartCells.length, 16);
});

test('checkThermalSafety dừng cứng ở >= 80 °C và cảnh báo khi > 75 °C', () => {
  const ok = checkThermalSafety(74.9, DEFAULT_THERMAL_STOP_C, DEFAULT_THERMAL_PASS_C);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.shouldAbort, false);
  assert.equal(ok.withinPassLimit, true);

  const warn = checkThermalSafety(76.2, DEFAULT_THERMAL_STOP_C, DEFAULT_THERMAL_PASS_C);
  assert.equal(warn.status, 'warn');
  assert.equal(warn.shouldAbort, false);
  assert.equal(warn.withinPassLimit, false);

  const abort = checkThermalSafety(80.0, DEFAULT_THERMAL_STOP_C, DEFAULT_THERMAL_PASS_C);
  assert.equal(abort.status, 'abort');
  assert.equal(abort.shouldAbort, true);
  assert.equal(abort.withinPassLimit, false);
});

test('parseVcGenCmdStats và parseSoakSummary đọc đúng định dạng vcgencmd & deploy/cup/soak.sh', () => {
  const vc = parseVcGenCmdStats("temp=61.4'C\nthrottled=0x0\nrss_kib=327680\nload=1.42\n");
  assert.equal(vc.tempC, 61.4);
  assert.equal(vc.throttled, '0x0');
  assert.equal(vc.chromiumRssMiB, 320);
  assert.equal(vc.load1, 1.42);

  const soakStdout = [
    'Số mẫu đã ghi                : 180 / 180 (chu kỳ 10s)',
    'Nhiệt độ SoC (min/avg/max)   : 55.2°C / 63.8°C / 69.5°C',
    'Cảnh báo throttle/under-volt : KHÔNG (get_throttled=0x0 suốt lượt đo)',
    'chromium p95 %CPU / max RSS  : 64.5% / 412.5 MiB',
    'RAM khả dụng thấp nhất       : 5420 MiB',
  ].join('\n');
  const parsed = parseSoakSummary(soakStdout);
  assert.equal(parsed.samples, 180);
  assert.equal(parsed.minTempC, 55.2);
  assert.equal(parsed.maxTempC, 69.5);
  assert.equal(parsed.anyThrottleOrUv, false);
  assert.equal(parsed.chromiumMaxRssMiB, 412.5);

  const g3Pass = evaluateGate3Soak({ exitCode: 0, ...parsed });
  assert.equal(g3Pass.passed, true);

  const g3FailTemp = evaluateGate3Soak({ exitCode: 0, ...parsed, maxTempC: 77.4 });
  assert.equal(g3FailTemp.passed, false);
});

test('evaluateReloadLeak bắt đúng hiện tượng rò GPU/FPS KA24 (> 10%) và rò worker', () => {
  const cleanSamples = Array.from({ length: 10 }, (_, idx) => ({
    reloadIndex: idx + 1,
    fpsAvg: 29.8 - (idx % 2) * 0.2,
    gpuBusyPct: 19.2 + (idx % 3) * 0.4,
    workerTargets: 1,
    drawCallsP50: 18,
    errorCount: 0,
  }));
  const cleanVerdict = evaluateReloadLeak(cleanSamples);
  assert.equal(cleanVerdict.passed, true);

  // Tái hiện đúng số đo lỗi Pi 14/12: GPU bận 18.7% -> 99.2%, FPS 23.2 -> 16.3
  const leakedSamples = [
    { reloadIndex: 1, fpsAvg: 23.2, gpuBusyPct: 18.7, workerTargets: 1 },
    { reloadIndex: 2, fpsAvg: 23.7, gpuBusyPct: 46.8, workerTargets: 2 },
    { reloadIndex: 3, fpsAvg: 16.3, gpuBusyPct: 99.2, workerTargets: 3 },
  ];
  const leakVerdict = evaluateReloadLeak(leakedSamples);
  assert.equal(leakVerdict.passed, false);
  assert.ok(leakVerdict.reasons.some((r) => r.includes('GPU bận tăng')));
  assert.ok(leakVerdict.reasons.some((r) => r.includes('FPS giảm')));
  assert.ok(leakVerdict.reasons.some((r) => r.includes('Rò tiến trình worker')));
});

test('recommendWinner chọn đúng ô đạt Cổng 1–2 và nhiệt <= 75 °C, loại ô vượt nhiệt', () => {
  const results = [
    {
      id: 'ka25_to15_msaa_s075_full_phoneme_fps50',
      modelId: 'to15',
      aa: 'msaa',
      scale: 0.75,
      frame: 'full',
      lipsync: 'phoneme',
      maxfps: 50,
      query: 'profile=pi&aa=msaa&scale=0.75&maxfps=50&lipsync=phoneme&mock=1&fps=1',
      status: 'done',
      fpsAvg: 49.6,
      traceP95Ms: 21.0,
      gpuBusyPct: 48.0,
      drawCallsP50: 18,
      errorCount: 0,
      maxTempC: 78.2, // Vượt 75 °C -> phải bị loại
      throttledAfter: '0x0',
    },
    {
      id: 'ka25_to15_msaa_s075_full_phoneme_fps30',
      modelId: 'to15',
      aa: 'msaa',
      scale: 0.75,
      frame: 'full',
      lipsync: 'phoneme',
      maxfps: 30,
      query: 'profile=pi&aa=msaa&scale=0.75&maxfps=30&lipsync=phoneme&mock=1&fps=1',
      status: 'done',
      fpsAvg: 25.0,
      traceP95Ms: 40.1,
      gpuBusyPct: 21.4,
      drawCallsP50: 18,
      errorCount: 0,
      maxTempC: 67.5,
      throttledAfter: '0x0',
    },
    {
      id: 'ka25_to15_off_s075_full_phoneme_fps30',
      modelId: 'to15',
      aa: 'off',
      scale: 0.75,
      frame: 'full',
      lipsync: 'phoneme',
      maxfps: 30,
      query: 'profile=pi&aa=off&scale=0.75&maxfps=30&lipsync=phoneme&mock=1&fps=1',
      status: 'done',
      fpsAvg: 25.0,
      traceP95Ms: 39.8,
      gpuBusyPct: 17.7,
      drawCallsP50: 18,
      errorCount: 0,
      maxTempC: 65.0,
      throttledAfter: '0x0',
    },
  ];

  assert.equal(evaluateGate1(results[0]).passed, true);
  assert.equal(evaluateGate2(results[1]).passed, true);
  const rec = recommendWinner(results, null, { preset: 'ka25-matrix', thermalPassC: 75, thermalStopC: 80 });
  assert.equal(rec.winner?.id, 'ka25_to15_msaa_s075_full_phoneme_fps30');
});

test('saveResumeStateAtomic / loadResumeState và renderMarkdownReport giữ trọn dữ liệu', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka20-test-'));
  const statePath = path.join(tmpDir, 'state.json');
  const opts = parseCliArgs(['--dry-run'], process.cwd());
  const cells = buildMatrixCells(opts);
  const hash = computeRunConfigHash(opts, cells);

  const sampleState = {
    schemaVersion: KA20_SCHEMA_VERSION,
    configHash: hash,
    cellResults: {
      [cells[0].id]: {
        ...cells[0],
        status: 'done',
        fpsAvg: 30.0,
        traceP95Ms: 28.5,
        gpuBusyPct: 14.2,
        drawCallsP50: 18,
        errorCount: 0,
        maxTempC: 58.1,
        throttledAfter: '0x0',
      },
    },
  };
  saveResumeStateAtomic(statePath, sampleState);
  const reloaded = loadResumeState(statePath);
  assert.equal(reloaded.configHash, hash);
  assert.equal(reloaded.cellResults[cells[0].id].fpsAvg, 30.0);

  const md = renderMarkdownReport({
    meta: { dryRun: true, preset: 'staged', gitCommit: '5688f085', host: 'WIN1', hz: 60 },
    gpuInfo: { webgl2: true, vendor: 'Test', renderer: 'ANGLE', maxSamples: 4, maxTexture: 8192 },
    cells: [reloaded.cellResults[cells[0].id]],
    reloadTest: {
      samples: [
        { reloadIndex: 1, fpsAvg: 30, traceP95Ms: 28, gpuBusyPct: 14, workerTargets: 1, drawCallsP50: 18, errorCount: 0 },
        { reloadIndex: 2, fpsAvg: 30, traceP95Ms: 28, gpuBusyPct: 14.2, workerTargets: 1, drawCallsP50: 18, errorCount: 0 },
      ],
    },
    soakResult: { exitCode: 0, samples: 6, minTempC: 55, avgTempC: 58, maxTempC: 61, throttledHex: '0x0', anyThrottleOrUv: false, chromiumMaxRssMiB: 320 },
    avatarQa: { ka22: { exitCode: 0, green: 31, yellow: 2, red: 0, reportPath: 'report.json' }, ka23: null },
  });
  assert.match(md, /CẢNH BÁO DRY-RUN PC/);
  assert.match(md, /Kiểm tra nạp lại trang 10 lần/);
  assert.match(md, /Lớp tự kiểm avatar/);
  assert.match(md, /Đề xuất cấu hình thắng cuộc/);
  assert.match(md, /ĐẠT/);
});

test('evaluateGate1 dùng appP95RenderMs cho hồ sơ pi kẹp 30 FPS và summarizeKa22Report đếm đúng Xanh/Vàng/Đỏ', () => {
  const piCappedCell = {
    profile: 'pi',
    maxfps: 30,
    appP95RenderMs: 2.7,
    traceP95Ms: 40.08,
    drawCallsP50: 11,
    errorCount: 0,
    throttledAfter: '0x0',
  };
  const g1 = evaluateGate1(piCappedCell);
  assert.equal(g1.passed, true);
  assert.equal(g1.metricUsed, 'vẽ p95');

  const slowRender = evaluateGate1({ ...piCappedCell, appP95RenderMs: 36.5 });
  assert.equal(slowRender.passed, false);

  const qaCounts = summarizeKa22Report({
    models: [
      { clips: [{ status: 'pass' }, { status: 'warn' }, { status: 'fail' }] },
      { clips: [{ status: 'pass' }, { status: 'pass' }] },
    ],
  });
  assert.deepEqual(qaCounts, { green: 3, yellow: 1, red: 1, total: 5 });
});
