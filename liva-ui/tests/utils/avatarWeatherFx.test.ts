/** Mưa/tuyết quanh nhân vật: chỉ hứng khi có hạt rơi, giọt trúng tay, trần hạt, dọn sạch. */
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it, vi } from 'vitest';
import type { GestureName } from '../../src/composables/useAvatarAnimation';
import { createDirectorRuntime, RAIN_CATCH_GAP_MS } from '../../src/utils/avatarDirectorRuntime';
import { AvatarMood } from '../../src/utils/avatarMood';
import { applySkyGlance, prefersReducedMotion, skyFor } from '../../src/utils/avatarSky';
import type { GroundWeather } from '../../src/utils/groundWeather';
import {
  CATCH_DROPS,
  CATCH_FLAKES,
  SETTLED_AFTER_S,
  SPAWN_ABOVE_HEAD,
  WEATHER_BUDGET,
  createAvatarWeatherFx,
  weatherBudget,
} from '../../src/utils/avatarWeatherFx';

const SCALE = 0.48;

/** Nhân vật giả: hai tay ngửa đưa ra trước ngực (mét cỡ thật, nhân SCALE). */
function makeVrm() {
  const bones: Record<string, THREE.Object3D> = {};
  const put = (name: string, x: number, y: number, z: number) => {
    const node = new THREE.Object3D();
    node.position.set(x * SCALE, y * SCALE, z * SCALE);
    node.updateMatrixWorld(true);
    bones[name] = node;
  };
  put('head', 0, 1.35, 0);
  put('neck', 0, 1.28, 0);
  put('hips', 0, 0.85, 0);
  put('leftFoot', 0.1, 0.07, 0);
  put('rightFoot', -0.1, 0.07, 0);
  put('leftUpperArm', 0.16, 1.22, 0);
  put('rightUpperArm', -0.16, 1.22, 0);
  for (const [side, x] of [['left', 0.18], ['right', -0.18]] as const) {
    // Ngón chỉ ra trước, ngón trỏ ở phía ngoài, ngón út phía trong: lòng ngửa.
    const out = Math.sign(x);
    put(`${side}Hand`, x, 1.05, 0.25);
    put(`${side}IndexProximal`, x + 0.025 * out, 1.05, 0.32);
    put(`${side}LittleProximal`, x - 0.025 * out, 1.05, 0.32);
  }
  const vrm = {
    meta: { metaVersion: '1' },
    humanoid: { getRawBoneNode: (n: string) => bones[n] ?? null, getNormalizedBoneNode: (n: string) => bones[n] ?? null },
  } as unknown as VRM;
  const move = (name: string, dy: number) => {
    bones[name].position.y += dy * SCALE;
    bones[name].updateMatrixWorld(true);
  };
  const palm = (side: 'left' | 'right') => {
    const hand = bones[`${side}Hand`].position;
    const tip = bones[`${side}IndexProximal`].position.clone().add(bones[`${side}LittleProximal`].position);
    return hand.clone().lerp(tip.multiplyScalar(0.5), 0.66);
  };
  return { vrm, bones, move, palm };
}

const weather = (kind: GroundWeather['kind']): GroundWeather => ({ kind, isDay: true });

function setup(budget: number = WEATHER_BUDGET.normal, calm = false) {
  const scene = new THREE.Scene();
  const fx = createAvatarWeatherFx(scene, { budget, calm });
  const model = makeVrm();
  const run = (seconds: number, gesture: string | null, w: GroundWeather | null = weather('clear'), ground = 1) => {
    let most = 0;
    for (let i = 0; i < Math.round(seconds * 60); i++) {
      fx.update(1 / 60, { vrm: model.vrm, sky: skyFor(w, gesture), scale: SCALE, ground });
      most = Math.max(most, fx.snapshot().particles);
    }
    return most;
  };
  const mesh = () => scene.getObjectByName('avatarWeatherFx') as THREE.Mesh | undefined;
  return { scene, fx, run, mesh, ...model };
}

