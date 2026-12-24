import { describe, expect, it } from 'vitest';
import {
  HOLO_CLOSED, HOLO_MIN_HOLD_MS, holoErrorText, holoOutline, holoPoint, holoStep, holoTheme, placeHolo, fitHolo, projectAvatarPoint, weatherIcon,
  type HoloEvent, type HoloState,
} from '../../src/utils/holoScreen';

/** Chạy chuỗi [ms, sự kiện], chen tick mỗi 50 ms; trả trạng thái cuối và các động tác kèm mốc. */
function run(events: Array<[number, HoloEvent]>, until: number) {
  let state: HoloState = HOLO_CLOSED;
  const gestures: Array<[number, string]> = [];
  const apply = (event: HoloEvent, now: number) => {
    const out = holoStep(state, event, now);
    state = out.state;
    if (out.gesture) gestures.push([now, out.gesture]);
  };
  for (let now = 0; now <= until; now += 50) {
    for (const [at, event] of events) if (at === now) apply(event, now);
    apply({ type: 'tick' }, now);
  }
  return { state, gestures, names: gestures.map(([, g]) => g) };
}

describe('máy trạng thái màn ảo', () => {
  it('mở: vào pha mở rồi đứng yên sau 0,7 giây', () => {
    expect(run([[0, { type: 'tool' }]], 650).state.phase).toBe('opening');
    expect(run([[0, { type: 'tool' }]], 700).state.phase).toBe('open');
  });

  it('còn đang tra thì chạm màn theo nhịp', () => {
    expect(run([[0, { type: 'tool' }]], 5_300).names).toEqual(['holo_open', 'holo_touch', 'holo_touch']);
  });

  it('xong nhanh: chỉ sau khi mở xong, và không gập trước mức giữ tối thiểu', () => {
    const r = run([[0, { type: 'tool' }], [100, { type: 'result', ok: true }], [200, { type: 'dismiss', reason: 'auto' }]], 1_750);
    expect(r.state.phase).toBe('open');
    expect(r.gestures).toEqual([[0, 'holo_open'], [1_100, 'holo_point']]);
    const later = run([[0, { type: 'tool' }], [200, { type: 'dismiss', reason: 'auto' }]], HOLO_MIN_HOLD_MS);
    expect(later.state.phase).toBe('closing');
  });

  it('lỗi: không chỉ vào, không chạm tiếp, màn còn đó để đọc lý do', () => {
    const r = run([[0, { type: 'tool' }], [500, { type: 'result', ok: false }]], 8_000);
    expect(r.names).toEqual(['holo_open']);
    expect(r.state.phase).toBe('open');
  });

  it('công cụ thứ hai thì vuốt, không gập rồi mở lại', () => {
    const r = run([[0, { type: 'tool' }], [1_200, { type: 'result', ok: true }], [1_500, { type: 'tool' }]], 1_600);
    expect(r.names).toEqual(['holo_open', 'holo_point', 'holo_swipe']);
    expect(r.state.seq).toBe(2);
  });

  it('bị xách thì tan ngay trong 0,25 giây, không làm động tác', () => {
    const half = run([[0, { type: 'tool' }], [400, { type: 'dismiss', reason: 'drag' }]], 600);
    expect(half.state).toMatchObject({ phase: 'closing', dissolve: true });
    const done = run([[0, { type: 'tool' }], [400, { type: 'dismiss', reason: 'drag' }]], 650);
    expect(done.state.phase).toBe('closed');
    expect(done.names).toEqual(['holo_open']);
  });

  it('người dùng đóng: gập 0,3 giây', () => {
    const r = run([[0, { type: 'tool' }], [900, { type: 'dismiss', reason: 'user' }]], 1_200);
    expect(r.names).toEqual(['holo_open', 'holo_close']);
    expect(r.state.phase).toBe('closed');
  });

  it('đã đóng thì không sự kiện nào đánh thức ngoài công cụ mới', () => {
    expect(run([[0, { type: 'result', ok: true }], [50, { type: 'dismiss', reason: 'busy' }]], 500)).toMatchObject({
      state: { phase: 'closed' }, names: [],
    });
  });
});

