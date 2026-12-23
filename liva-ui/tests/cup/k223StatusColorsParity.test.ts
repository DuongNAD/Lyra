/**
 * k223StatusColorsParity.test.ts — Kiểm tra đối chiếu bảng màu trạng thái nguồn duy nhất
 * `packages/liva-common/status-colors.json` phía TypeScript + UI `CupApp.vue` (K223).
 */
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import fs from 'node:fs';
import path from 'node:path';
import {
  CUP_STATUS_PALETTE,
  CUP_STATUS_PRESETS,
  SCREEN_ACTIVE_LED_BRIGHTNESS_MAX,
  SCREEN_ACTIVE_LED_BRIGHTNESS_MIN,
  formatRgbCssTuple,
  normalizeCupStatusName,
  resolveCupStatusColor,
  rgbTupleToHex,
} from 'liva-common';
import { buildCupMcpToolManifest } from '../../src/cup/cupMcpDelegate';
import { MockCupTransport } from '../../src/cup/CupTransport';

vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({
    isTracking: false,
    faceDetected: false,
    startTracking: vi.fn(),
    stopTracking: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => ({
    enqueueSpeakerPayload: vi.fn(),
    flush: vi.fn(),
    close: vi.fn(),
    getContext: () => null,
    getAnalyser: () => null,
  }),
}));

vi.mock('../../src/cup/cupMicCapture', () => ({
  createCupMicCapture: () => ({
    start: vi.fn(async () => {}),
    stop: vi.fn(),
    isCapturing: () => false,
  }),
}));

import CupApp from '../../src/cup/CupApp.vue';

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  setup(_, { expose }) {
    expose({
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      flush: vi.fn(),
      resetVisemes: vi.fn(),
      onBargeIn: vi.fn(),
      isLoaded: true,
    });
    return () => h('div', { 'data-testid': 'vrm-stub' });
  },
});

