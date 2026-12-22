<script setup lang="ts">
/** Ô chọn trang phục của nhân vật hiện tại. */
import { useI18n } from '../../composables/useI18n';
import type { Outfit } from '../../utils/avatarWardrobe';

defineProps<{ items: Outfit[]; wornId: string }>();
const emit = defineEmits<{ (e: 'pick', outfit: Outfit): void }>();
const { t } = useI18n();

// Ảnh thiếu thì ẩn, còn lại ô trống và tên.
const hideImage = (event: Event) => {
  (event.target as HTMLImageElement).style.visibility = 'hidden';
};
</script>

<template>
  <div class="card wardrobe" role="group" :aria-label="t('av_wardrobe')">
    <span class="section-subtitle">{{ t('av_wardrobe') }}</span>
    <div class="outfits">
      <button
        v-for="outfit in items"
        :key="outfit.id"
        type="button"
        class="outfit"
        :class="{ worn: outfit.id === wornId }"
        :aria-pressed="outfit.id === wornId"
        :aria-label="outfit.id === wornId ? `${outfit.ten} (${t('av_wardrobe_worn')})` : outfit.ten"
        :data-testid="`outfit-${outfit.id}`"
        @click="emit('pick', outfit)"
      >
        <span class="thumb">
          <img v-if="outfit.anhNho" :src="`/models/vrm/${outfit.anhNho}`" alt="" @error="hideImage" />
          <span v-if="outfit.id === wornId" class="mark" aria-hidden="true">✓</span>
        </span>
        <span class="name">{{ outfit.ten }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.wardrobe {
  margin-bottom: var(--space-lg);
}

.outfits {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-sm);
  margin-top: var(--space-sm);
}

.outfit {
  width: 96px;
  padding: 6px;
  background: transparent;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  cursor: pointer;
  font-size: 12px;
}

.outfit.worn {
  border-color: var(--color-success);
  color: var(--text-primary);
}

.thumb {
  position: relative;
  display: block;
  height: 82px;
  background: var(--bg-tertiary);
  border-radius: 4px;
}

.thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top; /* ảnh toàn thân: giữ khuôn mặt, không cắt giữa người */
  border-radius: 4px;
}

.mark {
  position: absolute;
  top: 4px;
  right: 6px;
  color: var(--color-success);
  font-weight: 700;
}

.name {
  display: block;
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
