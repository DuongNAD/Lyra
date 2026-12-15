import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  CUP_STATUS_PALETTE,
  CUP_STATUS_PRESETS,
  resolveCupStatusColor,
} from 'liva-common';
import {
  PBR_FILL_COLOR,
  PBR_FILL_INTENSITY,
  PBR_KEY_COLOR,
  PBR_KEY_INTENSITY,
  PBR_RIM_INTENSITY,
  TOON_AMBIENT_INTENSITY,
  TOON_KEY_INTENSITY,
  addAvatarLights,
} from '../../src/utils/avatarLighting';
import {
  DESKTOP_STATE_LIGHTING_STORAGE_KEY,
  DESKTOP_STATE_LIGHT_RECIPES,
  PBR_FILL_BASE_COLOR,
  PBR_FILL_BASE_INTENSITY,
  PBR_RIM_BASE_COLOR,
  PBR_RIM_BASE_INTENSITY,
  TOON_AMBIENT_BASE_COLOR,
  TOON_AMBIENT_BASE_INTENSITY,
  createDesktopStateLightController,
  resolveDesktopStateLightingEnabled,
  resolveDesktopStateLightTarget,
} from '../../src/utils/avatarStateLighting';
import { useAvatarWorkerBridge } from '../../src/composables/useAvatarWorkerBridge';

function findByName(list: readonly THREE.Light[], name: string): THREE.Light {
  const found = list.find((l) => l.name === name);
  if (!found) throw new Error(`Không tìm thấy đèn ${name}`);
  return found;
}

