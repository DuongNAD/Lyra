import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { LYRA_CLIP_KEYS } from '../../src/utils/avatarAnimationRegistry';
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

  it('buồn: bỏ cả nhóm vẫy/chào và nhóm vui, giữ tạm biệt và clip hệ thống', () => {
    const mood = new AvatarMood();
    mood.set('sad');
    for (const name of ['wave', 'wave_hello', 'wave_small', 'greet'] as const) {
      expect(mood.resolveGesture(name)).toBeNull();
    }
    for (const name of ['nod_eager', 'done'] as const) {
      expect(mood.resolveGesture(name)).toBe('nod_small');
    }
    for (const name of ['happy', 'laugh', 'jump', 'hands_on_hips', 'shrug'] as const) {
      expect(mood.resolveGesture(name)).toBeNull();
    }
    expect(mood.resolveGesture('wave_bye')).toBe('nod_small');
    for (const name of ['apologize', 'sad_comfort', 'listen', 'talk_idle', 'shake'] as const) {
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

// Cử chỉ mới thêm vào app phải được xếp loại ở đây: chặn khi buồn (NO_CHEER) hoặc ghi vào danh sách này.
const SAD_OK = `apologize bow come_closer confirm_ask console cover_face cry explain fix_sleeve goodbye head_tilt idle idle_breathe
  listen listen_nod listen_tilt look_around nod nod_agree nod_small notify relief run sad sad_comfort shake shake_no shift_weight
  shy sigh sleep_in sleepy step_back talk talk_count talk_idle talk_open talk_sincere think think_curious thinking tilt_curious
  tuck_hair wake_up walk warm_hands wave_bye yawn fan_hot small_stretch speak_explain stretch nod_yes surprised_react surprised
  idle_sad idle_annoyed idle_look_around idle_sway fidget_blow_hair fidget_neck_roll fidget_check_hand head_shake lean_peek
  lyra_nod_yes point holo_open holo_open_r holo_touch holo_touch_r holo_swipe holo_swipe_r holo_point holo_point_r holo_close
  holo_close_r`.split(/\s+/);

describe('đang buồn: quét mọi cử chỉ', () => {
  const vrma = readdirSync(resolve(process.cwd(), 'public/animations/vrma')).filter((f) => f.endsWith('.vrma'));
  const names = [...new Set([...LYRA_CLIP_KEYS, ...vrma.map((f) => f.slice(0, -5))])];

  it('cử chỉ nào không nằm trong danh sách được phép thì bị chặn hoặc đổi sang cử chỉ được phép', () => {
    const mood = new AvatarMood();
    mood.set('sad');
    const leaked = names.filter((name) => {
      if (SAD_OK.includes(name)) return false;
      const out = mood.resolveGesture(name as never);
      return out !== null && !SAD_OK.includes(out);
    });
    expect(leaked).toEqual([]);
    for (const name of ['clap', 'dance_sway', 'cheer', 'wave_soft'] as const) expect(mood.resolveGesture(name)).toBeNull();
  });
});
