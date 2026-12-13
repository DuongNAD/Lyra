import { defineComponent } from "vue";
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  useSpeakerPlayback,
  type UseSpeakerPlaybackOptions,
} from "../../src/composables/useSpeakerPlayback";

function buildPcmPayload(turnEpoch: number, sampleRate: number, samples: number[]): Uint8Array {
  const buf = new ArrayBuffer(8 + samples.length * 4);
  const view = new DataView(buf);
  view.setUint32(0, turnEpoch, true);
  view.setUint32(4, sampleRate, true);
  samples.forEach((v, idx) => view.setFloat32(8 + idx * 4, v, true));
  return new Uint8Array(buf);
}

interface FakeSourceNode {
  buffer: AudioBuffer | null;
  onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

interface FakeGainParam {
  value: number;
  setValueAtTime?: ReturnType<typeof vi.fn>;
  linearRampToValueAtTime?: ReturnType<typeof vi.fn>;
  cancelScheduledValues?: ReturnType<typeof vi.fn>;
  setTargetAtTime?: ReturnType<typeof vi.fn>;
}

interface FakeAudioContextOptions {
  initialState?: AudioContextState;
  resumeImpl?: () => Promise<void>;
  createBufferImpl?: (ch: number, len: number, sr: number) => AudioBuffer;
  decodeAudioDataImpl?: (buf: ArrayBuffer) => Promise<AudioBuffer>;
  minimalGainParam?: boolean;
  throwOnSetValueAtTime?: boolean;
  sourceStopBehavior?: "ok" | "throw-timed" | "throw-both";
}

function createFakeAudioContextClass(opts: FakeAudioContextOptions = {}) {
  const instances: Array<{
    state: AudioContextState;
    currentTime: number;
    resume: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    sources: FakeSourceNode[];
    gainParam: FakeGainParam | null;
  }> = [];

  class FakeAudioContext {
    state: AudioContextState = opts.initialState ?? "running";
    currentTime = 1.0;
    destination = { kind: "destination" } as unknown as AudioDestinationNode;
    sources: FakeSourceNode[] = [];
    gainParam: FakeGainParam | null = null;

    resume = vi.fn(async () => {
      if (opts.resumeImpl) {
        await opts.resumeImpl();
      }
      this.state = "running";
    });

    close = vi.fn(async () => {
      this.state = "closed";
    });

    constructor() {
      instances.push(this);
    }

    createGain() {
      const gain: FakeGainParam = opts.minimalGainParam
        ? { value: 1 }
        : {
            value: 1,
            setValueAtTime: vi.fn((val: number) => {
              if (opts.throwOnSetValueAtTime) throw new Error("audio param failed");
              gain.value = val;
            }),
            linearRampToValueAtTime: vi.fn(),
            cancelScheduledValues: vi.fn(),
            setTargetAtTime: vi.fn((val: number) => {
              gain.value = val;
            }),
          };
      this.gainParam = gain;
      return {
        gain,
        context: this,
        connect: vi.fn(),
      };
    }

    createAnalyser() {
      return { connect: vi.fn(), fftSize: 256 };
    }

    createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
      if (opts.createBufferImpl) {
        return opts.createBufferImpl(channels, length, sampleRate);
      }
      return {
        duration: length / sampleRate,
        copyToChannel: vi.fn(),
      } as unknown as AudioBuffer;
    }

    decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer> {
      if (opts.decodeAudioDataImpl) {
        return opts.decodeAudioDataImpl(data);
      }
      return Promise.resolve({ duration: 0.25 } as unknown as AudioBuffer);
    }

    createBufferSource() {
      const src: FakeSourceNode = {
        buffer: null,
        onended: null,
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn((when?: number) => {
          if (opts.sourceStopBehavior === "throw-timed" && when !== undefined) {
            throw new Error("timed stop rejected");
          }
          if (opts.sourceStopBehavior === "throw-both") {
            throw new Error("stop rejected");
          }
        }),
      };
      this.sources.push(src);
      return src;
    }
  }

  return { FakeAudioContext, instances };
}

function mountSpeakerHarness(options: UseSpeakerPlaybackOptions = {}) {
  let api!: ReturnType<typeof useSpeakerPlayback>;
  const Host = defineComponent({
    setup() {
      api = useSpeakerPlayback(options);
      return () => null;
    },
  });
  const wrapper = mount(Host);
  return { wrapper, api };
}

