<script setup lang="ts">
/**
 * CupTextLayer.vue — Lớp chữ trạng thái, cảnh báo tắt mic tức thì và phụ đề tuỳ chọn trên Cốc (K236)
 * ===================================================================================================
 * - Cỡ chữ trạng thái & phụ đề đạt 64 px (chi tiết phụ >= 52 px) ở độ phân giải màn cốc 1080×2400,
 *   dùng phông tiếng Việt nhúng sẵn Be Vietnam Pro (SIL OFL 1.1).
 * - Đặt hoàn toàn trong vùng nền đen phía trên đầu nhân vật, không che khuôn mặt Lyra.
 * - Cảnh báo tắt mic hiển thị tức thì (0 ms trễ mờ, không bị AMOLED static-fade làm mờ) với biểu tượng
 *   micro gạch chéo lớn + màu đỏ tương phản cao để nhận ra trong < 1 giây.
 * - Phụ đề giữ mặc định TẮT (`subtitlesEnabled = false`), chỉ hiển thị khi bật tường minh.
 */
import { computed } from 'vue';
import type { BrainState } from './bodyLinkCodec';
import type { CupListeningIndicatorSnapshot } from './cupInfoPanel';
import type { CupScreenDimSnapshot } from './cupScreenDimmer';
import type { CupOfflineCommandResultNotice } from './cupOfflineCommandResult';
import { useI18n } from './cupI18n';
import { deriveCupTextLayerMode } from './cupTextLayer';

const { t } = useI18n();

const props = defineProps<{
  isPiProfile: boolean;
  isMicMuted: boolean;
  isBridgeMicMuted: boolean;
  micMutedLabel: string;
  micMutedDetail: string;
  listeningIndicator: CupListeningIndicatorSnapshot;
  isBrainSpeaking: boolean;
  speakingLabel: string;
  speakingDetail: string;
  brainState: BrainState | null;
  connectionConnected: boolean;
  isSleeping: boolean;
  sleepText: string;
  isPresenceDimmed: boolean;
  dimSnapshot: CupScreenDimSnapshot;
  presenceDimHint: string;
  subtitlesEnabled: boolean;
  subtitleText: string | null;
  offlineCommandResult?: CupOfflineCommandResultNotice | null;
}>();

const activeMode = computed(() =>
  deriveCupTextLayerMode({
    isMicMuted: props.isMicMuted,
    isSleeping: props.isSleeping,
    listeningActive: props.listeningIndicator.active,
    isBrainSpeaking: props.isBrainSpeaking,
    brainState: props.brainState,
    connectionConnected: props.connectionConnected,
  }),
);

const visibleSubtitle = computed(() => {
  if (!props.subtitlesEnabled || props.isSleeping) return null;
  const trimmed = props.subtitleText?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
});
</script>

