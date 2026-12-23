import { describe, expect, it } from 'vitest';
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
    expect(ground()).toBe('null');
    transport.emitEnvelope(1, { type: 'state', data: { state: 'idle', turn_epoch: 0, detail: DETAIL } });
    await nextTick();
    expect(JSON.parse(ground()!)).toEqual({ kind: 'rain', isDay: false, temperatureC: 25 });
    wrapper.unmount();
  });
});