describe('luật: hứng mưa phải có mưa hoặc tuyết', () => {
  it('trời quang mà gọi hứng mưa thì có cơn mưa tạm; thời tiết đã lưu không đổi', () => {
    for (const w of [null, weather('clear'), weather('cloudy'), weather('fog')]) {
      const before = JSON.stringify(w);
      expect(skyFor(w, 'rain_catch')).toMatchObject({ kind: 'rain', forced: true });
      expect(skyFor(w, 'wave').kind).toBeNull();
      expect(JSON.stringify(w)).toBe(before);
    }
    expect(skyFor(weather('snow'), 'rain_catch').kind).toBe('snow');
    expect(skyFor(weather('storm'), null)).toMatchObject({ kind: 'storm', forced: false });
  });

  it('hiện dần 0,6 s, kéo hết động tác, tan dần 1 s rồi tắt hẳn', () => {
    const r = setup();
    r.run(1, null);
    expect(r.mesh()).toBeUndefined();
    r.run(0.3, 'rain_catch', null, 0);
    expect(r.fx.snapshot().intensity).toBeCloseTo(0.5, 1);
    r.run(0.4, 'rain_catch', null, 0);
    expect(r.fx.snapshot().intensity).toBe(1);
    r.run(4, 'rain_catch', null, 0);
    expect(r.mesh()!.visible).toBe(true);
    r.run(0.5, null, null, 0);
    expect(r.fx.snapshot().intensity).toBeCloseTo(0.5, 1);
    r.run(3, null, null, 0);
    expect(r.fx.snapshot().particles).toBe(0);
    expect(r.mesh()!.visible).toBe(false);
  });

  it('mưa thật thì mờ theo mảnh đất, mất đất và không diễn thì không vẽ', () => {
    const r = setup();
    r.run(2, null, weather('rain'), 1);
    expect(r.fx.snapshot().particles).toBeGreaterThan(40);
    r.run(2, null, weather('rain'), 0);
    expect(r.fx.snapshot().intensity).toBe(0);
  });

  it('hạt phía trước không đè lên mặt; phía trước thưa hơn phía sau', () => {
    for (const kind of ['storm', 'snow'] as const) {
      const r = setup();
      let front = 0;
      let back = 0;
      for (let step = 0; step < 120; step++) {
        r.run(1 / 20, null, weather(kind), 0.4);
        const geometry = r.mesh()!.geometry;
        const position = geometry.getAttribute('position');
        const tint = geometry.getAttribute('tint');
        for (let i = 0; i < geometry.drawRange.count; i += 6) {
          const x = (position.getX(i) + position.getX(i + 2)) / 2;
          const y = (position.getY(i) + position.getY(i + 2)) / 2;
          const z = position.getZ(i);
          if (z > 0.02) front += 1;
          if (z < -0.02) back += 1;
          if (z > 0 && tint.getW(i) > 0.05) {
            expect(Math.hypot((x / SCALE) / 0.14, (y / SCALE - 1.42) / 0.15)).toBeGreaterThan(0.95);
          }
        }
      }
      expect(front / back).toBeLessThan(0.62);
    }
  });

  it('hạt chạm đất: mưa có gợn, tuyết nằm lại rồi mờ; mất đất thì thôi', () => {
    for (const kind of ['rain', 'snow'] as const) {
      const low = (ground: number) => {
        const r = setup();
        r.run(8, 'rain_catch', weather(kind), ground);
        const geometry = r.mesh()!.geometry;
        const info = geometry.getAttribute('info');
        let count = 0;
        for (let step = 0; step < 240; step++) {
          r.run(1 / 60, null, weather(kind), ground);
          for (let i = 0; i < geometry.drawRange.count; i += 6) {
            const shape = Math.floor(info.getZ(i));
            const y = geometry.getAttribute('position').getY(i);
            if (y < 0.03 && (kind === 'rain' ? shape === 5 : shape === 3)) count += 1;
          }
        }
        return count;
      };
      if (kind === 'rain') {
        expect(low(1)).toBeGreaterThan(0);
        expect(low(0.3)).toBe(0);
      } else expect(low(1)).toBeGreaterThan(low(0.3));
    }
  });

  it('tuyết lâu hơn 20 giây thì đọng trên tóc và vai', () => {
    const r = setup();
    const top = () => r.run(1, null, weather('snow'), 0);
    top();
    const before = r.run(1, null, weather('snow'), 1);
    r.run(SETTLED_AFTER_S + 8, null, weather('snow'), 1);
    expect(r.run(1, null, weather('snow'), 1)).toBeGreaterThanOrEqual(before + 3);
  });

  it('hạt bắt đầu cao hơn đầu và rơi cả trước lẫn sau người', () => {
    const r = setup();
    r.run(3, null, weather('rain'));
    const geometry = r.mesh()!.geometry;
    const position = geometry.getAttribute('position');
    let high = -Infinity;
    let front = 0;
    let back = 0;
    for (let i = 0; i < geometry.drawRange.count; i++) {
      high = Math.max(high, position.getY(i));
      if (position.getZ(i) > 0.05) front += 1;
      if (position.getZ(i) < -0.05) back += 1;
    }
    expect(high).toBeGreaterThan((1.35 + SPAWN_ABOVE_HEAD - 0.2) * SCALE);
    expect(front).toBeGreaterThan(0);
    expect(back).toBeGreaterThan(0);
  });
});