describe('K223 — Shared status-colors.json SSOT parity (TypeScript + CupApp)', () => {
  it('matches exact raw JSON on disk, keeps existing RGB palette, and enforces 10..30 LED brightness', () => {
    const jsonPath = path.resolve(__dirname, '../../../packages/liva-common/status-colors.json');
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

    expect(CUP_STATUS_PALETTE.version).toBe(1);
    expect(SCREEN_ACTIVE_LED_BRIGHTNESS_MIN).toBe(10);
    expect(SCREEN_ACTIVE_LED_BRIGHTNESS_MAX).toBe(30);
    expect(CUP_STATUS_PRESETS).toEqual(raw.presetOrder);

    const expectedActive: Array<[string, [number, number, number], string, number, number]> = [
      ['idle', [110, 180, 255], '#6EB4FF', 14, 2],
      ['listening', [40, 220, 180], '#28DCB4', 24, 0],
      ['thinking', [160, 110, 255], '#A06EFF', 20, 11],
      ['speaking', [60, 200, 255], '#3CC8FF', 26, 2],
      ['sleep', [60, 75, 130], '#3C4B82', 10, 0],
      ['alert', [255, 70, 20], '#FF4614', 30, 0],
      ['muted', [220, 20, 40], '#DC1428', 22, 0],
    ];

    for (const [name, rgb, hex, bri, fx] of expectedActive) {
      const spec = resolveCupStatusColor(name);
      expect(spec.on).toBe(true);
      expect(spec.rgb).toEqual(rgb);
      expect(spec.hex).toBe(hex);
      expect(rgbTupleToHex(rgb)).toBe(hex);
      expect(spec.ledBrightness).toBe(bri);
      expect(spec.ledBrightness).toBeGreaterThanOrEqual(SCREEN_ACTIVE_LED_BRIGHTNESS_MIN);
      expect(spec.ledBrightness).toBeLessThanOrEqual(SCREEN_ACTIVE_LED_BRIGHTNESS_MAX);
      expect(spec.wledFx).toBe(fx);
      expect(raw.states[name].rgb).toEqual(rgb);
      expect(raw.states[name].ledBrightness).toBe(bri);
    }

    const off = resolveCupStatusColor('off');
    expect(off.on).toBe(false);
    expect(off.rgb).toBeNull();
    expect(off.ledBrightness).toBe(0);

    // Aliases match Rust status_color_spec
    expect(normalizeCupStatusName('listen')).toBe('listening');
    expect(normalizeCupStatusName('think')).toBe('thinking');
    expect(normalizeCupStatusName('speak')).toBe('speaking');
    expect(normalizeCupStatusName('error')).toBe('alert');
    expect(normalizeCupStatusName('interrupted')).toBe('idle');

    // MCP manifest preset enum comes directly from shared CUP_STATUS_PRESETS
    const manifest = buildCupMcpToolManifest();
    const setLedTool = manifest.find((t) => t.name === 'cup_set_led');
    const props = setLedTool?.inputSchema.properties as Record<string, { enum?: string[] }>;
    expect(props.preset.enum).toEqual([...CUP_STATUS_PRESETS]);
  });

  it('synchronizes CupApp rim, pedestal glow, banners, and CSS variables across listen/think/speak/muted/error/sleep', async () => {
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });

    // Wait for initial connect promise
    await nextTick();
    await nextTick();
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '192.168.1.25',
      server_port: 9443,
    });
    await nextTick();

    const frame = () => wrapper.get('[data-testid="cup-frame"]');
    const pedestal = () => wrapper.get('[data-testid="cup-pedestal-glow"]');

    // 1. Listening
    transport.emitEnvelope(1, { type: 'state', data: { state: 'listening', turn_epoch: 1 } });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('listening');
    expect(frame().attributes('data-status-hex')).toBe('#28DCB4');
    expect(frame().attributes('style')).toContain(
      `--cup-status-rgb: ${formatRgbCssTuple(CUP_STATUS_PALETTE.states.listening.rgb)}`,
    );
    expect(pedestal().attributes('data-status-tone')).toBe('listening');
    expect(wrapper.find('[data-testid="cup-listening-indicator"]').exists()).toBe(true);

    // 2. Thinking
    transport.emitEnvelope(2, { type: 'state', data: { state: 'thinking', turn_epoch: 2 } });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('thinking');
    expect(frame().attributes('data-status-hex')).toBe('#A06EFF');
    expect(frame().attributes('style')).toContain(
      `--cup-status-rgb: ${formatRgbCssTuple(CUP_STATUS_PALETTE.states.thinking.rgb)}`,
    );
    expect(pedestal().attributes('data-status-tone')).toBe('thinking');
    expect(wrapper.find('[data-testid="cup-thinking-indicator"]').exists()).toBe(true);

    // 3. Speaking
    transport.emitEnvelope(3, { type: 'state', data: { state: 'speaking', turn_epoch: 3 } });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('speaking');
    expect(frame().attributes('data-status-hex')).toBe('#3CC8FF');
    expect(frame().attributes('style')).toContain(
      `--cup-status-rgb: ${formatRgbCssTuple(CUP_STATUS_PALETTE.states.speaking.rgb)}`,
    );
    expect(pedestal().attributes('data-status-tone')).toBe('speaking');
    expect(wrapper.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(true);

    // 4. Hardware Mic Muted -> overrides state with crimson muted palette
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '192.168.1.25',
      server_port: 9443,
      mic_muted: true,
    });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('muted');
    expect(frame().attributes('data-status-hex')).toBe('#DC1428');
    expect(pedestal().attributes('data-status-tone')).toBe('muted');

    // 5. Unmute + Error -> alert palette
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '192.168.1.25',
      server_port: 9443,
      mic_muted: false,
    });
    transport.emitControl({
      type: 'error',
      code: 'UPSTREAM_ERR',
      message: 'test error',
      fatal: false,
    });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('alert');
    expect(frame().attributes('data-status-hex')).toBe('#FF4614');

    // 6. Disconnected / Reconnecting -> sleep palette
    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      server_host: '192.168.1.25',
      server_port: 9443,
      attempt: 1,
      backoff_ms: 1000,
    });
    await nextTick();
    expect(frame().attributes('data-status-tone')).toBe('sleep');
    expect(frame().attributes('data-status-hex')).toBe('#3C4B82');

    wrapper.unmount();
  });

  it('LD27-06: ignores Object.prototype keys in normalizeCupStatusName/resolveCupStatusColor and guards non-finite RGB channels', () => {
    expect(normalizeCupStatusName('constructor')).toBe('idle');
    expect(normalizeCupStatusName('__proto__')).toBe('idle');
    expect(normalizeCupStatusName('toString')).toBe('idle');
    expect(resolveCupStatusColor('constructor')).toEqual(CUP_STATUS_PALETTE.states.idle);
    expect(resolveCupStatusColor('__proto__')).toEqual(CUP_STATUS_PALETTE.states.idle);
    expect(rgbTupleToHex([Number.NaN, Number.POSITIVE_INFINITY, -5])).toBe('#000000');
  });
});
