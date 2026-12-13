import { describe, expect, it, vi } from 'vitest';
import type { IPlatformAdapter } from '../../src/platform/IPlatformAdapter';
import { encodePcm16MonoWav } from '../../src/utils/wavEncode';
import {
  useVieneuClone,
  type VieNeuVoiceEntry,
} from '../../src/components/dashboard/voice/useVieneuClone';

function makePlatform(invokeImpl: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): IPlatformAdapter {
  return {
    type: 'tauri',
    invokeBackend: vi.fn(invokeImpl),
    listenEvent: vi.fn().mockResolvedValue(() => {}),
    emitEvent: vi.fn().mockResolvedValue(undefined),
    closeWindow: vi.fn().mockResolvedValue(undefined),
    minimizeWindow: vi.fn().mockResolvedValue(undefined),
    maximizeWindow: vi.fn().mockResolvedValue(undefined),
    startDragging: vi.fn().mockResolvedValue(undefined),
    setIgnoreCursorEvents: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    getAppVersion: vi.fn().mockResolvedValue('1.0.0'),
  } as unknown as IPlatformAdapter;
}

function makeValidWav(): Uint8Array {
  const samples = new Float32Array(16000 * 2);
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.25;
  }
  return encodePcm16MonoWav(samples, 16000);
}