describe('KM3 — avatarStateLighting (đèn theo trạng thái máy bàn, tắt mặc định, nguồn K223)', () => {
  it('mặc định TẮT, khoá hằng đèn khớp 1:1 avatarLighting.ts và luôn fail-closed trên hồ sơ Pi', () => {
    expect(PBR_FILL_BASE_COLOR).toBe(PBR_FILL_COLOR);
    expect(PBR_FILL_BASE_INTENSITY).toBe(PBR_FILL_INTENSITY);
    expect(PBR_RIM_BASE_INTENSITY).toBe(PBR_RIM_INTENSITY);
    expect(TOON_AMBIENT_BASE_INTENSITY).toBe(TOON_AMBIENT_INTENSITY);
    expect(resolveDesktopStateLightingEnabled({ search: '', storage: null })).toBe(false);
    expect(resolveDesktopStateLightingEnabled({ profile: 'default', search: '', storage: null })).toBe(
      false
    );
    expect(
      resolveDesktopStateLightingEnabled({
        profile: 'pi',
        explicit: true,
        search: '?stateLight=1',
        storage: { getItem: () => '1' },
      })
    ).toBe(false);
    expect(resolveDesktopStateLightingEnabled({ profile: 'PI', explicit: true })).toBe(false);
  });

  it('chỉ bật trên bản máy bàn khi có cờ explicit, query ?stateLight hoặc localStorage hợp lệ', () => {
    expect(resolveDesktopStateLightingEnabled({ profile: 'default', explicit: true })).toBe(true);
    expect(resolveDesktopStateLightingEnabled({ profile: 'default', explicit: false })).toBe(false);
    expect(resolveDesktopStateLightingEnabled({ search: '?stateLight=1', storage: null })).toBe(true);
    expect(resolveDesktopStateLightingEnabled({ search: '?stateLight=true', storage: null })).toBe(
      true
    );
    expect(resolveDesktopStateLightingEnabled({ search: '?stateLight=0', storage: null })).toBe(false);
    expect(
      resolveDesktopStateLightingEnabled({
        search: '?stateLight=false',
        storage: { getItem: () => '1' },
      })
    ).toBe(false);
    expect(
      resolveDesktopStateLightingEnabled({
        search: '',
        storage: {
          getItem: (k: string) => (k === DESKTOP_STATE_LIGHTING_STORAGE_KEY ? 'on' : null),
        },
      })
    ).toBe(true);
    expect(
      resolveDesktopStateLightingEnabled({
        search: '',
        storage: {
          getItem: () => {
            throw new Error('storage blocked');
          },
        },
      })
    ).toBe(false);
  });

  it('ánh xạ chính xác mọi trạng thái và alias (listen/think/speak/error) theo bảng màu K223', () => {
    for (const preset of CUP_STATUS_PRESETS) {
      const target = resolveDesktopStateLightTarget(preset);
      const spec = resolveCupStatusColor(preset);
      const recipe = DESKTOP_STATE_LIGHT_RECIPES[preset];
      expect(target.preset).toBe(preset);
      if (spec.on && spec.rgb) {
        expect(target.statusRgb).toEqual(spec.rgb);
        expect(target.rimIntensity).toBeCloseTo(recipe.rimIntensity, 6);
        expect(target.rimColorHex).not.toBe(PBR_RIM_BASE_COLOR);
      } else {
        expect(target.statusRgb).toBeNull();
        expect(target.rimColorHex).toBe(PBR_RIM_BASE_COLOR);
        expect(target.rimIntensity).toBeCloseTo(PBR_RIM_INTENSITY, 6);
        expect(target.fillColorHex).toBe(PBR_FILL_COLOR);
      }
      expect(target.fillIntensity).toBeCloseTo(PBR_FILL_INTENSITY, 6);
      expect(target.toonAmbientIntensity).toBeCloseTo(TOON_AMBIENT_INTENSITY, 6);
    }

    // Kiểm tra chuẩn hoá alias khớp K223 status-colors.json
    expect(resolveDesktopStateLightTarget('listen')).toEqual(
      resolveDesktopStateLightTarget('listening')
    );
    expect(resolveDesktopStateLightTarget('think')).toEqual(
      resolveDesktopStateLightTarget('thinking')
    );
    expect(resolveDesktopStateLightTarget('speak')).toEqual(
      resolveDesktopStateLightTarget('speaking')
    );
    expect(resolveDesktopStateLightTarget('error')).toEqual(resolveDesktopStateLightTarget('alert'));
    expect(resolveDesktopStateLightTarget('listening').statusRgb).toEqual(
      CUP_STATUS_PALETTE.states.listening.rgb
    );
  });

  it('khi cờ TẮT (mặc định), update là no-op 100% — giữ nguyên màu & cường độ mọi nguồn đèn', () => {
    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'pbr');
    const controller = createDesktopStateLightController();
    expect(controller.isEnabled()).toBe(false);
    expect(controller.isTransitioning()).toBe(false);

    controller.update(lights, 'pbr', 'speaking', 0.5, 16.7);
    controller.update(lights, 'toon', 'alert', 0.5, 16.7);

    const key = findByName(lights.pbr, 'avatarPbrKey');
    const rim = findByName(lights.pbr, 'avatarPbrRim');
    const fill = findByName(lights.pbr, 'avatarPbrFill');
    const toonAmb = findByName(lights.toon, 'avatarToonAmbient');

    expect(key.color.getHex()).toBe(PBR_KEY_COLOR);
    expect(key.intensity).toBeCloseTo(PBR_KEY_INTENSITY, 6);
    expect(rim.color.getHex()).toBe(PBR_RIM_BASE_COLOR);
    expect(rim.intensity).toBeCloseTo(PBR_RIM_INTENSITY, 6);
    expect(fill.color.getHex()).toBe(PBR_FILL_COLOR);
    expect(fill.intensity).toBeCloseTo(PBR_FILL_INTENSITY, 6);
    expect(toonAmb.color.getHex()).toBe(TOON_AMBIENT_BASE_COLOR);
    expect(controller.isTransitioning()).toBe(false);
  });

  it('khi cờ BẬT trên PBR: nội suy mượt đèn rim & fill theo màu K223 mà giữ nguyên 100% đèn key', () => {
    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'pbr');
    const controller = createDesktopStateLightController({ enabled: true });

    // Bước đầu ngắn (0.05s) -> đang chuyển mượt
    controller.update(lights, 'pbr', 'listen', 0.05, 16.6);
    expect(controller.isTransitioning()).toBe(true);

    // Chạy đủ ~2.5s để hội tụ hoàn toàn vào đích 'listening'
    for (let i = 0; i < 50; i++) {
      controller.update(lights, 'pbr', 'listen', 0.05, 16.6);
    }
    const targetListen = resolveDesktopStateLightTarget('listening');
    const key = findByName(lights.pbr, 'avatarPbrKey');
    const rim = findByName(lights.pbr, 'avatarPbrRim');
    const fill = findByName(lights.pbr, 'avatarPbrFill');

    expect(key.color.getHex()).toBe(PBR_KEY_COLOR);
    expect(key.intensity).toBeCloseTo(PBR_KEY_INTENSITY, 6);
    expect(rim.intensity).toBeCloseTo(targetListen.rimIntensity, 2);
    expect(rim.color.getHex()).toBe(targetListen.rimColorHex);
    expect(fill.color.getHex()).toBe(targetListen.fillColorHex);
    expect(controller.isTransitioning()).toBe(false);

    // Tắt lại cờ -> khôi phục nguyên bản tức thì
    controller.setEnabled(false, lights);
    expect(controller.isEnabled()).toBe(false);
    expect(rim.color.getHex()).toBe(PBR_RIM_BASE_COLOR);
    expect(rim.intensity).toBeCloseTo(PBR_RIM_INTENSITY, 6);
    expect(fill.color.getHex()).toBe(PBR_FILL_COLOR);
  });

  it('hỗ trợ bộ đèn Toon (giữ nguyên avatarToonKey, pha nhẹ ambient) và an toàn với đầu vào biên', () => {
    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'toon');
    const controller = createDesktopStateLightController({
      enabled: true,
      transitionTauS: -1,
      degradeFrameMs: Number.NaN,
      degradeSustainS: 0,
    });

    // Đầu vào biên dt = 0 / NaN / lights = null không ném lỗi
    controller.update(null, 'toon', 'think', 0.1);
    controller.update(lights, 'toon', 'think', Number.NaN);
    controller.update(lights, 'toon', 'think', 0);

    for (let i = 0; i < 50; i++) {
      controller.update(lights, 'toon', 'think', 0.05, 16.0);
    }
    const targetThink = resolveDesktopStateLightTarget('thinking');
    const toonKey = findByName(lights.toon, 'avatarToonKey');
    const toonAmb = findByName(lights.toon, 'avatarToonAmbient');

    expect(toonKey.color.getHex()).toBe(0xffffff);
    expect(toonKey.intensity).toBeCloseTo(TOON_KEY_INTENSITY, 6);
    expect(toonAmb.color.getHex()).toBe(targetThink.toonAmbientColorHex);
    expect(toonAmb.intensity).toBeCloseTo(TOON_AMBIENT_INTENSITY, 6);

    // Toon list trống không báo lỗi
    controller.update({ toon: [], pbr: [] }, 'toon', 'speak', 0.1, 16);
    expect(controller.isTransitioning()).toBe(false);
  });

  it('tự hạ cấp bảo vệ FPS (auto-degrade) khi khung hình chậm < 30 FPS liên tục và hồi phục khi reset', () => {
    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'pbr');
    const controller = createDesktopStateLightController({
      enabled: true,
      degradeFrameMs: 33.33,
      degradeSustainS: 1.0,
    });

    // Hội tụ sang 'speaking' ở 60 FPS (16 ms)
    for (let i = 0; i < 40; i++) {
      controller.update(lights, 'pbr', 'speaking', 0.05, 16);
    }
    expect(controller.isDegraded()).toBe(false);
    const rim = findByName(lights.pbr, 'avatarPbrRim');
    expect(rim.intensity).toBeGreaterThan(1.2);

    // Bơm khung chậm 50 ms liên tục > 1.5s -> kích auto-degrade
    for (let i = 0; i < 40; i++) {
      controller.update(lights, 'pbr', 'speaking', 0.05, 50);
    }
    expect(controller.isDegraded()).toBe(true);
    expect(controller.getEmaFrameMs()).toBeGreaterThan(33.33);

    // Cho đèn mượt hồi về màu gốc sau auto-degrade
    for (let i = 0; i < 40; i++) {
      controller.update(lights, 'pbr', 'speaking', 0.05, 50);
    }
    expect(rim.color.getHex()).toBe(PBR_RIM_BASE_COLOR);
    expect(rim.intensity).toBeCloseTo(PBR_RIM_INTENSITY, 2);

    // Reset xoá trạng thái degraded và khôi phục đèn gốc
    controller.reset(lights);
    expect(controller.isDegraded()).toBe(false);
    expect(rim.color.getHex()).toBe(PBR_RIM_BASE_COLOR);
    expect(rim.intensity).toBeCloseTo(PBR_RIM_INTENSITY, 6);
  });

  it('useAvatarWorkerBridge chỉ truyền desktopStateLighting vào INIT khi cờ bật và truyền đúng cho fallback', async () => {
    const origOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
    const origWorker = (globalThis as Record<string, unknown>).Worker;
    const origTransfer = HTMLCanvasElement.prototype.transferControlToOffscreen;

    class MockOffscreenCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    }

    const posted: unknown[] = [];
    const fakeWorker = {
      postMessage: vi.fn((msg: unknown) => posted.push(msg)),
      terminate: vi.fn(),
      onmessage: null as ((ev: MessageEvent) => void) | null,
      onerror: null as ((ev: ErrorEvent) => void) | null,
    } as unknown as Worker;

    (globalThis as Record<string, unknown>).OffscreenCanvas = MockOffscreenCanvas;
    (globalThis as Record<string, unknown>).Worker = class {};
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      return new MockOffscreenCanvas(this.width || 400, this.height || 700) as unknown as OffscreenCanvas;
    };

    try {
      const canvasOn = document.createElement('canvas');
      const bridgeOn = useAvatarWorkerBridge({
        workerFactory: () => fakeWorker,
        desktopStateLighting: true,
      });
      bridgeOn.initRenderer(canvasOn, 400, 700);
      const initMsgOn = posted.find(
        (m): m is Record<string, unknown> =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'INIT'
      );
      expect(initMsgOn?.desktopStateLighting).toBe(true);
      bridgeOn.dispose();

      // Khi không bật cờ (mặc định): gói INIT không chứa desktopStateLighting
      posted.length = 0;
      const canvasOff = document.createElement('canvas');
      const bridgeOff = useAvatarWorkerBridge({
        workerFactory: () => fakeWorker,
      });
      bridgeOff.initRenderer(canvasOff, 400, 700);
      const initMsgOff = posted.find(
        (m): m is Record<string, unknown> =>
          typeof m === 'object' && m !== null && (m as { type?: string }).type === 'INIT'
      );
      expect(initMsgOff?.desktopStateLighting).toBeUndefined();
      bridgeOff.dispose();

      // Khi forceFallback + desktopStateLighting = true: khởi tạo fallback lazy (use3DModel) sạch
      const bridgeFallback = useAvatarWorkerBridge({
        forceFallback: true,
        desktopStateLighting: true,
      });
      expect(bridgeFallback.isWorkerActive.value).toBe(false);
      bridgeFallback.setRimState('thinking');
      // Chờ dynamic import('./use3DModel') hoàn tất để phủ nhánh ensureFallbackModel
      await new Promise((resolve) => setTimeout(resolve, 30));
      bridgeFallback.dispose();
    } finally {
      (globalThis as Record<string, unknown>).OffscreenCanvas = origOffscreen;
      (globalThis as Record<string, unknown>).Worker = origWorker;
      HTMLCanvasElement.prototype.transferControlToOffscreen = origTransfer;
    }
  });

  it('xử lý an toàn biên lỗi: localStorage ném ngoại lệ, dt<=0, thiếu đèn hoặc tham số không hợp lệ', () => {
    // 1) localStorage getter ném lỗi -> fail-closed false
    const origDesc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    try {
      Object.defineProperty(window, 'localStorage', {
        configurable: true,
        get() {
          throw new Error('SecurityError');
        },
      });
      expect(resolveDesktopStateLightingEnabled({ search: '' })).toBe(false);
    } finally {
      if (origDesc) Object.defineProperty(window, 'localStorage', origDesc);
    }

    // 2) Tham số không hợp lệ tự rơi về hằng mặc định + dt<=0 / lights=null / thiếu đèn không lỗi
    const controller = createDesktopStateLightController({
      enabled: true,
      transitionTauS: -1,
      degradeFrameMs: 0,
      degradeSustainS: Number.NaN,
    });
    expect(controller.isEnabled()).toBe(true);
    controller.update(null, 'pbr', 'listening', 0.016, 16);
    expect(controller.isTransitioning()).toBe(false);

    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'pbr');
    // dt = 0 (alpha = 0) & frameDurationMs = NaN: không ném lỗi, vẫn đánh dấu transitioning nếu khác đích
    controller.update(lights, 'pbr', 'thinking', 0, Number.NaN);
    expect(controller.isTransitioning()).toBe(true);

    // Danh sách đèn PBR trống hoặc đèn không có setHex đều an toàn
    const noSetHexLight = {
      name: 'avatarPbrRim',
      intensity: 0.7,
      color: { getHex: () => PBR_RIM_BASE_COLOR },
    } as unknown as THREE.Light;
    controller.update({ pbr: [noSetHexLight], toon: [] }, 'pbr', 'speaking', 0.05, 16);
    controller.update({ pbr: [], toon: [] }, 'pbr', 'speaking', 0.05, 16);
    expect(controller.isTransitioning()).toBe(false);

    // Đọc mặc định không truyền options (query rỗng, localStorage rỗng) -> false
    expect(resolveDesktopStateLightingEnabled()).toBe(false);
    expect(resolveDesktopStateLightingEnabled({ search: '?stateLight=yes', storage: null })).toBe(true);
  });
});
