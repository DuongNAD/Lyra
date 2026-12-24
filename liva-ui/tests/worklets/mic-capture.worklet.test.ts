import { beforeAll, describe, expect, it, vi } from "vitest";

type WorkletConstructor = new (options?: {
  processorOptions?: { frameSize?: number };
}) => {
  port: { postMessage: ReturnType<typeof vi.fn> };
  process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

let Processor: WorkletConstructor;

beforeAll(async () => {
  class MockAudioWorkletProcessor {
    port = {
      postMessage: vi.fn(),
    };
  }

  (globalThis as Record<string, unknown>).AudioWorkletProcessor =
    MockAudioWorkletProcessor;
  (globalThis as Record<string, unknown>).registerProcessor = (
    name: string,
    constructor: WorkletConstructor,
  ) => {
    expect(name).toBe("liva-mic-capture");
    Processor = constructor;
  };

  await import("../../src/worklets/mic-capture.worklet.js");
});

describe("liva-mic-capture AudioWorklet", () => {
  it("aggregates two render quanta into one transferable 16 ms frame by default", () => {
    const processor = new Processor({});
    const output = new Float32Array(128);
    output.fill(1);

    for (let quantum = 0; quantum < 2; quantum += 1) {
      const input = new Float32Array(128);
      input.fill(quantum + 1);
      expect(processor.process([[input]], [[output]])).toBe(true);
    }

    expect(processor.port.postMessage).toHaveBeenCalledOnce();
    const [frame, transferList] = processor.port.postMessage.mock.calls[0] as [
      Float32Array,
      ArrayBuffer[],
    ];
    expect(frame).toHaveLength(256);
    expect(Array.from(frame.slice(0, 4))).toEqual([1, 1, 1, 1]);
    expect(Array.from(frame.slice(128, 132))).toEqual([2, 2, 2, 2]);
    expect(transferList).toEqual([frame.buffer]);
    expect(output.every((sample) => sample === 0)).toBe(true);
  });

  it("preserves support for custom frameSize (e.g. 512 samples / 4 render quanta)", () => {
    const processor = new Processor({
      processorOptions: { frameSize: 512 },
    });
    const output = new Float32Array(128);

    for (let quantum = 0; quantum < 4; quantum += 1) {
      const input = new Float32Array(128);
      input.fill(quantum + 1);
      expect(processor.process([[input]], [[output]])).toBe(true);
    }

    expect(processor.port.postMessage).toHaveBeenCalledOnce();
    const [frame] = processor.port.postMessage.mock.calls[0] as [Float32Array];
    expect(frame).toHaveLength(512);
    expect(Array.from(frame.slice(0, 4))).toEqual([1, 1, 1, 1]);
    expect(Array.from(frame.slice(384, 388))).toEqual([4, 4, 4, 4]);
  });

  it("falls back to DEFAULT_FRAME_SIZE (256) on invalid or out-of-range frameSize without hanging (LD32-01)", () => {
    const invalidFrameSizes: unknown[] = [
      0,
      -1,
      -256,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      128.5,
      1_000_000,
      "256",
    ];

    for (const badFrameSize of invalidFrameSizes) {
      const processor = new Processor({
        processorOptions: { frameSize: badFrameSize as number },
      });
      const emitted: Float32Array[] = [];
      processor.port.postMessage = vi.fn((frame: Float32Array) => {
        if (emitted.length >= 4) {
          throw new Error(
            `Infinite loop guard triggered for frameSize=${String(badFrameSize)}`,
          );
        }
        emitted.push(new Float32Array(frame));
      });

      const output = new Float32Array(128).fill(1);
      for (let q = 0; q < 2; q += 1) {
        const input = new Float32Array(128).fill(q + 1);
        expect(processor.process([[input]], [[output]])).toBe(true);
      }

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toHaveLength(256);
      expect(Array.from(emitted[0].slice(0, 2))).toEqual([1, 1]);
      expect(Array.from(emitted[0].slice(128, 130))).toEqual([2, 2]);
    }
  });

  it("silences every channel across all outputs, including when input is absent (LD32-03)", () => {
    const processor = new Processor({});
    const out0Left = new Float32Array(128).fill(0.5);
    const out0Right = new Float32Array(128).fill(0.75);
    const out1Ch0 = new Float32Array(128).fill(-0.25);
    const input = new Float32Array(128).fill(0.1);

    expect(
      processor.process([[input]], [[out0Left, out0Right], [out1Ch0]]),
    ).toBe(true);
    expect(out0Left.every((sample) => sample === 0)).toBe(true);
    expect(out0Right.every((sample) => sample === 0)).toBe(true);
    expect(out1Ch0.every((sample) => sample === 0)).toBe(true);

    // Also silence all channels even if input is missing.
    out0Left.fill(0.2);
    out0Right.fill(0.4);
    out1Ch0.fill(0.6);
    expect(processor.process([], [[out0Left, out0Right], [out1Ch0]])).toBe(true);
    expect(out0Left.every((sample) => sample === 0)).toBe(true);
    expect(out0Right.every((sample) => sample === 0)).toBe(true);
    expect(out1Ch0.every((sample) => sample === 0)).toBe(true);
  });
});
