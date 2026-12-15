/**
 * k186FirstRunUx.test.ts — K186 (FIRST-RUN-UX-1312)
 * =================================================
 * Kiểm thử đơn vị + tích hợp DOM cho 3 mảng sửa UI/chuỗi/cấu hình mặc định trong `liva-ui/`:
 *   1. Widget không đẩy `models/live2d/pio/index.json` vào `VRMEngine` khi nhận cấu hình mặc định từ lõi.
 *   2. Chọn thư mục mô hình ở ổ đĩa khác trong `setup.html`/`setup.js` (progressive enhancement + fallback Dashboard)
 *      và nút chọn thư mục nguyên bản (`directory: true`) cạnh `#local-models-dir` trong `AISettings.vue`.
 *   3. Làm sạch toàn bộ chuỗi người dùng trong Setup (`setup.html`, `setup.js`) & `manifest.json` / `index.html`:
 *      không còn tên "LIVA", tiếng Việt không dấu ("Bo nho dai han TAT"), thuật ngữ dev ("log WARN", "lúc boot",
 *      "no model loaded", "voice:stt_*") khi nạp nguyên `data/models-manifest.json` thật.
 */
import fs from 'node:fs';
import path from 'node:path';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dialogOpenMock, toastMock, gatewayMock } = vi.hoisted(() => ({
  dialogOpenMock: vi.fn(),
  toastMock: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
  gatewayMock: {
    configData: null as unknown,
    sendMsg: vi.fn(),
    updateConfig: vi.fn(),
  },
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: dialogOpenMock,
}));

vi.mock('../src/composables/useToast', () => ({
  useToast: () => toastMock,
}));

vi.mock('../src/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

const configDataRef = ref<Record<string, unknown>>({});
gatewayMock.configData = configDataRef;

vi.mock('../src/composables/useGateway', () => ({
  useGateway: () => gatewayMock,
}));

import AISettings from '../src/components/dashboard/AISettings.vue';
import {
  DEFAULT_WIDGET_MODEL,
  isLive2DModelRef,
  normalizeModelConfig,
  resolveEngineFromConfig,
} from '../src/utils/widgetAvatarConfig';

const UI_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(UI_ROOT, '..');
const SETUP_HTML_RAW = fs.readFileSync(path.join(UI_ROOT, 'public/setup.html'), 'utf-8');
const SETUP_CSS_RAW = fs.readFileSync(path.join(UI_ROOT, 'public/setup.css'), 'utf-8');
const MANIFEST_JSON = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'data/models-manifest.json'), 'utf-8'),
) as {
  groups: Record<string, { name: string; required?: boolean; broken?: string; note?: string }>;
};

interface SetupWindowApi {
  veTrangThai: () => Promise<void>;
  tai: () => Promise<void>;
  huyTai: () => Promise<void>;
  chonThuMucModel: () => Promise<void>;
  nhanNhomThanThien: (g: Record<string, unknown>) => string;
  moTaThieuThanThien: (g: Record<string, unknown>) => string;
  chonProfile: (p: string) => void;
  getProfile: () => string;
}