<template>
  <section
    class="cup-text-layer"
    :class="{ 'cup-text-layer--pi': isPiProfile }"
    data-testid="cup-text-layer"
    :data-mode="activeMode"
    :data-subtitles-enabled="String(subtitlesEnabled)"
  >
    <!-- Cảnh báo tắt mic ưu tiên tuyệt đối: hiện tức thì (< 1 giây), không mờ bởi AMOLED fade -->
    <div
      v-if="isMicMuted"
      class="cup-status-card cup-mic-muted-banner"
      data-testid="cup-mic-muted-banner"
      :data-source="isBridgeMicMuted ? 'hardware' : 'ui'"
      role="alert"
      aria-live="assertive"
    >
      <div class="cup-status-head">
        <svg
          class="cup-mic-muted-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.4"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          data-testid="cup-mic-muted-icon"
        >
          <line x1="2" y1="2" x2="22" y2="22" />
          <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
          <path d="M5 10v2a7 7 0 0 0 12 5" />
          <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
          <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
          <line x1="12" y1="19" x2="12" y2="22" />
          <line x1="8" y1="22" x2="16" y2="22" />
        </svg>
        <span class="cup-text-primary cup-mic-muted-label">{{ micMutedLabel }}</span>
      </div>
      <span class="cup-text-secondary cup-mic-muted-detail">{{ micMutedDetail }}</span>
    </div>

    <!-- Đèn báo "đang nghe" khi mic mở hoặc LIVA đang lắng nghe (D27) -->
    <div
      v-if="listeningIndicator.active"
      class="cup-status-card cup-listening-banner"
      :class="{ 'cup-listening-banner--mic': listeningIndicator.micOpen }"
      data-testid="cup-listening-indicator"
      :data-listening="String(listeningIndicator.active)"
      :data-mic-open="String(listeningIndicator.micOpen)"
      :data-source="listeningIndicator.source"
      role="status"
      aria-live="polite"
    >
      <div class="cup-status-head">
        <span class="cup-listening-led" data-testid="cup-listening-led" aria-hidden="true" />
        <span class="cup-text-primary cup-listening-label">{{ listeningIndicator.label }}</span>
      </div>
      <span class="cup-text-secondary cup-listening-detail">{{ listeningIndicator.detail }}</span>
    </div>

    <!-- Biểu ngữ "đang nói" khi LIVA đang phát lời đáp (STATE: speaking, K16) -->
    <div
      v-if="isBrainSpeaking && !listeningIndicator.active && !isMicMuted"
      class="cup-status-card cup-speaking-banner"
      data-testid="cup-speaking-indicator"
      :data-speaking="String(isBrainSpeaking)"
      role="status"
      aria-live="polite"
    >
      <div class="cup-status-head">
        <span class="cup-speaking-led" data-testid="cup-speaking-led" aria-hidden="true" />
        <span class="cup-text-primary cup-speaking-label">{{ speakingLabel }}</span>
      </div>
      <span class="cup-text-secondary cup-speaking-detail">{{ speakingDetail }}</span>
    </div>

    <!-- Biểu ngữ "đang suy nghĩ" khi LIVA đang xử lý (STATE: thinking, K223/K236) -->
    <div
      v-if="activeMode === 'thinking'"
      class="cup-status-card cup-thinking-banner"
      data-testid="cup-thinking-indicator"
      :data-thinking="String(activeMode === 'thinking')"
      role="status"
      aria-live="polite"
    >
      <div class="cup-status-head">
        <span class="cup-thinking-led" data-testid="cup-thinking-led" aria-hidden="true" />
        <span class="cup-text-primary cup-thinking-label">{{ t('cup_thinking_label') }}</span>
      </div>
      <span class="cup-text-secondary cup-thinking-detail">{{ t('cup_thinking_detail') }}</span>
    </div>

    <!-- Phụ đề tuỳ chọn (mặc định TẮT, bật bằng ?subtitles=1 hoặc prop subtitlesEnabled) -->
    <div
      v-if="visibleSubtitle"
      class="cup-subtitle-box"
      data-testid="cup-subtitle-box"
      role="region"
      :aria-label="t('cup_subtitle_region_label')"
      aria-live="polite"
    >
      <p class="cup-subtitle-text" data-testid="cup-subtitle-text">{{ visibleSubtitle }}</p>
    </div>

    <!-- Kết quả lệnh ngoại tuyến cục bộ (KA89 / N93): dời xuống dưới băng tắt mic / đang nghe / đang nói / đang nghĩ -->
    <div
      v-if="offlineCommandResult"
      class="cup-status-card cup-offline-result-banner"
      :class="{
        'cup-offline-result-banner--error': offlineCommandResult.isError,
        'cup-offline-result-banner--ok': !offlineCommandResult.isError,
        'cup-offline-result-banner--shifted':
          isMicMuted ||
          listeningIndicator.active ||
          (isBrainSpeaking && !listeningIndicator.active && !isMicMuted) ||
          activeMode === 'thinking',
      }"
      data-testid="cup-offline-command-result"
      :data-kind="offlineCommandResult.kind"
      :data-ok="String(offlineCommandResult.ok)"
      :data-error="String(offlineCommandResult.isError)"
      :role="offlineCommandResult.isError ? 'alert' : 'status'"
      :aria-live="offlineCommandResult.isError ? 'assertive' : 'polite'"
    >
      <span class="cup-text-secondary cup-offline-result-text">{{ offlineCommandResult.text }}</span>
    </div>

    <!-- Lớp phủ ngủ khi mất kết nối LIVA (GĐ5) -->
    <div
      v-if="isSleeping"
      class="cup-sleep-overlay"
      data-testid="cup-sleep-overlay"
      role="status"
    >
      <span class="cup-sleep-zzz" aria-hidden="true">Z z z</span>
      <span class="cup-text-primary cup-sleep-text">{{ sleepText }}</span>
    </div>

    <!-- Lớp làm tối dần khi vắng người lâu theo PRESENCE (D27) -->
    <div
      v-if="isPresenceDimmed"
      class="cup-presence-dim-overlay"
      :class="`cup-presence-dim-overlay--${dimSnapshot.level}`"
      data-testid="cup-presence-dim-overlay"
      :data-dim-level="dimSnapshot.level"
      :data-brightness="String(dimSnapshot.brightness)"
      role="status"
    >
      <span v-if="dimSnapshot.level === 'dimmed'" class="cup-text-secondary cup-presence-dim-hint">
        {{ presenceDimHint }}
      </span>
    </div>
  </section>