describe('trời đổi giữa lúc hứng', () => {
  it.each([
    ['snow', null, 'rain'],
    ['snow', 'rain', 'rain'],
    ['rain', 'snow', 'snow'],
  ] as const)('bắt đầu %s, trời sang %s: giữ loại cũ tới hết động tác', (from, to, after) => {
    const r = setup();
    r.run(1, 'rain_catch', weather(from));
    r.run(2, 'rain_catch', to ? weather(to) : null);
    expect(r.fx.snapshot().kind).toBe(from);
    r.run(0.2, null, to ? weather(to) : null);
    // Trời quang thì loại cũ tan dần; còn mưa hay tuyết thật thì theo trời.
    expect(r.fx.snapshot().kind).toBe(to ? after : from);
  });
});

describe('động tác hứng bị ngắt', () => {
  it.each([
    ['bị xách', 'rain_catch', true],
    ['cử chỉ khác', 'wave', false],
    ['bỏ cử chỉ sớm', null, false],
  ] as const)('%s: mưa do động tác tan trong 0,3 giây', (_name, gesture, lifted) => {
    const r = setup();
    r.run(2, 'rain_catch');
    expect(r.fx.snapshot().particles).toBeGreaterThan(0);
    const step = () =>
      r.fx.update(1 / 60, { vrm: r.vrm, sky: skyFor(weather('clear'), gesture), scale: SCALE, ground: 1, lifted });
    for (let i = 0; i < 20; i++) step();
    expect(r.fx.snapshot().intensity).toBe(0);
    expect(r.fx.snapshot().particles).toBe(0);
    // Đáp xuống mà cử chỉ còn chạy thì không mưa lại.
    for (let i = 0; i < 60; i++) step();
    expect(r.fx.snapshot().particles).toBe(0);
  });

  it('trời đang mưa thật thì giữ nguyên', () => {
    const r = setup();
    r.run(2, 'rain_catch', weather('rain'));
    for (let i = 0; i < 60; i++) {
      r.fx.update(1 / 60, { vrm: r.vrm, sky: skyFor(weather('rain'), 'rain_catch'), scale: SCALE, ground: 1, lifted: true });
    }
    expect(r.fx.snapshot().intensity).toBe(1);
    expect(r.fx.snapshot().particles).toBeGreaterThan(40);
  });
});

