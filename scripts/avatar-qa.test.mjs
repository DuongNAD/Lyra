import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseCliArgs } from './avatar-qa.mjs';

describe('scripts/avatar-qa.mjs — parseCliArgs', () => {
  it('phân tích đúng các cờ mặc định và cờ tuỳ chọn', () => {
    const def = parseCliArgs([]);
    assert.equal(def.advisory, false);
    assert.equal(def.strict, false);
    assert.equal(def.calibrate, true);
    assert.equal(def.fps, 30);
    assert.deepEqual(def.models, []);

    const parsed = parseCliArgs([
      '--advisory',
      '--no-calibrate',
      '--fps',
      '60',
      '--model',
      'to15=a.vrm',
      '--model=k184=b.vrm',
      '--clips=idle_breathe,greet',
      '--out-dir',
      'out/qa',
    ]);
    assert.equal(parsed.advisory, true);
    assert.equal(parsed.calibrate, false);
    assert.equal(parsed.fps, 60);
    assert.deepEqual(parsed.models, ['to15=a.vrm', 'k184=b.vrm']);
    assert.deepEqual(parsed.clipsFilter, ['idle_breathe', 'greet']);
    assert.equal(parsed.outDir, path.resolve('out/qa'));
  });

  it('ném lỗi rõ ràng với cờ không hợp lệ', () => {
    assert.throws(() => parseCliArgs(['--flag-khong-ton-tai']), /không hợp lệ/);
  });
});