function extractBodyHtml(html: string): string {
  const match = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  if (!match) {
    throw new Error('Không đọc được <body> từ setup.html');
  }
  return match[1].replace(/<script[\s\S]*?<\/script>/gi, '');
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function mountSetupDom(mockTauri?: Record<string, unknown>): Promise<SetupWindowApi> {
  document.body.innerHTML = extractBodyHtml(SETUP_HTML_RAW);
  if (mockTauri) {
    (window as unknown as Record<string, unknown>).__TAURI__ = mockTauri;
  }
  vi.resetModules();
  // @ts-expect-error — tệp script tĩnh JS thuần trong public/setup.js
  await import('../public/setup.js');
  await flushMicrotasks();
  return (window as unknown as { __LIVA_SETUP__: SetupWindowApi }).__LIVA_SETUP__;
}

describe('K186 (Lỗi 1) — widgetAvatarConfig không đẩy models/live2d/pio/index.json vào VRMEngine', () => {
  it('cấu hình mặc định từ lõi Rust (engineMode=auto, vrmModel="", live2dModel=pio) giữ 3D + DEFAULT_WIDGET_MODEL, tuyệt đối không trỏ pio 500', () => {
    const rustDefaultConfig = {
      avatar: {
        engineMode: 'auto',
        live2dModel: 'models/live2d/pio/index.json',
        vrmModel: '',
        autoBlinkEnabled: true,
        lookAtMouseEnabled: true,
        lipSyncEnabled: true,
        activeModel: '',
        activeType: '2d',
        activeFormat: 'json',
      },
      ui: {
        widgetPosition: 'bottom-right',
        dashboardTheme: 'dark',
        avatarMode: 'auto',
      },
    };

    const engine = resolveEngineFromConfig(rustDefaultConfig);
    const model = normalizeModelConfig(rustDefaultConfig, engine);

    expect(engine).toBe('3D');
    expect(model).toEqual(DEFAULT_WIDGET_MODEL);
    expect(model.filename).not.toContain('live2d');
    expect(model.filename).not.toContain('pio/index.json');
  });

  it('chế độ 3D tường minh với activeModel bị trỏ nhầm sang Live2D .json vẫn rơi an toàn về DEFAULT_WIDGET_MODEL', () => {
    const misconfigured3D = {
      avatar: {
        engineMode: '3D',
        live2dModel: 'models/live2d/pio/index.json',
        vrmModel: 'models/live2d/pio/index.json',
      },
      ui: {
        avatarMode: '3D',
        activeModel: {
          filename: 'models/live2d/pio/index.json',
          type: '2d',
          format: 'live2d',
        },
      },
    };

    expect(resolveEngineFromConfig(misconfigured3D)).toBe('3D');
    expect(normalizeModelConfig(misconfigured3D, '3D')).toEqual(DEFAULT_WIDGET_MODEL);
  });

  it('giữ nguyên mô hình 3D hợp lệ (.vrm/.fbx/.glb) và chuẩn hoá đường dẫn Live2D cũ khi người dùng chọn 2D', () => {
    expect(
      normalizeModelConfig(
        { avatar: { engineMode: '3D', vrmModel: 'models/vrm/bellatrix.vrm' } },
        '3D',
      ),
    ).toEqual({
      filename: 'models/vrm/bellatrix.vrm',
      type: '3d',
      format: 'vrm',
    });

    expect(
      normalizeModelConfig(
        { avatar: { engineMode: '3D', vrmModel: 'models/vrm/default_avatar/demo.fbx' } },
        '3D',
      ),
    ).toEqual({
      filename: 'models/vrm/default_avatar/demo.fbx',
      type: '3d',
      format: 'fbx',
    });

    // K268: Chế độ 2D với đường dẫn `pio/` cũ đã bị gỡ -> rơi an toàn về 3D + VRM mặc định
    const legacy2D = {
      ui: { avatarMode: '2D' },
      avatar: { live2dModel: 'models/live2d/pio/index.json' },
    };
    expect(resolveEngineFromConfig(legacy2D)).toBe('3D');
    expect(normalizeModelConfig(legacy2D, '2D')).toEqual(DEFAULT_WIDGET_MODEL);

    // Đường dẫn 2D do người dùng tự chọn vẫn giữ nguyên chế độ 2D và đường dẫn gốc
    const custom2D = {
      ui: { avatarMode: '2D', activeModel: { filename: 'models/live2d/custom.json', type: '2d' } },
    };
    expect(resolveEngineFromConfig(custom2D)).toBe('2D');
    expect(normalizeModelConfig(custom2D, '2D')).toEqual({
      filename: 'models/live2d/custom.json',
      type: '2d',
    });

    expect(isLive2DModelRef('models/live2d/pio/index.json')).toBe(true);
    expect(isLive2DModelRef('models/vrm/Liva.vrm')).toBe(false);
  });
});

describe('K186 (Lỗi 2) — Chọn thư mục mô hình ở ổ đĩa khác (Setup & Dashboard AISettings)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__LIVA_SETUP__;
    configDataRef.value = {
      ai: {
        provider: 'local',
        localModelsDir: 'C:\\Users\\Demo\\AppData\\Local\\com.liva.cognitive-os\\models\\llm',
        routerModel: 'gemma-4-E4B-it-qat-GGUF/gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf',
        expertModel: '',
        mmprojModel: '',
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__LIVA_SETUP__;
  });

  it('AISettings.vue: nút chọn thư mục gọi dialog.open({ directory: true }) và cập nhật #local-models-dir sang ổ đĩa khác', async () => {
    const wrapper = mount(AISettings);
    await flushPromises();

    const dirBtn = wrapper.get('[data-testid="local-models-dir-picker-btn"]');
    const dirInput = wrapper.get('#local-models-dir');

    // 1. Chọn chuỗi đường dẫn ổ E:
    dialogOpenMock.mockResolvedValueOnce('E:\\liva-data\\llm');
    await dirBtn.trigger('click');
    await flushPromises();

    expect(dialogOpenMock).toHaveBeenCalledWith(
      expect.objectContaining({ directory: true, multiple: false }),
    );
    expect((dirInput.element as HTMLInputElement).value).toBe('E:\\liva-data\\llm');

    // 2. Chọn dạng mảng (một số phiên bản plugin-dialog trả string[])
    dialogOpenMock.mockResolvedValueOnce(['D:\\AI_Models']);
    await dirBtn.trigger('click');
    await flushPromises();
    expect((dirInput.element as HTMLInputElement).value).toBe('D:\\AI_Models');

    // 3. Huỷ hộp thoại -> giữ nguyên giá trị cũ
    dialogOpenMock.mockResolvedValueOnce(null);
    await dirBtn.trigger('click');
    await flushPromises();
    expect((dirInput.element as HTMLInputElement).value).toBe('D:\\AI_Models');

    // 4. Ngoài Tauri (dialog reject) -> hiện thông báo thân thiện, không văng lỗi
    dialogOpenMock.mockRejectedValueOnce(new Error('dialog unavailable'));
    await dirBtn.trigger('click');
    await flushPromises();
    expect(toastMock.info).toHaveBeenCalledTimes(1);

    wrapper.unmount();
  });

  it('setup.html + setup.js: có nút #chon-thu-muc, dùng dialog + setup:set_models_dir khi lõi hỗ trợ, và lùi sạch sang open_dashboard khi lõi chưa mở quyền', async () => {
    // Trường hợp A: Lõi đã mở dialog.open + setup:set_models_dir (sẵn sàng cho thẻ con Rust Mac)
    let statusCalls = 0;
    const invokeDirect = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'native_ipc_call' && args?.command === 'setup:status') {
        statusCalls += 1;
        return {
          profile: 'minimal',
          blocking: statusCalls === 1,
          profiles: [
            {
              id: 'minimal',
              totalBytes: 5_000_000_000,
              missingBytes: statusCalls === 1 ? 5_000_000_000 : 0,
              downloadableFiles: 10,
              missingDownloadableFiles: statusCalls === 1 ? 10 : 0,
              manualFiles: 0,
            },
          ],
          groups: [{ key: 'chat', name: 'Chat (LLM router)', required: true, ready: statusCalls > 1, broken: 'no model loaded' }],
          missing: statusCalls === 1 ? [{ group: 'chat', dest: 'gemma.gguf', bytes: 4_000_000_000, downloadable: true }] : [],
          disk: { enough: true, resourceFreeBytes: 60 * 1024 ** 3 },
        };
      }
      if (cmd === 'native_ipc_call' && args?.command === 'setup:set_models_dir') {
        return { ok: true, llmDir: (args.payload as { llmDir?: string })?.llmDir };
      }
      if (cmd === 'native_ipc_call' && args?.command === 'setup:paths') {
        return { resourceRoot: 'C:\\res', llmDir: 'E:\\AI_Models', dataDir: 'C:\\data', configFile: 'C:\\cfg' };
      }
      return {};
    });
    const dialogOpenSetup = vi.fn().mockResolvedValueOnce('E:\\AI_Models');

    await mountSetupDom({
      core: { invoke: invokeDirect },
      dialog: { open: dialogOpenSetup },
      event: { listen: vi.fn().mockResolvedValue(() => {}) },
      window: { getCurrentWindow: () => ({ close: vi.fn() }) },
    });

    const pickBtn = document.getElementById('chon-thu-muc') as HTMLButtonElement;
    expect(pickBtn).not.toBeNull();
    pickBtn.click();
    await flushMicrotasks();

    expect(dialogOpenSetup).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));
    expect(invokeDirect).toHaveBeenCalledWith('native_ipc_call', {
      command: 'setup:set_models_dir',
      payload: { llmDir: 'E:\\AI_Models' },
    });
    expect(statusCalls).toBe(2);
    expect(document.getElementById('thongbao-thumuc')?.hidden).toBe(false);
    expect(document.getElementById('thongbao-thumuc')?.textContent).toContain('E:\\AI_Models');

    // Trường hợp B: Cửa sổ Setup hiện tại chưa có dialog plugin -> mở Dashboard + hiện hướng dẫn rõ ràng
    const invokeFallback = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'native_ipc_call' && args?.command === 'setup:status') {
        return {
          profile: 'minimal',
          blocking: true,
          profiles: [
            {
              id: 'minimal',
              totalBytes: 5_000_000_000,
              missingBytes: 5_000_000_000,
              downloadableFiles: 10,
              missingDownloadableFiles: 10,
              manualFiles: 0,
            },
          ],
          groups: [],
          missing: [{ group: 'chat', dest: 'gemma.gguf', bytes: 4_000_000_000, downloadable: true }],
          disk: { enough: true },
        };
      }
      return {};
    });

    await mountSetupDom({
      core: { invoke: invokeFallback },
      event: { listen: vi.fn().mockResolvedValue(() => {}) },
      window: { getCurrentWindow: () => ({ close: vi.fn() }) },
    });

    (document.getElementById('chon-thu-muc') as HTMLButtonElement).click();
    await flushMicrotasks();

    expect(invokeFallback).toHaveBeenCalledWith('open_dashboard');
    const notice = document.getElementById('thongbao-thumuc') as HTMLElement;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('Cài đặt Lyra');
    expect(notice.textContent).toContain('Thư mục chứa model');
  });
});

