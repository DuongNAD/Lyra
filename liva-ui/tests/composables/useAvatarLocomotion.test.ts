import { describe, it, expect } from "vitest";
import { useAvatarLocomotion } from "../../src/composables/useAvatarLocomotion";

/** Chạy vòng lặp với bước thời gian cố định, trả về ảnh chụp cuối cùng */
function run(loco: ReturnType<typeof useAvatarLocomotion>, seconds: number, step = 1 / 60) {
  let snap = loco.snapshot();
  for (let t = 0; t < seconds; t += step) snap = loco.update(step);
  return snap;
}

describe("useAvatarLocomotion", () => {
  it("bắt đầu ở chỗ được chỉ định và đứng yên", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.85, y: 1 } });
    const snap = loco.snapshot();
    expect(snap).toMatchObject({ x: 0.85, y: 1, state: "idle", facing: 1, airborne: false });
  });

  it("đi tới đích rồi dừng lại đúng chỗ", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.8, y: 1 } });
    loco.moveTo(0.2, 1);

    expect(loco.snapshot().state).toBe("walk"); // nhận lệnh là chuyển sang đi ngay
    const midway = loco.update(1 / 60);
    expect(midway.state).toBe("walk");
    expect(midway.facing).toBe(-1); // đi sang trái

    const arrived = run(loco, 12);
    expect(arrived.x).toBeCloseTo(0.2, 3);
    expect(arrived.state).toBe("idle");
  });

  it("chạy nhanh hơn đi bộ", () => {
    const walker = useAvatarLocomotion({ start: { x: 0.1, y: 1 } });
    const runner = useAvatarLocomotion({ start: { x: 0.1, y: 1 } });
    walker.moveTo(0.9, 1);
    runner.moveTo(0.9, 1, { run: true });

    const afterWalk = run(walker, 1);
    const afterRun = run(runner, 1);

    expect(afterRun.x).toBeGreaterThan(afterWalk.x);
    expect(afterWalk.state).toBe("walk");
    expect(afterRun.state).toBe("run");
  });

  it("tăng tốc dần khi bắt đầu thay vì nhảy ngay lên vận tốc tối đa", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.1, y: 1 } });
    loco.moveTo(0.9, 1);

    const start = loco.snapshot();
    const first = loco.update(1 / 60);
    const second = loco.update(1 / 60);
    const firstStep = first.x - start.x;
    const secondStep = second.x - first.x;

    expect(first.speed).toBeGreaterThan(0);
    expect(second.speed).toBeGreaterThan(first.speed);
    expect(secondStep).toBeGreaterThan(firstStep);
    expect(first.motion).toBeGreaterThan(0);
    expect(first.motion).toBeLessThan(1);
  });

  it("phanh dần trước đích thay vì chạy hết tốc độ rồi dừng giật", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.1, y: 1 } });
    loco.moveTo(0.45, 1);
    const movingSpeeds: number[] = [];

    for (let i = 0; i < 600; i++) {
      const snap = loco.update(1 / 60);
      if (snap.state === "idle") break;
      movingSpeeds.push(snap.speed);
    }

    const peak = Math.max(...movingSpeeds);
    expect(peak).toBeGreaterThan(0.08);
    expect(movingSpeeds.at(-1)).toBeLessThan(peak * 0.5);
    expect(loco.snapshot().x).toBeCloseTo(0.45, 3);
    expect(loco.snapshot().motion).toBe(0);
  });

  it("kẹp đích trong biên để nhân vật không ra khỏi màn hình", () => {
    const loco = useAvatarLocomotion({
      start: { x: 0.5, y: 1 },
      bounds: { minX: 0.1, maxX: 0.9, minY: 0.6, maxY: 1 },
    });
    loco.moveTo(5, -3);
    const snap = run(loco, 20);
    expect(snap.x).toBeCloseTo(0.9, 3);
    expect(snap.y).toBeCloseTo(0.6, 3);
  });

  it("nhảy theo đường parabol rồi tiếp đất đúng cao độ cũ", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.5, y: 1 } });
    loco.jump();

    // Nhún lấy đà 0,25 s: đã vào trạng thái nhảy nhưng chân chưa rời đất
    const crouch = run(loco, 0.2);
    expect(crouch).toMatchObject({ state: "jump", airborne: true });
    expect(crouch.y).toBeCloseTo(1, 5);

    // Thêm 0,3 s — còn trong quãng bay (đáp ở 0,61 s)
    const heights: number[] = [];
    for (let i = 0; i < 18; i++) heights.push(loco.update(1 / 60).y);

    const peak = Math.min(...heights); // y nhỏ = cao hơn trên màn hình
    expect(peak).toBeLessThan(1); // có rời mặt đất
    expect(loco.snapshot().state).toBe("jump");
    expect(loco.snapshot().airborne).toBe(true);

    const landed = run(loco, 1);
    expect(landed.y).toBeCloseTo(1, 5); // về đúng mặt đất, không trôi
    expect(landed.airborne).toBe(false);
    expect(landed.state).toBe("idle");
  });

  it("không cho nhảy chồng khi đang ở trên không", () => {
    const loco = useAvatarLocomotion();
    loco.jump();
    loco.update(0.3);
    const midAir = loco.snapshot().y;
    loco.jump(); // phải bị bỏ qua
    loco.update(0.0001);
    expect(loco.snapshot().y).toBeCloseTo(midAir, 2);
  });

  it("teleport dời chỗ tức thì và huỷ chặng đang đi", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.5, y: 1 } });
    loco.moveTo(0.1, 1);
    loco.update(0.2);
    loco.teleport(0.75, 0.8);

    const snap = loco.snapshot();
    expect(snap.x).toBeCloseTo(0.75, 5);
    expect(snap.y).toBeCloseTo(0.8, 5);
    expect(snap.state).toBe("idle");

    const later = run(loco, 2);
    expect(later.x).toBeCloseTo(0.75, 5); // không đi tiếp về đích cũ
  });

  it("không bao giờ tự đi; thả trên cao thì rơi thẳng xuống, không bước giữa trời", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.5, y: 1 } });
    const still = run(loco, 120);
    expect([still.state, still.x]).toEqual(["idle", 0.5]);

    loco.teleport(0.3, 0.4);
    loco.moveTo(0.3, 1);
    const falling = loco.update(0.1);
    expect([falling.state, falling.x]).toEqual(["idle", 0.3]);
    expect(falling.y).toBeGreaterThan(0.4);
    const landed = run(loco, 2);
    expect([landed.state, landed.y]).toEqual(["idle", 1]);
  });

  it("bỏ qua tick có delta bằng 0 mà không nhích vị trí", () => {
    const loco = useAvatarLocomotion({ start: { x: 0.4, y: 1 } });
    loco.moveTo(0.9, 1);
    const before = loco.snapshot().x;
    loco.update(0);
    expect(loco.snapshot().x).toBe(before);
  });
});
