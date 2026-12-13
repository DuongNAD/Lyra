import { describe, expect, it, vi } from 'vitest';
import {
  CUP_MIC_RESAMPLER_CHUNK_SAMPLES,
  CUP_MIC_RESAMPLER_TARGET_RATE,
  StreamingPcm16Resampler,
  designBlackmanLowPassKernel,
  quantizePcm16Sample,
} from '../../src/cup/cupMicResampler';
import {
  CUP_MIC_WORKLET_PROCESSOR_NAME,
  CupMicWorkletCore,
  type AudioWorkletProcessorBaseLike,
  type CupMicWorkletPcmMessage,
  type CupMicWorkletPortLike,
  type WorkletGlobalScopeLike,
  registerCupMicWorkletProcessor,
} from '../../src/cup/cupMicWorklet';

/** Tạo sóng sin đơn tần độ dài `sampleCount` ở tần số lấy mẫu `sampleRate`. */
function makeSineWave(
  freqHz: number,
  sampleRate: number,
  sampleCount: number,
  amplitude = 0.8,
): Float32Array {
  const out = new Float32Array(sampleCount);
  const step = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < sampleCount; i += 1) {
    out[i] = Math.sin(step * i) * amplitude;
  }
  return out;
}

/** Đo biên độ phổ (DFT đơn điểm / Goertzel) tại `targetFreqHz` trên đoạn tín hiệu ổn định (bỏ qua quá độ đầu). */
function measureToneAmplitude(
  samples: Int16Array,
  sampleRate: number,
  targetFreqHz: number,
  skipSamples = 64,
): number {
  const start = Math.min(skipSamples, samples.length);
  const count = samples.length - start;
  if (count <= 0) return 0;
  let re = 0;
  let im = 0;
  const omega = (2 * Math.PI * targetFreqHz) / sampleRate;
  for (let i = 0; i < count; i += 1) {
    const v = samples[start + i] / 32768;
    const angle = omega * i;
    re += v * Math.cos(angle);
    im -= v * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / count;
}

function toDb(amplitude: number, referenceAmplitude: number): number {
  const ratio = Math.max(amplitude, 1e-9) / Math.max(referenceAmplitude, 1e-9);
  return 20 * Math.log10(ratio);
}

/** Đo RMS trên đoạn tín hiệu ổn định (bỏ qua quá độ đầu). */
function measureRms(samples: Int16Array, skipSamples = 64): number {
  const start = Math.min(skipSamples, samples.length);
  const count = samples.length - start;
  if (count <= 0) return 0;
  let sumSq = 0;
  for (let i = start; i < samples.length; i += 1) {
    const v = samples[i] / 32768;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / count);
}

describe('cupMicResampler.ts (K150 / K145-1 — DSP lọc chống chồng phổ & đóng khung PCM 16 kHz)', () => {
  it('quantizePcm16Sample kẹp biên độ [-32768, 32767] và xử lý NaN/Infinity an toàn', () => {
    expect(quantizePcm16Sample(0)).toBe(0);
    expect(quantizePcm16Sample(0.5)).toBe(Math.round(0.5 * 32767));
    expect(quantizePcm16Sample(-0.5)).toBe(Math.round(-0.5 * 32768));
    expect(quantizePcm16Sample(2.5)).toBe(32767);
    expect(quantizePcm16Sample(-2.5)).toBe(-32768);
    expect(quantizePcm16Sample(Number.NaN)).toBe(0);
    expect(quantizePcm16Sample(Number.POSITIVE_INFINITY)).toBe(0);
    expect(quantizePcm16Sample(Number.NEGATIVE_INFINITY)).toBe(0);
  });

  it('designBlackmanLowPassKernel đối xứng và có tổng hệ số bằng 1 (độ lợi DC 0 dB)', () => {
    const k = designBlackmanLowPassKernel(24, 0.425 / 3);
    expect(k.length).toBe(49);
    let sum = 0;
    for (let i = 0; i < k.length; i += 1) {
      sum += k[i];
      expect(k[i]).toBeCloseTo(k[k.length - 1 - i], 6);
    }
    expect(sum).toBeCloseTo(1.0, 5);
  });

  it('từ chối tham số khởi tạo không hợp lệ', () => {
    expect(() => new StreamingPcm16Resampler({ inputSampleRate: 0 })).toThrow(RangeError);
    expect(() => new StreamingPcm16Resampler({ inputSampleRate: Number.NaN })).toThrow(RangeError);
    expect(
      () => new StreamingPcm16Resampler({ inputSampleRate: 48_000, targetSampleRate: -1 }),
    ).toThrow(RangeError);
    expect(
      () => new StreamingPcm16Resampler({ inputSampleRate: 48_000, chunkSamples: 0 }),
    ).toThrow(RangeError);
    expect(
      () => new StreamingPcm16Resampler({ inputSampleRate: 48_000, chunkSamples: 12.5 }),
    ).toThrow(RangeError);
  });

  it('dập thành phần chồng phổ 12 kHz và 15 kHz (>= 45 dB) ở 48 kHz -> 16 kHz', () => {
    const resampler12k = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    expect(resampler12k.getMode()).toBe('integer-decimation');
    expect(resampler12k.getFirKernel().length).toBe(49);

    const amp = 0.8;
    // 12 kHz @ 48 kHz sẽ gập về 4 kHz ở 16 kHz nếu không có lọc chống chồng phổ
    const tone12k = makeSineWave(12_000, 48_000, 9_600, amp);
    const out12k = resampler12k.processSamples(tone12k);
    expect(out12k.length).toBe(3_200);
    const alias4kAmp = measureToneAmplitude(out12k, 16_000, 4_000);
    const atten12kDb = toDb(alias4kAmp, amp);
    expect(atten12kDb).toBeLessThan(-45);

    // 15 kHz @ 48 kHz sẽ gập về 1 kHz ở 16 kHz nếu không lọc
    const resampler15k = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    const tone15k = makeSineWave(15_000, 48_000, 9_600, amp);
    const out15k = resampler15k.processSamples(tone15k);
    const alias1kAmp = measureToneAmplitude(out15k, 16_000, 1_000);
    const atten15kDb = toDb(alias1kAmp, amp);
    expect(atten15kDb).toBeLessThan(-45);
    // Toàn bộ năng lượng đầu ra gần như bằng 0 (chỉ còn nhiễu lượng tử i16)
    expect(measureRms(out15k)).toBeLessThan(0.002);
  });

  it('bảo toàn biên độ dải thoại (440 Hz, 1 kHz, 3,4 kHz) trong ±0,5 dB ở cả 48 kHz và 44,1 kHz', () => {
    const amp = 0.7;
    for (const inputRate of [48_000, 44_100]) {
      for (const freq of [440, 1_000, 3_400]) {
        const resampler = new StreamingPcm16Resampler({ inputSampleRate: inputRate });
        const input = makeSineWave(freq, inputRate, inputRate / 2, amp); // 0,5 giây
        const out = resampler.processSamples(input);
        const measured = measureToneAmplitude(out, 16_000, freq, 128);
        const gainDb = toDb(measured, amp);
        expect(Math.abs(gainDb)).toBeLessThan(0.5);
      }
    }
  });

  it('dập chồng phổ 12 kHz (>= 45 dB) ở nhánh tỉ lệ không nguyên 44,1 kHz -> 16 kHz và hỗ trợ 96 kHz -> 16 kHz', () => {
    const amp = 0.8;
    const res441 = new StreamingPcm16Resampler({ inputSampleRate: 44_100 });
    expect(res441.getMode()).toBe('arbitrary-sinc');
    const in441 = makeSineWave(12_000, 44_100, 22_050, amp);
    const out441 = res441.processSamples(in441);
    expect(out441.length).toBe(8_000);
    const alias441Db = toDb(measureToneAmplitude(out441, 16_000, 4_000, 128), amp);
    expect(alias441Db).toBeLessThan(-45);

    const res96 = new StreamingPcm16Resampler({ inputSampleRate: 96_000 });
    expect(res96.getMode()).toBe('integer-decimation');
    const in96 = makeSineWave(1_000, 96_000, 9_600, amp);
    const out96 = res96.processSamples(in96);
    expect(out96.length).toBe(1_600);
    expect(Math.abs(toDb(measureToneAmplitude(out96, 16_000, 1_000, 128), amp))).toBeLessThan(0.5);
  });

  it('liên tục hoàn hảo qua 375 quantum 128 mẫu (48 000 mẫu -> đúng 16 000 mẫu, 0 rơi mẫu, 0 vết nhảy pha)', () => {
    const totalIn = 48_000;
    const quantum = 128;
    const fullSignal = makeSineWave(1_000, 48_000, totalIn, 0.75);

    // Chạy 1 lần nguyên khối làm mốc đối chiếu
    const refResampler = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    const refOut = refResampler.processSamples(fullSignal);

    // Chạy từng khối 128 mẫu giống AudioWorklet thật
    const streamResampler = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    const frames: Int16Array[] = [];
    for (let offset = 0; offset < totalIn; offset += quantum) {
      const slice = fullSignal.subarray(offset, offset + quantum);
      frames.push(...streamResampler.pushFrames(slice));
    }

    // 16 000 / 320 = đúng 50 khung trọn vẹn, 0 mẫu dư, 0 mẫu rơi
    expect(frames).toHaveLength(50);
    expect(streamResampler.getPendingSampleCount()).toBe(0);

    const joined = new Int16Array(frames.length * CUP_MIC_RESAMPLER_CHUNK_SAMPLES);
    for (let i = 0; i < frames.length; i += 1) {
      expect(frames[i].length).toBe(CUP_MIC_RESAMPLER_CHUNK_SAMPLES);
      joined.set(frames[i], i * CUP_MIC_RESAMPLER_CHUNK_SAMPLES);
    }

    // Khớp từng mẫu một giữa streaming 128-sample với chạy nguyên khối (0 sai lệch ranh giới)
    expect(joined.length).toBe(16_000);
    expect(refOut.length).toBe(16_000);
    for (let i = 0; i < joined.length; i += 1) {
      expect(joined[i]).toBe(refOut[i]);
    }
  });

  it('hỗ trợ nhánh passthrough 16 kHz, khối rất nhỏ (< M), NaN trong luồng và reset()', () => {
    const pass = new StreamingPcm16Resampler({ inputSampleRate: 16_000 });
    expect(pass.getMode()).toBe('passthrough');
    expect(pass.getInputSampleRate()).toBe(16_000);
    expect(pass.getTargetSampleRate()).toBe(CUP_MIC_RESAMPLER_TARGET_RATE);
    expect(pass.getChunkSamples()).toBe(CUP_MIC_RESAMPLER_CHUNK_SAMPLES);
    expect(pass.pushFrames(new Float32Array(0))).toEqual([]);

    const outPass = pass.processSamples(new Float32Array([0.5, -0.5, Number.NaN, 1.5]));
    expect(Array.from(outPass)).toEqual([16384, -16384, 0, 32767]);

    // Khối 1 mẫu @ 48 kHz: mẫu 0 xuất 1 mẫu, mẫu 1 & 2 chưa tới pha nên trả rỗng, mẫu 3 xuất tiếp
    const tiny = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    expect(tiny.processSamples(new Float32Array([0.5])).length).toBe(1);
    expect(tiny.processSamples(new Float32Array([Number.NaN])).length).toBe(0);
    expect(tiny.processSamples(new Float32Array([0.2])).length).toBe(0);
    expect(tiny.processSamples(new Float32Array([0.2])).length).toBe(1);

    // Đẩy khối lớn > 1024 mẫu để kiểm tra mở rộng workBuf tự động + reset()
    const big = new StreamingPcm16Resampler({ inputSampleRate: 48_000 });
    const framesBefore = big.pushFrames(new Float32Array(1_500).fill(0.1));
    expect(framesBefore).toHaveLength(1); // 500 mẫu ra -> 1 khung 320 + 180 dư
    expect(big.getPendingSampleCount()).toBe(180);
    big.reset();
    expect(big.getPendingSampleCount()).toBe(0);
  });
});

describe('cupMicWorklet.ts (K150 / K145-1 — AudioWorkletProcessor core & đăng ký an toàn)', () => {
  it('CupMicWorkletCore đóng khung 320 mẫu qua Transferable ArrayBuffer và dừng sạch khi nhận stop', () => {
    const posted: Array<{ msg: CupMicWorkletPcmMessage; transfer?: Transferable[] }> = [];
    const port: CupMicWorkletPortLike = {
      onmessage: null,
      postMessage: vi.fn((msg: unknown, transfer?: Transferable[]) => {
        posted.push({ msg: msg as CupMicWorkletPcmMessage, transfer });
      }),
    };

    const core = new CupMicWorkletCore(48_000, port);
    expect(core.getInputSampleRate()).toBe(48_000);
    expect(core.getTargetSampleRate()).toBe(16_000);
    expect(core.getChunkSamples()).toBe(320);
    expect(core.isStopped()).toBe(false);

    // Input rỗng vẫn giữ processor sống, không postMessage
    expect(core.process([])).toBe(true);
    expect(core.process([[new Float32Array(0)]])).toBe(true);
    expect(posted).toHaveLength(0);

    // Đẩy 960 mẫu @ 48 kHz qua các quantum 128 mẫu (7 * 128 = 896 + 64 = 960 -> đúng 1 khung 320 mẫu)
    const wave = makeSineWave(1_000, 48_000, 960, 0.5);
    for (let offset = 0; offset < 960; offset += 128) {
      const quantum = wave.subarray(offset, Math.min(offset + 128, 960));
      expect(core.process([[quantum]])).toBe(true);
    }

    expect(posted).toHaveLength(1);
    expect(posted[0].msg.type).toBe('pcm');
    expect(posted[0].msg.sampleCount).toBe(320);
    expect(posted[0].msg.buffer.byteLength).toBe(640);
    expect(posted[0].transfer).toEqual([posted[0].msg.buffer]);

    // Tin lạ bị bỏ qua an toàn; tin `reset` xoá phần dư mà không dừng
    port.onmessage?.({ data: null });
    port.onmessage?.({ data: { type: 'unknown' } });
    expect(core.isStopped()).toBe(false);
    port.onmessage?.({ data: { type: 'reset' } });
    expect(core.isStopped()).toBe(false);

    // Tin `stop` khiến lần `process()` tiếp theo trả `false` và không gửi thêm khung nào
    port.onmessage?.({ data: { type: 'stop' } });
    expect(core.isStopped()).toBe(true);
    expect(core.process([[makeSineWave(1_000, 48_000, 960, 0.5)]])).toBe(false);
    expect(posted).toHaveLength(1);
  });

  it('registerCupMicWorkletProcessor trả false trong Node/jsdom và đăng ký đúng trong AudioWorkletGlobalScope giả lập', () => {
    // Môi trường jsdom không có registerProcessor -> trả false an toàn
    expect(registerCupMicWorkletProcessor({})).toBe(false);

    // Giả lập AudioWorkletGlobalScope thật
    let registeredName = '';
    let RegisteredCtor: WorkletGlobalScopeLike['AudioWorkletProcessor'] | null = null;
    const posted: unknown[] = [];

    class FakeAudioWorkletProcessor implements AudioWorkletProcessorBaseLike {
      readonly port: CupMicWorkletPortLike = {
        onmessage: null,
        postMessage: (msg: unknown) => {
          posted.push(msg);
        },
      };
    }

    const fakeScope: WorkletGlobalScopeLike = {
      sampleRate: 48_000,
      AudioWorkletProcessor: FakeAudioWorkletProcessor,
      registerProcessor: (name, ctor) => {
        registeredName = name;
        RegisteredCtor = ctor;
      },
    };

    expect(registerCupMicWorkletProcessor(fakeScope)).toBe(true);
    expect(registeredName).toBe(CUP_MIC_WORKLET_PROCESSOR_NAME);
    expect(RegisteredCtor).not.toBeNull();

    const instance = new RegisteredCtor!({
      processorOptions: { targetSampleRate: 16_000, chunkSamples: 160 },
    }) as AudioWorkletProcessorBaseLike & {
      process(inputs: ReadonlyArray<ReadonlyArray<Float32Array>>): boolean;
    };

    // 480 mẫu @ 48 kHz -> đúng 160 mẫu @ 16 kHz -> 1 khung
    expect(instance.process([[makeSineWave(1_000, 48_000, 480, 0.6)]])).toBe(true);
    expect(posted).toHaveLength(1);
    expect((posted[0] as CupMicWorkletPcmMessage).sampleCount).toBe(160);

    instance.port.onmessage?.({ data: { type: 'stop' } });
    expect(instance.process([[new Float32Array(128)]])).toBe(false);
  });
});
