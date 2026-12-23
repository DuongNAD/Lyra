import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';

const loadModelMock = vi.fn();

// Chỉ `loadModel` cần điều khiển; mọi hàm khác của bridge là no-op.
vi.mock('../../src/composables/useAvatarWorkerBridge', () => ({
  useAvatarWorkerBridge: () => {
    const fixed: Record<string, unknown> = {
      isWorkerActive: ref(true),
      currentModelFormat: ref('vrm'),
      loadModel: loadModelMock,
      loadAnimationClips: vi.fn().mockResolvedValue({ loaded: [], failures: {} }),
      getLocomotionSnapshot: () => ({ x: 0.5, y: 1, state: 'idle', facing: 1, airborne: false, speed: 0, motion: 0, stepDistance: 0 }),
    };
    return new Proxy(fixed, {
      get: (target, key: string) => (target[key] ??= vi.fn()),
      has: () => true,
    });
  },
}));

vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({ faceData: ref({}), isTracking: ref(false), startTracking: vi.fn(), stopTracking: vi.fn(), captureFrame: vi.fn() }),
}));

import VRMEngine from '../../src/components/VRMEngine.vue';

const model = (name: string) => ({ modelConfig: { filename: `models/vrm/${name}.vrm` } });
const loadedPaths = () => loadModelMock.mock.calls.map(([path]) => path);

describe('VRMEngine.vue — đổi trang phục', () => {
  beforeEach(() => {
    loadModelMock.mockReset().mockResolvedValue(undefined);
  });

  it('bấm nhanh nhiều lần thì chỉ lần cuối được nạp tiếp', async () => {
    const wrapper = mount(VRMEngine, { props: model('a') });
    await flushPromises();

    let finishB = () => {};
    loadModelMock.mockImplementationOnce(() => new Promise<void>((resolve) => { finishB = resolve; }));
    await wrapper.setProps(model('b'));
    await wrapper.setProps(model('c'));
    await wrapper.setProps(model('d'));
    await flushPromises();
    expect(loadedPaths()).toEqual(['/models/vrm/a.vrm', '/models/vrm/b.vrm']);

    finishB();
    await flushPromises();
    expect(loadedPaths()).toEqual(['/models/vrm/a.vrm', '/models/vrm/b.vrm', '/models/vrm/d.vrm']);
    wrapper.unmount();
  });

  it('nạp hỏng thì giữ bộ cũ, không coi là lỗi avatar, và không nạp lại bộ cũ', async () => {
    const wrapper = mount(VRMEngine, { props: model('a') });
    await flushPromises();
    wrapper.vm.$emit('avatarFailure', null);
    const failuresBefore = wrapper.emitted('avatarFailure')!.length;

    loadModelMock.mockRejectedValueOnce(new Error('hỏng'));
    await wrapper.setProps(model('b'));
    await flushPromises();

    expect(wrapper.emitted('modelLoadFailed')).toEqual([[{ failed: '/models/vrm/b.vrm', displayed: '/models/vrm/a.vrm' }]]);
    expect(wrapper.emitted('avatarFailure')!.length).toBe(failuresBefore);
    expect(wrapper.find('.vrm-error').exists()).toBe(false);

    await wrapper.setProps(model('a'));
    await flushPromises();
    expect(loadedPaths()).toEqual(['/models/vrm/a.vrm', '/models/vrm/b.vrm']);
    wrapper.unmount();
  });
});