describe('K137 useVieneuClone — các nhánh lỗi, phân tích trạng thái và phản hồi backend', () => {
  it('trích xuất thông điệp lỗi từ object.error, object.message và fallback khi rỗng', async () => {
    const errorsToThrow: unknown[] = [
      { error: '  Lỗi từ trường error  ' },
      { error: '   ', message: '  Lỗi từ trường message  ' },
      { error: 123, message: '   ' },
      null,
    ];
    let idx = 0;
    const platform = makePlatform(async () => {
      const next = errorsToThrow[idx++];
      throw next;
    });

    const clone = useVieneuClone(platform);

    expect(await clone.selectVoice('Binh')).toBe(false);
    expect(clone.error.value).toBe('Lỗi từ trường error');
    expect(clone.switching.value).toBe(false);

    expect(await clone.selectVoice('Binh')).toBe(false);
    expect(clone.error.value).toBe('Lỗi từ trường message');

    expect(await clone.selectVoice('Binh')).toBe(false);
    expect(clone.error.value).toBe('Lỗi không xác định từ lõi LIVA.');

    expect(await clone.selectVoice('Binh')).toBe(false);
    expect(clone.error.value).toBe('Lỗi không xác định từ lõi LIVA.');
  });

  it('applyCatalogState và parseCloneModels xử lý null/array, clone_models hỏng, missing không phải mảng và notice applied', async () => {
    const responses: unknown[] = [
      null,
      [],
      {
        voices: [],
        clone_models: null,
        applied: '   ',
      },
      {
        clone_models: { ready: 'yes', core_ready: true },
        applied: 'Đã chuyển giọng Bình',
      },
      {
        enabled: true,
        current: 'Binh',
        clone_models: { ready: true, core_ready: true, denoiser_ready: 1, missing: 'not-an-array' },
        error: '   ', // khoảng trắng không được coi là lỗi IPC
      },
    ];
    let idx = 0;
    const platform = makePlatform(async () => responses[idx++]);
    const clone = useVieneuClone(platform);

    expect(await clone.refreshVoices()).toBe(true);
    expect(clone.hasLoadedList.value).toBe(false);

    expect(await clone.refreshVoices()).toBe(true);
    expect(clone.hasLoadedList.value).toBe(false);

    expect(await clone.refreshVoices()).toBe(true);
    expect(clone.hasLoadedList.value).toBe(true);
    expect(clone.cloneModels.value).toBeNull();
    expect(clone.notice.value).toBeNull();

    expect(await clone.refreshVoices()).toBe(true);
    expect(clone.cloneModels.value).toBeNull();
    expect(clone.notice.value).toBe('Đã chuyển giọng Bình');

    expect(await clone.setEnabled(true)).toBe(true);
    expect(clone.enabled.value).toBe(true);
    expect(clone.current.value).toBe('Binh');
    expect(clone.cloneModels.value).toEqual({
      ready: true,
      core_ready: true,
      denoiser_ready: true,
      missing: [],
    });
    expect(clone.switching.value).toBe(false);
    expect(platform.invokeBackend).toHaveBeenLastCalledWith('native_ipc_call', {
      command: 'voice:set_vieneu_voice',
      payload: { enabled: true },
    });
  });

  it('enrollVoice xử lý success=false, description undefined và fallback khi backend không trả field voice', async () => {
    const wav = makeValidWav();
    const responses: unknown[] = [
      { success: false, message: 'Mẫu giọng bị từ chối' },
      {
        success: true,
        enabled: true,
        current: 'Giong Moi',
        voices: [
          {
            name: 'Giong Moi',
            description: '',
            gender: '',
            region: '',
            style: 'tu_nhien',
            is_default: false,
            source: 'custom',
          } satisfies VieNeuVoiceEntry,
        ],
      },
    ];
    let idx = 0;
    const platform = makePlatform(async () => responses[idx++]);
    const clone = useVieneuClone(platform);

    const rejected = await clone.enrollVoice({
      name: '  Giong Moi  ',
      wavBytes: wav,
      consentConfirmed: true,
      denoise: false,
    });
    expect(rejected).toBeNull();
    expect(clone.error.value).toBe('Mẫu giọng bị từ chối');
    expect(clone.enrolling.value).toBe(false);
    expect(clone.lastEnrolledVoice.value).toBeNull();

    const created = await clone.enrollVoice({
      name: '  Giong Moi  ',
      wavBytes: wav,
      consentConfirmed: true,
      denoise: true,
    });
    expect(created).toEqual({
      name: 'Giong Moi',
      description: '',
      gender: '',
      region: '',
      style: 'tu_nhien',
      is_default: false,
      source: 'custom',
    });
    expect(clone.lastEnrolledVoice.value).toEqual(created);
    expect(clone.notice.value).toContain('Giong Moi');
    expect(clone.enrolling.value).toBe(false);
  });

  it('deleteCustomVoice xử lý success=false và xoá lastEnrolledVoice khi trùng tên vừa tạo', async () => {
    const wav = makeValidWav();
    const platform = makePlatform(async (_cmd, args) => {
      const command = args?.command;
      if (command === 'voice:enroll_vieneu_voice') {
        return {
          success: true,
          voices: [
            {
              name: 'Giong Rieng',
              description: 'mo ta',
              gender: '',
              region: '',
              style: 'tu_nhien',
              is_default: false,
              source: 'custom',
            },
          ],
        };
      }
      if (command === 'voice:delete_vieneu_voice') {
        const payload = args?.payload as { name?: string } | undefined;
        if (payload?.name === 'Giong Loi') {
          return { success: false, message: 'Không tìm thấy giọng cần xoá' };
        }
        return { success: true, voices: [], current: null };
      }
      return {};
    });

    const clone = useVieneuClone(platform);
    const created = await clone.enrollVoice({
      name: 'Giong Rieng',
      description: 'mo ta',
      wavBytes: wav,
      consentConfirmed: true,
      denoise: false,
    });
    expect(created?.name).toBe('Giong Rieng');
    expect(clone.lastEnrolledVoice.value?.name).toBe('Giong Rieng');

    expect(await clone.deleteCustomVoice('Giong Loi')).toBe(false);
    expect(clone.error.value).toBe('Không tìm thấy giọng cần xoá');
    expect(clone.lastEnrolledVoice.value?.name).toBe('Giong Rieng');
    expect(clone.deletingName.value).toBeNull();

    expect(await clone.deleteCustomVoice('Giong Rieng')).toBe(true);
    expect(clone.lastEnrolledVoice.value).toBeNull();
    expect(clone.notice.value).toContain('Giong Rieng');
    expect(clone.deletingName.value).toBeNull();
  });
});
