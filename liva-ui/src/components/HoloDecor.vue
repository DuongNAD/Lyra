<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import {
  HOLO_POINT_AT_MS, HOLO_SWIPE_AT_MS, HOLO_TOUCH_AT_MS, holoArc, holoBox, holoPath, holoPoint, holoSegment,
  type HoloAct, type HoloSide, type SurfacePoint,
} from '../utils/holoScreen';

/**
 * Mặt màn ảo. Màn này để Lyra nhìn và dùng, không để người dùng đọc: không chữ, không số, không nút.
 * Hoa văn và màu báo đang làm, xong hay hỏng; Lyra chạm, vuốt, chỉ thì mặt màn phản ứng theo.
 * Kết quả do Lyra nói.
 */
const props = defineProps<{
  state: 'loading' | 'done' | 'error';
  side: HoloSide;
  act: HoloAct;
  reducedMotion: boolean;
}>();
const emit = defineEmits<{ close: [] }>();

/** Xong hay hỏng đều ở lại chừng này rồi tự tan, vì màn không có nút đóng. */
const STAY_MS = { done: 5_000, error: 3_500 } as const;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
const clearClose = () => {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = null;
};
watch(() => props.state, (state) => {
  clearClose();
  if (state !== 'loading') closeTimer = setTimeout(() => emit('close'), STAY_MS[state]);
}, { immediate: true });

/**
 * Vẽ trên mặt phẳng W × H rồi uốn theo mặt màn cong. Vẽ cho màn bên trái nhân vật, mép phải là mép phía Lyra;
 * bên kia thì lật gương.
 */
const W = 200;
const H = 118;
const curve = (points: readonly SurfacePoint[], close = false) => holoPath(points, W, H, close);
const spot = (x: number, y: number) => {
  const p = holoPoint(x / W, y / H);
  return { x: +(p.x * W).toFixed(2), y: +(p.y * H).toFixed(2) };
};
const TIP = { x: 194, y: 57 } as const;
/** Các "trang": [x, bề rộng] của từng vạch, năm hàng. */
const PAGES = [
  [[[100, 40], [146, 14]], [[100, 20], [126, 36]], [[100, 56]], [[100, 14], [120, 28], [154, 12]], [[100, 34]]],
  [[[100, 26], [132, 26]], [[100, 50]], [[100, 12], [118, 40]], [[100, 34], [140, 18]], [[100, 22], [128, 14]]],
  [[[100, 54]], [[100, 30], [136, 20]], [[100, 18], [124, 18], [148, 14]], [[100, 44]], [[100, 28], [134, 24]]],
] as const;
/** Lưới mờ cho thấy mặt màn uốn cong. */
const GRID = [
  ...Array.from({ length: 9 }, (_, i) => curve(holoSegment([(i + 1) * 20, 0], [(i + 1) * 20, H], 2))),
  ...Array.from({ length: 5 }, (_, i) => curve(holoSegment([0, ((i + 1) * H) / 6], [W, ((i + 1) * H) / 6], 32))),
].join(' ');

const HUB = { x: 59, y: 52 } as const;
const loop = (rx: number, ry: number) => curve(holoArc(HUB.x, HUB.y, rx, ry, -90, 270), true);
const RING = loop(34, 28);
const ORBIT = loop(23, 19);
const CORE = spot(HUB.x, HUB.y);
/** Vạch chia quanh vòng: cứ bốn vạch có một vạch dài. */
const TICKS = Array.from({ length: 40 }, (_, i) => {
  const a = (i / 40) * Math.PI * 2;
  const long = i % 4 === 0 ? 4.5 : 2.5;
  const on = (d: number) => [HUB.x + (34 + d * 1.2) * Math.cos(a), HUB.y + (28 + d) * Math.sin(a)] as const;
  return curve([on(4), on(4 + long)]);
}).join(' ');

/** Sóng chạy ngang: các khung của một chu kỳ, khung cuối trùng khung đầu. */
const wavePoints = (y: number, amp: number, phase: number) => Array.from({ length: 49 }, (_, i) =>
  [(i * W) / 48, y + amp * Math.sin((i / 48) * Math.PI * 8 + phase)] as const);
const PHASES = Array.from({ length: 13 }, (_, i) => (i / 12) * Math.PI * 2);
const FRONT = PHASES.map((f) => curve(wavePoints(97, 4.5, f)));
const BACK = PHASES.map((f) => curve(wavePoints(99, 3, -f + 1)));
const FILL = PHASES.map((f) => curve([...wavePoints(97, 4.5, f), [W, H], ...holoSegment([W, H], [0, H], 32)], true));

