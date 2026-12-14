/**
 * k236CupTextLayer.test.ts — Kiểm thử thẻ K236 (LOP-CHU-COC, bước 12)
 * ====================================================================
 * 1. Cỡ chữ trạng thái & phụ đề >= 51 px (mục tiêu 64 px) ở độ phân giải màn cốc 1080×2400.
 * 2. Phông tiếng Việt nhúng cục bộ SIL OFL 1.1 (Be Vietnam Pro .woff2), 0 liên kết mạng ngoài,
 *    kèm tệp OFL và ghi nhận trong THIRD_PARTY_NOTICES.md.
 * 3. Ẩn hoàn toàn nút cảm ứng ở hồ sơ Pi (?profile=pi, DFR1262 không cảm ứng, K120) và giữ
 *    nguyên ở hồ sơ desktop mặc định.
 * 4. Phụ đề tuỳ chọn, giữ mặc định TẮT; bật qua prop / ?subtitles=1 / meta; bỏ qua chuỗi timer.
 * 5. Trạng thái tắt mic ưu tiên tuyệt đối, hiện tức thì (0 ms, role=alert, icon mic-off, viền đỏ).
 */
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { setAvatarRimState } from '../../src/composables/useAvatarRimState';
import { cupEnUS, cupViVN, useI18n } from '../../src/cup/cupI18n';
import {
  computeCupFontSizePx,
  CUP_DISPLAY_HEIGHT_PX,
  CUP_DISPLAY_WIDTH_PX,
  CUP_EMBEDDED_FONT_FAMILY,
  CUP_MIN_TEXT_PX,
  CUP_SECONDARY_TEXT_PX,
  CUP_SUBTITLES_META_NAME,
  CUP_TARGET_TEXT_PX,
  deriveCupTextLayerMode,
  extractCupSubtitleFromStateDetail,
  MAX_CUP_SUBTITLE_CHARS,
  parseCupSubtitlesFlag,
  resolveCupSubtitlesEnabled,
  shouldShowCupTouchControls,
} from '../../src/cup/cupTextLayer';
import CupApp from '../../src/cup/CupApp.vue';

const speakerMock = {
  flush: vi.fn(),
  stop: vi.fn(),
  close: vi.fn(),
  enqueueSpeakerPayload: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => ({ currentTime: 1.0 }) as unknown as AudioContext),
  getAnalyser: vi.fn(() => ({ fftSize: 256 }) as unknown as AnalyserNode),
};

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale', 'renderProfile'],
  setup(_, { expose }) {
    expose({
      startAudioLipSync: vi.fn(),
      stopAudioLipSync: vi.fn(),
      onBargeIn: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      setVisemeTimeline: vi.fn(),
      scheduleChunk: vi.fn(),
      syncClock: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'cup-vrm-engine' });
  },
});

const UI_ROOT = resolve(__dirname, '../..');
const REPO_ROOT = resolve(UI_ROOT, '..');

