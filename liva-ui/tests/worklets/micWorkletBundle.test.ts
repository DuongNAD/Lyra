import { describe, it, expect } from 'vitest';
import { resolve } from 'node:path';
import { build, type Rolldown } from 'vite';

const UI_ROOT = resolve(__dirname, '../..');

/**
 * App đóng gói chạy với CSP `script-src 'self'`, nên `audioWorklet.addModule()` chỉ nạp được tệp
 * cùng nguồn. Tệp worklet nhỏ hơn 4 KB, và mặc định Vite nhúng nó thành URL `data:`: WebView chặn,
 * micro của widget không khởi động. Test build thật bằng `vite.config.ts` vì mock không thấy lỗi này.
 */
describe('mic-capture.worklet.js trong bản build', () => {
  it('được phát thành tệp riêng, không nhúng thành data: URL', async () => {
    const result = (await build({
      root: UI_ROOT,
      configFile: resolve(UI_ROOT, 'vite.config.ts'),
      logLevel: 'silent',
      build: {
        write: false,
        rollupOptions: {
          input: resolve(UI_ROOT, 'src/composables/useVoicePipeline.ts'),
          preserveEntrySignatures: 'strict',
        },
      },
    })) as Rolldown.RolldownOutput;

    const code = result.output.map((o) => (o.type === 'chunk' ? o.code : '')).join('\n');
    const files = result.output.map((o) => o.fileName);

    expect(code).toContain('addModule');
    expect(code).not.toMatch(/data:(text|application)\/javascript/);
    expect(files.some((f) => /mic-capture\.worklet.*\.js$/.test(f))).toBe(true);
  }, 60_000);
});
