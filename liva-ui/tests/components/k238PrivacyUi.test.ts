import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, afterEach } from 'vitest';
import { mount } from '@vue/test-utils';
import PrivacyNoticePanel, { PRIVACY_SENSITIVE_KEYS } from '../../src/components/PrivacyNoticePanel.vue';
import { useI18n } from '../../src/composables/useI18n';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const SETUP_HTML_PATH = path.join(PUBLIC_DIR, 'setup.html');
const SETUP_CSS_PATH = path.join(PUBLIC_DIR, 'setup.css');

const K43_FORBIDDEN = [
  'llama-server',
  'WebSocket',
  'khi có khoá',
  'when a key is configured',
  'memory:delete_subject',
  'delete_memory_fact',
  'consent:revoke',
  'consent:purge',
  'visual_observations',
  'vault_delete_secret',
] as const;

describe('K238 — PrivacyNoticePanel bổ sung sinh trắc học, camera Cốc, phòng chung & tóm tắt setup.html', () => {
  const { setPreviewLanguage } = useI18n();

  afterEach(() => {
    setPreviewLanguage('vi-VN');
  });

  it('render đủ 3 mục mới ở mục 4 của PrivacyNoticePanel bằng tiếng Việt', () => {
    setPreviewLanguage('vi-VN');
    const wrapper = mount(PrivacyNoticePanel);

    const section = wrapper.find('[data-testid="privacy-sensitive-section"]');
    expect(section.exists()).toBe(true);
    expect(PRIVACY_SENSITIVE_KEYS.map((item) => item.id)).toEqual([
      'vieneu-voice-clone',
      'cup-presence-camera',
      'third-party-notice',
    ]);

    const vieneu = wrapper.find('[data-testid="privacy-sensitive-vieneu-voice-clone"]');
    expect(vieneu.exists()).toBe(true);
    expect(vieneu.text()).toContain('VieNeu');
    expect(vieneu.text()).toContain('tắt mặc định');
    expect(vieneu.text()).toContain('AES-256-GCM');
    expect(vieneu.text()).toContain('vieneu_custom_voices.json');
    expect(vieneu.text()).toContain('sinh trắc học');
    expect(vieneu.text()).toContain('Quản lý giọng nói');

    const camera = wrapper.find('[data-testid="privacy-sensitive-cup-presence-camera"]');
    expect(camera.exists()).toBe(true);
    expect(camera.text()).toContain('RAM');
    expect(camera.text()).toContain('không lưu ảnh ra đĩa');
    expect(camera.text()).toContain('không gửi khung hình qua mạng');
    expect(camera.text()).toContain('v1');
    // K285: không khẳng định nắp che vật lý khi chưa có cảm biến phần cứng thực tế
    expect(camera.text()).not.toContain('nắp che vật lý');

    const thirdParty = wrapper.find('[data-testid="privacy-sensitive-third-party-notice"]');
    expect(thirdParty.exists()).toBe(true);
    expect(thirdParty.text()).toContain('mặc định chạy ở Chế độ Khách (Guest Mode)');
    expect(thirdParty.text()).toContain('không đọc ký ức riêng của chủ máy');
    expect(thirdParty.text()).toContain('tắt micro trên giao diện Cốc');
    expect(thirdParty.text()).toContain('đang hoàn thiện');
    expect(thirdParty.text()).toContain('trẻ em');
    // K285: N41 chưa xong -> không khẳng định đã có sẵn nút tắt micro vật lý trên đế Cốc
    expect(thirdParty.text()).not.toContain('bấm nút tắt micro vật lý trên đế Cốc');

    const fullText = wrapper.text();
    expect(fullText).not.toContain('priv_');
    for (const forbidden of K43_FORBIDDEN) {
      expect(fullText).not.toContain(forbidden);
    }

    wrapper.unmount();
  });

  it('render đủ 3 mục mới bằng tiếng Anh và không rò khoá dịch hay chuỗi cấm K43', () => {
    setPreviewLanguage('en-US');
    const wrapper = mount(PrivacyNoticePanel);

    const section = wrapper.find('[data-testid="privacy-sensitive-section"]');
    expect(section.exists()).toBe(true);

    const text = section.text();
    expect(text).toContain('VieNeu voice cloning');
    expect(text).toContain('AES-256-GCM');
    expect(text).toContain('vieneu_custom_voices.json');
    expect(text).toContain('biometric');
    expect(text).toContain('Lyra Cup presence camera');
    expect(text).toContain('RAM');
    expect(text).toContain('never saves images to disk');
    expect(text).not.toContain('physical shutter');
    expect(text).toContain('defaults to Guest Mode');
    expect(text).toContain('neither read the owner');
    expect(text).toContain('mute the microphone in the Cup UI');
    expect(text).toContain('in progress');
    expect(text).not.toContain('press the physical microphone-mute button on the Cup base');
    expect(text).toContain('minors');

    const fullText = wrapper.text();
    expect(fullText).not.toContain('priv_');
    for (const forbidden of K43_FORBIDDEN) {
      expect(fullText).not.toContain(forbidden);
    }

    wrapper.unmount();
  });

  it('setup.html có bản tóm tắt quyền riêng tư lần chạy đầu, không chặn nút tải và tuân thủ CSP', () => {
    const html = fs.readFileSync(SETUP_HTML_PATH, 'utf8');
    const css = fs.readFileSync(SETUP_CSS_PATH, 'utf8');

    expect(html).toContain('id="tomtat-riengtu"');
    expect(html).toContain('class="privacy-summary"');
    expect(html).toContain('Tóm tắt quyền riêng tư (lần chạy đầu)');
    expect(html).toContain('AES-256-GCM');
    expect(html).toContain('SHA-256');
    expect(html).toContain('VieNeu');
    expect(html).toContain('Chế độ Khách (mặc định trên Cốc)');
    expect(html).toContain('tắt micro trên giao diện Cốc');
    expect(html).toContain('đang hoàn thiện');
    expect(html).toContain('không phải tư vấn pháp lý');

    // Không chặn nút thao tác setup có sẵn
    expect(html).toContain('<button id="tai" disabled>Tải mô hình</button>');
    expect(html).toContain('<button id="bo" class="phu">Bỏ qua, dùng luôn</button>');

    // Tuân thủ CSP K78: tuyệt đối không thêm inline style/script
    expect(html).not.toMatch(/<style(?:\s|>)/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc\s*=)[^>]*>/i);

    for (const selector of [
      '.privacy-summary',
      '.privacy-summary-title',
      '.privacy-summary-list',
      '.privacy-summary-note',
    ]) {
      expect(css, `Thiếu bộ chọn ${selector} trong setup.css`).toContain(selector);
    }
  });
});
