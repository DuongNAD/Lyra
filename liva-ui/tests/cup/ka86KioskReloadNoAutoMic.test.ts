import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockCupTransport } from '../../src/cup/CupTransport';
import CupApp from '../../src/cup/CupApp.vue';

const speakerMock = {
  flush: vi.fn(),
  stop: vi.fn(),
  close: vi.fn(),
  enqueueSpeakerPayload: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => null),
  getAnalyser: vi.fn(() => null),
};

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale'],
  setup(_, { expose }) {
    expose({
      startAudioLipSync: vi.fn(),
      stopAudioLipSync: vi.fn(),
      onBargeIn: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      setVisemeTimeline: vi.fn(),
      scheduleChunk: vi.fn(),
      syncClock: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'cup-vrm-engine' });
  },
});

describe('KA86 (N88 phần 4) — nạp lại trang hoặc mở lại Chromium không tự mở mic hay vào chế độ nói', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState({}, '', '/cup.html?profile=pi');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
  });

  it('sau chu kỳ mount -> unmount (reload/reopen) -> mount lại vẫn giữ micMode idle và 0 lần gọi getUserMedia', async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    });

    for (let cycle = 0; cycle < 2; cycle += 1) {
      const transport = new MockCupTransport();
      const wrapper = mount(CupApp, {
        props: { transport },
        global: { stubs: { VRMEngine: VRMEngineStub } },
      });
      await Promise.resolve();
      await nextTick();

      transport.emitControl({
        type: 'status',
        connection: 'connected',
        paired: true,
        mic_muted: false,
        hardware_aec: true,
        capabilities: ['mic_in', 'speaker_out', 'hardware_aec'],
      });
      await Promise.resolve();
      await nextTick();

      expect((wrapper.vm as unknown as { micMode: string }).micMode).toBe('idle');
      expect(getUserMedia).not.toHaveBeenCalled();

      wrapper.unmount();
    }
  });
});