</template>

<style scoped>
.cup-text-layer {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 14;
  font-family: var(--cup-font-family, 'Be Vietnam Pro', system-ui, -apple-system, 'Segoe UI', sans-serif);
}

.cup-status-card {
  position: absolute;
  top: calc(var(--cup-scale-unit, 1px) * 156);
  left: 50%;
  transform: translateX(-50%);
  width: min(92%, calc(var(--cup-scale-unit, 1px) * 996));
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: calc(var(--cup-scale-unit, 1px) * 12);
  padding: calc(var(--cup-scale-unit, 1px) * 28) calc(var(--cup-scale-unit, 1px) * 36);
  border-radius: calc(var(--cup-scale-unit, 1px) * 32);
  text-align: center;
  pointer-events: none;
}

.cup-status-head {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: calc(var(--cup-scale-unit, 1px) * 20);
  max-width: 100%;
}

.cup-text-primary {
  font-size: var(--cup-text-primary-size, 64px);
  line-height: 1.16;
  font-weight: 700;
  letter-spacing: 0.01em;
}

.cup-text-secondary {
  font-size: var(--cup-text-secondary-size, 52px);
  line-height: 1.24;
  font-weight: 500;
}

/* Cảnh báo tắt mic: đỏ tương phản cao đồng tông K223, hiện tức thì (0 ms), không bị AMOLED fade làm mờ */
.cup-mic-muted-banner {
  background: rgba(var(--cup-muted-rgb, 220, 20, 40), 0.92);
  border: calc(var(--cup-scale-unit, 1px) * 6) solid var(--cup-muted-hex, #DC1428);
  color: #ffffff;
  z-index: 16;
  opacity: 1;
  transition: none;
}

.cup-mic-muted-icon {
  width: calc(var(--cup-scale-unit, 1px) * 72);
  height: calc(var(--cup-scale-unit, 1px) * 72);
  color: #fecaca;
  flex-shrink: 0;
}

.cup-mic-muted-dot {
  width: calc(var(--cup-scale-unit, 1px) * 22);
  height: calc(var(--cup-scale-unit, 1px) * 22);
  border-radius: 50%;
  background: var(--cup-muted-hex, #DC1428);
  flex-shrink: 0;
}

.cup-mic-muted-label {
  color: #ffffff;
}

.cup-mic-muted-detail {
  color: #fee2e2;
}

/* Đang nghe (đồng tông K223) */
.cup-listening-banner {
  background: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.24);
  border: calc(var(--cup-scale-unit, 1px) * 4) solid rgba(var(--cup-listening-rgb, 40, 220, 180), 0.88);
  color: #ecfdf5;
  opacity: var(--cup-amoled-static-opacity, 1);
  transition: opacity 0.25s linear;
}

.cup-listening-banner--mic {
  background: rgba(var(--cup-listening-rgb, 40, 220, 180), 0.32);
  border-color: var(--cup-listening-hex, #28DCB4);
}

.cup-listening-led {
  width: calc(var(--cup-scale-unit, 1px) * 24);
  height: calc(var(--cup-scale-unit, 1px) * 24);
  border-radius: 50%;
  background: var(--cup-listening-hex, #28DCB4);
  flex-shrink: 0;
}

.cup-listening-detail {
  color: #d1fae5;
}

/* Đang nói (đồng tông K223) */
.cup-speaking-banner {
  background: rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.24);
  border: calc(var(--cup-scale-unit, 1px) * 4) solid rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.88);
  color: #f0f9ff;
  opacity: var(--cup-amoled-static-opacity, 1);
  transition: opacity 0.25s linear;
}

.cup-speaking-led {
  width: calc(var(--cup-scale-unit, 1px) * 24);
  height: calc(var(--cup-scale-unit, 1px) * 24);
  border-radius: 50%;
  background: var(--cup-speaking-hex, #3CC8FF);
  flex-shrink: 0;
}

.cup-speaking-detail {
  color: #e0f2fe;
}

/* Đang suy nghĩ (đồng tông K223) */
.cup-thinking-banner {
  background: rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.24);
  border: calc(var(--cup-scale-unit, 1px) * 4) solid rgba(var(--cup-thinking-rgb, 160, 110, 255), 0.88);
  color: #faf5ff;
  opacity: var(--cup-amoled-static-opacity, 1);
  transition: opacity 0.25s linear;
}

.cup-thinking-led {
  width: calc(var(--cup-scale-unit, 1px) * 24);
  height: calc(var(--cup-scale-unit, 1px) * 24);
  border-radius: 50%;
  background: var(--cup-thinking-hex, #A06EFF);
  flex-shrink: 0;
}

.cup-thinking-detail {
  color: #f3e8ff;
}

/* Phụ đề tuỳ chọn: đặt gọn trong vùng đen phía trên đầu nhân vật (y ≈ 520..1140 trên 1080×2400) */
.cup-subtitle-box {
  position: absolute;
  top: calc(var(--cup-scale-unit, 1px) * 510);
  left: 50%;
  transform: translateX(-50%);
  width: min(92%, calc(var(--cup-scale-unit, 1px) * 996));
  max-height: calc(var(--cup-scale-unit, 1px) * 640);
  box-sizing: border-box;
  padding: calc(var(--cup-scale-unit, 1px) * 32) calc(var(--cup-scale-unit, 1px) * 40);
  border-radius: calc(var(--cup-scale-unit, 1px) * 28);
  background: rgba(10, 14, 24, 0.92);
  border: calc(var(--cup-scale-unit, 1px) * 3) solid rgba(226, 232, 240, 0.28);
  overflow: hidden;
  z-index: 15;
}

.cup-subtitle-text {
  margin: 0;
  font-size: var(--cup-text-subtitle-size, 64px);
  line-height: 1.32;
  font-weight: 500;
  color: #f8fafc;
  text-align: center;
  overflow-wrap: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 4;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* Lớp phủ ngủ */
.cup-sleep-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: flex-start;
  padding: calc(var(--cup-scale-unit, 1px) * 440) calc(var(--cup-scale-unit, 1px) * 48) 0;
  gap: calc(var(--cup-scale-unit, 1px) * 28);
  background: rgba(0, 0, 0, 0.68);
  text-align: center;
  z-index: 8;
}

.cup-sleep-zzz {
  font-size: clamp(28px, calc(var(--cup-scale-unit, 1px) * 80), 80px);
  font-weight: 700;
  letter-spacing: 0.2em;
  color: rgba(var(--cup-sleep-rgb, 60, 75, 130), 0.95);
}

.cup-sleep-text {
  color: rgba(241, 245, 249, 0.92);
  max-width: 92%;
}

/* Lớp làm tối khi vắng người */
.cup-presence-dim-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: calc(var(--cup-scale-unit, 1px) * 460) calc(var(--cup-scale-unit, 1px) * 48) 0;
  z-index: 7;
  transition: background 2.2s ease;
}

.cup-presence-dim-overlay--dimming {
  background: rgba(0, 0, 0, 0.36);
}

.cup-presence-dim-overlay--dimmed {
  background: rgba(0, 0, 0, 0.76);
}

.cup-presence-dim-hint {
  color: rgba(226, 232, 240, 0.88);
  text-align: center;
}

.cup-text-layer--pi .cup-presence-dim-overlay {
  transition: background 0.25s linear;
}

/* Kết quả lệnh ngoại tuyến (KA89 / N93): luôn nằm ở vùng trên đầu, không che mắt và miệng Lyra */
.cup-offline-result-banner {
  z-index: 17;
  opacity: 1;
  transition: none;
}

.cup-offline-result-banner--shifted {
  top: calc(var(--cup-scale-unit, 1px) * 340);
}

.cup-offline-result-banner--ok {
  background: rgba(10, 14, 24, 0.94);
  border: calc(var(--cup-scale-unit, 1px) * 4) solid rgba(var(--cup-speaking-rgb, 60, 200, 255), 0.85);
  color: #f0f9ff;
}

.cup-offline-result-banner--error {
  background: rgba(var(--cup-muted-rgb, 220, 20, 40), 0.92);
  border: calc(var(--cup-scale-unit, 1px) * 5) solid var(--cup-muted-hex, #DC1428);
  color: #ffffff;
}

.cup-offline-result-text {
  overflow-wrap: break-word;
  max-width: 100%;
}
</style>