describe("K166 — useSpeakerPlayback.ts nhánh biên (clampGain, webkit fallback, suspended resume, fallback gain/stop, error catch)", () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalWebkitAudioContext = (globalThis as { webkitAudioContext?: typeof AudioContext })
    .webkitAudioContext;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.AudioContext = originalAudioContext;
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext =
      originalWebkitAudioContext;
  });

  it("clampGain kẹp NaN/Infinity/<0/>1 và ensureContext dự phòng sang webkitAudioContext", async () => {
    const { FakeAudioContext, instances } = createFakeAudioContextClass({
      minimalGainParam: true,
    });
    // Gỡ AudioContext chuẩn để buộc rơi vào nhánh webkitAudioContext
    (globalThis as unknown as { AudioContext?: typeof AudioContext }).AudioContext = undefined;
    (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext =
      FakeAudioContext as unknown as typeof AudioContext;

    const { wrapper, api } = mountSpeakerHarness({
      useMasterGain: true,
      initialVolume: Number.NaN,
    });

    // NaN kẹp về mặc định 1.0
    expect(api.getUserVolume()).toBe(1.0);

    // Gọi setUserVolume / setMasterVolume trước khi masterGain được tạo (no-op an toàn ở applyGainTarget)
    api.setUserVolume(-0.4);
    expect(api.getUserVolume()).toBe(0);
    api.setUserVolume(2.8);
    expect(api.getUserVolume()).toBe(1);
    api.setUserVolume(0.6);
    api.setMasterVolume(Number.POSITIVE_INFINITY); // duck kẹp về 1.0

    // Phát 1 chunk để tạo context qua webkitAudioContext và masterGain tối giản (không có setTargetAtTime)
    await api.enqueueSpeakerPayload(buildPcmPayload(1, 24000, [0.1, 0.2, 0.3, 0.4]));
    expect(instances).toHaveLength(1);
    expect(instances[0].gainParam?.value).toBeCloseTo(0.6);

    // Nhánh fallback dòng 443: masterGain.gain không có setTargetAtTime → gán trực tiếp gain.value
    api.setMasterVolume(0.5);
    expect(instances[0].gainParam?.value).toBeCloseTo(0.3);
    api.setMasterVolume(-5);
    expect(instances[0].gainParam?.value).toBe(0);
    api.setMasterVolume(9);
    expect(instances[0].gainParam?.value).toBeCloseTo(0.6);

    wrapper.unmount();
  });

  it("enqueueSpeakerPayload & enqueueEncodedAudio gọi resume() khi suspended, bỏ chunk stale sau flush/stop, và bắt lỗi an toàn", async () => {
    let releaseResume: (() => void) | null = null;
    const { FakeAudioContext, instances } = createFakeAudioContextClass({
      initialState: "suspended",
      resumeImpl: () =>
        new Promise<void>((resolve) => {
          releaseResume = resolve;
        }),
    });
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;

    const { wrapper, api } = mountSpeakerHarness();

    // 1. Khi blocked=true (sau stop(true)), cả PCM và MP3 đều bị bỏ qua ngay
    api.stop(true);
    await api.enqueueSpeakerPayload(buildPcmPayload(1, 24000, [0.1, 0.2]));
    await api.enqueueEncodedAudio(new ArrayBuffer(16));
    expect(instances).toHaveLength(0);

    // 2. Bỏ chặn: chunk PCM gặp suspended → đợi resume(); gọi flush() giữa chừng → chunk stale bị hủy!
    api.unblock();
    const stalePcmPromise = api.enqueueSpeakerPayload(buildPcmPayload(1, 24000, [0.1, 0.2]));
    expect(instances).toHaveLength(1);
    expect(instances[0].resume).toHaveBeenCalledTimes(1);
    api.flush(); // tăng queueEpoch
    releaseResume?.();
    await stalePcmPromise;
    expect(instances[0].sources).toHaveLength(0);

    // 3. Cho context về lại suspended để kiểm nhánh resume() của enqueueEncodedAudio
    instances[0].state = "suspended";
    const mp3Promise = api.enqueueEncodedAudio(new ArrayBuffer(32));
    releaseResume?.();
    await mp3Promise;
    expect(instances[0].resume).toHaveBeenCalledTimes(2);
    expect(instances[0].sources).toHaveLength(1);

    wrapper.unmount();
  });

  it("bắt ngoại lệ Error và non-Error trong createBuffer, decodeAudioData và onChunkEnded", async () => {
    let failMode: "error" | "string" | "ok" = "error";
    const { FakeAudioContext, instances } = createFakeAudioContextClass({
      createBufferImpl: (_ch, len, sr) => {
        if (failMode === "error") throw new Error("buffer alloc failed");
        if (failMode === "string") throw "raw-pcm-error";
        return { duration: len / sr, copyToChannel: vi.fn() } as unknown as AudioBuffer;
      },
      decodeAudioDataImpl: async () => {
        if (failMode === "error") throw new Error("bad mp3");
        if (failMode === "string") throw "raw-mp3-error";
        return { duration: 0.2 } as unknown as AudioBuffer;
      },
    });
    globalThis.AudioContext = FakeAudioContext as unknown as typeof AudioContext;

    const { wrapper, api } = mountSpeakerHarness({
      graceTimeoutMs: 0,
      onChunkEnded: () => {
        throw "non-error-ack-failure";
      },
    });

    // Cả Error và non-Error đều bị nuốt gọn, không làm reject promise
    await expect(
      api.enqueueSpeakerPayload(buildPcmPayload(2, 24000, [0.1, 0.2])),
    ).resolves.toBeUndefined();
    await expect(api.enqueueEncodedAudio(new ArrayBuffer(8))).resolves.toBeUndefined();

    failMode = "string";
    await expect(
      api.enqueueSpeakerPayload(buildPcmPayload(2, 24000, [0.1, 0.2])),
    ).resolves.toBeUndefined();
    await expect(api.enqueueEncodedAudio(new ArrayBuffer(8))).resolves.toBeUndefined();

    // Khi phát thành công và onended bắn với onChunkEnded ném chuỗi (graceTimeoutMs=0, không có onQueueDrained/onPlaybackFinished)
    failMode = "ok";
    await api.enqueueSpeakerPayload(buildPcmPayload(3, 24000, [0.5, 0.5]), { seqId: 7 });
    expect(api.isPlaying()).toBe(true);
    instances[0].sources[0].onended?.();
    expect(api.isPlaying()).toBe(false);
    expect(api.hasActiveSources()).toBe(false);

    wrapper.unmount();
  });

  it("stop() với masterGain dự phòng source.stop() không tham số và khôi phục gain.value khi AudioParam thiếu hoặc ném lỗi", async () => {
    // Ca 1: source.stop(when) ném lỗi → rơi vào fallback source.stop(); gain tối giản không có setValueAtTime → dòng 402
    const minimal = createFakeAudioContextClass({
      minimalGainParam: true,
      sourceStopBehavior: "throw-timed",
    });
    globalThis.AudioContext = minimal.FakeAudioContext as unknown as typeof AudioContext;

    const h1 = mountSpeakerHarness({ useMasterGain: true, initialVolume: 0.75 });
    await h1.api.enqueueSpeakerPayload(buildPcmPayload(1, 24000, [0.2, 0.3]));
    const src1 = minimal.instances[0].sources[0];

    h1.api.stop(false);
    // Đã gọi stop(now+0.015) (ném lỗi) rồi fallback sang stop() không tham số
    expect(src1.stop).toHaveBeenCalledTimes(2);
    expect(src1.stop).toHaveBeenNthCalledWith(2);

    // Đổi gain để kiểm chứng sau 16ms timer sẽ khôi phục trực tiếp qua gain.value (dòng 402)
    minimal.instances[0].gainParam!.value = 0;
    vi.advanceTimersByTime(16);
    expect(minimal.instances[0].gainParam!.value).toBeCloseTo(0.75);
    h1.wrapper.unmount();

    // Ca 2: setValueAtTime ném lỗi trong timeout 16ms → catch dòng 405 gán trực tiếp gain.value = restored,
    // và source.stop() ném ở cả hai lần không làm crash stop()
    const throwing = createFakeAudioContextClass({
      throwOnSetValueAtTime: true,
      sourceStopBehavior: "throw-both",
    });
    globalThis.AudioContext = throwing.FakeAudioContext as unknown as typeof AudioContext;

    const h2 = mountSpeakerHarness({ useMasterGain: true, initialVolume: 0.4 });
    await h2.api.enqueueSpeakerPayload(buildPcmPayload(1, 24000, [0.2, 0.3]));
    throwing.instances[0].gainParam!.value = 0;

    expect(() => h2.api.stop(false)).not.toThrow();
    vi.advanceTimersByTime(16);
    expect(throwing.instances[0].gainParam!.value).toBeCloseTo(0.4);
    h2.wrapper.unmount();
  });
});
