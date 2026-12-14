/**
 * kd15K236TextLayerEdge.test.ts — Kiểm thử bổ sung hành vi K236 (#359, thẻ KD15)
 * ===============================================================================
 * Phủ các nhánh biên và tương tác mới của `#359` mà `k236CupTextLayer.test.ts` chưa kiểm:
 * 1. Biên của `cupTextLayer.ts`: `parseCupSubtitlesFlag`, `resolveCupSubtitlesEnabled` (query rỗng,
 *    meta thiếu content, `doc: null`), `extractCupSubtitleFromStateDetail` (null/undefined, thinking,
 *    biên đúng `MAX_CUP_SUBTITLE_CHARS` và cắt gọn không để khoảng trắng thừa trước `…`),
 *    `computeCupFontSizePx` (<=0, Infinity, >1080, `minPreviewPx`), `deriveCupTextLayerMode`
 *    (mất kết nối khi thinking, ưu tiên sleeping > listening > speaking).
 * 2. Kiểm thử trực tiếp `CupTextLayer.vue`: `visibleSubtitle` ẩn khi ngủ hoặc toàn khoảng trắng,
 *    nguồn tắt mic `ui` vs `hardware`, `listeningIndicator.micOpen`, hai nấc `dimming`/`dimmed`
 *    (chỉ hiện gợi ý ở `dimmed`), đổi ngôn ngữ `thinking` & `aria-label` phụ đề.
 * 3. Tích hợp mới trên `CupApp.vue`: prop `subtitlesEnabled` thắng query `?subtitles=`,
 *    tự xoá phụ đề khi `flush` / `interrupted` / mất kết nối ngủ, API `__LIVA_CUP_MOCK__`
 *    (`setBrainState`, `setSubtitle`, `setMicMuted` ui & hardware), `cup-status-indicator--sr`
 *    và gợi ý `cup_presence_dim_hint_pi` trên hồ sơ Pi so với desktop.
 */
import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { setAvatarRimState } from '../../src/composables/useAvatarRimState';
import { cupEnUS, cupViVN, useI18n } from '../../src/cup/cupI18n';
import {
  computeCupFontSizePx,
  CUP_SUBTITLES_META_NAME,
  CUP_TARGET_TEXT_PX,
  deriveCupTextLayerMode,
  extractCupSubtitleFromStateDetail,
  MAX_CUP_SUBTITLE_CHARS,
  parseCupSubtitlesFlag,
  resolveCupSubtitlesEnabled,
} from '../../src/cup/cupTextLayer';
import CupTextLayer from '../../src/cup/CupTextLayer.vue';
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

interface CupMockWindow {
  __LIVA_CUP_MOCK__?: {
    setBrainState: (state: 'idle' | 'listening' | 'thinking' | 'speaking' | 'interrupted', detail?: string) => void;
    setSubtitle: (text: string | null) => void;
    setMicMuted: (muted: boolean, source?: 'hardware' | 'ui') => void;
  };
}

function makeDefaultLayerProps(overrides: Partial<InstanceType<typeof CupTextLayer>['$props']> = {}) {
  return {
    isPiProfile: true,
    isMicMuted: false,
    isBridgeMicMuted: false,
    micMutedLabel: cupViVN.cup_mic_muted_label,
    micMutedDetail: cupViVN.cup_mic_muted_ui_pi,
    listeningIndicator: {
      active: false,
      micOpen: false,
      source: 'none' as const,
      label: cupViVN.cup_listening_label,
      detail: cupViVN.cup_listening_brain,
    },
    isBrainSpeaking: false,
    speakingLabel: cupViVN.cup_speaking_label,
    speakingDetail: cupViVN.cup_speaking_detail,
    brainState: null,
    connectionConnected: true,
    isSleeping: false,
    sleepText: cupViVN.cup_sleep_text,
    isPresenceDimmed: false,
    dimSnapshot: {
      level: 'bright' as const,
      brightness: 1,
      isDimmed: false,
      presence: 'present' as const,
      awaySinceMs: null,
    },
    presenceDimHint: cupViVN.cup_presence_dim_hint_pi,
    subtitlesEnabled: false,
    subtitleText: null,
    ...overrides,
  };
}

