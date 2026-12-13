/**
 * k80I18nTailCup.test.ts — K80 PR B (I18N-TAIL / N62: CupApp, CupInfoOverlay & cup helpers)
 * =========================================================================================
 * Kiểm chứng:
 * 1. `CupApp.vue`, `CupInfoOverlay.vue`, `cupConnectionState.ts`, `cupInfoPanel.ts`,
 *    `cupMcpDelegate.ts` đều dùng `cupI18n.ts` (0 phụ thuộc `useGateway` / `@tauri-apps` /
 *    `platform` để giữ tách gói K17 cho `cup.html`).
 * 2. Mọi khoá `t('...')` và `translateCup('...')` đều có bản dịch khác rỗng ở cả `vi-VN` lẫn `en-US`.
 * 3. Chuyển ngôn ngữ sống giữa `vi-VN` và `en-US` trên thanh trạng thái, đèn nghe,
 *    overlay thông tin (kể cả khi thiếu IP / host rỗng), thông báo camera MCP, nút nói,
 *    nút hiện diện, banner ngủ, banner tắt mic và đếm giờ.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick, ref } from 'vue';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('../../src/components/VRMEngine.vue', () => ({
  default: {
    name: 'VRMEngine',
    template: '<div data-testid="vrm-stub" />',
  },
}));

import { cupEnUS, cupViVN, resolveCupLanguage, translateCup, useI18n } from '../../src/cup/cupI18n';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { deriveCupUiState } from '../../src/cup/cupConnectionState';
import {
  buildCupInfoSnapshot,
  deriveCupListeningIndicator,
  sanitizeHostDisplay,
} from '../../src/cup/cupInfoPanel';
import {
  CupMcpUiDelegate,
  getDefaultCameraNoticeMessage,
  parseCameraNoticeParams,
  type CupCameraNoticeState,
} from '../../src/cup/cupMcpDelegate';
import CupApp from '../../src/cup/CupApp.vue';
import CupInfoOverlay from '../../src/cup/CupInfoOverlay.vue';

const CUP_VUE_FILES = ['src/cup/CupApp.vue', 'src/cup/CupInfoOverlay.vue'];
const CUP_HELPER_FILES = [
  'src/cup/cupConnectionState.ts',
  'src/cup/cupInfoPanel.ts',
  'src/cup/cupMcpDelegate.ts',
];

describe('K80 PR B — I18N-TAIL (CupApp, CupInfoOverlay & cup helpers, tách gói K17)', () => {
  beforeEach(() => {
    useI18n().setPreviewLanguage(null);
    document.documentElement.lang = 'vi-VN';
  });

  afterEach(() => {
    useI18n().setPreviewLanguage(null);
    document.documentElement.lang = '';
  });

  it('toàn bộ tệp Cốc dùng ./cupI18n, không kéo useGateway hay @tauri-apps, và đủ khoá vi/en', () => {
    const uiRoot = resolve(__dirname, '../..');
    const cupI18nSrc = readFileSync(resolve(uiRoot, 'src/cup/cupI18n.ts'), 'utf-8');
    expect(cupI18nSrc).not.toMatch(/^\s*import\b.*(?:useGateway|@tauri-apps|\.\.\/platform)/m);
    expect(cupI18nSrc).not.toContain('useCupI18n');

    const extracted = new Set<string>();
    const keyRegex = /\b(?:t|translateCup)\(\s*['"]([a-z0-9_]+)['"]/g;
    for (const relPath of [...CUP_VUE_FILES, ...CUP_HELPER_FILES]) {
      const content = readFileSync(resolve(uiRoot, relPath), 'utf-8');
      expect(content).toContain('./cupI18n');
      expect(content).not.toMatch(/^\s*import\b.*(?:useGateway|@tauri-apps|\.\.\/composables\/useI18n)/m);
      for (const m of content.matchAll(keyRegex)) extracted.add(m[1]);
    }
    expect(extracted.size).toBeGreaterThanOrEqual(40);
    expect(Object.keys(cupViVN).sort()).toEqual(Object.keys(cupEnUS).sort());

    const { t, setPreviewLanguage } = useI18n();
    for (const lang of ['vi-VN', 'en-US'] as const) {
      setPreviewLanguage(lang);
      for (const key of extracted) {
        const val = t(key);
        expect(val, `thiếu bản dịch ${lang} cho khoá ${key}`).not.toBe(key);
        expect(val.trim().length, `bản dịch rỗng ${lang} cho khoá ${key}`).toBeGreaterThan(0);
      }
    }
    expect(t('cup_talk_idle', { unused: 1 })).toBe('Tap to talk');
    expect(translateCup('cup_reconnect_attempt', { attempt: 7 }, 'en-US')).toBe('Attempt #7');
    expect(translateCup('cup_reconnect_attempt', { attempt: 7 }, 'vi-VN')).toBe('Lần thử #7');
    expect(t('nonexistent_cup_key')).toBe('nonexistent_cup_key');
  });

  it('resolveCupLanguage ưu tiên previewLang -> ?lang -> document.lang -> vi-VN mặc định', () => {
    document.documentElement.lang = '';
    expect(resolveCupLanguage()).toBe('vi-VN');
    document.documentElement.lang = 'en';
    expect(resolveCupLanguage()).toBe('en-US');
    useI18n().setPreviewLanguage('vi-VN');
    expect(resolveCupLanguage()).toBe('vi-VN');
    useI18n().setPreviewLanguage('en-US');
    expect(resolveCupLanguage()).toBe('en-US');
  });

  it('cupConnectionState, cupInfoPanel và cupMcpDelegate dịch đủ trạng thái, đèn nghe, IP và camera sang en-US', async () => {
    useI18n().setPreviewLanguage('en-US');

    expect(deriveCupUiState('disconnected', null, false, false)).toMatchObject({
      connectionLabel: 'Connecting…',
      pairedLabel: 'Unpaired',
    });
    expect(deriveCupUiState('disconnected', null, false, true)).toMatchObject({
      connectionLabel: 'Lost connection to LIVA',
      pairedLabel: 'Unpaired',
    });
    expect(
      deriveCupUiState('disconnected', { type: 'status', connection: 'unpaired', paired: false }, true, false),
    ).toMatchObject({
      connectionLabel: 'Unpaired',
      pairedLabel: 'Unpaired',
    });
    expect(
      deriveCupUiState('connected', { type: 'status', connection: 'pairing', paired: false }, true),
    ).toMatchObject({
      connectionLabel: 'Pairing…',
      pairedLabel: 'Unpaired',
    });
    expect(
      deriveCupUiState('connected', { type: 'status', connection: 'reconnecting', paired: true, attempt: 3 }, true),
    ).toMatchObject({
      connectionLabel: 'Reconnecting…',
      pairedLabel: 'Paired',
      reconnectDetail: 'Attempt #3',
    });
    expect(
      deriveCupUiState('connected', { type: 'status', connection: 'connecting', paired: true }, true),
    ).toMatchObject({
      connectionLabel: 'Connecting…',
      pairedLabel: 'Paired',
    });
    const connectedState = deriveCupUiState(
      'connected',
      { type: 'status', connection: 'connected', paired: true },
      true,
    );
    expect(connectedState).toMatchObject({
      connectionLabel: 'Connected to LIVA',
      pairedLabel: 'Paired',
    });

    // Đèn nghe
    expect(
      deriveCupListeningIndicator({
        micMode: 'talking',
        brainState: null,
        isSleeping: false,
        connectionState: 'connected',
      }),
    ).toMatchObject({ active: true, label: 'Listening', detail: 'Mic open' });
    expect(
      deriveCupListeningIndicator({
        micMode: 'talking',
        brainState: null,
        isSleeping: false,
        connectionState: 'connecting',
      }),
    ).toMatchObject({ active: true, label: 'Listening', detail: 'Mic open · waiting for LIVA' });
    expect(
      deriveCupListeningIndicator({
        micMode: 'idle',
        brainState: 'listening',
        isSleeping: false,
        connectionState: 'connected',
      }),
    ).toMatchObject({ active: true, label: 'Listening', detail: 'Lyra is listening' });

    // Overlay IP & host rỗng
    expect(sanitizeHostDisplay('')).toBe('Unknown');
    expect(
      buildCupInfoSnapshot({
        bridgeStatus: { type: 'status', connection: 'pairing', paired: false },
        uiState: deriveCupUiState('connected', { type: 'status', connection: 'pairing', paired: false }, true),
        cupHost: '',
      }),
    ).toMatchObject({
      serverEndpoint: 'No server IP yet',
      cupAddress: 'Unknown',
      pairingLabel: 'Pairing…',
      connectionLabel: 'Pairing…',
    });

    // Thông báo camera mặc định (parseCameraNoticeParams & capture_frame)
    expect(getDefaultCameraNoticeMessage('preparing')).toBe('Preparing to take photo as requested…');
    expect(getDefaultCameraNoticeMessage('capturing')).toBe('Taking photo as requested…');
    const parsedDefault = parseCameraNoticeParams({ visible: true });
    expect(parsedDefault).toEqual({
      ok: true,
      value: {
        visible: true,
        phase: 'capturing',
        message: 'Taking photo as requested…',
        durationMs: null,
      },
    });

    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      sleep: async () => {},
      applyExpression: vi.fn(),
      getUiState: () => ({
        sleeping: false,
        connectionState: 'connected',
        paired: true,
        presenceState: 'present',
        activeExpression: 'neutral',
        cameraNoticeVisible: false,
        shutterClosed: false,
      }),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: async () => ({
        mimeType: 'image/jpeg',
        base64: 'AAAA',
        width: 320,
        height: 240,
        bytes: 3,
      }),
    });
    const capRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-en',
      action: 'capture_frame',
    });
    expect(capRes.ok).toBe(true);
    expect(notices[0]).toEqual({
      visible: true,
      phase: 'preparing',
      message: 'Preparing to take photo as requested…',
    });
    expect(notices[1]).toEqual({
      visible: true,
      phase: 'capturing',
      message: 'Taking photo as requested…',
    });
    delegate.dispose();
  });

  it('CupInfoOverlay.vue chuyển đầy đủ nhãn & aria-label giữa vi-VN và en-US', async () => {
    const wrapper = mount(CupInfoOverlay, {
      props: {
        info: {
          serverEndpoint: '192.168.1.25:9443',
          cupAddress: '127.0.0.1:9444',
          pairingLabel: 'Đã ghép đôi',
          paired: true,
          connectionLabel: 'Đã nối LIVA',
          serverFingerprintShort: 'abcd1234…ef56',
          appVersion: '1.0.0',
          protocolVersion: 'Body Link v1.0',
        },
      },
    });

    expect(wrapper.get('.cup-info-title').text()).toBe('Thông tin thiết bị');
    expect(wrapper.get('[data-testid="cup-info-overlay"]').attributes('aria-label')).toBe('Thông tin Cốc Lyra');
    expect(wrapper.get('[data-testid="cup-info-close"]').attributes('aria-label')).toBe('Đóng trang thông tin');

    useI18n().setPreviewLanguage('en-US');
    await nextTick();

    expect(wrapper.get('.cup-info-title').text()).toBe('Device Information');
    expect(wrapper.get('[data-testid="cup-info-overlay"]').attributes('aria-label')).toBe('Lyra Cup device information');
    expect(wrapper.get('[data-testid="cup-info-close"]').attributes('aria-label')).toBe('Close device info panel');
    expect(wrapper.text()).toContain('LIVA Server IP');
    expect(wrapper.text()).toContain('Server Fingerprint');
    expect(wrapper.get('[data-testid="cup-info-hint"]').text()).toContain('Esc to close');
    wrapper.unmount();
  });

  it('CupApp.vue chuyển sống thanh trạng thái, đèn nghe, overlay IP, thông báo camera, nút nói và banner sang en-US', async () => {
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: {
        transport,
        faceTracking: {
          isTracking: ref(false),
          isLoading: ref(false),
          error: ref(null),
          faceData: ref({ isDetected: false, confidence: 0, lookAtX: 0, lookAtY: 0, blendshapes: {} }),
          startTracking: vi.fn().mockResolvedValue(undefined),
          stopTracking: vi.fn(),
        },
      },
    });
    await flushPromises();

    // 1. Trạng thái nối lại + tắt mic (vi-VN)
    expect(wrapper.get('[data-testid="cup-talk-button"]').text()).toContain('Bấm để nói');
    expect(wrapper.get('[data-testid="cup-presence-pill"]').text()).toBe('Hiện diện: tắt');

    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      attempt: 3,
      server_host: null,
      server_port: null,
      mic_muted: true,
    });
    await nextTick();
    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Đang nối lại…');
    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Lần thử #3');
    expect(wrapper.get('[data-testid="cup-paired-pill"]').text()).toBe('Đã ghép đôi');
    expect(wrapper.get('[data-testid="cup-sleep-overlay"]').text()).toContain('Lyra đang nghỉ');
    expect(wrapper.get('[data-testid="cup-mic-muted-banner"]').text()).toContain('Mic đang tắt');

    // Chuyển sống sang en-US: thanh trạng thái + overlay IP + banner phải đổi ngay
    useI18n().setPreviewLanguage('en-US');
    await nextTick();
    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Reconnecting…');
    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Attempt #3');
    expect(wrapper.get('[data-testid="cup-paired-pill"]').text()).toBe('Paired');
    expect(wrapper.get('[data-testid="cup-talk-button"]').text()).toContain('Mic muted');
    expect(wrapper.get('[data-testid="cup-presence-pill"]').text()).toBe('Presence: off');
    expect(wrapper.get('[data-testid="cup-sleep-overlay"]').text()).toContain('Lyra is resting');
    expect(wrapper.get('[data-testid="cup-mic-muted-banner"]').text()).toContain('Locked by hardware button on base');

    // Mở overlay thông tin khi chưa có IP máy chủ
    (wrapper.vm as unknown as { openInfoPanel: () => void }).openInfoPanel();
    await nextTick();
    expect(wrapper.get('[data-testid="cup-info-server-ip"]').text()).toBe('No server IP yet');
    expect(wrapper.get('[data-testid="cup-info-pairing"]').text()).toContain('Paired');
    expect(wrapper.get('[data-testid="cup-info-connection"]').text()).toContain('Reconnecting… (Attempt #3)');
    (wrapper.vm as unknown as { closeInfoPanel: () => void }).closeInfoPanel();

    // 2. Nối lại thành công + đèn nghe + thông báo camera mặc định (en-US)
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '192.168.1.25',
      server_port: 9443,
      mic_muted: false,
    });
    transport.emitEnvelope(1, {
      type: 'state',
      data: { state: 'listening', turn_epoch: 1 },
    });
    transport.emitControl({
      type: 'mcp_ui_request',
      req_id: 'cam-notice-en',
      action: 'camera_notice',
      params: { visible: true, phase: 'capturing' },
    });
    await flushPromises();
    await nextTick();

    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Connected to LIVA');
    expect(wrapper.get('[data-testid="cup-listening-indicator"]').text()).toContain('Listening');
    expect(wrapper.get('[data-testid="cup-listening-indicator"]').text()).toContain('Lyra is listening');
    expect(wrapper.get('[data-testid="cup-camera-notice"]').text()).toContain('Taking photo as requested…');

    // Đổi ngược về vi-VN: cả đèn nghe lẫn biểu ngữ camera mặc định đều đổi sống
    useI18n().setPreviewLanguage('vi-VN');
    await nextTick();
    expect(wrapper.get('[data-testid="cup-connection-pill"]').text()).toContain('Đã nối LIVA');
    expect(wrapper.get('[data-testid="cup-listening-indicator"]').text()).toContain('Đang nghe');
    expect(wrapper.get('[data-testid="cup-listening-indicator"]').text()).toContain('Lyra đang lắng nghe');
    expect(wrapper.get('[data-testid="cup-camera-notice"]').text()).toContain('Đang chụp ảnh theo yêu cầu…');

    wrapper.unmount();
  });
});