describe('hình học màn ảo', () => {
  const view = { viewportWidth: 1440, viewportHeight: 900 };

  it('chiếu trùng khung 3D: đầu cao hơn chân đúng tỉ lệ 1,65 m ở cỡ 0,48', () => {
    const a = { x: 0.85, y: 1, scale: 0.48, ...view };
    const height = projectAvatarPoint({ x: 0, y: 0, z: 0 }, a).y - projectAvatarPoint({ x: 0, y: 1.65, z: 0 }, a).y;
    expect(height).toBeGreaterThan(224);
    expect(height).toBeLessThan(233);
  });

  it('mặc định bên trái; sát mép trái thì đổi sang phải; luôn nằm trong cửa sổ', () => {
    expect(placeHolo({ x: 0.85, y: 0.96, scale: 0.48, ...view }).side).toBe('left');
    const edge = placeHolo({ x: 0.03, y: 0.96, scale: 0.48, ...view });
    expect(edge.side).toBe('right');
    for (const x of [0, 0.03, 0.5, 1]) {
      const { rect } = placeHolo({ x, y: 1, scale: 0.48, ...view });
      expect(rect.x).toBeGreaterThanOrEqual(12);
      expect(rect.x + rect.width).toBeLessThanOrEqual(1428);
      expect(rect.y + rect.height).toBeLessThanOrEqual(888);
    }
  });

  it('màu theo nhân vật và biểu tượng theo mô tả của lõi', () => {
    expect(holoTheme('taygeta-v3c.vrm')).not.toEqual(holoTheme('bellatrix.vrm'));
    expect(['trời quang', 'có mây', 'sương mù', 'mưa rào', 'mưa tuyết', 'dông', 'không rõ'].map(weatherIcon))
      .toEqual(['clear', 'cloud', 'fog', 'rain', 'snow', 'storm', 'unknown']);
  });
});

describe('lỗi hiện trên màn ảo', () => {
  const offline = 'Không lấy được thời tiết (tra toạ độ) — tool này cần Internet, mọi phần khác của LIVA vẫn chạy offline bình thường. Chi tiết: error sending request for url (https://x)';

  it('mất mạng thì nói dễ hiểu', () => {
    expect(holoErrorText('get_weather', offline, true)).toBe('Chưa xem được thời tiết: máy đang không có mạng.');
  });

  it('lỗi lạ giữ lý do gốc rút gọn, không đoán là mất mạng', () => {
    expect(holoErrorText('get_weather', "Không tìm thấy địa điểm 'Xyz'.", true)).toBe("Không tìm thấy địa điểm 'Xyz'.");
    expect(holoErrorText('search_vault', `Vault hỏng. Chi tiết: os error 2`, true)).toBe('Vault hỏng.');
    expect(holoErrorText('x', 'a'.repeat(300), true)).toHaveLength(120);
  });
});

describe('màn không sát mép cửa sổ', () => {
  it('giữ mọi phía cách mép ít nhất 12 px kể cả tấm sau, ở hai cỡ cửa sổ và hai mép', () => {
    for (const [viewportWidth, viewportHeight] of [[1440, 900], [1920, 1080], [800, 600]]) {
      for (const x of [0, 0.03, 0.5, 0.97, 1]) {
        for (const y of [0.1, 1]) {
          const { side, rect } = placeHolo({ x, y, scale: 0.48, viewportWidth, viewportHeight });
          // Tấm sau lệch 12 px ra ngoài, 10 px lên, và đi theo đầu tối đa 6 px.
          const out = side === 'left' ? [18, 6] : [6, 18];
          expect(rect.x - out[0]).toBeGreaterThanOrEqual(12);
          expect(viewportWidth - rect.x - rect.width - out[1]).toBeGreaterThanOrEqual(12);
          expect(rect.y - 16).toBeGreaterThanOrEqual(12);
          expect(viewportHeight - rect.y - rect.height - 6).toBeGreaterThanOrEqual(12);
        }
      }
    }
    expect(placeHolo({ x: 0.02, y: 1, scale: 0.48, viewportWidth: 1440, viewportHeight: 900 }).side).toBe('right');
    expect(placeHolo({ x: 0.98, y: 1, scale: 0.48, viewportWidth: 1440, viewportHeight: 900 }).side).toBe('left');
  });
});

describe('mặt màn cong', () => {
  const height = (u: number) => holoPoint(u, 1).y - holoPoint(u, 0).y;

  it('mép phía nhân vật giữ nguyên, càng ra xa càng thấp và dày lại: tấm ngả về phía sau', () => {
    expect(holoPoint(1, 0)).toEqual({ x: 1, y: 0 });
    expect(holoPoint(0, 0.5)).toEqual({ x: 0, y: 0.5 });
    const u = [1, 0.75, 0.5, 0.25, 0];
    const drops = u.slice(1).map((at, i) => height(u[i]) - height(at));
    const spans = u.slice(1).map((at, i) => holoPoint(u[i], 0.5).x - holoPoint(at, 0.5).x);
    expect(drops.every((d) => d > 0)).toBe(true);
    expect(spans.every((d, i) => d > 0 && (i === 0 || d < spans[i - 1]))).toBe(true);
  });

  it('viền không ra ngoài khung, và hai bên đối xứng gương', () => {
    const xs = (d: string) => [...d.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const left = xs(holoOutline(200, 120, 'left'));
    const right = xs(holoOutline(200, 120, 'right'));
    for (const [x, y] of left) {
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(200);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(120);
    }
    right.forEach(([x, y], i) => {
      expect(x).toBeCloseTo(200 - left[i][0], 1);
      expect(y).toBe(left[i][1]);
    });
  });
});