describe('KD15 — Nhánh biên cupTextLayer.ts (K236)', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/cup.html');
  });

  it('parseCupSubtitlesFlag chuẩn hoá hoa/thường, khoảng trắng và xử lý null/rỗng', () => {
    expect(parseCupSubtitlesFlag(null)).toBeNull();
    expect(parseCupSubtitlesFlag('')).toBeNull();
    expect(parseCupSubtitlesFlag('   ')).toBeNull();
    expect(parseCupSubtitlesFlag('  1  ')).toBe(true);
    expect(parseCupSubtitlesFlag('  TRUE ')).toBe(true);
    expect(parseCupSubtitlesFlag(' On ')).toBe(true);
    expect(parseCupSubtitlesFlag(' YES ')).toBe(true);
    expect(parseCupSubtitlesFlag(' 0 ')).toBe(false);
    expect(parseCupSubtitlesFlag(' False ')).toBe(false);
    expect(parseCupSubtitlesFlag(' NO ')).toBe(false);
    expect(parseCupSubtitlesFlag('2')).toBeNull();
  });

  it('resolveCupSubtitlesEnabled xử lý query rỗng thắng meta, meta thiếu content, doc null và đọc window.location.search', () => {
    // Query có khoá `?subtitles` nhưng giá trị rỗng phải chặn meta và rơi về false
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles', metaContent: '1' })).toBe(false);
    expect(resolveCupSubtitlesEnabled({ search: '?subtitles=', metaContent: 'true' })).toBe(false);

    // Không có document và không có search -> false an toàn
    expect(resolveCupSubtitlesEnabled({ search: '', doc: null })).toBe(false);

    // Thẻ meta không có thuộc tính content -> false an toàn
    const docNoContent = document.implementation.createHTMLDocument('cup-empty-meta');
    const emptyMeta = docNoContent.createElement('meta');
    emptyMeta.setAttribute('name', CUP_SUBTITLES_META_NAME);
    docNoContent.head.appendChild(emptyMeta);
    expect(resolveCupSubtitlesEnabled({ search: '', doc: docNoContent })).toBe(false);

    // Không truyền search -> đọc trực tiếp window.location.search
    window.history.replaceState({}, '', '/cup.html?subtitles=yes');
    expect(resolveCupSubtitlesEnabled({ doc: null })).toBe(true);
    window.history.replaceState({}, '', '/cup.html');
    expect(resolveCupSubtitlesEnabled({ doc: null })).toBe(false);
  });

  it('extractCupSubtitleFromStateDetail kiểm soát null/undefined, thinking và cắt chính xác tại biên 220 ký tự', () => {
    expect(extractCupSubtitleFromStateDetail('speaking', null)).toBeNull();
    expect(extractCupSubtitleFromStateDetail('speaking', undefined)).toBeNull();
    expect(extractCupSubtitleFromStateDetail('thinking', 'Đang   tìm\tthông\r\ntin')).toBe(
      'Đang tìm thông tin',
    );

    // Đúng bằng trần MAX_CUP_SUBTITLE_CHARS -> giữ nguyên, không gắn dấu …
    const exactLimit = 'A'.repeat(MAX_CUP_SUBTITLE_CHARS);
    expect(extractCupSubtitleFromStateDetail('speaking', exactLimit)).toBe(exactLimit);

    // Vượt trần 1 ký tự với khoảng trắng ngay trước điểm cắt -> trimEnd trước dấu …
    const withSpaceBeforeCut = `${'B'.repeat(MAX_CUP_SUBTITLE_CHARS - 2)} CDEF`;
    const cut = extractCupSubtitleFromStateDetail('speaking', withSpaceBeforeCut);
    expect(cut).toBe(`${'B'.repeat(MAX_CUP_SUBTITLE_CHARS - 2)}…`);
    expect(cut!.includes(' …')).toBe(false);
  });

  it('computeCupFontSizePx kẹp biên âm/0/Infinity/>1080 và tôn trọng minPreviewPx', () => {
    expect(computeCupFontSizePx(0)).toBe(CUP_TARGET_TEXT_PX);
    expect(computeCupFontSizePx(-480)).toBe(CUP_TARGET_TEXT_PX);
    expect(computeCupFontSizePx(Number.POSITIVE_INFINITY)).toBe(CUP_TARGET_TEXT_PX);
    expect(computeCupFontSizePx(2160)).toBe(CUP_TARGET_TEXT_PX);
    expect(computeCupFontSizePx(100, 64, 24)).toBe(24);
  });

  it('deriveCupTextLayerMode xử lý đúng ưu tiên sleeping > listening > speaking và chặn thinking khi mất kết nối', () => {
    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: true,
        listeningActive: true,
        isBrainSpeaking: true,
        brainState: 'thinking',
        connectionConnected: true,
      }),
    ).toBe('sleeping');

    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: true,
        isBrainSpeaking: true,
        brainState: 'speaking',
        connectionConnected: true,
      }),
    ).toBe('listening');

    expect(
      deriveCupTextLayerMode({
        isMicMuted: false,
        isSleeping: false,
        listeningActive: false,
        isBrainSpeaking: false,
        brainState: 'thinking',
        connectionConnected: false,
      }),
    ).toBe('none');
  });
});

