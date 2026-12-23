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
  /** Độ khép mí của lớp chớp nền (chớp tự nhiên, mí theo hướng nhìn); nhịp chớp chậm không được mở mí ra. */
  lidWeight?: number;
  /** Tính cách: nhân vào nụ `smile_soft` lúc nghỉ (1 = mức đã duyệt). */
  restSmile?: number;
  /** Cảm xúc đang hiện (hoặc còn dư âm). */
  mood: EmotionExpression | null;
  happyWeight: number;
  speaking: boolean;
  listening: boolean;
  /** Tổng độ mở khẩu hình 0..1. */
  mouthOpen: number;
  /** Đang theo mặt người dùng hoặc clip tự diễn mặt: lớp này nhả ra. */
  /** Đang chạy cử chỉ (không phải bám mặt người): giữ mức nghỉ cho những kênh clip không mang. */
  holdRest?: boolean;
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
  /** Biểu cảm nhỏ lúc nghỉ, mỗi 6–14 giây. */
  microMinS: 6,
  microMaxS: 14,
  glanceDeg: 13,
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

/**
 * Vẻ thân thiện mặc định `[lúc nghỉ, lúc đang nói]`: mặt trung tính của model trông nghiêm.
 * `happy_mouth` làm hé môi nên không dùng; `relaxed_mouth` nhường khẩu hình nên khi nói phải thấp.
 * Cùng mức với `MAT_NGHI` trong `scripts/avatar-clips/clips.py`.
 */
export const REST_FACE: Readonly<Record<string, readonly [number, number]>> = {
  // Chỉ một trong hai được ghi: `smile_soft` nếu model có, không thì `relaxed_mouth`.
  smile_soft: [0.38, 0.2],
  relaxed_mouth: [0.95, 0.2],
  brow_happy: [0.55, 0.3],
  happy_eye: [0.22, 0.1],
};

type Micro = 'smile' | 'glance' | 'brow' | 'brow_one' | 'slow_blink';

function microPool(mood: EmotionExpression | null): readonly Micro[] {
  if (mood === 'sad' || mood === 'angry') return ['slow_blink', 'glance'];
  if (mood === 'surprised') return ['brow', 'brow_one', 'glance', 'slow_blink'];
  return ['smile', 'glance', 'brow', 'brow_one', 'slow_blink'];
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
  let talk = 0;
  let nextMicro: number = FACE_LIFE.microMinS;
  let lastMicro: Micro | null = null;
  let glance = { t: 9, yaw: 0 };

  const micro = (mood: EmotionExpression | null) => {
    const pool = microPool(mood).filter((m) => m !== lastMicro);
    const pick = pool[Math.floor(rng() * pool.length) % pool.length];
    lastMicro = pick;
    if (pick === 'smile') {
      add('blink_smile', 0.4, 0.35, 0.8, 0.7);
      add('relaxed_mouth', 1, 0.35, 0.8, 0.7);
      add('smile_soft', 0.85, 0.35, 0.8, 0.7);
      add('brow_happy', 1, 0.35, 0.8, 0.7);
    } else if (pick === 'glance') {
      glance = { t: 0, yaw: (rng() < 0.5 ? -1 : 1) * FACE_LIFE.glanceDeg };
    } else if (pick === 'brow') {
      add('brow_surprised', 0.75, 0.18, 0.45, 0.5);
    } else if (pick === 'brow_one') {
      add(rng() < 0.5 ? 'brow_surprised_L' : 'brow_surprised_R', 0.85, 0.2, 0.5, 0.5);
    } else {
      add('blink', 1, 0.28, 0.2, 0.42);
    }
  };

  /** Góc liếc ngang (độ) đang cộng vào ánh mắt. */
  const glanceDeg = () => glance.yaw * pulseWeight({ name: '', peak: 1, attack: 0.1, hold: 0.8, release: 0.25, t: glance.t });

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

      // Biểu cảm nhỏ chỉ khi đang rảnh mặt: không nói, không chạy cử chỉ.
      glance.t += dt;
      if (!input.paused && !input.speaking) {
        nextMicro -= dt;
        if (nextMicro <= 0) {
          nextMicro = FACE_LIFE.microMinS + rng() * (FACE_LIFE.microMaxS - FACE_LIFE.microMinS);
          micro(input.mood);
        }
      }

      // Vẻ thân thiện chỉ khi trung tính hoặc thư thái; clip tự mang kênh mặt thì `owned` chặn ghi đè.
      const calm = input.mood === null || input.mood === 'relaxed';
      const restTarget = calm ? 1 : 0;
      rest += (restTarget - rest) * (1 - Math.exp(-dt / (restTarget > rest ? 0.7 : 0.25)));
      if (rest < 0.003 && restTarget === 0) rest = 0;
      talk += ((input.speaking ? 1 : 0) - talk) * (1 - Math.exp(-dt / 0.15));

      const out = new Map<string, number>();
      if (rest > 0) {
        for (const [name, [idle, speaking]] of Object.entries(REST_FACE)) {
          const gain = name === 'smile_soft' ? (input.restSmile ?? 1) : 1;
          out.set(name, rest * (idle + (speaking - idle) * talk) * gain);
        }
      }
      if (smile > 0) out.set(`happy_mouth_${smileSide}`, smile * FACE_LIFE.smileSkew);
      pulses = pulses.filter((p) => (p.t += dt) < p.attack + p.hold + p.release);
      for (const p of pulses) out.set(p.name, Math.max(out.get(p.name) ?? 0, pulseWeight(p)));
      // Nhịp cười còn dở lúc bắt đầu nói thì hạ dần theo `talk`, không cắt phắt.
      const soft = out.get('smile_soft');
      if (soft !== undefined) out.set('smile_soft', Math.min(soft, 1 - 0.7 * talk));

      if (!sink) return;
      out.delete(sink.getExpression?.('smile_soft') ? 'relaxed_mouth' : 'smile_soft');
      if (input.paused && !input.holdRest) {
        out.clear();
        rest = 0;
      }
      const write = (name: string, weight: number) => {
        if (input.owned?.has(name)) return false;
        if (sink.getExpression && !sink.getExpression(name)) return false;
        sink.setValue(name, name === 'blink' ? Math.max(weight, input.lidWeight ?? 0) : weight);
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
      talk = 0;
      nextMicro = FACE_LIFE.microMinS;
      lastMicro = null;
      glance = { t: 9, yaw: 0 };
    },
    glanceDeg,
  };
}
