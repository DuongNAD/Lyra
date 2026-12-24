import { defineComponent, h, nextTick } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CupApp from '../../src/cup/CupApp.vue';
import { MockCupTransport, isCupControlInbound } from '../../src/cup/CupTransport';
import { OUTFIT_IDLE_CHANGE_MS } from '../../src/cup/cupWardrobe';
import { BELLATRIX_VRM_RELATIVE_PATH } from '../../src/utils/avatarDefaultModel';

const bo = (id: string, ten: string, tep: string) => ({ id, ten, tep, nhan_vat: 'lyra' });
const TU_DO = {
  schemaVersion: 'liva-tu-do-v1',
  danhSachBo: [
    bo('goc', 'Đồ thường ngày', BELLATRIX_VRM_RELATIVE_PATH.split('/').at(-1) ?? ''),
    bo('cy-noel', 'Áo Noel', 'lyra-cy-noel.vrm'),
    bo('cy-racer', 'Đồ đua', 'lyra-cy-racer.vrm'),
  ],
};

const Engine = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig'],
  setup: () => () => h('div'),
});

async function openCup() {
  const transport = new MockCupTransport();
  const wrapper = mount(CupApp, { props: { transport }, global: { stubs: { VRMEngine: Engine } } });
  await flushPromises();
  const wornFile = () => String(wrapper.findComponent(Engine).props('modelConfig').filename).split('/').at(-1);
  const remember = async (selection: Record<string, string>) => {
    transport.emitControl({ type: 'outfit_memory', selection });
    await nextTick();
  };
  const memories = () => transport.sentControls.filter((message) => message.type === 'outfit_changed');
  return { transport, wrapper, wornFile, remember, memories };
}

describe('cốc nhớ bộ đang mặc và thay đồ theo lời bảo', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(TU_DO))));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('mở lên thì mặc lại bộ cầu nối đã nhớ, bộ lạ thì mặc đồ gốc', async () => {
    const { wornFile, remember, wrapper } = await openCup();
    expect(wornFile()).toBe(TU_DO.danhSachBo[0].tep);
    await remember({ lyra: 'cy-noel' });
    expect(wornFile()).toBe('lyra-cy-noel.vrm');
    wrapper.unmount();

    const lost = await openCup();
    await lost.remember({ lyra: 'bo-da-xoa' });
    expect(lost.wornFile()).toBe(TU_DO.danhSachBo[0].tep);
    lost.wrapper.unmount();
  });

  it('bảo thay đồ thì đổi bộ, trả lời và nhờ cầu nối nhớ; nối lại không bị kéo về bộ cũ', async () => {
    const { transport, wornFile, remember, memories, wrapper } = await openCup();
    await remember({});
    transport.emitControl({ type: 'mcp_ui_request', req_id: 'r1', action: 'set_outfit', params: { outfit: 'đồ noel đi' } });
    await flushPromises();
    expect(wornFile()).toBe('lyra-cy-noel.vrm');
    expect(transport.sentControls).toContainEqual(expect.objectContaining({ req_id: 'r1', ok: true }));
    expect(memories().at(-1)).toEqual({ type: 'outfit_changed', selection: { lyra: 'cy-noel' } });

    await remember({ lyra: 'cy-racer' });
    expect(wornFile()).toBe('lyra-cy-noel.vrm');
    expect(memories().at(-1)).toEqual({ type: 'outfit_changed', selection: { lyra: 'cy-noel' } });
    wrapper.unmount();
  });

  it('cầu nối đời cũ không nhớ hộ thì trang không gửi lệnh lạ', async () => {
    const { transport, memories, wrapper } = await openCup();
    transport.emitControl({ type: 'mcp_ui_request', req_id: 'r1', action: 'set_outfit', params: { outfit: 'noel' } });
    await flushPromises();
    expect(memories()).toEqual([]);
    wrapper.unmount();
  });

  it('để yên thì tự thay, nhưng bộ người dùng vừa chọn được giữ lại', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { transport, wornFile, wrapper } = await openCup();
    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await flushPromises();
    vi.advanceTimersByTime(OUTFIT_IDLE_CHANGE_MS);
    await flushPromises();
    expect(wornFile()).toBe('lyra-cy-noel.vrm');

    transport.emitControl({ type: 'mcp_ui_request', req_id: 'r1', action: 'set_outfit', params: { outfit: 'đồ đua' } });
    await flushPromises();
    vi.advanceTimersByTime(4 * OUTFIT_IDLE_CHANGE_MS);
    await flushPromises();
    expect(wornFile()).toBe('lyra-cy-racer.vrm');
    wrapper.unmount();
  });

  it('outfit_memory sai khuôn thì bị loại', () => {
    expect(isCupControlInbound({ type: 'outfit_memory', selection: { lyra: 'goc' } })).toBe(true);
    for (const selection of [undefined, null, 'goc', { lyra: 3 }]) {
      expect(isCupControlInbound({ type: 'outfit_memory', selection })).toBe(false);
    }
  });
});
