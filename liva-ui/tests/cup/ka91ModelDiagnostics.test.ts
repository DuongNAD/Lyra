import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mount } from '@vue/test-utils';
import { defineComponent, nextTick } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CupApp from '../../src/cup/CupApp.vue';
import {
  CupModelDiagnosticsMonitor,
  MODEL_LOADED_LOG_MARKER,
  VRM_ADDED_LOG_MARKER,
  evaluateCupModelDiagnostics,
  extractModelBasename,
  getCupModelDiagnosticsMonitor,
  installCupModelDiagnosticsIfEnabled,
  parseModelLoadedLogArgs,
  parseVrmAddedLogArgs,
} from '../../src/cup/cupModelDiagnostics';
import { BELLATRIX_VRM_FILENAME } from '../../src/utils/avatarDefaultModel';
import { MockCupTransport } from '../../src/cup/CupTransport';

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  template: '<div data-testid="vrm-stub" />',
});

describe('cupModelDiagnostics (KA91 / N82 phần 1)', () => {
  beforeEach(() => {
    getCupModelDiagnosticsMonitor().reset();
  });

  afterEach(() => {
    getCupModelDiagnosticsMonitor().reset();
    vi.restoreAllMocks();
  });

  it('extractModelBasename tách đúng tên tệp khi có query, hash hoặc backslash', () => {
    expect(extractModelBasename('/models/vrm/bellatrix-0.2.5-can-mat.vrm')).toBe(
      'bellatrix-0.2.5-can-mat.vrm',
    );
    expect(extractModelBasename('/models/vrm/Liva.vrm?v=2#frag')).toBe('Liva.vrm');
    expect(extractModelBasename('C:\\liva\\models\\bellatrix-0.2.3-mieng-to15.vrm')).toBe(
      'bellatrix-0.2.3-mieng-to15.vrm',
    );
    expect(extractModelBasename('   ')).toBe('');
  });

  it('ca ứng viên đầu: không cảnh báo', () => {
    const state = evaluateCupModelDiagnostics({
      modelPath: `/models/vrm/${BELLATRIX_VRM_FILENAME}`,
      lightRig: 'pbr',
      materialCounts: { mtoon: 1, pbr: 14 },
      coolRimRequested: false,
    });
    expect(state.status).toBe('primary');
    expect(state.isFallback).toBe(false);
    expect(state.warningLine).toBeNull();
    expect(state.modelLine).toBe(`Model: /models/vrm/${BELLATRIX_VRM_FILENAME}`);
    expect(state.lightingLine).toBe('Đèn: pbr · Vật liệu: MToon 1 / PBR 14 · rim yêu cầu: tắt');
  });

  it('ca ứng viên lùi: có cảnh báo nêu rõ model mặc định', () => {
    for (const fallbackPath of [
      '/models/vrm/bellatrix-0.2.3-mieng-to15.vrm',
      '/models/vrm/Liva.vrm',
    ]) {
      const state = evaluateCupModelDiagnostics({
        modelPath: fallbackPath,
        lightRig: null,
        materialCounts: null,
        coolRimRequested: true,
      });
      expect(state.status).toBe('fallback');
      expect(state.isFallback).toBe(true);
      expect(state.warningLine).toContain('CẢNH BÁO');
      expect(state.warningLine).toContain(BELLATRIX_VRM_FILENAME);
      expect(state.modelLine).toBe(`Model: ${fallbackPath}`);
      expect(state.lightingLine).toBe('Đèn: chưa biết · Vật liệu: chưa biết · rim yêu cầu: bật');
    }
  });

  it('ca thiếu dữ liệu: hiện "chưa biết", không hiện như đạt', () => {
    for (const missing of [null, '', '   ']) {
      const state = evaluateCupModelDiagnostics({
        modelPath: missing,
        lightRig: null,
        materialCounts: null,
      });
      expect(state.status).toBe('unknown');
      expect(state.isFallback).toBe(false);
      expect(state.warningLine).toBeNull();
      expect(state.modelLine).toContain('chưa biết');
      expect(state.lightingLine).toContain('Đèn: chưa biết');
      expect(state.lightingLine).toContain('Vật liệu: chưa biết');
      expect(state.modelLine.toLowerCase()).not.toContain('đạt');
      expect(state.lightingLine.toLowerCase()).not.toContain('đạt');
    }
  });

  it('báo rõ đèn viền lạnh không tác dụng khi bộ đèn thực là toon', () => {
    const state = evaluateCupModelDiagnostics({
      modelPath: '/models/vrm/Liva.vrm',
      lightRig: 'toon',
      materialCounts: null,
      coolRimRequested: true,
    });
    expect(state.lightingLine).toContain('Đèn: toon');
    expect(state.lightingLine).toContain('rim yêu cầu: bật (không tác dụng trên toon)');
  });

  it('parseModelLoadedLogArgs và parseVrmAddedLogArgs đọc đúng marker KA75 & use3DModel', () => {
    expect(
      parseModelLoadedLogArgs([
        '[LIVA][INFO][[VRMEngine]]',
        'Model loaded successfully',
        { modelPath: '/models/vrm/Liva.vrm', currentModelFormat: 'vrm' },
      ]),
    ).toBe('/models/vrm/Liva.vrm');
    expect(
      parseModelLoadedLogArgs([
        '[LIVA][INFO][[VRMEngine]]',
        'Loading model',
        { modelPath: '/models/vrm/Liva.vrm' },
      ]),
    ).toBeNull();
    expect(
      parseVrmAddedLogArgs([
        '[LIVA][INFO][[use3DModel]]',
        'VRM model added to scene',
        { path: '/models/vrm/Liva.vrm', lightRig: 'toon', sceneChildren: 4 },
      ]),
    ).toEqual({ lightRig: 'toon', materialCounts: null });
    expect(
      parseVrmAddedLogArgs([
        '[LIVA][INFO][[use3DModel]]',
        'VRM model added to scene',
        { path: '/x.vrm', lightRig: 'invalid', mtoonCount: 1, pbrCount: 14 },
      ]),
    ).toEqual({ lightRig: null, materialCounts: { mtoon: 1, pbr: 14 } });
    expect(parseVrmAddedLogArgs(['[LIVA][INFO]', 'Other log', { lightRig: 'pbr' }])).toBeNull();
  });

  it('installCupModelDiagnosticsIfEnabled tắt mặc định, giữ nguyên luồng console.info khi bật và gỡ sạch', () => {
    const original = vi.fn();
    const fakeConsole = { info: original };
    const monitor = new CupModelDiagnosticsMonitor();

    expect(
      installCupModelDiagnosticsIfEnabled({
        search: '',
        consoleTarget: fakeConsole,
        monitor,
      }),
    ).toBeNull();
    expect(fakeConsole.info).toBe(original);

    const uninstall = installCupModelDiagnosticsIfEnabled({
      search: '?fps=1',
      consoleTarget: fakeConsole,
      monitor,
    });
    expect(uninstall).not.toBeNull();

    fakeConsole.info('[LIVA][INFO][[VRMEngine]]', 'Model loaded successfully', {
      modelPath: '/models/vrm/Liva.vrm',
      currentModelFormat: 'vrm',
    });
    fakeConsole.info('[LIVA][INFO][[use3DModel]]', 'VRM model added to scene', {
      path: '/models/vrm/Liva.vrm',
      lightRig: 'toon',
    });
    expect(original).toHaveBeenCalledTimes(2);
    expect(monitor.getRawSnapshot()).toEqual({
      modelPath: '/models/vrm/Liva.vrm',
      lightRig: 'toon',
      materialCounts: null,
    });

    uninstall?.();
    expect(fakeConsole.info).toBe(original);
  });

  it('CupApp.vue ẩn chẩn đoán mặc định, hiện chưa biết / ứng viên đầu / cảnh báo lùi khi bật fpsHud', async () => {
    const transport = new MockCupTransport();
    const wrapperOff = mount(CupApp, {
      props: { transport, fpsHud: false },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    expect(wrapperOff.find('[data-testid="cup-model-diag-hud"]').exists()).toBe(false);
    wrapperOff.unmount();

    const wrapperOn = mount(CupApp, {
      props: { transport, fpsHud: true, cupCoolRim: false },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    await nextTick();

    const hud = wrapperOn.find('[data-testid="cup-model-diag-hud"]');
    expect(hud.exists()).toBe(true);
    expect(hud.attributes('data-model-status')).toBe('unknown');
    expect(wrapperOn.find('[data-testid="cup-model-diag-path"]').text()).toBe('Model: chưa biết');
    expect(wrapperOn.find('[data-testid="cup-model-diag-lighting"]').text()).toBe(
      'Đèn: chưa biết · Vật liệu: chưa biết · rim yêu cầu: tắt',
    );
    expect(wrapperOn.find('[data-testid="cup-model-diag-warning"]').exists()).toBe(false);

    // Ứng viên đầu -> không cảnh báo
    getCupModelDiagnosticsMonitor().recordLogArgs([
      '[LIVA][INFO][[VRMEngine]]',
      'Model loaded successfully',
      { modelPath: `/models/vrm/${BELLATRIX_VRM_FILENAME}`, currentModelFormat: 'vrm' },
    ]);
    await nextTick();
    expect(hud.attributes('data-model-status')).toBe('primary');
    expect(wrapperOn.find('[data-testid="cup-model-diag-warning"]').exists()).toBe(false);

    // Ứng viên lùi + bộ đèn từ đường use3DModel -> hiện cảnh báo role="alert" và cập nhật đèn
    getCupModelDiagnosticsMonitor().recordLogArgs([
      '[LIVA][INFO][[VRMEngine]]',
      'Model loaded successfully',
      { modelPath: '/models/vrm/Liva.vrm', currentModelFormat: 'vrm' },
    ]);
    getCupModelDiagnosticsMonitor().recordLogArgs([
      '[LIVA][INFO][[use3DModel]]',
      'VRM model added to scene',
      { path: '/models/vrm/Liva.vrm', lightRig: 'pbr' },
    ]);
    await nextTick();
    expect(hud.attributes('data-model-status')).toBe('fallback');
    expect(hud.classes()).toContain('cup-model-diag-hud--fallback');
    const warning = wrapperOn.find('[data-testid="cup-model-diag-warning"]');
    expect(warning.exists()).toBe(true);
    expect(warning.attributes('role')).toBe('alert');
    expect(warning.text()).toContain(BELLATRIX_VRM_FILENAME);
    expect(wrapperOn.find('[data-testid="cup-model-diag-lighting"]').text()).toBe(
      'Đèn: pbr · Vật liệu: chưa biết · rim yêu cầu: tắt',
    );

    wrapperOn.unmount();
  });

  it('khoá hai chuỗi log nguồn trong VRMEngine.vue và use3DModel.ts khớp marker chẩn đoán', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const vrmEngineSrc = readFileSync(
      resolve(testDir, '../../src/components/VRMEngine.vue'),
      'utf8',
    );
    const use3DModelSrc = readFileSync(
      resolve(testDir, '../../src/composables/use3DModel.ts'),
      'utf8',
    );
    expect(vrmEngineSrc).toContain(MODEL_LOADED_LOG_MARKER);
    expect(use3DModelSrc).toContain(VRM_ADDED_LOG_MARKER);
  });
});
