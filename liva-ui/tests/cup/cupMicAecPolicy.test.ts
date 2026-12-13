import { describe, expect, it } from 'vitest';
import {
  CUP_CAPABILITY_HARDWARE_AEC,
  DEFAULT_CUP_MIC_SAMPLE_RATE,
  buildCupMicAudioConstraints,
  describeCupMicAecMode,
  hasHardwareAecCapability,
} from '../../src/cup/cupMicAecPolicy';
import { isCupControlInbound } from '../../src/cup/CupTransport';

describe('cupMicAecPolicy.ts (K132 / N42 — AEC trình duyệt theo capability hardware_aec)', () => {
  it('hasHardwareAecCapability trả true với các nguồn dương hợp lệ', () => {
    expect(CUP_CAPABILITY_HARDWARE_AEC).toBe('hardware_aec');
    expect(hasHardwareAecCapability(true)).toBe(true);
    expect(hasHardwareAecCapability(['audio_s16le', 'hardware_aec'])).toBe(true);
    expect(hasHardwareAecCapability(['  hardware_aec  '])).toBe(true);
    expect(hasHardwareAecCapability({ hardware_aec: true })).toBe(true);
    expect(
      hasHardwareAecCapability({ capabilities: ['audio_s16le', 'hardware_aec'] }),
    ).toBe(true);
    expect(
      hasHardwareAecCapability({ hardware_aec: null, capabilities: ['hardware_aec'] }),
    ).toBe(true);
  });

  it('hasHardwareAecCapability fail-closed (trả false) khi thiếu, không rõ hoặc bị tắt cứng', () => {
    expect(hasHardwareAecCapability(undefined)).toBe(false);
    expect(hasHardwareAecCapability(null)).toBe(false);
    expect(hasHardwareAecCapability(false)).toBe(false);
    expect(hasHardwareAecCapability([])).toBe(false);
    expect(hasHardwareAecCapability(['audio_s16le', 'presence'])).toBe(false);
    // Không khớp substring hay sai hoa thường
    expect(hasHardwareAecCapability(['no_hardware_aec'])).toBe(false);
    expect(hasHardwareAecCapability(['hardware_aec_v2'])).toBe(false);
    expect(hasHardwareAecCapability(['HARDWARE_AEC'])).toBe(false);
    expect(hasHardwareAecCapability({})).toBe(false);
    expect(hasHardwareAecCapability({ capabilities: null })).toBe(false);
    // Cờ boolean `hardware_aec: false` tường minh phải thắng mảng capabilities cũ (fail-closed)
    expect(
      hasHardwareAecCapability({
        hardware_aec: false,
        capabilities: ['audio_s16le', 'hardware_aec'],
      }),
    ).toBe(false);
  });

  it('buildCupMicAudioConstraints tắt toàn bộ lớp AEC/NS/AGC trình duyệt khi có hardware_aec', () => {
    const constraints = buildCupMicAudioConstraints({
      hardwareAec: ['audio_s16le', 'hardware_aec'],
      // Ngay cả khi caller bật fallback NS/AGC, có DSP phần cứng vẫn phải tắt để tránh chồng lớp
      fallbackNoiseSuppression: true,
      fallbackAutoGainControl: true,
    });
    expect(constraints).toEqual({
      channelCount: 1,
      sampleRate: DEFAULT_CUP_MIC_SAMPLE_RATE,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    });
    expect(describeCupMicAecMode(['hardware_aec'])).toBe('hardware_aec_bypass_browser');
  });

  it('buildCupMicAudioConstraints giữ nguyên hành vi cũ (echoCancellation: true) khi không có hoặc không rõ hardware_aec', () => {
    const defaultConstraints = buildCupMicAudioConstraints();
    expect(defaultConstraints).toEqual({
      channelCount: 1,
      sampleRate: 16_000,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
    });

    const missingCap = buildCupMicAudioConstraints({
      targetSampleRate: 48_000,
      hardwareAec: { capabilities: ['audio_s16le'] },
    });
    expect(missingCap).toEqual({
      channelCount: 1,
      sampleRate: 48_000,
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: false,
    });

    // Sample rate không hợp lệ rơi về 16 000 Hz an toàn
    const badRate = buildCupMicAudioConstraints({
      targetSampleRate: Number.NaN,
      hardwareAec: false,
    });
    expect(badRate.sampleRate).toBe(16_000);
    expect(badRate.echoCancellation).toBe(true);
    expect(describeCupMicAecMode(undefined)).toBe('browser_aec_fallback');
  });

  it('isCupControlInbound chấp nhận status cũ không có hardware_aec/capabilities và từ chối kiểu sai', () => {
    // Tương thích ngược với payload bridge hiện tại (chưa có 2 trường mới)
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        mic_muted: false,
      }),
    ).toBe(true);

    // Chấp nhận status mới có hardware_aec và capabilities hợp lệ
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        hardware_aec: true,
        capabilities: ['audio_s16le', 'hardware_aec'],
      }),
    ).toBe(true);

    // Từ chối sai kiểu dữ liệu
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        hardware_aec: 'true',
      }),
    ).toBe(false);
    expect(
      isCupControlInbound({
        type: 'status',
        connection: 'connected',
        paired: true,
        capabilities: ['hardware_aec', 123],
      }),
    ).toBe(false);
  });
});