describe('K236 — cupTextLayer.ts (cỡ chữ >=51/64 px, ẩn nút cảm ứng Pi, phụ đề mặc định tắt)', () => {
  it('đảm bảo hằng cỡ chữ >= 51 px (mục tiêu 64 px) ở độ phân giải màn cốc 1080×2400', () => {
    expect(CUP_DISPLAY_WIDTH_PX).toBe(1080);
    expect(CUP_DISPLAY_HEIGHT_PX).toBe(2400);
    expect(CUP_MIN_TEXT_PX).toBe(51);
    expect(CUP_TARGET_TEXT_PX).toBe(64);
    expect(CUP_TARGET_TEXT_PX).toBeGreaterThanOrEqual(CUP_MIN_TEXT_PX);
    expect(CUP_SECONDARY_TEXT_PX).toBeGreaterThanOrEqual(CUP_MIN_TEXT_PX);

    expect(computeCupFontSizePx(1080)).toBe(64);
    expect(computeCupFontSizePx(1080, CUP_SECONDARY_TEXT_PX)).toBe(52);
    expect(computeCupFontSizePx(540)).toBe(32);
    expect(computeCupFontSizePx(180)).toBe(20);
    expect(computeCupFontSizePx(Number.NaN)).toBe(64);
  });

  it('shouldShowCupTouchControls ẩn nút cảm ứng ở hồ sơ pi và giữ ở hồ sơ default', () => {
    expect(shouldShowCupTouchControls('pi')).toBe(false);
    expect(shouldShowCupTouchControls('default')).toBe(true);
  });

  it('resolveCupSubtitlesEnabled giữ mặc định TẮT và hỗ trợ bật tường minh qua prop/query/meta', () => {
    expect(resolveCupSubtitlesEnabled({ search: '', metaContent: null })).toBe(false);
    expect(resolveCupSubtitlesEnabled({ search: '?profile=pi', metaContent: null })).toBe(false);
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles=1', metaContent: null })).toBe(true);
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles=true', metaContent: null })).toBe(true);
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles=0', metaContent: '1' })).toBe(false);
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles=invalid', metaContent: '1' })).toBe(false);
    expect(resolveCupSubtitlesEnabled({ search: '', metaContent: '1' })).toBe(true);
    expect(resolveCupSubtitlesEnabled({ prop: true, search: '?subtitles=0', metaContent: '0' })).toBe(true);
    expect(resolveCupSubtitlesEnabled({ prop: false, search: '?subtitles=1', metaContent: '1' })).toBe(false);

    const doc = document.implementation.createHTMLDocument('cup');
    const meta = doc.createElement('meta');
    meta.setAttribute('name', CUP_SUBTITLES_META_NAME);
    meta.setAttribute('content', 'on');
    doc.head.appendChild(meta);
    expect(resolveCupSubtitlesEnabled({ search: '', doc })).toBe(true);

    expect(parseCupSubtitlesFlag('yes')).toBe(true);
    expect(parseCupSubtitlesFlag('off')).toBe(false);
    expect(parseCupSubtitlesFlag('maybe')).toBeNull();
    expect(parseCupSubtitlesFlag(undefined)).toBeNull();
  });

  it('extractCupSubtitleFromStateDetail giữ câu tiếng Việt đủ dấu, bỏ qua chuỗi timer và cắt câu quá dài', () => {
    const sampleVi = 'Lyra đang lắng nghe: Ấm áp, rực rỡ, giữ vững nhịp thở đều đặn ở xưởng gỗ!';
    expect(extractCupSubtitleFromStateDetail('speaking', `  ${sampleVi}  `)).toBe(sampleVi);
    expect(extractCupSubtitleFromStateDetail('listening', 'Xin   chào\nLyra')).toBe('Xin chào Lyra');
    expect(extractCupSubtitleFromStateDetail('idle', sampleVi)).toBeNull();
    expect(extractCupSubtitleFromStateDetail('interrupted', sampleVi)).toBeNull();
    expect(extractCupSubtitleFromStateDetail('speaking', '   ')).toBeNull();
    expect(
      extractCupSubtitleFromStateDetail('speaking', 'timer_countdown:t1|45000|Pha trà'),
    ).toBeNull();
    expect(
      extractCupSubtitleFromStateDetail('speaking', 'timer_fired:t2|alarm|Báo thức sáng'),
    ).toBeNull();
    expect(extractCupSubtitleFromStateDetail('speaking', 'timer_clear')).toBeNull();

    const veryLong = 'Ấ'.repeat(MAX_CUP_SUBTITLE_CHARS + 30);
    const trimmed = extractCupSubtitleFromStateDetail('speaking', veryLong);
    expect(trimmed).not.toBeNull();
    expect(trimmed!.length).toBeLessThanOrEqual(MAX_CUP_SUBTITLE_CHARS);
    expect(trimmed!.endsWith('…')).toBe(true);
  });

  it('deriveCupTextLayerMode luôn ưu tiên trạng thái tắt mic trước mọi trạng thái khác', () => {
    expect(
      deriveCupTextLayerMode({
        isMicMuted: true,
        isSleeping: true,
        listeningActive: true,
        isBrainSpeaking: true,
        brainState: 'thinking',
        connectionConnected: true,
      }),
    ).toBe('muted');
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: true,
        listeningActive: false,
        isBrainSpeaking: false,
        brainState: 'idle',
        connectionConnected: false,
      }),
    ).toBe('sleeping');
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: true,
        isBrainSpeaking: false,
        brainState: 'listening',
        connectionConnected: true,
      }),
    ).toBe('listening');
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: false,
        isBrainSpeaking: true,
        brainState: 'speaking',
        connectionConnected: true,
      }),
    ).toBe('speaking');
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: false,
        isBrainSpeaking: false,
        brainState: 'thinking',
        connectionConnected: true,
      }),
    ).toBe('thinking');
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: false,
        isBrainSpeaking: false,
        brainState: 'idle',
        connectionConnected: true,
      }),
    ).toBe('none');
  });

  it('nhúng phông tiếng Việt Be Vietnam Pro (OFL 1.1) cục bộ hoàn toàn, không gọi CDN ngoài', () => {
    const fontCss = readFileSync(resolve(UI_ROOT, 'src/cup/cupFont.css'), 'utf8');
    expect(fontCss).toContain(`font-family: '${CUP_EMBEDDED_FONT_FAMILY}'`);
    expect(fontCss).not.toMatch(/https?:\/\//i);
    expect(fontCss).toContain('64px');
    expect(fontCss).toContain('51px');

    const requiredFontFiles = [
      'src/cup/fonts/be-vietnam-pro-vietnamese-500-normal.woff2',
      'src/cup/fonts/be-vietnam-pro-latin-500-normal.woff2',
      'src/cup/fonts/be-vietnam-pro-vietnamese-700-normal.woff2',
      'src/cup/fonts/be-vietnam-pro-latin-700-normal.woff2',
      'src/cup/fonts/OFL-BeVietnamPro.txt',
    ];
    for (const rel of requiredFontFiles) {
      const full = resolve(UI_ROOT, rel);
      expect(existsSync(full), `thiếu tệp phông ${rel}`).toBe(true);
      if (rel.endsWith('.woff2')) {
        const header = readFileSync(full).subarray(0, 4).toString('ascii');
        expect(header, `tệp WOFF2 không hợp lệ: ${rel}`).toBe('wOF2');
      }
    }

    const oflText = readFileSync(resolve(UI_ROOT, 'src/cup/fonts/OFL-BeVietnamPro.txt'), 'utf8');
    expect(oflText).toContain('SIL OPEN FONT LICENSE Version 1.1');

    const notices = readFileSync(resolve(REPO_ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
    expect(notices).toContain('Be Vietnam Pro');
    expect(notices).toContain('OFL-1.1');
    expect(notices).toContain('OFL-BeVietnamPro.txt');

    // Giữ tách gói K17 và kiểm tra cảnh báo tắt mic không có trễ chuyển động
    const layerSrc = readFileSync(resolve(UI_ROOT, 'src/cup/CupTextLayer.vue'), 'utf8');
    expect(layerSrc).not.toMatch(/^\s*import\b.*(?:useGateway|@tauri-apps)/m);
    expect(layerSrc).toMatch(/\.cup-mic-muted-banner\s*\{[\s\S]*transition:\s*none;/);
    expect(Object.keys(cupViVN).sort()).toEqual(Object.keys(cupEnUS).sort());
  });
});

describe('K236 — Tích hợp CupApp.vue + CupTextLayer.vue ở hồ sơ Pi vs Desktop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAvatarRimState('idle');
    useI18n().setPreviewLanguage(null);
    window.history.replaceState({}, '', '/cup.html');
  });

  afterEach(() => {
    useI18n().setPreviewLanguage(null);
    window.history.replaceState({}, '', '/cup.html');
  });

  it('hồ sơ Pi (?profile=pi) ẩn hoàn toàn cụm nút cảm ứng, còn hồ sơ default vẫn giữ', async () => {
    window.history.replaceState({}, '', '/cup.html?profile=pi');
    const piTransport = new MockCupTransport();
    const piWrapper = mount(CupApp, {
      props: { transport: piTransport },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();

    expect(piWrapper.find('[data-testid="cup-controls"]').exists()).toBe(false);
    expect(piWrapper.find('[data-testid="cup-talk-button"]').exists()).toBe(false);
    expect(piWrapper.find('[data-testid="cup-presence-toggle"]').exists()).toBe(false);
    expect(piWrapper.find('[data-testid="cup-text-layer"]').classes()).toContain('cup-text-layer--pi');
    piWrapper.unmount();

    window.history.replaceState({}, '', '/cup.html');
    const desktopTransport = new MockCupTransport();
    const desktopWrapper = mount(CupApp, {
      props: { transport: desktopTransport },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();

    expect(desktopWrapper.find('[data-testid="cup-controls"]').exists()).toBe(true);
    expect(desktopWrapper.find('[data-testid="cup-talk-button"]').exists()).toBe(true);
    expect(desktopWrapper.find('[data-testid="cup-presence-toggle"]').exists()).toBe(true);
    desktopWrapper.unmount();
  });

  it('phụ đề mặc định TẮT trên CupApp và chỉ hiển thị tiếng Việt đủ dấu khi bật ?subtitles=1', async () => {
    const sampleVi = 'Lyra đang lắng nghe: Ấm áp, rực rỡ, giữ vững nhịp thở đều đặn ở xưởng gỗ!';

    // 1. Mặc định: không bật ?subtitles=1 -> không hiện cup-subtitle-box
    window.history.replaceState({}, '', '/cup.html?profile=pi');
    const tOff = new MockCupTransport();
    const wOff = mount(CupApp, {
      props: { transport: tOff },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();
    tOff.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: false });
    tOff.emitEnvelope(1, { type: 'state', data: { state: 'speaking', turn_epoch: 1, detail: sampleVi } });
    await nextTick();

    expect(wOff.find('[data-testid="cup-text-layer"]').attributes('data-subtitles-enabled')).toBe('false');
    expect(wOff.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);
    expect(wOff.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(true);
    wOff.unmount();

    // 2. Bật tuỳ chọn ?subtitles=1 -> hiện phụ đề đủ dấu và xoá khi về idle hoặc flush
    window.history.replaceState({}, '', '/cup.html?profile=pi&subtitles=1');
    const tOn = new MockCupTransport();
    const wOn = mount(CupApp, {
      props: { transport: tOn },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();
    tOn.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: false });
    tOn.emitEnvelope(1, { type: 'state', data: { state: 'speaking', turn_epoch: 1, detail: sampleVi } });
    await nextTick();

    expect(wOn.find('[data-testid="cup-text-layer"]').attributes('data-subtitles-enabled')).toBe('true');
    const subBox = wOn.find('[data-testid="cup-subtitle-box"]');
    expect(subBox.exists()).toBe(true);
    expect(wOn.find('[data-testid="cup-subtitle-text"]').text()).toBe(sampleVi);

    // Chuỗi timer KHÔNG được hiện như phụ đề
    tOn.emitEnvelope(2, {
      type: 'state',
      data: {
        state: 'speaking',
        turn_epoch: 1,
        detail: 'timer_countdown:t9|30000|Nấu cơm',
      },
    });
    await nextTick();
    expect(wOn.find('[data-testid="cup-timer-overlay"]').exists()).toBe(true);
    expect(wOn.find('[data-testid="cup-subtitle-text"]').text()).toBe(sampleVi);

    // Về idle -> xoá phụ đề
    tOn.emitEnvelope(3, { type: 'state', data: { state: 'idle', turn_epoch: 1 } });
    await nextTick();
    expect(wOn.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);
    wOn.unmount();
  });

  it('trạng thái tắt mic bật tức thì với viền đỏ khung, icon mic-off, role=alert và thông điệp rõ ràng', async () => {
    window.history.replaceState({}, '', '/cup.html?profile=pi');
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();

    transport.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: false });
    transport.emitEnvelope(1, { type: 'state', data: { state: 'thinking', turn_epoch: 1 } });
    await nextTick();
    expect(wrapper.find('[data-testid="cup-thinking-indicator"]').exists()).toBe(true);

    // Kích hoạt tắt mic phần cứng -> cảnh báo tắt mic hiện ngay lập tức ở tick kế tiếp
    transport.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: true });
    await nextTick();

    const frame = wrapper.find('[data-testid="cup-frame"]');
    expect(frame.classes()).toContain('cup-frame--muted');
    expect(wrapper.find('[data-testid="cup-text-layer"]').attributes('data-mode')).toBe('muted');
    expect(wrapper.find('[data-testid="cup-thinking-indicator"]').exists()).toBe(false);

    const mutedBanner = wrapper.find('[data-testid="cup-mic-muted-banner"]');
    expect(mutedBanner.exists()).toBe(true);
    expect(mutedBanner.attributes('role')).toBe('alert');
    expect(mutedBanner.attributes('aria-live')).toBe('assertive');
    expect(mutedBanner.attributes('data-source')).toBe('hardware');
    expect(mutedBanner.find('[data-testid="cup-mic-muted-icon"]').exists()).toBe(true);
    expect(mutedBanner.text()).toContain('Mic đang tắt');
    expect(mutedBanner.text()).toContain('Đã khoá bằng nút trên đế');

    // Chuyển sang tiếng Anh -> dịch đủ chuỗi mới
    useI18n().setPreviewLanguage('en-US');
    await nextTick();
    expect(mutedBanner.text()).toContain('Mic muted');
    expect(mutedBanner.text()).toContain('Locked by hardware button on base');

    wrapper.unmount();
  });
});