const rowY = (i: number) => 24 + i * 13;
const BANDS = Array.from({ length: 5 }, (_, i) => curve(holoBox(104, rowY(i) - 5.5, 76, 11, 4), true));
const DOTS = Array.from({ length: 5 }, (_, i) => spot(110, rowY(i)));
const BARS = PAGES.map((rows) => rows.map((row, i) => row.map(([x, w]) =>
  curve(holoSegment([x + 17, rowY(i)], [x + 15 + w, rowY(i)], 6)))));
const TOUCH = spot(TIP.x, TIP.y);
const TRAIL = curve(holoSegment([146, TIP.y], [TIP.x, TIP.y], 8));
const page = ref(0);
/** Hàng Lyra đang chọn. */
const picked = ref<number | null>(null);
const held = ref(false);

let steps: ReturnType<typeof setTimeout>[] = [];
const clearSteps = () => {
  steps.forEach(clearTimeout);
  steps = [];
};
const at = (ms: number, run: () => void) => steps.push(setTimeout(run, ms));
const pickNext = () => { picked.value = ((picked.value ?? 0) + 2) % PAGES[0].length; };

watch(() => props.act.seq, () => {
  clearSteps();
  held.value = false;
  const { gesture } = props.act;
  if (gesture === 'holo_touch') HOLO_TOUCH_AT_MS.forEach((ms) => at(ms, pickNext));
  if (gesture === 'holo_swipe') {
    at((HOLO_SWIPE_AT_MS[0] + HOLO_SWIPE_AT_MS[1]) / 2, () => {
      picked.value = null;
      page.value = (page.value + 1) % PAGES.length;
    });
  }
  if (gesture === 'holo_point') {
    at(HOLO_POINT_AT_MS[0], () => { picked.value = 2; held.value = true; });
    at(HOLO_POINT_AT_MS[1], () => { held.value = false; });
  }
}, { immediate: true });
onBeforeUnmount(() => {
  clearClose();
  clearSteps();
});

/** Sóng đứng yên khi hỏng hoặc khi người dùng tắt chuyển động. */
const flowing = computed(() => !props.reducedMotion && props.state !== 'error');
/** Vòng ngoài: xong thì kín, hỏng thì đứt. */
const ring = computed(() => ({ loading: '34 66', done: '100 0', error: '30 9 16 45' })[props.state]);
const link = computed(() => {
  if (picked.value === null) return '';
  const y = rowY(picked.value);
  return curve(Array.from({ length: 13 }, (_, i) => {
    const t = i / 12;
    return [TIP.x + (180 - TIP.x) * t, TIP.y + (y - TIP.y) * (t * t * (3 - 2 * t))] as const;
  }));
});
</script>

