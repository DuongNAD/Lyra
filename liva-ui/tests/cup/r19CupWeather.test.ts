import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import CupApp from '../../src/cup/CupApp.vue';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { parseCupWeatherDetail } from '../../src/cup/cupWeather';
import { extractCupSubtitleFromStateDetail } from '../../src/cup/cupTextLayer';

const DETAIL = 'weather:{"isDay":false,"kind":"rain","temperatureC":25}';

describe('R19: thời tiết trong STATE.detail', () => {
  it('đọc đúng, bỏ phần sai kiểu', () => {
    expect(parseCupWeatherDetail(DETAIL)).toEqual({ kind: 'rain', isDay: false, temperatureC: 25 });
    expect(parseCupWeatherDetail('weather:{"kind":"snow","isDay":true,"temperatureC":"nóng"}')).toEqual({
      kind: 'snow',
      isDay: true,
    });
    for (const bad of [
      'weather:{"kind":"mưa","isDay":true}',
      'weather:{"kind":"rain","isDay":"yes"}',
      'weather:null',
      'weather:{hỏng',
      'ready',
      null,
    ]) {
      expect(parseCupWeatherDetail(bad)).toBeNull();
    }
  });

  it('không bao giờ thành phụ đề, kể cả khi hỏng', () => {
    for (const detail of [DETAIL, 'weather:{hỏng']) {
      expect(extractCupSubtitleFromStateDetail('speaking', detail)).toBeNull();
    }
  });

  it('nhắc lại mỗi 30 phút thì quá 2 giờ nền vẫn còn; mất lõi quá 2 giờ thì về theo giờ', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 23, 10, 0, 0));
    const VRMEngine = defineComponent({
      name: 'VRMEngine',
      props: ['ground'],
      setup: (props) => () => h('div', { 'data-ground': JSON.stringify(props.ground ?? null), class: 'gia-lap' }),
    });
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport, cameraToolEnabled: false, shutterClosed: true },
      global: { stubs: { VRMEngine } },
    });
    await vi.advanceTimersByTimeAsync(100);
    const kind = () => JSON.parse(wrapper.get('.gia-lap').attributes('data-ground')!).kind;
    const send = () =>
      transport.emitEnvelope(1, { type: 'state', data: { state: 'idle', turn_epoch: 0, detail: DETAIL } });
    send();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      send();
    }
    expect(kind()).toBe('rain');
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 + 60_000);
    expect(kind()).toBe('clear');
    wrapper.unmount();
    vi.useRealTimers();
  });

  it('thời tiết đi kèm lần đổi trạng thái thì vẫn đổi trạng thái', async () => {
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport, cameraToolEnabled: false, shutterClosed: true },
      global: { stubs: { VRMEngine: true } },
    });
    await flushPromises();
    const state = () => wrapper.get('[data-brain-state]').attributes('data-brain-state');
    transport.emitEnvelope(1, { type: 'state', data: { state: 'thinking', turn_epoch: 0, detail: null } });
    await nextTick();
    expect(state()).toBe('thinking');
    transport.emitEnvelope(2, { type: 'state', data: { state: 'idle', turn_epoch: 0, detail: DETAIL } });
    await nextTick();
    expect(state()).toBe('idle');
    wrapper.unmount();
  });

  it('CupApp truyền nền cho VRMEngine khi nhận STATE Idle có thời tiết', async () => {
    const VRMEngine = defineComponent({
      name: 'VRMEngine',
      props: ['ground'],
      setup: (props) => () => h('div', { 'data-ground': JSON.stringify(props.ground ?? null), class: 'gia-lap' }),
    });
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: { transport, cameraToolEnabled: false, shutterClosed: true },
      global: { stubs: { VRMEngine } },
    });
    await flushPromises();
    const ground = () => wrapper.get('.gia-lap').attributes('data-ground');
    expect(JSON.parse(ground()!).kind).toBe('clear');
    transport.emitEnvelope(1, { type: 'state', data: { state: 'idle', turn_epoch: 0, detail: DETAIL } });
    await nextTick();
    expect(JSON.parse(ground()!)).toEqual({ kind: 'rain', isDay: false, temperatureC: 25 });
    wrapper.unmount();
  });
});
