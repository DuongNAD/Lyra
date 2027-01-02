/**
 * useI18n.test.ts — Unit Tests
 * ==============================
 * Tests the i18n translation composable:
 *   - Default language fallback
 *   - vi-VN / en-US translation correctness
 *   - Unknown key passthrough
 *   - Param interpolation ({count}, {status}, etc.)
 *   - Unknown locale fallback to vi-VN
 *
 * Because useI18n reads useGateway().userProfile (module-level singleton),
 * we must vi.resetModules() + dynamic import() for tests that switch language.
 */
import { describe, it, expect, vi, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../..');

// ─── Helpers ───
async function loadI18nWithLang(lang: string | undefined) {
  vi.resetModules();

  vi.doMock('../../src/composables/useGateway', () => ({
    useGateway: vi.fn().mockReturnValue({
      userProfile: { value: lang !== undefined ? { language: lang } : null },
      isConnected: { value: true },
    }),
  }));

  const mod = await import('../../src/composables/useI18n');
  return mod.useI18n();
}

// ─── Pre-warm Vite/Istanbul module transform so test #1 doesn't absorb cold-start latency ───
beforeAll(async () => {
  await loadI18nWithLang('vi-VN');
});

// ─── Tests ───
describe('useI18n — Language Defaults', () => {
  it('should default to vi-VN when userProfile is null (no language set)', async () => {
    const { currentLang } = await loadI18nWithLang(undefined);
    expect(currentLang.value).toBe('vi-VN');
  });

  it('should use en-US when userProfile.language is en-US', async () => {
    const { currentLang } = await loadI18nWithLang('en-US');
    expect(currentLang.value).toBe('en-US');
  });

  it('should use vi-VN when userProfile.language is vi-VN', async () => {
    const { currentLang } = await loadI18nWithLang('vi-VN');
    expect(currentLang.value).toBe('vi-VN');
  });
});

describe('useI18n — Translation vi-VN', () => {
  it('should translate keys correctly in vi-VN', async () => {
    const { t } = await loadI18nWithLang('vi-VN');

    expect(t('nav_settings')).toBe('Mô hình AI');
    expect(t('connected')).toBe('Đã kết nối');
    expect(t('lang_code')).toBe('vi-VN');
    expect(t('nav_avatar')).toBe('Nhân vật');
    expect(t('ai_mmproj_title')).toContain('mmproj');
    expect(t('ai_mmproj_ph')).toContain('tự động');
    expect(t('ai_mmproj_label')).toContain('Để trống');
    expect(t('ai_pick_gguf_dialog_title')).toContain('.gguf');
  });
});

describe('useI18n — Translation en-US', () => {
  it('should translate keys correctly in en-US', async () => {
    const { t } = await loadI18nWithLang('en-US');

    expect(t('nav_settings')).toBe('AI Models');
    expect(t('connected')).toBe('Connected');
    expect(t('lang_code')).toBe('en-US');
    expect(t('nav_avatar')).toBe('Avatar');
    expect(t('ai_mmproj_title')).toContain('mmproj');
    expect(t('ai_mmproj_ph').toLowerCase()).toContain('automatic');
    expect(t('ai_mmproj_label').toLowerCase()).toContain('leave blank');
    expect(t('ai_pick_gguf_dialog_title')).toContain('.gguf');
  });
});

describe('useI18n — Unknown Keys', () => {
  it('should return the key itself for unknown translation keys', async () => {
    const { t } = await loadI18nWithLang('vi-VN');

    expect(t('this_key_does_not_exist')).toBe('this_key_does_not_exist');
    expect(t('')).toBe('');
    expect(t('random_missing_key_xyz')).toBe('random_missing_key_xyz');
  });
});

describe('useI18n — Param Interpolation', () => {
  it('should interpolate {params} in translations', async () => {
    const { t } = await loadI18nWithLang('vi-VN');

    const result = t('sys_service_health', { count: 5, total: 6 });
    expect(result).toBe('TRẠNG THÁI THÀNH PHẦN (5/6 ĐANG CHẠY)');
  });

  it('should interpolate {params} in en-US translations', async () => {
    const { t } = await loadI18nWithLang('en-US');

    const result = t('sys_service_health', { count: 3, total: 6 });
    expect(result).toBe('COMPONENT STATUS (3/6 RUNNING)');
  });

  it('should interpolate multiple params', async () => {
    const { t } = await loadI18nWithLang('vi-VN');

    // tm_empty_filter has {status}
    const result = t('tm_empty_filter', { status: 'Đang chạy' });
    expect(result).toBe('Không có công việc nào ở trạng thái "Đang chạy".');
  });

  it('should leave text unchanged when no params are provided', async () => {
    const { t } = await loadI18nWithLang('en-US');

    // The raw string still has placeholders
    const result = t('sys_service_health');
    expect(result).toBe('COMPONENT STATUS ({count}/{total} RUNNING)');
  });
});

describe('useI18n — Unknown Locale Fallback', () => {
  it('should fallback to vi-VN for unknown locale', async () => {
    const { t, currentLang } = await loadI18nWithLang('ja-JP');

    // currentLang is 'ja-JP' but dictionary doesn't exist, so t() should fallback to vi-VN
    expect(currentLang.value).toBe('ja-JP');
    expect(t('nav_settings')).toBe('Mô hình AI');
    expect(t('connected')).toBe('Đã kết nối');
    expect(t('lang_code')).toBe('vi-VN');
  });
});

describe('KD24 — Privacy & installer copy guardrails (vi-VN, en-US, tauri.conf.json, setup.html, README)', () => {
  const DISALLOWED_PRIVACY_RE =
    /không gửi dữ liệu ra ngoài|never leaves your machine|hoàn toàn offline|100% offline|completely offline|chạy offline|hoàn toàn trên máy|mọi dữ liệu đều mã hoá|all data is encrypted|xoá sạch|xóa sạch|tuân thủ luật|chống được lệnh cài cắm|chạy trên mọi máy|gọi tên luôn trúng|đã ký số|nhân vật dùng tự do/i;

  it('tauri.conf.json descriptions avoid disallowed offline/no-outbound promises and state actual network uses', () => {
    const conf = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'liva-desktop/src-tauri/tauri.conf.json'), 'utf8'),
    );
    const shortDesc = String(conf.bundle?.shortDescription ?? '');
    const longDesc = String(conf.bundle?.longDescription ?? '');
    expect(shortDesc.length).toBeGreaterThan(0);
    expect(longDesc.length).toBeGreaterThan(0);
    expect(shortDesc).not.toMatch(DISALLOWED_PRIVACY_RE);
    expect(longDesc).not.toMatch(DISALLOWED_PRIVACY_RE);
    expect(longDesc).toContain('SHA-256');
    expect(longDesc).toContain('thời tiết');
  });

  it('useI18n.ts privacy copy in vi-VN and en-US avoids disallowed claims and matches L3/timers/events/backup code', async () => {
    const vi = await loadI18nWithLang('vi-VN');
    const en = await loadI18nWithLang('en-US');

    const keys = [
      'priv_subtitle',
      'priv_no_telemetry_updater',
      'priv_disclaimer',
      'priv_net_loopback_note',
      'priv_store_db_desc',
      'priv_store_obsidian_desc',
      'priv_del_subject_desc',
      'priv_del_consent_title',
      'priv_del_consent_desc',
      'priv_sens_vieneu_desc',
      'sys_btn_wipe_desc',
      'set_wipe_modal_desc',
      'vm_vieneu_intro',
      'vm_clone_title',
      'vm_clone_consent_body',
    ];
    for (const key of keys) {
      expect(vi.t(key), `vi:${key}`).not.toMatch(DISALLOWED_PRIVACY_RE);
      expect(en.t(key), `en:${key}`).not.toMatch(DISALLOWED_PRIVACY_RE);
    }

    // Đồ thị tri thức L3 & hẹn giờ đã mã hoá; bảng events & ghi chú Markdown lưu thường
    expect(vi.t('priv_store_db_desc')).toContain('đồ thị tri thức (L3)');
    expect(vi.t('priv_store_db_desc')).toContain('events');
    expect(vi.t('priv_store_obsidian_desc')).toContain('không mã hoá');
    expect(vi.t('priv_del_subject_desc')).toContain('SHA-256');

    expect(en.t('priv_store_db_desc')).toContain('knowledge graph (L3)');
    expect(en.t('priv_store_db_desc')).toContain('events table');
    expect(en.t('priv_store_obsidian_desc')).toContain('unencrypted');
    expect(en.t('priv_del_subject_desc')).toContain('SHA-256');
  });

  it('setup.html and README.md avoid disallowed claims and stale Live2D/Hey Liva/demo-2026-07 references', () => {
    const setupHtml = fs.readFileSync(path.join(REPO_ROOT, 'liva-ui/public/setup.html'), 'utf8');
    expect(setupHtml).not.toMatch(DISALLOWED_PRIVACY_RE);
    expect(setupHtml).toContain('Open-Meteo');
    expect(setupHtml).toContain('ghi chú Markdown');

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    expect(readme).not.toMatch(DISALLOWED_PRIVACY_RE);
    expect(readme).not.toContain('Hey Liva');
    expect(readme).not.toContain('live2d.min.js');
    expect(readme).not.toContain('models/pio');
    expect(readme).not.toContain('releases/tag/demo-2026-07');
  });
});
