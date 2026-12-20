import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CLIP_SECONDS,
  evaluateBlinkReopenGate,
  parseCliArgs,
  percentile,
  resolveClipListFromCatalog,
  resolveSafeStaticPath,
  summarizeFpsSamples,
} from './e2e-ban-thu-ui.mjs';
import { safePublicPath } from './prepare-wake-variants.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

test('parseCliArgs đọc đúng tham số dòng lệnh K218', () => {
  const opts = parseCliArgs(
    [
      '--clip-seconds',
      '3',
      '--profile',
      'pi',
      '--clips',
      'greet, wave_hello, thinking',
      '--min-fps-p50',
      '20',
      '--allow-default-model',
      '--skip-ram-check',
    ],
    {}
  );
  assert.equal(opts.clipSeconds, 3);
  assert.equal(opts.profile, 'pi');
  assert.deepEqual(opts.clips, ['greet', 'wave_hello', 'thinking']);
  assert.equal(opts.minFpsP50, 20);
  assert.equal(opts.allowDefaultModel, true);
  assert.equal(opts.skipRamCheck, true);

  const def = parseCliArgs([], {});
  assert.equal(def.clipSeconds, DEFAULT_CLIP_SECONDS);
  assert.equal(def.clips, null);
});

test('summarizeFpsSamples tính đúng p50, p05, mean, p95 frameTime và drawCalls', () => {
  const summary = summarizeFpsSamples([
    { currentFps: 30, frameTimeMs: 4.0, drawCalls: 18 },
    { currentFps: 29, frameTimeMs: 5.5, drawCalls: 18 },
    { currentFps: 30, frameTimeMs: 4.5, drawCalls: 19 },
    { currentFps: 28, frameTimeMs: 9.2, drawCalls: 18 },
    { currentFps: 30, frameTimeMs: 4.2, drawCalls: 18 },
  ]);
  assert.equal(summary.sampleCount, 5);
  assert.equal(summary.fpsP50, 30);
  assert.equal(summary.fpsMin, 28);
  assert.equal(summary.fpsMax, 30);
  assert.equal(summary.frameTimeP95Ms, 9.2);
  assert.equal(summary.drawCallsP50, 18);
  assert.equal(percentile([], 50), 0);
});

test('evaluateBlinkReopenGate ĐẠT khi mắt chớp và mở lại, CHẶN khi mắt kẹt nhắm hoặc không mở lại', () => {
  const good = evaluateBlinkReopenGate({
    currentWeight: 0,
    peakWeight: 1,
    closedCount: 12,
    reopenedCount: 12,
    consecutiveClosedMs: 0,
    maxConsecutiveClosedMs: 145,
    isStuckClosed: false,
    sampleCount: 1800,
  });
  assert.equal(good.passed, true);
  assert.equal(good.reasons.length, 0);

  // Negative Control 1: mắt kẹt nhắm kiểu lỗi PropertyMixer
  const stuck = evaluateBlinkReopenGate({
    currentWeight: 1,
    peakWeight: 1,
    closedCount: 1,
    reopenedCount: 0,
    consecutiveClosedMs: 1200,
    maxConsecutiveClosedMs: 1200,
    isStuckClosed: true,
    sampleCount: 300,
  });
  assert.equal(stuck.passed, false);
  assert.ok(stuck.reasons.some((r) => r.includes('kẹt nhắm')));

  // Negative Control 2: không hề chớp trong cả phiên
  const noBlink = evaluateBlinkReopenGate({
    currentWeight: 0,
    peakWeight: 0,
    closedCount: 0,
    reopenedCount: 0,
    consecutiveClosedMs: 0,
    maxConsecutiveClosedMs: 0,
    isStuckClosed: false,
    sampleCount: 600,
  });
  assert.equal(noBlink.passed, false);
  assert.ok(noBlink.reasons.some((r) => r.includes('mở lại mắt')));
});