<template>
  <svg
    class="holo-decor"
    :class="[`holo-decor--${state}`, { 'holo-decor--still': reducedMotion }]"
    :viewBox="`0 0 ${W} ${H}`"
    preserveAspectRatio="none"
    aria-hidden="true"
  >
    <defs>
      <linearGradient id="holo-ring" x1="0" y1="0" x2="1" y2="1">
        <stop class="holo-decor__c1" offset="0" /><stop class="holo-decor__c2" offset="1" />
      </linearGradient>
      <radialGradient id="holo-core">
        <stop offset="0" stop-color="#fff" /><stop class="holo-decor__c1" offset="0.35" /><stop class="holo-decor__c0" offset="1" />
      </radialGradient>
      <radialGradient id="holo-halo">
        <stop class="holo-decor__halo" offset="0" /><stop class="holo-decor__c0" offset="1" />
      </radialGradient>
      <linearGradient id="holo-wave" x1="0" y1="0" x2="0" y2="1">
        <stop class="holo-decor__halo" offset="0" /><stop class="holo-decor__c0" offset="1" />
      </linearGradient>
      <linearGradient id="holo-bar" gradientUnits="userSpaceOnUse" x1="95" y1="0" x2="185" y2="0">
        <stop class="holo-decor__c1" offset="0" /><stop class="holo-decor__c2" offset="1" />
      </linearGradient>
    </defs>
    <g :transform="side === 'right' ? 'translate(200 0) scale(-1 1)' : undefined">
      <path class="holo-decor__grid" :d="GRID" />
      <path class="holo-decor__wave holo-decor__wave--back" :d="BACK[0]">
        <animate v-if="flowing" attributeName="d" dur="9s" repeatCount="indefinite" :values="BACK.join(';')" />
      </path>
      <path class="holo-decor__fill" :d="FILL[0]">
        <animate v-if="flowing" attributeName="d" dur="6s" repeatCount="indefinite" :values="FILL.join(';')" />
      </path>
      <path class="holo-decor__wave" :d="FRONT[0]">
        <animate v-if="flowing" attributeName="d" dur="6s" repeatCount="indefinite" :values="FRONT.join(';')" />
      </path>
      <ellipse class="holo-decor__glow" :cx="CORE.x" :cy="CORE.y" rx="36" ry="42" />
      <path class="holo-decor__ticks" :d="TICKS" />
      <path class="holo-decor__track" :d="RING" />
      <path class="holo-decor__ring holo-decor__ring--soft" :d="RING" pathLength="100" :stroke-dasharray="ring" />
      <path class="holo-decor__ring" :d="RING" pathLength="100" :stroke-dasharray="ring" />
      <path class="holo-decor__inner" :d="ORBIT" />
      <!-- Nét dài 0, đầu tròn: một chấm chạy trên quỹ đạo. -->
      <path class="holo-decor__moon" :d="ORBIT" pathLength="100" stroke-dasharray="0 100" />
      <path class="holo-decor__moon holo-decor__moon--far" :d="ORBIT" pathLength="100" stroke-dasharray="0 100" />
      <ellipse class="holo-decor__core" :cx="CORE.x" :cy="CORE.y" rx="9" ry="10.5" :style="{ transformOrigin: `${CORE.x}px ${CORE.y}px` }" />
      <g
        :key="act.gesture === 'holo_swipe' ? act.seq : 'dung-yen'"
        class="holo-decor__page"
        :class="{ 'holo-decor__page--swipe': act.gesture === 'holo_swipe' }"
        :style="{ '--from': `${HOLO_SWIPE_AT_MS[0]}ms`, '--span': `${HOLO_SWIPE_AT_MS[1] - HOLO_SWIPE_AT_MS[0]}ms` }"
      >
        <g
          v-for="(row, i) in BARS[page]"
          :key="i"
          class="holo-decor__row"
          :class="{ 'holo-decor__row--picked': picked === i }"
          :style="{ '--row': i }"
        >
          <path class="holo-decor__band" :d="BANDS[i]" />
          <circle class="holo-decor__dot" :cx="DOTS[i].x" :cy="DOTS[i].y" r="1.7" />
          <path v-for="d in row" :key="d" class="holo-decor__bar" :d="d" />
        </g>
      </g>
      <!-- Chỗ đầu ngón Lyra chạm mặt màn. -->
      <path v-if="held" class="holo-decor__link" :d="link" pathLength="100" />
      <circle v-if="held" class="holo-decor__tipglow" :cx="TOUCH.x" :cy="TOUCH.y" r="11" />
      <circle v-if="held" class="holo-decor__tip" :cx="TOUCH.x" :cy="TOUCH.y" r="2.4" />
      <g v-if="act.gesture === 'holo_touch'" :key="`cham-${act.seq}`">
        <circle
          v-for="ms in HOLO_TOUCH_AT_MS"
          :key="ms"
          class="holo-decor__ripple"
          :cx="TOUCH.x"
          :cy="TOUCH.y"
          r="22"
          :style="{ animationDelay: `${ms}ms`, transformOrigin: `${TOUCH.x}px ${TOUCH.y}px` }"
        />
      </g>
      <path
        v-if="act.gesture === 'holo_swipe'"
        :key="`vuot-${act.seq}`"
        class="holo-decor__trail"
        :d="TRAIL"
        pathLength="100"
        :style="{ animationDelay: `${HOLO_SWIPE_AT_MS[0]}ms` }"
      />
    </g>
  </svg>
</template>

<style scoped>
.holo-decor {
  --decor: var(--holo-accent);
  --decor2: var(--holo-accent2);
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  fill: none;
  stroke-linecap: round;
}
.holo-decor__c0 { stop-color: rgb(var(--decor)); stop-opacity: 0; }
.holo-decor__c1 { stop-color: rgb(var(--decor)); transition: stop-color 400ms ease; }
.holo-decor__c2 { stop-color: rgb(var(--decor2)); transition: stop-color 400ms ease; }
.holo-decor__halo { stop-color: rgba(var(--decor), 0.34); transition: stop-color 400ms ease; }

