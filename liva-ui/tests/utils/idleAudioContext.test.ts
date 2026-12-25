import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vue', () => ({ onUnmounted: vi.fn() }));
vi.mock('../../src/utils/logger', () => ({ logger: { warn: vi.fn() } }));

import { useSpeakerPlayback } from '../../src/composables/useSpeakerPlayback';
import { createIdleSuspender } from '../../src/utils/idleAudioContext';

const IDLE = 5000;

class FakeSource {
  buffer: AudioBuffer | null = null;
  onended: (() => void) | null = null;
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

let sources: FakeSource[] = [];

class FakeContext {
  state: AudioContextState = 'running';
  currentTime = 0;
  destination = {};
  suspend = vi.fn(async () => {
    this.state = 'suspended';
  });
  resume = vi.fn(async () => {
    this.state = 'running';
  });
  close = vi.fn(async () => {
    this.state = 'closed';
  });
  decodeAudioData = vi.fn(async () => ({ duration: 1 }) as AudioBuffer);
  createBufferSource = vi.fn(() => {
    const source = new FakeSource();
    sources.push(source);
    return source;
  });
}

const asCtx = (ctx: FakeContext) => ctx as unknown as AudioContext;

describe('trả loa khi im lặng', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sources = [];
    vi.stubGlobal('AudioContext', FakeContext);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const speak = (p: ReturnType<typeof useSpeakerPlayback>) =>
    p.enqueueEncodedAudio(new ArrayBuffer(8));

  it('không ngắt khi đang nói, ngắt sau khi im đủ lâu, và nói lại được', async () => {
    const p = useSpeakerPlayback({ idleSuspendMs: IDLE });
    await speak(p);
    await vi.advanceTimersByTimeAsync(IDLE * 3);
    expect(p.getContext()!.state).toBe('running');

    sources[0].onended!();
    await vi.advanceTimersByTimeAsync(IDLE - 1);
    expect(p.getContext()!.state).toBe('running');
    await vi.advanceTimersByTimeAsync(1);
    expect(p.getContext()!.state).toBe('suspended');

    await speak(p);
    expect(p.getContext()!.state).toBe('running');
    expect(sources[1].start).toHaveBeenCalledOnce();
  });

  it('trả loa cả khi bị ngắt lời giữa chừng', async () => {
    const p = useSpeakerPlayback({ idleSuspendMs: IDLE });
    await speak(p);
    p.flush();
    await vi.advanceTimersByTimeAsync(IDLE);
    expect(p.getContext()!.state).toBe('suspended');
  });

  it('không đặt idleSuspendMs thì giữ hành vi cũ', async () => {
    const p = useSpeakerPlayback();
    await speak(p);
    sources[0].onended!();
    await vi.advanceTimersByTimeAsync(IDLE * 10);
    expect(p.getContext()!.state).toBe('running');
  });

  it('tiếng tới đúng lúc suspend còn treo thì resume ngay, không bị câm', async () => {
    const ctx = new FakeContext();
    let busy = false;
    let finish!: () => void;
    ctx.suspend = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            ctx.state = 'suspended';
            resolve();
          };
        })
    );
    createIdleSuspender(() => asCtx(ctx), () => busy, IDLE).touch();
    await vi.advanceTimersByTimeAsync(IDLE);
    busy = true;
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(ctx.state).toBe('running');
  });
});
