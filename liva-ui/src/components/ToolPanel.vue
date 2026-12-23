<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { translateA11y } from "../composables/a11yLabels";
import { useI18n } from "../composables/useI18n";
import { holoErrorText, weatherIcon, type WeatherIcon } from "../utils/holoScreen";

const { t, currentLang } = useI18n();

const props = defineProps<{
  tool: string;
  state: "loading" | "done" | "error";
  payload: unknown;
  /** `holo`: chỉ dữ liệu, đặt lên mặt màn ảo (khung do `HoloScreen` vẽ). */
  variant?: "card" | "holo";
}>();

const emit = defineEmits<{
  close: [];
}>();

let autoCloseTimer: ReturnType<typeof setTimeout> | null = null;

const clearAutoClose = () => {
  if (autoCloseTimer) clearTimeout(autoCloseTimer);
  autoCloseTimer = null;
};

onBeforeUnmount(clearAutoClose);

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === "object" && value !== null && !Array.isArray(value)
);

const toolText = computed(() => {
  if (typeof props.payload === "string") return props.payload.trim();
  if (!isRecord(props.payload)) return "";
  if (typeof props.payload.text === "string") return props.payload.text.trim();
  if (!Array.isArray(props.payload.content)) return "";

  for (const item of props.payload.content) {
    if (isRecord(item) && typeof item.text === "string" && item.text.trim()) {
      return item.text.trim();
    }
  }
  return "";
});

const weather = computed(() => {
  const data = isRecord(props.payload) ? props.payload : {};
  const parsed = toolText.value.match(
    /^(.+?):\s*(-?\d+(?:[.,]\d+)?)°C,\s*([^,.]+)(?:,\s*độ ẩm\s*(\d+(?:[.,]\d+)?)%)?\.?$/i,
  );
  const parsedDescription = parsed?.[3]?.trim() ?? "";

  const humidity = typeof data.humidity === "number"
    ? data.humidity
    : parsed?.[4] ? Number(parsed[4].replace(",", ".")) : null;

  return {
    humidity,
    location: typeof data.location === "string" ? data.location : (parsed?.[1]?.trim() ?? t("tp_weather_default_location")),
    icon: typeof data.icon === "string" ? data.icon : "",
    temperature: typeof data.temperature === "number"
      ? data.temperature
      : parsed?.[2]
        ? Number(parsed[2].replace(",", "."))
        : null,
    description: typeof data.description === "string"
      ? data.description
      : parsedDescription || t("tp_weather_no_desc"),
  };
});

// ── Trình bày trên màn ảo: chỉ trường có thật trong dữ liệu ──
/** Nơi trong nước bỏ đuôi tên nước cho khỏi bị cắt; nơi nước ngoài giữ. */
const holoPlace = computed(() => {
  const place = weather.value.location.replace(/,\s*(?:Viet ?nam|Việt Nam)\s*$/i, "");
  return currentLang.value.startsWith("vi") ? place.replace(/\bViet ?nam\b/i, "Việt Nam") : place;
});
const holoDescription = computed(() => {
  const d = weather.value.description;
  return d ? d.charAt(0).toLocaleUpperCase() + d.slice(1) : d;
});

const HOLO_ICONS: Record<WeatherIcon, string> = {
  clear: "M14 9.5a4.5 4.5 0 1 0 0 9a4.5 4.5 0 1 0 0-9ZM14 3v3M14 22v3M3 14h3M22 14h3M6.2 6.2l2.1 2.1M19.7 19.7l2.1 2.1M21.8 6.2l-2.1 2.1M8.3 19.7l-2.1 2.1",
  cloud: "M8 21h12a5 5 0 0 0 .6-10A7 7 0 0 0 7.4 12.600A4.4 4.4 0 0 0 8 21Z",
  fog: "M5 10h18M3 15h20M7 20h18",
  rain: "M8 17h12a5 5 0 0 0 .6-10A7 7 0 0 0 7.400 8.600A4.400 4.400 0 0 0 8 17ZM9 21l-1.500 3M15 21l-1.500 3M21 21l-1.500 3",
  snow: "M8 17h12a5 5 0 0 0 .6-10A7 7 0 0 0 7.400 8.600A4.400 4.400 0 0 0 8 17ZM9 22h.01M14 24h.01M19 22h.01",
  storm: "M8 17h12a5 5 0 0 0 .6-10A7 7 0 0 0 7.400 8.600A4.400 4.400 0 0 0 8 17ZM15 17l-4 6h4l-2 4",
  unknown: "M14 7a7 7 0 1 0 0 14a7 7 0 1 0 0-14Z",
};
const holoIcon = computed(() => HOLO_ICONS[weatherIcon(weather.value.description)]);

