import { defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockCupTransport, type CupControlInbound } from '../../src/cup/CupTransport';
import {
  CUP_OFFLINE_RESULT_AUTO_HIDE_MS,
  createCupOfflineCommandResultController,
  parseCupOfflineCommandResult,
} from '../../src/cup/cupOfflineCommandResult';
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

describe('KA89 (N93) — trang Cốc hiển thị offline_command_result và bỏ qua bản tin sai kiểu', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('parseCupOfflineCommandResult từ chối bản tin sai kiểu', () => {
    expect(parseCupOfflineCommandResult(null)).toBeNull();
    expect(parseCupOfflineCommandResult({ type: 'status' })).toBeNull();
    expect(
      parseCupOfflineCommandResult({ type: 'offline_command_result', kind: '', ok: true, text: 'x' }),
    ).toBeNull();
    expect(
      parseCupOfflineCommandResult({
        type: 'offline_command_result',
        kind: 'timer',
        ok: 'true',
        text: 'Đã đặt hẹn giờ.',
      }),
    ).toBeNull();
    expect(
      parseCupOfflineCommandResult({
        type: 'offline_command_result',
        kind: 'timer',
        ok: true,
        text: '   ',
      }),
    ).toBeNull();
    expect(
      parseCupOfflineCommandResult({
        type: 'offline_command_result',
        kind: 'timer',
        ok: true,
        text: 'Đã đặt hẹn giờ cục bộ 5 phút.',
        timer_state: 123,
      }),
    ).toBeNull();
  });

  it('hiện đủ 4 loại (giờ, âm lượng, hẹn, lỗi), hiện cả khi ngủ, bỏ qua gói hỏng và tự ẩn sau 6s', async () => {
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await Promise.resolve();
    await nextTick();

    // Đưa trang vào trạng thái ngủ (mất PC = ngoại tuyến)
    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      mic_muted: false,
    });
    await nextTick();
    expect(wrapper.get('[data-testid="cup-status-bar"]').attributes('data-sleeping')).toBe('true');

    // 1. Giờ (get_time)
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'get_time',
      ok: true,
      text: 'Bây giờ là 23 giờ 10 phút.',
    });
    await nextTick();
    let banner = wrapper.get('[data-testid="cup-offline-command-result"]');
    expect(banner.text()).toBe('Bây giờ là 23 giờ 10 phút.');
    expect(banner.attributes('data-kind')).toBe('get_time');
    expect(banner.attributes('data-ok')).toBe('true');
    expect(banner.attributes('data-error')).toBe('false');
    expect(banner.attributes('role')).toBe('status');

    // 2. Bản tin sai kiểu -> bị bỏ qua, KHÔNG xoá banner hợp lệ đang hiện
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'volume',
      ok: 'not-bool',
      text: 'bad',
    } as unknown as CupControlInbound);
    await nextTick();
    expect(wrapper.get('[data-testid="cup-offline-command-result"]').text()).toBe(
      'Bây giờ là 23 giờ 10 phút.',
    );

    // 3. Âm lượng (volume)
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'volume',
      ok: true,
      text: 'Đã đặt âm lượng loa 40%.',
      volume_percent: 40,
    });
    await nextTick();
    banner = wrapper.get('[data-testid="cup-offline-command-result"]');
    expect(banner.text()).toBe('Đã đặt âm lượng loa 40%.');
    expect(banner.attributes('data-kind')).toBe('volume');
    expect(banner.attributes('data-error')).toBe('false');

    // 4. Hẹn giờ (timer — thay hẹn cũ)
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'timer',
      ok: true,
      text: 'Đã thay hẹn giờ cũ bằng hẹn giờ cục bộ 2 phút.',
      timer_remaining_secs: 120,
      timer_state: 'running',
    });
    await nextTick();
    banner = wrapper.get('[data-testid="cup-offline-command-result"]');
    expect(banner.text()).toBe('Đã thay hẹn giờ cũ bằng hẹn giờ cục bộ 2 phút.');
    expect(banner.attributes('data-kind')).toBe('timer');
    expect(banner.attributes('data-error')).toBe('false');

    // 5. Lỗi (ok: false) -> hiện như lỗi (role="alert", class error)
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'timer',
      ok: false,
      text: 'Không có chuông nào đang reo; hẹn giờ cục bộ vẫn còn 4 phút.',
      timer_remaining_secs: 240,
      timer_state: 'running',
    });
    await nextTick();
    banner = wrapper.get('[data-testid="cup-offline-command-result"]');
    expect(banner.text()).toBe('Không có chuông nào đang reo; hẹn giờ cục bộ vẫn còn 4 phút.');
    expect(banner.attributes('data-ok')).toBe('false');
    expect(banner.attributes('data-error')).toBe('true');
    expect(banner.attributes('role')).toBe('alert');
    expect(banner.classes()).toContain('cup-offline-result-banner--error');

    // 6. Tự ẩn sau CUP_OFFLINE_RESULT_AUTO_HIDE_MS
    await vi.advanceTimersByTimeAsync(CUP_OFFLINE_RESULT_AUTO_HIDE_MS - 1);
    expect(wrapper.find('[data-testid="cup-offline-command-result"]').exists()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await nextTick();
    expect(wrapper.find('[data-testid="cup-offline-command-result"]').exists()).toBe(false);

    wrapper.unmount();
  });

  it('dời băng kết quả xuống dưới khi đang nghe, đang nói hoặc đang nghĩ để không che chỉ báo riêng tư', async () => {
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
    });
    transport.emitEnvelope(1, { type: 'state', data: { state: 'listening', turn_epoch: 1 } });
    transport.emitControl({
      type: 'offline_command_result',
      kind: 'timer',
      ok: true,
      text: 'Đã đặt hẹn giờ cục bộ 5 phút.',
      timer_remaining_secs: 300,
      timer_state: 'running',
    });
    await nextTick();
    expect(wrapper.find('[data-testid="cup-listening-indicator"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="cup-offline-command-result"]').classes()).toContain(
      'cup-offline-result-banner--shifted',
    );

    transport.emitEnvelope(2, { type: 'state', data: { state: 'speaking', turn_epoch: 1 } });
    await nextTick();
    expect(wrapper.find('[data-testid="cup-speaking-indicator"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="cup-offline-command-result"]').classes()).toContain(
      'cup-offline-result-banner--shifted',
    );

    transport.emitEnvelope(3, { type: 'state', data: { state: 'thinking', turn_epoch: 1 } });
    await nextTick();
    expect(wrapper.find('[data-testid="cup-thinking-indicator"]').exists()).toBe(true);
    expect(wrapper.get('[data-testid="cup-offline-command-result"]').classes()).toContain(
      'cup-offline-result-banner--shifted',
    );

    wrapper.unmount();
  });

  it('controller clear() xoá banner sớm và dispose() chặn handleInbound() tiếp theo', () => {
    const onChange = vi.fn();
    const ctrl = createCupOfflineCommandResultController({ onChange, autoHideMs: 5000 });

    expect(
      ctrl.handleInbound({
        type: 'offline_command_result',
        kind: 'get_time',
        ok: true,
        text: 'Bây giờ là 08 giờ 00 phút.',
      }),
    ).toBe(true);
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'get_time', text: 'Bây giờ là 08 giờ 00 phút.', isError: false }),
    );

    ctrl.clear();
    expect(onChange).toHaveBeenLastCalledWith(null);

    ctrl.dispose();
    ctrl.clear();
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(
      ctrl.handleInbound({
        type: 'offline_command_result',
        kind: 'volume',
        ok: true,
        text: 'Đã đặt âm lượng 50%.',
      }),
    ).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
