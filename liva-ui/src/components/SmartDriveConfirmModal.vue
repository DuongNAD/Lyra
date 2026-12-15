<template>
  <div
    v-if="plan"
    class="smart-drive-confirm-card w-full mb-2 p-3 rounded-xl border border-amber-400/35 bg-slate-900/90 text-slate-100 shadow-lg"
    role="dialog"
    aria-modal="true"
    aria-labelledby="smart-drive-confirm-title"
    data-testid="smart-drive-confirm-dialog"
  >
    <div class="flex items-center justify-between gap-2 mb-1.5">
      <span id="smart-drive-confirm-title" class="text-[12px] font-semibold">
        {{ titleText }}
      </span>
      <span
        class="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 border border-amber-400/30"
        data-testid="smart-drive-plan-count"
      >
        {{ t('wg_sd_plan_count', { count: plan.count, secs: plan.expiresInSecs }) }}
      </span>
    </div>

    <p class="text-[11px] text-amber-200/90 mb-2">
      {{ t('wg_sd_notice') }}
    </p>

    <ul
      class="space-y-1 max-h-40 overflow-y-auto mb-2 pr-1 text-[11px]"
      data-testid="smart-drive-operations-list"
    >
      <li
        v-for="(item, idx) in plan.operations"
        :key="`${item.op}-${item.source}-${idx}`"
        class="flex items-start gap-1.5 rounded-lg bg-slate-800/80 px-2 py-1.5 border border-slate-700/60"
        :data-testid="`smart-drive-op-${idx}`"
      >
        <span
          class="shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded uppercase"
          :class="badgeClass(item.op)"
          data-testid="smart-drive-op-badge"
        >
          {{ opLabel(item.op) }}
        </span>
        <div class="min-w-0 flex-1 break-all leading-snug">
          <span class="font-mono text-slate-100">{{ item.source }}</span>
          <template v-if="item.destination">
            <span class="mx-1 text-slate-400">→</span>
            <span class="font-mono text-cyan-200">{{ item.destination }}</span>
          </template>
          <span v-if="item.detail" class="ml-1 text-slate-400">({{ item.detail }})</span>
        </div>
      </li>
    </ul>

    <div
      v-if="errorMessage"
      class="text-[11px] text-rose-200 bg-rose-950/60 border border-rose-500/40 rounded-lg px-2 py-1.5 mb-2"
      role="alert"
      data-testid="smart-drive-confirm-error"
    >
      {{ errorMessage }}
    </div>

    <div class="flex gap-2">
      <button
        type="button"
        class="flex-1 text-[11px] font-semibold px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 disabled:opacity-50"
        :disabled="busy || !canConfirm"
        data-testid="smart-drive-confirm-btn"
        @click="onConfirm"
      >
        {{ busy ? t('wg_sd_applying') : t('wg_sd_confirm') }}
      </button>
      <button
        type="button"
        class="text-[11px] font-medium px-3 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-100 disabled:opacity-50"
        :disabled="busy"
        data-testid="smart-drive-cancel-btn"
        @click="onCancel"
      >
        {{ t('wg_sd_cancel') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from '../composables/useI18n';
import type {
  SmartDriveCancelPayload,
  SmartDriveConfirmPayload,
  SmartDrivePendingPlan,
} from '../composables/useSmartDriveConfirm';

const { t } = useI18n();

const props = defineProps<{
  plan: SmartDrivePendingPlan | null;
  busy?: boolean;
  errorMessage?: string | null;
}>();

const emit = defineEmits<{
  (e: 'confirm', payload: SmartDriveConfirmPayload): void;
  (e: 'cancel', payload: SmartDriveCancelPayload): void;
}>();

const titleText = computed(() =>
  props.plan?.kind === 'organize'
    ? t('wg_sd_title_organize')
    : t('wg_sd_title_clean'),
);

const canConfirm = computed(
  () =>
    Boolean(props.plan?.planId?.trim()) &&
    Boolean(props.plan?.fingerprint?.trim()) &&
    (props.plan?.operations?.length ?? 0) > 0,
);

function opLabel(op: string): string {
  if (op === 'delete') return t('wg_sd_op_delete');
  if (op === 'move') return t('wg_sd_op_move');
  if (op === 'rename') return t('wg_sd_op_rename');
  return op;
}

function badgeClass(op: string): string {
  if (op === 'delete') return 'bg-rose-500/25 text-rose-200 border border-rose-400/40';
  if (op === 'move') return 'bg-sky-500/25 text-sky-200 border border-sky-400/40';
  if (op === 'rename') return 'bg-violet-500/25 text-violet-200 border border-violet-400/40';
  return 'bg-slate-600/40 text-slate-200 border border-slate-500/40';
}

function onConfirm() {
  if (!props.plan || !canConfirm.value || props.busy) return;
  emit('confirm', {
    planId: props.plan.planId,
    fingerprint: props.plan.fingerprint,
    confirmed: true,
  });
}

function onCancel() {
  if (!props.plan || props.busy) return;
  emit('cancel', { planId: props.plan.planId });
}
</script>
