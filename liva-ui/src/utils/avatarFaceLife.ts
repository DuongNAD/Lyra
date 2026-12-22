/**
 * Mặt sống ở lớp chạy thật: cười hơi lệch một bên, mày đi trước khi đổi cảm xúc, mày nhấn theo câu
 * đang nói và vi biểu cảm khi nghe.
 *
 * Chỉ ghi biểu cảm TÁCH RIÊNG (`brow_*`, `happy_mouth*`, `relaxed_mouth`), không đụng 5 preset cảm xúc hay khẩu hình.
 * Model không có tên nào thì tên đó tự bỏ qua. Mọi lựa chọn theo đúng tâm trạng đang có: đang buồn
 * không cười, đang giận chỉ chau mày. Nhịp nào cũng lên nhanh, xuống chậm.
 */
import type { EmotionExpression } from './avatarEmotionLayer';

export interface FaceLifeSink {
  setValue(name: string, weight: number): void;
  getExpression?: (name: string) => unknown;
}

export interface FaceLifeInput {
  /** Cảm xúc đang hiện (hoặc còn dư âm). */
  mood: EmotionExpression | null;
  happyWeight: number;
  speaking: boolean;
  listening: boolean;
  /** Tổng độ mở khẩu hình 0..1. */
  mouthOpen: number;
  /** Đang theo mặt người dùng hoặc clip tự diễn mặt: lớp này nhả ra. */
  paused: boolean;
  /** Tên biểu cảm clip đang giữ: không ghi đè. */
  owned?: ReadonlySet<string> | null;
}

export const FACE_LIFE = {
  smileSkew: 0.22,
  browLead: 0.34,
  emphasisGapS: 1.1,
  emphasisMouth: 0.45,
  listenMinS: 2.4,
  listenMaxS: 5.2,
  /**
   * Cười nghỉ: mặt trung tính của model trông hơi buồn. Dùng `relaxed_mouth` (khép môi, nhếch khoé);
   * `happy_mouth` ở 0,12–0,18 làm hé môi trên model này nên không dùng.
   */
  restSmile: 0.6,
  restSmileSpeaking: 0.2,
} as const;

interface Pulse {
  name: string;
  peak: number;
  attack: number;
  hold: number;
  release: number;
  t: number;
}

const ease = (x: number) => {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
};

function pulseWeight(p: Pulse): number {
  if (p.t < p.attack) return p.peak * ease(p.t / p.attack);
  if (p.t < p.attack + p.hold) return p.peak;
  return p.peak * (1 - ease((p.t - p.attack - p.hold) / p.release));
}

const browOf = (mood: EmotionExpression | null) => `brow_${mood ?? 'surprised'}`;

export function createFaceLife(rng: () => number = Math.random) {
  let pulses: Pulse[] = [];
  const written = new Set<string>();
  let lastMood: EmotionExpression | null = null;
  let sinceEmphasis: number = FACE_LIFE.emphasisGapS;
  let nextListen: number = FACE_LIFE.listenMinS;
  let smileSide: 'L' | 'R' = 'L';
  let smile = 0;
  let rest = 0;

  const add = (name: string, peak: number, attack: number, hold: number, release: number) => {
    pulses.push({ name, peak, attack, hold, release, t: 0 });
  };

  /** Mày nhấn: đôi khi chỉ một bên, người thật không đối xứng tuyệt đối. */
  const brow = (mood: EmotionExpression | null, peak: number) => {
    const roll = rng();
    const side = roll < 0.18 ? '_L' : roll < 0.36 ? '_R' : '';
    // Mày vui/thư giãn không có bản tách hai bên.
    const split = mood !== 'happy' && mood !== 'relaxed';
    add(`${browOf(mood)}${split ? side : ''}`, peak, 0.12, 0.08, 0.55);
  };

  return {
    update(dtS: number, input: FaceLifeInput, sink: FaceLifeSink | null | undefined): void {
      const dt = Number.isFinite(dtS) && dtS > 0 ? Math.min(dtS, 0.1) : 0;
      sinceEmphasis += dt;

      if (input.mood !== lastMood) {
        lastMood = input.mood;
        if (input.mood) add(browOf(input.mood), FACE_LIFE.browLead, 0.14, 0.2, 0.9);
      }

      if (input.speaking && input.mouthOpen > FACE_LIFE.emphasisMouth && sinceEmphasis >= FACE_LIFE.emphasisGapS) {
        sinceEmphasis = -rng() * 1.2;
        brow(input.mood, 0.16 + rng() * 0.2);
      }

      if (input.listening && !input.speaking) {
        nextListen -= dt;
        if (nextListen <= 0) {
          nextListen = FACE_LIFE.listenMinS + rng() * (FACE_LIFE.listenMaxS - FACE_LIFE.listenMinS);
          const low = input.mood === 'sad' || input.mood === 'angry';
          if (!low && rng() < 0.45) add('happy_mouth', 0.1 + rng() * 0.1, 0.35, 0.5, 1.1);
          else brow(input.mood, 0.14 + rng() * 0.16);
        }
      } else {
        nextListen = FACE_LIFE.listenMinS;
      }

      // Nụ cười mới thì chọn lại bên lệch.
      if (smile === 0 && input.happyWeight > 0.05) smileSide = rng() < 0.5 ? 'L' : 'R';
      const target = input.happyWeight > 0.05 ? input.happyWeight : 0;
      smile += (target - smile) * (1 - Math.exp(-dt / (target > smile ? 0.25 : 0.6)));
      if (smile < 0.005 && target === 0) smile = 0;

      // Cười nghỉ chỉ khi trung tính hoặc thư thái; clip giữ mặt thì về 0 rồi lên lại từ từ.
      const calm = !input.paused && (input.mood === null || input.mood === 'relaxed');
      const restSmile = input.speaking ? FACE_LIFE.restSmileSpeaking : FACE_LIFE.restSmile;
      const restTarget = calm ? restSmile : 0;
      rest += (restTarget - rest) * (1 - Math.exp(-dt / (restTarget > rest ? 0.7 : 0.25)));
      if (rest < 0.003 && restTarget === 0) rest = 0;

      const out = new Map<string, number>();
      if (rest > 0) out.set('relaxed_mouth', rest);
      if (smile > 0) out.set(`happy_mouth_${smileSide}`, smile * FACE_LIFE.smileSkew);
      pulses = pulses.filter((p) => (p.t += dt) < p.attack + p.hold + p.release);
      for (const p of pulses) out.set(p.name, Math.max(out.get(p.name) ?? 0, pulseWeight(p)));

      if (!sink) return;
      if (input.paused) {
        out.clear();
        rest = 0;
      }
      const write = (name: string, weight: number) => {
        if (input.owned?.has(name)) return false;
        if (sink.getExpression && !sink.getExpression(name)) return false;
        sink.setValue(name, weight);
        return true;
      };
      for (const name of written) {
        if (!out.has(name)) {
          write(name, 0);
          written.delete(name);
        }
      }
      for (const [name, weight] of out) {
        if (write(name, weight)) written.add(name);
      }
    },
    reset(): void {
      pulses = [];
      written.clear();
      lastMood = null;
      sinceEmphasis = FACE_LIFE.emphasisGapS;
      nextListen = FACE_LIFE.listenMinS;
      smile = 0;
      rest = 0;
    },
  };
}