describe('K186 (Lỗi 3 & 4) — Sạch tên "LIVA", hết tiếng Việt không dấu & hết thuật ngữ dev trên màn Chuẩn bị lần đầu', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__LIVA_SETUP__;
  });

  it('nạp nguyên toàn bộ nhóm từ data/models-manifest.json thật: 0 chữ LIVA, 0 chuỗi không dấu, 0 thuật ngữ dev và thoát HTML an toàn', async () => {
    const manifestGroups = Object.entries(MANIFEST_JSON.groups).map(([key, g]) => ({
      key,
      name: g.name,
      required: Boolean(g.required),
      ready: false,
      broken: g.broken ?? '',
    }));

    // Bổ sung 1 nhóm lạ có HTML độc hại để kiểm tra thoát HTML (chống XSS)
    manifestGroups.push({
      key: 'custom-xss',
      name: 'Nhóm thử <img src=x onerror=alert(1)>',
      required: false,
      ready: false,
      broken: 'LIVA gặp lỗi <script>alert(1)</script> log WARN "Bo nho dai han TAT" lúc boot',
    });

    const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'native_ipc_call' && args?.command === 'setup:status') {
        return {
          profile: 'minimal',
          blocking: true,
          profiles: [
            {
              id: 'minimal',
              totalBytes: 5_560_144_233,
              missingBytes: 5_560_144_233,
              downloadableFiles: 13,
              missingDownloadableFiles: 13,
              manualFiles: 0,
            },
            {
              id: 'full',
              totalBytes: 9_788_888_547,
              missingBytes: 9_788_888_547,
              downloadableFiles: 34,
              missingDownloadableFiles: 34,
              manualFiles: 4,
            },
          ],
          groups: manifestGroups,
          missing: [{ group: 'chat', dest: 'gemma.gguf', bytes: 4_215_695_776, downloadable: true }],
          disk: { enough: true, resourceFreeBytes: 50 * 1024 ** 3 },
        };
      }
      if (cmd === 'native_ipc_call' && args?.command === 'setup:paths') {
        return {
          resourceRoot: 'C:\\Users\\Demo\\AppData\\Local\\com.liva.cognitive-os',
          llmDir: 'C:\\Users\\Demo\\AppData\\Local\\com.liva.cognitive-os\\models\\llm',
          dataDir: 'C:\\Users\\Demo\\AppData\\Local\\com.liva.cognitive-os\\data',
          configFile: 'C:\\Users\\Demo\\AppData\\Local\\com.liva.cognitive-os\\data\\liva-config.json',
        };
      }
      return {};
    });

    await mountSetupDom({
      core: { invoke },
      event: { listen: vi.fn().mockResolvedValue(() => {}) },
      window: { getCurrentWindow: () => ({ close: vi.fn() }) },
    });

    const visibleUiText = [
      document.querySelector('h1')?.textContent ?? '',
      document.getElementById('mota')?.textContent ?? '',
      document.getElementById('profile-fieldset')?.textContent ?? '',
      document.getElementById('danhsach')?.textContent ?? '',
      document.querySelector('details summary')?.textContent ?? '',
      document.querySelector('details p')?.textContent ?? '',
    ].join('\n');

    // Không còn chuỗi lỗi WIN1 1.0.0 nào lọt ra giao diện
    expect(SETUP_HTML_RAW).toContain('<title>Lyra — Chuẩn bị lần đầu</title>');
    expect(visibleUiText).toContain('Chuẩn bị Lyra');
    expect(visibleUiText).not.toMatch(/\bLIVA\b/);
    expect(visibleUiText).not.toMatch(/Bo nho dai han/i);
    expect(visibleUiText).not.toMatch(/log WARN/i);
    expect(visibleUiText).not.toMatch(/lúc boot/i);
    expect(visibleUiText).not.toMatch(/no model loaded/i);
    expect(visibleUiText).not.toMatch(/voice:stt_/i);
    expect(visibleUiText).not.toMatch(/vision:ask/i);
    expect(visibleUiText).not.toMatch(/LIVA_TTS_VIENEU/i);
    expect(visibleUiText).not.toMatch(/LIVA_WAKE_MODE/i);
    expect(visibleUiText).not.toMatch(/full-duplex/i);
    expect(visibleUiText).not.toMatch(/\bmanifest\b/i);

    // Minh bạch về gói STT hiện tại (Nemotron ở cơ bản, Parakeet ở đầy đủ)
    const profileText = document.getElementById('profile-list')?.textContent ?? '';
    expect(profileText).toContain('Nemotron');
    expect(profileText).toContain('Parakeet');

    // Chống XSS: không sinh thẻ <img> hay <script> thật trong #danhsach
    const danhSach = document.getElementById('danhsach') as HTMLElement;
    expect(danhSach.querySelector('img')).toBeNull();
    expect(danhSach.querySelector('script')).toBeNull();
  });

  it('manifest.json mang thương hiệu Lyra và setup.html/setup.css vẫn tuân thủ CSP tuyệt đối', () => {
    const webManifest = JSON.parse(
      fs.readFileSync(path.join(UI_ROOT, 'public/manifest.json'), 'utf-8'),
    ) as { name: string; short_name: string };
    expect(webManifest.name).toBe('Lyra AI Desktop');
    expect(webManifest.short_name).toBe('Lyra');

    // CSP check cho setup.html & setup.css
    expect(SETUP_HTML_RAW).not.toMatch(/<style(?:\s|>)/i);
    expect(SETUP_HTML_RAW).not.toMatch(/\sstyle\s*=/i);
    expect(SETUP_HTML_RAW).not.toMatch(/<script(?![^>]*\bsrc\s*=)[^>]*>/i);
    expect(SETUP_CSS_RAW).toContain('.thongbao-thumuc');
  });
});