describe('giọt trúng tay', () => {
  it('đủ số giọt rơi đúng lòng bàn tay (lệch dưới 3 cm), có toé và vũng đọng', () => {
    const r = setup();
    const scored: number[] = [];
    let last = 0;
    for (let i = 0; i < 300; i++) {
      r.run(1 / 60, 'rain_catch');
      const snap = r.fx.snapshot();
      if (snap.hits > last) {
        const near = Math.min(...(['left', 'right'] as const).map((s) => snap.lastHit.distanceTo(r.palm(s))));
        scored.push(near / SCALE);
        last = snap.hits;
      }
    }
    expect(last).toBe(CATCH_DROPS);
    expect(Math.max(...scored)).toBeLessThan(0.03);
    const snap = r.fx.snapshot();
    expect(snap.holding).toEqual([true, true]);
    expect(snap.splashes).toBeGreaterThanOrEqual(CATCH_DROPS * 2);
    expect(Math.max(...snap.pools)).toBeGreaterThan(0.5);

    // Hạ tay: vũng chảy xuống và cạn.
    for (let i = 0; i < 60; i++) {
      r.move('leftHand', -0.01);
      r.move('rightHand', -0.01);
      r.run(1 / 60, 'rain_catch');
    }
    expect(r.fx.snapshot().pools).toEqual([0, 0]);
  });

  it('tay đang đưa lên hoặc úp thì chưa nhận giọt', () => {
    const r = setup();
    for (let i = 0; i < 60; i++) {
      r.move('leftHand', 0.012);
      r.move('rightHand', 0.012);
      r.run(1 / 60, 'rain_catch');
    }
    expect(r.fx.snapshot().hits).toBe(0);
    const down = setup();
    // Đổi chỗ ngón trỏ và ngón út: lòng tay úp.
    for (const side of ['left', 'right']) {
      const { position } = down.bones[`${side}IndexProximal`];
      const little = down.bones[`${side}LittleProximal`].position;
      const x = position.x;
      position.x = little.x;
      little.x = x;
      down.bones[`${side}IndexProximal`].updateMatrixWorld(true);
      down.bones[`${side}LittleProximal`].updateMatrixWorld(true);
    }
    down.run(2, 'rain_catch');
    expect(down.fx.snapshot().hits).toBe(0);
  });

  it('tuyết: bông đậu trên tay rồi tan, không toé trên đầu vai', () => {
    const r = setup();
    r.run(5, 'rain_catch', weather('snow'));
    const snap = r.fx.snapshot();
    expect(snap.hits).toBe(CATCH_FLAKES);
    expect(snap.pools).toEqual([0, 0]);
    expect(snap.splashes).toBe(0);
  });

  it('ủ tay: đúng hai luồng hơi thở', () => {
    const r = setup();
    r.run(6, 'warm_hands', null, 0);
    expect(r.fx.snapshot().breaths).toBe(2);
    expect(r.fx.snapshot().intensity).toBe(0);
    r.run(3, null, null, 0);
    expect(r.fx.snapshot().particles).toBe(0);
  });
});

describe('giá rẻ', () => {
  it('trần hạt theo hồ sơ máy và giảm chuyển động', () => {
    expect([weatherBudget('default', 10), weatherBudget('pi', 8), weatherBudget('default', 4), weatherBudget('default')])
      .toEqual([120, 40, 40, 120]);
    const full = setup().run(5, 'rain_catch', weather('storm'));
    const weak = setup(WEATHER_BUDGET.weak).run(5, 'rain_catch', weather('storm'));
    const calm = setup(WEATHER_BUDGET.normal, true).run(5, 'rain_catch', weather('storm'));
    expect(full).toBeGreaterThan(75);
    expect(full).toBeLessThanOrEqual(120);
    expect(weak).toBeGreaterThan(18);
    expect(weak).toBeLessThanOrEqual(40);
    expect(calm).toBeLessThan(full * 0.65);
  });

  it('tất định: hai bản (luồng chính và worker) cho cùng bộ đệm', () => {
    const buffers = [setup(), setup()].map((r) => {
      r.run(3, 'rain_catch', weather('rain'));
      return Array.from(r.mesh()!.geometry.getAttribute('position').array);
    });
    expect(buffers[0]).toEqual(buffers[1]);
  });

  it('đổi model thì bỏ hiệu ứng cũ; huỷ thì gỡ khỏi cảnh', () => {
    const r = setup();
    r.run(3, 'rain_catch');
    r.fx.update(1 / 60, { vrm: null, sky: skyFor(null, null), scale: SCALE, ground: 0 });
    expect(r.fx.snapshot().pools).toEqual([0, 0]);
    r.fx.dispose();
    r.fx.dispose();
    expect(r.scene.children).toHaveLength(0);
  });
});