test('resolveClipListFromCatalog ưu tiên toàn bộ clip /animations/lyra/ và lùi an toàn khi chưa có', () => {
  const withLyra = resolveClipListFromCatalog([
    { key: 'idle', clip: '/animations/vrma/idle.vrma' },
    { key: 'greet', clip: '/animations/lyra/lyra_greet_cup.vrma' },
    { key: 'thinking', clip: '/animations/lyra/lyra_thinking.vrma' },
  ]);
  assert.deepEqual(withLyra, ['greet', 'thinking']);

  const fallback = resolveClipListFromCatalog([
    { key: 'idle', clip: '/animations/vrma/idle.vrma' },
  ]);
  assert.deepEqual(fallback, ['wave', 'nod', 'shake']);
});

test('LD13-09 không dùng startsWith kiểm containment, không nhúng G:/My Drive cứng, và bọc browser/server trong finally', () => {
  const e2eSrc = fs.readFileSync(path.join(SCRIPTS_DIR, 'e2e-ban-thu-ui.mjs'), 'utf8');
  const k237Src = fs.readFileSync(path.join(SCRIPTS_DIR, 'verify-k237-cup-stage.mjs'), 'utf8');
  const wakeSrc = fs.readFileSync(path.join(SCRIPTS_DIR, 'prepare-wake-variants.mjs'), 'utf8');

  assert.equal(
    e2eSrc.includes('!resolved.startsWith(safeDist)'),
    false,
    'LD13-09: e2e-ban-thu-ui.mjs không được kiểm containment bằng startsWith (lọt sibling prefix)',
  );
  assert.equal(
    k237Src.includes('!full.startsWith(safeDist)'),
    false,
    'LD13-09: verify-k237-cup-stage.mjs không được kiểm containment bằng startsWith',
  );
  assert.equal(
    k237Src.includes('G:/My Drive'),
    false,
    'LD13-09: verify-k237-cup-stage.mjs không được nhúng cứng đường dẫn G:/My Drive',
  );
  assert.equal(
    e2eSrc.includes('G:\\\\My Drive'),
    false,
    'LD13-09: e2e-ban-thu-ui.mjs không được nhúng cứng đường dẫn G:\\My Drive',
  );
  assert.ok(
    /finally\s*\{[\s\S]*?browser\??\.close\(\)[\s\S]*?server\.close\(\)/.test(e2eSrc),
    'LD13-09: e2e-ban-thu-ui.mjs phải đóng browser và server trong khối finally',
  );
  assert.ok(
    wakeSrc.includes('isAbsolute(rel)'),
    'LD13-09: prepare-wake-variants.mjs safePublicPath phải chặn isAbsolute(rel) cho đường dẫn khác ổ trên Windows',
  );

  // Kiểm runtime thực cho resolveSafeStaticPath & safePublicPath (sibling prefix, .., đường dẫn tuyệt đối/khác ổ)
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ld13-09-'));
  try {
    const distDir = path.join(tmpBase, 'dist');
    const siblingDir = path.join(tmpBase, 'dist-secret');
    fs.mkdirSync(distDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'cup.html'), 'ok');
    fs.writeFileSync(path.join(siblingDir, 'secret.txt'), 'nope');

    assert.equal(resolveSafeStaticPath(distDir, '/cup.html'), path.join(distDir, 'cup.html'));
    assert.equal(resolveSafeStaticPath(distDir, '/../dist-secret/secret.txt'), null);
    assert.equal(resolveSafeStaticPath(distDir, '/../../etc/passwd'), null);
    if (process.platform === 'win32') {
      assert.equal(resolveSafeStaticPath(distDir, 'D:\\secret\\a.txt'), null);
      const otherDrive = distDir.toUpperCase().startsWith('C:') ? 'D:\\win-cross-drive.wav' : 'C:\\win-cross-drive.wav';
      assert.throws(() => safePublicPath(distDir, { path: otherDrive }), /escapes root/i);
    }
    assert.throws(() => safePublicPath(distDir, { path: '../dist-secret/secret.txt' }), /escapes root/i);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