const holoTitle = computed(() => {
  const key = /timer|alarm/.test(props.tool) ? "timer" : props.tool;
  const label = t(`tp_title_${key}` as Parameters<typeof t>[0]);
  return label.startsWith("tp_title_") ? props.tool : label;
});

const isTimer = computed(() => /timer|alarm/.test(props.tool));

/** Dữ liệu hẹn giờ: đối tượng gửi thẳng, hoặc JSON nằm trong phần chữ của công cụ. */
const timerData = computed<Record<string, unknown> | null>(() => {
  if (!isTimer.value || props.state !== "done") return null;
  let data: unknown = props.payload;
  if (/^\{/.test(toolText.value)) {
    try { data = JSON.parse(toolText.value); } catch { return null; }
  }
  return isRecord(data) ? data : null;
});

/** Việc cần nhắc; nhãn mặc định của lõi thì tiêu đề đã nói rồi. */
const timerLabel = computed(() => {
  const label = timerData.value?.label;
  return typeof label === "string" && label !== "Hẹn giờ" && label !== "Báo thức" ? label.trim() : "";
});
const timerCancelled = computed(() => timerData.value?.cancelled === true);

/** Mốc đổ chuông của hẹn giờ, nếu dữ liệu có; không có thì không vẽ đồng hồ. */
const timerEnd = computed(() => {
  const data = timerData.value;
  if (!data) return null;
  if (typeof data.fire_at_ms === "number") return data.fire_at_ms;
  return typeof data.remaining_ms === "number" ? Date.now() + data.remaining_ms : null;
});
const now = ref(Date.now());
let countdown: ReturnType<typeof setInterval> | null = null;
watch(timerEnd, (end) => {
  if (countdown) clearInterval(countdown);
  now.value = Date.now();
  countdown = end === null ? null : setInterval(() => { now.value = Date.now(); }, 250);
}, { immediate: true });
onBeforeUnmount(() => { if (countdown) clearInterval(countdown); });
const countdownText = computed(() => {
  const total = Math.max(0, Math.ceil(((timerEnd.value ?? 0) - now.value) / 1000));
  const h = Math.floor(total / 3600);
  const mmss = `${String(Math.floor(total / 60) % 60).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  return h ? `${h}:${mmss}` : mmss;
});

// Bảng tự đóng sau 10 giây. Riêng màn ảo đếm ngược hẹn còn từ 5 phút trở xuống thì ở lại tới khi đổ chuông
// (WidgetApp đóng theo `timer:fired`); quá hạn 5 giây mà không có sự kiện thì tự đóng. Hẹn dài hơn không ở lại:
// màn che chuột và Lyra thôi động tác rảnh suốt thời gian đó.
const HOLO_STAY_MAX_MS = 5 * 60_000;
watch([() => props.state, timerEnd], ([state, end]) => {
  clearAutoClose();
  if (state !== "done") return;
  const holo = props.variant === "holo";
  const left = end === null ? null : end - Date.now();
  const wait = holo && timerCancelled.value ? 2_500
    : holo && left !== null && left <= HOLO_STAY_MAX_MS ? Math.max(0, left) + 5_000
      : 10_000;
  autoCloseTimer = setTimeout(() => emit("close"), wait);
}, { immediate: true });

const holoErrorHeading = computed(() => t(!isTimer.value
  ? "tp_holo_error_heading"
  : props.tool.startsWith("cancel") ? "tp_holo_cancel_error_heading" : "tp_holo_timer_error_heading"));

const holoError = computed(() => holoErrorText(props.tool, errorMessage.value, currentLang.value.startsWith("vi")));

/** Tối đa 5 dòng; dòng đầu được làm nổi. */
const holoLines = computed(() => (toolText.value || formattedPayload.value)
  .split("\n")
  .map((line) => line.replace(/^\s*(?:[-*#>]+|\d+[.)])\s*/, "").trim())
  .filter(Boolean)
  .slice(0, 5));

const errorMessage = computed(() => {
  if (typeof props.payload === "string" && props.payload.trim()) return props.payload;
  if (isRecord(props.payload)) {
    for (const key of ["message", "error", "reason"] as const) {
      const value = props.payload[key];
      if (typeof value === "string" && value.trim()) return value;
    }
  }
  return t("tp_error_fallback");
});

const loadingLabel = computed(() => {
  if (isRecord(props.payload) && typeof props.payload.label === "string" && props.payload.label.trim()) {
    return props.payload.label;
  }
  return t("tp_loading_default", { tool: props.tool });
});

// Thẻ cũ: tiêu đề là nhãn đọc được, và không bao giờ in JSON ra cho người xem.
const cardTitle = computed(() => (holoTitle.value === props.tool ? t("tp_title_generic") : holoTitle.value));
const cardText = computed(() => {
  const text = toolText.value;
  if (text && !/^[[{]/.test(text)) return text;
  if (props.payload === null || props.payload === undefined) return t("tp_no_data");
  return t("tp_result_hidden", { tool: cardTitle.value });
});

const formattedPayload = computed(() => {
  if (props.payload === null || props.payload === undefined) return t("tp_no_data");
  if (typeof props.payload === "string") return props.payload;
  try {
    return JSON.stringify(props.payload, null, 2);
  } catch {
    return String(props.payload);
  }
});
</script>

<template>
  <section
    v-if="variant === 'holo'"
    class="holo-data"
    :class="`holo-data--${state}`"
    role="status"
    aria-live="polite"
  >
    <button
      class="holo-data__close"
      type="button"
      :aria-label="translateA11y('a11y_close_tool_panel', currentLang)"
      @click="emit('close')"
    >×</button>
    <div v-if="state === 'loading'" class="holo-data__wait">
      <span data-holo-line>{{ loadingLabel }}</span>
    </div>
    <div v-else-if="state === 'error'" class="holo-data__error" role="alert">
      <strong class="holo-data__title" data-holo-line>{{ holoErrorHeading }}</strong>
      <span class="holo-data__reason" data-holo-line style="--line: 1">{{ holoError }}</span>
    </div>
    <div
      v-else-if="tool === 'get_weather'"
      class="holo-data__weather"
      :class="{ 'holo-data__weather--short': holoDescription.length <= 20 }"
    >
      <span class="holo-data__title" data-holo-line>{{ holoPlace }}</span>
      <div class="holo-data__now" data-holo-line style="--line: 1">
        <svg viewBox="0 0 28 28" aria-hidden="true"><path :d="holoIcon" /></svg>
        <strong>{{ weather.temperature === null ? "—" : weather.temperature }}<small>°C</small></strong>
      </div>
      <span class="holo-data__desc" data-holo-line style="--line: 2">{{ holoDescription }}</span>
      <span v-if="weather.humidity !== null" class="holo-data__kv" data-holo-line style="--line: 3">
        {{ t("tp_weather_humidity") }} <b>{{ weather.humidity }}%</b>
      </span>
    </div>
    <div v-else-if="timerEnd !== null" class="holo-data__timer">
      <span class="holo-data__title" data-holo-line>{{ holoTitle }}</span>
      <strong data-holo-line style="--line: 1">{{ countdownText }}</strong>
      <span v-if="timerLabel" class="holo-data__desc holo-data__label" data-holo-line style="--line: 2">{{ timerLabel }}</span>
    </div>
    <div v-else-if="timerCancelled" class="holo-data__timer">
      <span class="holo-data__title" data-holo-line>{{ t("tp_timer_cancelled") }}</span>
      <span v-if="timerLabel" class="holo-data__desc holo-data__label" data-holo-line style="--line: 1">{{ timerLabel }}</span>
    </div>
    <div v-else class="holo-data__list">
      <span class="holo-data__title" data-holo-line>{{ holoTitle }}</span>
      <ul>
        <li v-for="(line, i) in holoLines" :key="i" data-holo-line :style="{ '--line': i + 1 }">{{ line }}</li>
      </ul>
    </div>
  </section>
  <section
    v-else
    class="tool-panel"
    role="status"
    aria-live="polite"
    data-placement="left-bottom"
  >
    <button
      class="tool-panel__close"
      type="button"
      :aria-label="translateA11y('a11y_close_tool_panel', currentLang)"
      @click="emit('close')"
    >
      ×
    </button>
    <div v-if="state === 'loading'" class="tool-panel__loading">
      <span class="tool-panel__spinner" aria-hidden="true" />
      <span>{{ loadingLabel }}</span>
    </div>
    <div v-else-if="state === 'error'" class="tool-panel__error" role="alert">
      <strong>{{ t("tp_error_heading") }}</strong>
      <span>{{ errorMessage }}</span>
    </div>
    <div v-else-if="tool === 'get_weather'" class="tool-panel__weather">
      <span class="tool-panel__eyebrow">{{ weather.location }}</span>
      <span v-if="weather.icon" class="tool-panel__weather-icon" aria-hidden="true">{{ weather.icon }}</span>
      <strong class="tool-panel__temperature">
        {{ weather.temperature === null ? "—" : `${weather.temperature}°C` }}
      </strong>
      <span class="tool-panel__description">{{ weather.description }}</span>
    </div>
    <div v-else-if="timerEnd !== null || timerCancelled" class="tool-panel__default">
      <strong>{{ timerCancelled ? t("tp_timer_cancelled") : cardTitle }}</strong>
      <span v-if="timerLabel">{{ timerLabel }}</span>
      <span v-if="!timerCancelled">{{ t("tp_timer_left", { countdown: countdownText }) }}</span>
    </div>
    <div v-else class="tool-panel__default">
      <strong>{{ cardTitle }}</strong>
      <pre>{{ cardText }}</pre>
    </div>
  </section>
</template>

<style scoped>
.tool-panel {
  box-sizing: border-box;
  position: relative;
  width: min(340px, calc(100vw - 48px));
  min-height: 116px;
  padding: 18px 44px 18px 20px;
  overflow: hidden;
  color: #f8fafc;
  background:
    radial-gradient(circle at 12% 0%, rgba(167, 139, 250, 0.18), transparent 42%),
    rgba(15, 23, 42, 0.9);
  border: 1px solid rgba(196, 181, 253, 0.24);
  border-radius: 20px;
  box-shadow: 0 18px 50px rgba(2, 6, 23, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.08);
  backdrop-filter: blur(18px) saturate(130%);
  -webkit-backdrop-filter: blur(18px) saturate(130%);
  pointer-events: auto;
}

.tool-panel__close {
  position: absolute;
  top: 10px;
  right: 10px;
  display: grid;
  width: 28px;
  height: 28px;
  padding: 0;
  place-items: center;
  color: rgba(226, 232, 240, 0.72);
  font: 500 20px/1 system-ui, sans-serif;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.08);
  border-radius: 999px;
  cursor: pointer;
  transition: color 150ms ease, background 150ms ease, transform 150ms ease;
}

.tool-panel__close:hover {
  color: #fff;
  background: rgba(255, 255, 255, 0.14);
  transform: scale(1.06);
}

.tool-panel__close:focus-visible {
  outline: 2px solid #a78bfa;
  outline-offset: 2px;
}

.tool-panel__loading,
.tool-panel__error {
  display: flex;
  min-height: 80px;
  align-items: center;
  gap: 12px;
  font: 500 14px/1.5 system-ui, sans-serif;
}

.tool-panel__error {
  align-items: flex-start;
  flex-direction: column;
  justify-content: center;
  gap: 4px;
  color: #fecaca;
}

.tool-panel__error strong {
  color: #fca5a5;
  font-size: 14px;
}

.tool-panel__error span {
  color: rgba(254, 226, 226, 0.82);
  font-size: 13px;
}

.tool-panel__weather {
  display: grid;
  grid-template-columns: auto 1fr;
  grid-template-areas:
    "eyebrow eyebrow"
    "icon temperature"
    "icon description";
  align-items: center;
  column-gap: 14px;
}

.tool-panel__eyebrow {
  grid-area: eyebrow;
  margin-bottom: 6px;
  overflow: hidden;
  color: rgba(226, 232, 240, 0.7);
  font: 600 11px/1.4 system-ui, sans-serif;
  letter-spacing: 0.08em;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.tool-panel__weather-icon {
  grid-area: icon;
  font-size: 42px;
  filter: drop-shadow(0 8px 12px rgba(15, 23, 42, 0.45));
}

.tool-panel__temperature {
  grid-area: temperature;
  font: 650 34px/1.05 system-ui, sans-serif;
  letter-spacing: -0.04em;
}

.tool-panel__description {
  grid-area: description;
  color: rgba(226, 232, 240, 0.78);
  font: 500 13px/1.4 system-ui, sans-serif;
}

.tool-panel__default {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 8px;
  font-family: system-ui, sans-serif;
}

.tool-panel__default strong {
  overflow: hidden;
  color: #ddd6fe;
  font-size: 13px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tool-panel__default pre {
  max-height: 190px;
  margin: 0;
  padding: 10px 12px;
  overflow: auto;
  color: rgba(226, 232, 240, 0.82);
  background: rgba(2, 6, 23, 0.32);
  border-radius: 10px;
  font: 11px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.tool-panel__spinner {
  display: inline-block;
  width: 18px;
  height: 18px;
  border: 2px solid rgba(255, 255, 255, 0.22);
  border-top-color: #a78bfa;
  border-radius: 50%;
  animation: tool-panel-spin 0.8s linear infinite;
}

/* Màn ảo: không nền thẻ. Lớp tối mềm sau chữ giữ tương phản trên mọi hình nền. */
.holo-data {
  box-sizing: border-box;
  position: relative;
  display: flex;
  width: 100%;
  height: 100%;
  flex-direction: column;
  justify-content: center;
  padding: 10px 16px;
  overflow: hidden;
  font-family: system-ui, sans-serif;
  color: #f4fdfc;
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
  user-select: text;
}

.holo-data__close {
  position: absolute;
  top: 4px;
  right: 6px;
  width: 22px;
  height: 22px;
  padding: 0;
  color: rgba(244, 253, 252, 0.75);
  font: 400 16px/1 system-ui, sans-serif;
  background: none;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
}

.holo-data__close:hover { color: #fff; }
.holo-data__close:focus-visible { outline: 2px solid rgb(var(--holo-accent)); }

.holo-data__title {
  overflow: hidden;
  padding-right: 14px;
  color: rgb(var(--holo-accent));
  color: color-mix(in srgb, rgb(var(--holo-accent)) 45%, #fff);
  font: 650 10.5px/1.5 system-ui, sans-serif;
  letter-spacing: 0.08em;
  text-overflow: ellipsis;
  text-transform: uppercase;
  white-space: nowrap;
}

.holo-data__weather,
.holo-data__timer,
.holo-data__list,
.holo-data__error { display: flex; min-height: 0; flex-direction: column; gap: 2px; }

.holo-data__now { display: flex; align-items: center; gap: 10px; }
.holo-data__now svg {
  width: 32px;
  height: 32px;
  fill: none;
  stroke: rgb(var(--holo-accent));
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.holo-data__now strong { font: 300 38px/1.05 system-ui, sans-serif; letter-spacing: -0.02em; }
.holo-data__now small { margin-left: 1px; font-size: 16px; }
.holo-data__desc { font: 550 13px/1.35 system-ui, sans-serif; }
/* Chữ dài xuống dòng rồi mới cắt. */
.holo-data__weather--short > .holo-data__title,
.holo-data__weather > .holo-data__desc,
.holo-data__label,
.holo-data__list ul {
  display: -webkit-box;
  flex-shrink: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: normal;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}
.holo-data__kv { color: rgba(236, 251, 249, 0.92); font: 400 11.5px/1.4 system-ui, sans-serif; }
.holo-data__kv b { margin-left: 4px; font-weight: 650; }
.holo-data__timer strong { font: 300 40px/1.1 system-ui, sans-serif; font-variant-numeric: tabular-nums; }
.holo-data__wait { font: 500 12.5px/1.5 system-ui, sans-serif; text-align: center; }
.holo-data--error { filter: saturate(0.55); }
.holo-data__error .holo-data__title { color: #ffb4b4; white-space: normal; }
.holo-data__reason {
  display: -webkit-box;
  overflow: hidden;
  font: 500 11.5px/1.4 system-ui, sans-serif;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
}

/* Màn nhỏ nhất 1440x900 cao 125px: mô tả hai dòng thì tên nơi chỉ còn một dòng, không thì mất dòng độ ẩm. */
.holo-data:has(.holo-data__weather) { padding-block: 6px; }
.holo-data:has(.holo-data__list) { justify-content: flex-start; }
.holo-data__list { text-align: left; }
.holo-data__list ul { margin: 2px 0 0; padding: 0; list-style: none; -webkit-line-clamp: 4; }
.holo-data__list li {
  color: rgba(236, 251, 249, 0.9);
  font: 400 11.5px/1.55 system-ui, sans-serif;
}
.holo-data__list li:first-of-type { color: #fff; font: 650 12.5px/1.55 system-ui, sans-serif; }

@keyframes tool-panel-spin {
  to { transform: rotate(360deg); }
}

@media (prefers-reduced-motion: reduce) {
  .tool-panel__spinner {
    animation-duration: 1.6s;
  }

  .tool-panel__close {
    transition: none;
  }
}
</style>