describe('bộ điều phối', () => {
  function director(w: GroundWeather | null) {
    let now = new Date(2026, 11, 23, 10).getTime();
    let active: GestureName | null = null;
    const played: GestureName[] = [];
    const runtime = createDirectorRuntime({
      animation: {
        playGesture: (name) => {
          active = name;
          played.push(name);
        },
        getActiveGesture: () => active,
        hasClip: (key: string) => ['rain_catch', 'shift_weight', 'look_around', 'tuck_hair', 'nod_small'].includes(key),
      },
      mood: new AvatarMood(),
      face: { set: vi.fn() },
      now: () => now,
    });
    runtime.signals({ weather: w });
    let looked = 0;
    const pass = (ms: number) => {
      for (let i = 0; i < ms / 250; i++) {
        now += 250;
        runtime.frame(0.25);
        looked = Math.max(looked, runtime.skyPitch());
        active = null;
      }
    };
    return { runtime, played, pass, looked: () => looked };
  }

  it('lúc rảnh trời mưa: ngẩng nhìn trời, hứng mưa không quá một lần mỗi 10 phút', () => {
    const d = director(weather('rain'));
    d.pass(RAIN_CATCH_GAP_MS - 5000);
    expect(d.played.filter((n) => n === 'rain_catch')).toHaveLength(1);
    expect(d.looked()).toBeGreaterThan(0.2);
    d.pass(RAIN_CATCH_GAP_MS);
    expect(d.played.filter((n) => n === 'rain_catch').length).toBeGreaterThan(1);
  });

  it('trời quang: không tự hứng, không ngẩng; gọi tay thì vẫn chạy kèm mưa tạm', () => {
    const d = director(weather('clear'));
    d.pass(5 * 60_000);
    expect(d.played).not.toContain('rain_catch');
    expect(d.looked()).toBe(0);
    d.runtime.gesture('rain_catch');
    expect(d.runtime.sky()).toEqual({ kind: 'rain', forced: true, gesture: 'rain_catch', real: null });
  });

  it('ngẩng đầu đúng chiều cho VRM0 và VRM1; đọc được cài đặt giảm chuyển động', () => {
    for (const [version, sign] of [['1', -1], ['0', 1]] as const) {
      const model = makeVrm();
      (model.vrm.meta as { metaVersion: string }).metaVersion = version;
      applySkyGlance(model.vrm, 0.2);
      applySkyGlance(model.vrm, 0);
      expect(Math.sign(model.bones.head.rotation.x)).toBe(sign);
      expect(model.bones.neck.rotation.x + model.bones.head.rotation.x).toBeCloseTo(sign * 0.2);
    }
    expect(prefersReducedMotion()).toBe(false);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    expect(prefersReducedMotion()).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe('nghiêng đầu ngắm tuyết', () => {
  function roll(kind: GroundWeather['kind'], gesture: GestureName | null) {
    const runtime = createDirectorRuntime({
      animation: { playGesture: () => {}, getActiveGesture: () => gesture, hasClip: () => false },
      mood: new AvatarMood(),
      face: { set: vi.fn() },
      now: () => new Date(2026, 11, 23, 10).getTime(),
    });
    runtime.signals({ weather: { kind, isDay: true } });
    let early = 0;
    let late = 0;
    for (let i = 1; i <= 25; i++) {
      runtime.frame(0.25);
      if (i <= 8) early = Math.max(early, runtime.skyRoll());
      else late = Math.max(late, runtime.skyRoll());
    }
    return { early, late, end: runtime.skyRoll() };
  }

  it('chỉ khi hứng tuyết, sau lúc đưa tay ra, và trả đầu về', () => {
    const snow = roll('snow', 'rain_catch');
    expect(snow.early).toBe(0);
    expect(snow.late).toBeCloseTo(0.14, 2);
    expect(snow.end).toBe(0);
    expect(roll('rain', 'rain_catch').late).toBe(0);
    expect(roll('snow', null).late).toBe(0);
  });
});
