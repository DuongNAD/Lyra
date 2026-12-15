import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { discoverVrmSpecs, isExecutedAsMain, parseCliArgs } from './avatar-qa.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./avatar-qa.mjs', import.meta.url));
const SCRIPT_URL = pathToFileURL(SCRIPT_PATH).href;

describe('scripts/avatar-qa.mjs — parseCliArgs & isExecutedAsMain', () => {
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

  it('isExecutedAsMain giải đúng đường dẫn chuẩn, đường dẫn tương đối và symlink (chống silent false-PASS)', () => {
    assert.equal(isExecutedAsMain(undefined, SCRIPT_URL), false);
    assert.equal(isExecutedAsMain(SCRIPT_PATH, SCRIPT_URL), true);
    assert.equal(isExecutedAsMain(path.join(path.dirname(SCRIPT_PATH), 'avatar-qa.test.mjs'), SCRIPT_URL), false);

    // Kiểm symlink tới thư mục chứa script (mô phỏng /tmp -> /private/tmp trên macOS & Linux)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-qa-sym-'));
    const linkDir = path.join(tmpDir, 'scripts-link');
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      fs.symlinkSync(path.dirname(SCRIPT_PATH), linkDir, linkType);
      const viaLink = path.join(linkDir, 'avatar-qa.mjs');
      assert.equal(isExecutedAsMain(viaLink, SCRIPT_URL), true);
    } finally {
      fs.rmSync(linkDir, { force: true, recursive: true });
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });

  it('discoverVrmSpecs quét được cả tệp *.vrm phẳng lẫn cấu trúc thư mục con 1 cấp và bỏ qua _refs (KA30)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-qa-models-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'root_char.vrm'), 'x');
      fs.mkdirSync(path.join(tmpDir, 'bellatrix'));
      fs.writeFileSync(path.join(tmpDir, 'bellatrix', 'bellatrix.vrm'), 'x');
      fs.mkdirSync(path.join(tmpDir, '_refs'));
      fs.writeFileSync(path.join(tmpDir, '_refs', 'ignored.vrm'), 'x');

      const prevEnv = process.env.LIVA_AVATAR_QA_MODELS;
      delete process.env.LIVA_AVATAR_QA_MODELS;
      try {
        const specs = await discoverVrmSpecs({ models: [], modelsDir: tmpDir });
        assert.deepEqual(
          specs.map((s) => s.id),
          ['bellatrix', 'root_char'],
        );
      } finally {
        if (prevEnv !== undefined) process.env.LIVA_AVATAR_QA_MODELS = prevEnv;
      }
    } finally {
      fs.rmSync(tmpDir, { force: true, recursive: true });
    }
  });
});
