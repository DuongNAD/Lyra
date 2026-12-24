<script setup lang="ts">
import { computed } from 'vue';
import { holoCorners, holoOutline, type HoloPhase, type HoloSide, type HoloTheme, type Rect } from '../utils/holoScreen';
import './holoScreen.css';

const props = defineProps<{
  rect: Rect;
  side: HoloSide;
  phase: HoloPhase;
  theme: HoloTheme;
  loading: boolean;
  dissolve: boolean;
  reducedMotion: boolean;
  /** Độ dịch của tấm sau theo đầu nhân vật (px). */
  lean: { x: number; y: number };
}>();

const outline = computed(() => holoOutline(props.rect.width, props.rect.height, props.side));
const clip = computed(() => `path('${outline.value}')`);
const corners = computed(() => holoCorners(props.rect.width, props.rect.height, props.side));

</script>

<template>
  <div
    class="holo"
    aria-hidden="true"
    :class="[`holo--${side}`, `holo--${phase}`, { 'holo--dissolve': dissolve, 'holo--reduced': reducedMotion }]"
    :style="{
      left: `${rect.x}px`,
      top: `${rect.y}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      '--holo-accent': theme.accent,
      '--holo-accent2': theme.accent2,
      '--holo-px': `${lean.x}px`,
      '--holo-py': `${lean.y}px`,
    }"
  >
    <div class="holo__tilt">
      <div class="holo__fold">
        <svg class="holo__back" :viewBox="`0 0 ${rect.width} ${rect.height}`" aria-hidden="true"><path :d="outline" /></svg>
        <div class="holo__glass" :style="{ clipPath: clip }"><slot /></div>
        <svg class="holo__frame" :viewBox="`0 0 ${rect.width} ${rect.height}`" aria-hidden="true">
          <path class="holo__edge holo__edge--soft" :d="outline" />
          <path class="holo__edge" :d="outline" />
          <path class="holo__corner" :d="corners" />
          <path v-if="loading" class="holo__scan" :d="outline" pathLength="100" />
        </svg>
      </div>
    </div>
    <div class="holo__spark" aria-hidden="true" />
  </div>
</template>