describe('KD15 — Kiểm thử trực tiếp component CupTextLayer.vue', () => {
  beforeEach(() => {
    useI18n().setPreviewLanguage(null);
  });

  afterEach(() => {
    useI18n().setPreviewLanguage(null);
  });

  it('visibleSubtitle ẩn khi đang ngủ hoặc chỉ chứa khoảng trắng, và hiển thị khi tỉnh kèm aria-label đa ngôn ngữ', async () => {
    const wrapper = mount(CupTextLayer, {
      props: makeDefaultLayerProps({
        subtitlesEnabled: true,
        subtitleText: '   \n\t  ',
        isSleeping: false,
      }),
    });
    expect(wrapper.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);

    await wrapper.setProps({ subtitleText: '  Lyra sẵn sàng hỗ trợ!  ', isSleeping: true });
    expect(wrapper.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="cup-sleep-overlay"]').exists()).toBe(true);

    await wrapper.setProps({ isSleeping: false });
    const box = wrapper.get('[data-testid="cup-subtitle-box"]');
    expect(box.attributes('role')).toBe('region');
    expect(box.attributes('aria-live')).toBe('polite');
    expect(box.attributes('aria-label')).toBe(cupViVN.cup_subtitle_region_label);
    expect(wrapper.get('[data-testid="cup-subtitle-text"]').text()).toBe('Lyra sẵn sàng hỗ trợ!');

    useI18n().setPreviewLanguage('en-US');
    await nextTick();
    expect(wrapper.get('[data-testid="cup-subtitle-box"]').attributes('aria-label')).toBe(
      cupEnUS.cup_subtitle_region_label,
    );
    wrapper.unmount();
  });

  it('phân biệt nguồn tắt mic ui vs hardware, trạng thái listening micOpen, thinking đa ngôn ngữ và 2 nấc dimming/dimmed', async () => {
    const wrapper = mount(CupTextLayer, {
      props: makeDefaultLayerProps({
        isMicMuted: true,
        isBridgeMicMuted: false,
        isBrainSpeaking: true,
        brainState: 'thinking',
      }),
    });

    // Tắt mic nguồn UI: data-source="ui" và ẩn speaking/thinking
    expect(wrapper.get('[data-testid="cup-mic-muted-banner"]').attributes('data-source')).toBe('ui');
    expect(wrapper.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="cup-thinking-indicator"]').exists()).toBe(false);

    // Đang nghe với micOpen = true -> gắn class --mic và ẩn speaking
    await wrapper.setProps({
      isMicMuted: false,
      listeningIndicator: {
        active: true,
        micOpen: true,
        source: 'mic',
        label: cupViVN.cup_listening_label,
        detail: cupViVN.cup_listening_mic_open,
      },
    });
    const listenBanner = wrapper.get('[data-testid="cup-listening-indicator"]');
    expect(listenBanner.classes()).toContain('cup-listening-banner--mic');
    expect(listenBanner.attributes('data-mic-open')).toBe('true');
    expect(listenBanner.attributes('data-source')).toBe('mic');
    expect(wrapper.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(false);

    // Đang suy nghĩ -> hiện indicator + LED + đổi nhãn theo i18n
    await wrapper.setProps({
      listeningIndicator: {
        active: false,
        micOpen: false,
        source: 'none',
        label: cupViVN.cup_listening_label,
        detail: '',
      },
      isBrainSpeaking: false,
      brainState: 'thinking',
      connectionConnected: true,
    });
    const thinkBanner = wrapper.get('[data-testid="cup-thinking-indicator"]');
    expect(thinkBanner.attributes('data-thinking')).toBe('true');
    expect(thinkBanner.find('[data-testid="cup-thinking-led"]').exists()).toBe(true);
    expect(thinkBanner.text()).toContain(cupViVN.cup_thinking_label);
    expect(thinkBanner.text()).toContain(cupViVN.cup_thinking_detail);

    useI18n().setPreviewLanguage('en-US');
    await nextTick();
    expect(thinkBanner.text()).toContain(cupEnUS.cup_thinking_label);
    expect(thinkBanner.text()).toContain(cupEnUS.cup_thinking_detail);

    // Hai nấc làm tối vắng người: dimming không hiện hint, dimmed mới hiện hint
    await wrapper.setProps({
      isPresenceDimmed: true,
      dimSnapshot: {
        level: 'dimming',
        brightness: 0.6,
        isDimmed: true,
        presence: 'away',
        awaySinceMs: 1000,
      },
    });
    const dimOverlay = wrapper.get('[data-testid="cup-presence-dim-overlay"]');
    expect(dimOverlay.classes()).toContain('cup-presence-dim-overlay--dimming');
    expect(dimOverlay.text()).toBe('');

    await wrapper.setProps({
      dimSnapshot: {
        level: 'dimmed',
        brightness: 0.25,
        isDimmed: true,
        presence: 'away',
        awaySinceMs: 5000,
      },
    });
    expect(dimOverlay.classes()).toContain('cup-presence-dim-overlay--dimmed');
    expect(dimOverlay.text()).toContain(cupViVN.cup_presence_dim_hint_pi);
    wrapper.unmount();
  });
});

describe('KD15 — Tích hợp hành vi mới K236 trên CupApp.vue (không sửa src/)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setAvatarRimState('idle');
    useI18n().setPreviewLanguage(null);
    window.history.replaceState({}, '', '/cup.html');
  });

  afterEach(() => {
    delete (window as unknown as CupMockWindow).__LIVA_CUP_MOCK__;
    useI18n().setPreviewLanguage(null);
    window.history.replaceState({}, '', '/cup.html');
  });

  it('prop subtitlesEnabled thắng query ?subtitles= và phụ đề tự xoá khi flush, interrupted hoặc vào ngủ', async () => {
    // 1. Prop false phải thắng ?subtitles=1
    window.history.replaceState({}, '', '/cup.html?profile=pi&subtitles=1');
    const tBlocked = new MockCupTransport();
    const wBlocked = mount(CupApp, {
      props: { transport: tBlocked, subtitlesEnabled: false },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();
    tBlocked.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: false });
    tBlocked.emitEnvelope(1, { type: 'state', data: { state: 'speaking', turn_epoch: 1, detail: 'Bị chặn bởi prop' } });
    await nextTick();

    expect(wBlocked.get('[data-testid="cup-text-layer"]').attributes('data-subtitles-enabled')).toBe('false');
    expect(wBlocked.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);
    // Hồ sơ Pi gắn lớp sr cho chỉ báo cầu nối
    expect(wBlocked.get('[data-testid="cup-bridge-status"]').classes()).toContain('cup-status-indicator--sr');
    wBlocked.unmount();

    // 2. Prop true phải thắng ?subtitles=0 và xoá phụ đề ở cả 3 lối: flush, interrupted, reconnecting (ngủ)
    window.history.replaceState({}, '', '/cup.html?subtitles=0');
    const tForced = new MockCupTransport();
    const wForced = mount(CupApp, {
      props: { transport: tForced, subtitlesEnabled: true },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();
    tForced.emitControl({ type: 'status', connection: 'connected', paired: true, mic_muted: false });
    await nextTick();

    // Hồ sơ desktop không gắn lớp sr cho chỉ báo cầu nối
    expect(wForced.get('[data-testid="cup-bridge-status"]').classes()).not.toContain('cup-status-indicator--sr');

    tForced.emitEnvelope(1, { type: 'state', data: { state: 'speaking', turn_epoch: 1, detail: 'Câu 1 trước flush' } });
    await nextTick();
    expect(wForced.get('[data-testid="cup-subtitle-text"]').text()).toBe('Câu 1 trước flush');

    tForced.emitEnvelope(2, { type: 'flush', data: { min_turn_epoch: 2, reason: 'barge_in' } });
    await nextTick();
    expect(wForced.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);

    tForced.emitEnvelope(3, { type: 'state', data: { state: 'speaking', turn_epoch: 2, detail: 'Câu 2 trước ngắt' } });
    await nextTick();
    expect(wForced.get('[data-testid="cup-subtitle-text"]').text()).toBe('Câu 2 trước ngắt');

    tForced.emitEnvelope(4, { type: 'state', data: { state: 'interrupted', turn_epoch: 2, detail: 'Không được giữ' } });
    await nextTick();
    expect(wForced.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);

    tForced.emitEnvelope(5, { type: 'state', data: { state: 'speaking', turn_epoch: 3, detail: 'Câu 3 trước mất mạng' } });
    await nextTick();
    expect(wForced.get('[data-testid="cup-subtitle-text"]').text()).toBe('Câu 3 trước mất mạng');

    tForced.emitControl({ type: 'status', connection: 'reconnecting', paired: true, attempt: 1 });
    await nextTick();
    expect(wForced.find('[data-testid="cup-sleep-overlay"]').exists()).toBe(true);
    expect(wForced.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);
    wForced.unmount();
  });

  it('API __LIVA_CUP_MOCK__ (setBrainState, setSubtitle, setMicMuted ui/hardware) hoạt động đúng ở chế độ ?mock=1&profile=pi&subtitles=1', async () => {
    window.history.replaceState({}, '', '/cup.html?mock=1&profile=pi&subtitles=1');
    const wrapper = mount(CupApp, {
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();
    await Promise.resolve();
    await nextTick();

    const mockApi = (window as unknown as CupMockWindow).__LIVA_CUP_MOCK__;
    expect(mockApi).toBeDefined();

    mockApi!.setBrainState('speaking', 'Xin chào từ bộ mô phỏng K236');
    await nextTick();
    expect(wrapper.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="cup-subtitle-text"]').text()).toBe('Xin chào từ bộ mô phỏng K236');

    mockApi!.setSubtitle('   Phụ đề đã cắt khoảng trắng   ');
    await nextTick();
    expect(wrapper.get('[data-testid="cup-subtitle-text"]').text()).toBe('Phụ đề đã cắt khoảng trắng');

    mockApi!.setSubtitle('   ');
    await nextTick();
    expect(wrapper.find('[data-testid="cup-subtitle-box"]').exists()).toBe(false);

    // Tắt mic nguồn UI ở hồ sơ Pi -> hiển thị hướng dẫn nút đế / phím Space (không nhắc chạm màn)
    mockApi!.setMicMuted(true, 'ui');
    await nextTick();
    const uiMuted = wrapper.get('[data-testid="cup-mic-muted-banner"]');
    expect(uiMuted.attributes('data-source')).toBe('ui');
    expect(uiMuted.text()).toContain(cupViVN.cup_mic_muted_ui_pi);
    expect(uiMuted.text()).not.toContain('chạm màn hình');

    mockApi!.setMicMuted(false, 'ui');
    await nextTick();
    expect(wrapper.find('[data-testid="cup-mic-muted-banner"]').exists()).toBe(false);

    // Tắt mic nguồn phần cứng -> data-source="hardware"
    mockApi!.setMicMuted(true, 'hardware');
    await nextTick();
    const hwMuted = wrapper.get('[data-testid="cup-mic-muted-banner"]');
    expect(hwMuted.attributes('data-source')).toBe('hardware');
    expect(hwMuted.text()).toContain(cupViVN.cup_mic_muted_hw);

    mockApi!.setMicMuted(false, 'hardware');
    await nextTick();
    expect(wrapper.find('[data-testid="cup-mic-muted-banner"]').exists()).toBe(false);

    wrapper.unmount();
  });
});