.holo-decor__glow { fill: url(#holo-halo); }
.holo-decor__ticks { stroke: rgba(var(--decor2), 0.55); stroke-width: 0.8; transition: stroke 400ms ease; }
.holo-decor__track { stroke: rgba(var(--decor), 0.18); stroke-width: 3; }
.holo-decor__ring {
  stroke: url(#holo-ring);
  stroke-width: 3;
  transition: stroke-dasharray 500ms ease-out;
}
/* Quầng sáng bằng nét rộng và mờ: rẻ hơn bộ lọc mờ, vì vòng này quay liên tục. */
.holo-decor__ring--soft { stroke-width: 8; opacity: 0.22; }
.holo-decor__grid { stroke: rgba(var(--decor2), 0.13); stroke-width: 0.6; }
.holo-decor__inner { stroke: rgba(var(--decor2), 0.6); stroke-width: 0.9; stroke-dasharray: 1.5 4; }
.holo-decor__moon { stroke: #fff; stroke-width: 4; }
.holo-decor__moon--far { stroke: rgb(var(--decor2)); stroke-width: 2.8; animation-delay: -1.8s !important; }
.holo-decor__core { fill: url(#holo-core); }

.holo-decor__bar { stroke: url(#holo-bar); stroke-width: 2.8; opacity: 0.8; transition: opacity 180ms ease; }
.holo-decor__dot { fill: rgba(var(--decor), 0.75); transition: fill 180ms ease; }
.holo-decor__band { fill: rgba(var(--decor), 0); stroke: rgba(var(--decor), 0); stroke-width: 0.8; transition: fill 180ms ease, stroke 180ms ease; }

.holo-decor__wave { stroke: rgba(var(--decor), 0.75); stroke-width: 1.2; transition: stroke 400ms ease; }
.holo-decor__wave--back { stroke: rgba(var(--decor2), 0.35); stroke-width: 0.9; }
.holo-decor__fill { fill: url(#holo-wave); }

/* Hàng Lyra vừa chạm hay đang chỉ. */
.holo-decor__row--picked .holo-decor__band { fill: rgba(var(--decor), 0.24); stroke: rgba(var(--decor), 0.75); }
.holo-decor__row--picked .holo-decor__bar { stroke: #fff; opacity: 1; }
.holo-decor__row--picked .holo-decor__dot { fill: #fff; }
.holo-decor__tip { fill: #fff; }
.holo-decor__tipglow { fill: url(#holo-halo); }
.holo-decor__link { stroke: #fff; stroke-width: 1.1; stroke-dasharray: 100; animation: decor-draw 260ms ease-out both; }
.holo-decor__ripple { stroke: #fff; stroke-width: 1.6; opacity: 0; animation: decor-ripple 620ms ease-out both; }
.holo-decor__trail { stroke: #fff; stroke-width: 2; stroke-dasharray: 34 200; opacity: 0; animation: decor-trail 380ms ease-out both; }
.holo-decor__page--swipe { animation: decor-swipe var(--span) var(--from) ease-in-out both; }

.holo-decor--loading .holo-decor__ring { animation: decor-spin 1.5s linear infinite; }
.holo-decor__moon { animation: decor-spin 5s linear infinite reverse; }
.holo-decor--done .holo-decor__moon { animation-duration: 12s; }
.holo-decor--loading .holo-decor__core { animation: decor-beat 1.5s ease-in-out infinite; }
.holo-decor--loading .holo-decor__row:not(.holo-decor__row--picked) { animation: decor-row 1.6s calc(var(--row) * 160ms) ease-in-out infinite; }
.holo-decor--error .holo-decor__row { opacity: 0.4; }
.holo-decor--error .holo-decor__wave,
.holo-decor--error .holo-decor__fill { opacity: 0.45; }
.holo-decor--still * { animation: none !important; }

/* Chạy dọc theo đường cong, nên vòng méo theo mặt màn mà không lắc. */
@keyframes decor-spin { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
@keyframes decor-beat { 50% { transform: scale(1.18); opacity: 0.7; } }
@keyframes decor-row { 0%, 100% { opacity: 0.45; } 45% { opacity: 1; } }
@keyframes decor-draw { from { stroke-dashoffset: 100; } to { stroke-dashoffset: 0; } }
@keyframes decor-ripple { 0% { opacity: 1; transform: scale(0.12); } 100% { opacity: 0; transform: scale(1); } }
@keyframes decor-trail { 0% { opacity: 0; stroke-dashoffset: 34; } 25% { opacity: 1; } 100% { opacity: 0; stroke-dashoffset: -100; } }
/* Trang cũ trôi về phía Lyra, trang mới vào từ phía ngoài. */
@keyframes decor-swipe {
  0% { transform: none; opacity: 1; }
  49% { transform: translateX(26px); opacity: 0; }
  50% { transform: translateX(-26px); opacity: 0; }
  100% { transform: none; opacity: 1; }
}
</style>
