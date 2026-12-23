import { describe, it, expect } from 'vitest';
import { AvatarMood, MOOD_AFTERGLOW_S } from '../../src/utils/avatarMood';

describe('AvatarMood', () => {
  it('giữ cảm xúc, rồi còn dư âm, rồi hết', () => {
    const mood = new AvatarMood();
    mood.set('sad', 4);
    mood.update(3);
    expect(mood.current()).toBe('sad');
    mood.update(2);
    expect(mood.current()).toBeNull();
    expect(mood.lingering()).toBe('sad');
    mood.update(MOOD_AFTERGLOW_S);
    expect(mood.lingering()).toBeNull();
  });

  it('neutral và reset xoá cả dư âm; tên lạ bị bỏ qua', () => {
    const mood = new AvatarMood();
    mood.set('sad', 4);
    mood.set('khong-co');
    expect(mood.current()).toBe('sad');
    mood.set('neutral');
    expect(mood.lingering()).toBeNull();
    mood.set('angry');
    mood.reset();
    expect(mood.lingering()).toBeNull();
  });

  it('buồn: đổi nhóm vẫy/chào sang chào nhỏ, bỏ nhóm vui, giữ tạm biệt và clip hệ thống', () => {
    const mood = new AvatarMood();
    mood.set('sad');
    for (const name of ['wave', 'wave_hello', 'wave_small', 'greet'] as const) {
      expect(mood.resolveGesture(name)).toBe('wave_soft');
    }
    for (const name of ['nod_eager', 'done'] as const) {
      expect(mood.resolveGesture(name)).toBe('nod_small');
    }
    for (const name of ['happy', 'laugh', 'jump', 'hands_on_hips', 'shrug'] as const) {
      expect(mood.resolveGesture(name)).toBeNull();
    }
    for (const name of ['wave_bye', 'wave_soft', 'apologize', 'sad_comfort', 'listen', 'talk_idle', 'shake'] as const) {
      expect(mood.resolveGesture(name)).toBe(name);
    }
  });

  it('các cảm xúc khác chặn đúng phần của mình', () => {
    const mood = new AvatarMood();
    const blocked = (emotion: string, names: Parameters<AvatarMood['resolveGesture']>[0][]) => {
      mood.set(emotion);
      for (const name of names) expect(mood.resolveGesture(name)).toBeNull();
    };
    blocked('angry', ['shy', 'sleepy', 'laugh']);
    mood.set('angry');
    expect(mood.resolveGesture('hands_on_hips')).toBe('hands_on_hips');
    expect(mood.resolveGesture('wave')).toBe('nod_small');
    blocked('happy', ['sad_comfort', 'sleepy', 'hands_on_hips', 'shrug']);
    blocked('surprised', ['sleepy', 'sad_comfort']);
    blocked('relaxed', ['surprised_react', 'hands_on_hips', 'jump']);
  });

  it('lệnh xét cảm xúc đang hiện; cử động vặt, vi biểu cảm, phản ứng bấm xét cả dư âm', () => {
    const mood = new AvatarMood();
    mood.set('sad', 1);
    mood.update(2);
    expect(mood.resolveGesture('wave')).toBe('wave');
    expect(mood.filterFidgets(['wave_small', 'nod_small', 'shrug'])).toEqual(['nod_small']);
    expect(mood.filterMicroExpressions(['happy', 'relaxed', 'surprised'])).toEqual(['relaxed']);
    for (const roll of [0, 0.5, 0.99]) {
      const reaction = mood.pickReaction(() => roll);
      expect(reaction.expression).toBe('relaxed');
      expect(reaction.intensity).toBeLessThanOrEqual(0.35);
    }
    mood.reset();
    expect(mood.pickReaction(() => 0).expression).toBe('happy');
  });
});
