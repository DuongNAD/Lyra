<script lang="ts">
/** Vì sao không hiện được nhân vật 3D: thiếu tệp nhân vật, hoặc máy không vẽ được. */
export type AvatarFailureKind = 'missing-model' | 'render';
</script>

<script setup lang="ts">
/**
 * AvatarFallback.vue — hiện diện không-3D khi VRMEngine không hiện được nhân vật (N96).
 * `pointer-events: none` để không che khung chat và giữ click xuyên qua.
 */
import type { AvatarRimState } from '../composables/useAvatarRimState';
import { useI18n } from '../composables/useI18n';

defineProps<{
  kind: AvatarFailureKind;
  state: AvatarRimState;
}>();

const { t } = useI18n();
</script>

<template>
  <div
    class="avatar-fallback"
    role="status"
    data-testid="avatar-fallback"
    :data-kind="kind"
    :data-state="state"
  >
    <div class="avatar-fallback-orb" aria-hidden="true">
      <span class="avatar-fallback-ring" />
      <span class="avatar-fallback-core" />
    </div>
    <div class="avatar-fallback-state">{{ t(`avatar_fallback_${state}`) }}</div>
    <p class="avatar-fallback-message">
      {{ t(kind === 'render' ? 'avatar_fallback_render' : 'avatar_fallback_missing') }}
    </p>
  </div>
</template>

<style scoped>
.avatar-fallback {
  --orb-color: #8b5cf6;
  position: fixed;
  /* Chừa đúng cột chat (tối đa 400px + lề) ở góc phải. */
  right: 440px;
  bottom: 60px;
  z-index: 1;
  width: 200px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  pointer-events: none;
  text-align: center;
}

.avatar-fallback[data-state='listen'] {
  --orb-color: #22c55e;
}
.avatar-fallback[data-state='think'] {
  --orb-color: #a855f7;
}
.avatar-fallback[data-state='speak'] {
  --orb-color: #3b82f6;
}

.avatar-fallback-orb {
  position: relative;
  width: 88px;
  height: 88px;
}

.avatar-fallback-core,
.avatar-fallback-ring {
  position: absolute;
  border-radius: 50%;
}

.avatar-fallback-core {
  inset: 14px;
  background: radial-gradient(circle at 35% 30%, #ffffff, var(--orb-color) 55%, #1e1b4b);
  box-shadow: 0 0 24px var(--orb-color);
  animation: fallback-breathe 5s ease-in-out infinite;
}

.avatar-fallback-ring {
  inset: 2px;
  border: 2px solid var(--orb-color);
  opacity: 0.35;
}

.avatar-fallback[data-state='listen'] .avatar-fallback-ring {
  opacity: 0.9;
  animation: fallback-ripple 1.6s ease-out infinite;
}
.avatar-fallback[data-state='think'] .avatar-fallback-ring {
  opacity: 0.9;
  border-style: dashed;
  animation: fallback-spin 3s linear infinite;
}
.avatar-fallback[data-state='speak'] .avatar-fallback-core {
  animation: fallback-breathe 0.9s ease-in-out infinite;
}

.avatar-fallback-state,
.avatar-fallback-message {
  margin: 0;
  padding: 4px 12px;
  border-radius: 12px;
  background: rgba(15, 23, 42, 0.78);
  color: #e2e8f0;
  backdrop-filter: blur(8px);
}

.avatar-fallback-state {
  font-size: 11px;
  font-weight: 600;
}

.avatar-fallback-message {
  font-size: 12px;
  line-height: 1.45;
}

@media (max-width: 700px) {
  .avatar-fallback {
    right: 16px;
    bottom: auto;
    top: 16px;
  }
}

@keyframes fallback-breathe {
  50% {
    transform: scale(1.08);
  }
}
@keyframes fallback-ripple {
  from {
    transform: scale(0.8);
  }
  to {
    transform: scale(1.2);
    opacity: 0;
  }
}
@keyframes fallback-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .avatar-fallback-core,
  .avatar-fallback-ring {
    animation: none !important;
  }
}
</style>
