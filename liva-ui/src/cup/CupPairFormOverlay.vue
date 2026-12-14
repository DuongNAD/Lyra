<script setup lang="ts">
/**
 * CupPairFormOverlay.vue — Đường dự phòng B: form ghép đôi bàn phím USB ẩn mặc định (K251)
 * =========================================================================================
 * - Ẩn hoàn toàn mặc định; chỉ hiện khi Cốc ở trạng thái `unpaired` và người dùng nhấn phím
 *   trên bàn phím USB cắm tạm hoặc khi Cốc báo không có camera lúc kích hoạt quét QR.
 * - Điều hướng 100% bàn phím (`Tab` / `Shift+Tab` / `Enter` / `Esc`), ô mã PIN 6 số dùng
 *   `type="password"` + `autocomplete="off"` + `inputmode="numeric"`.
 * - Xoá sạch ref mã PIN ngay sau khi gửi `submit` hoặc khi đóng/unmount; 0 log PIN.
 */
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  DEFAULT_PAIR_FORM_PORT,
  validatePairFormInput,
  type PairFormValidationError,
  type ValidatedPairFormPayload,
} from './cupPairForm';
import { useI18n } from './cupI18n';

const props = withDefaults(
  defineProps<{
    submitting?: boolean;
    notice?: string | null;
    errorMessage?: string | null;
    initialHostChar?: string;
  }>(),
  {
    submitting: false,
    notice: null,
    errorMessage: null,
    initialHostChar: '',
  },
);

const emit = defineEmits<{
  submit: [payload: ValidatedPairFormPayload];
  close: [];
}>();

const { t } = useI18n();

const hostInputRef = ref<HTMLInputElement | null>(null);
const hostInput = ref(props.initialHostChar ?? '');
const portInput = ref(String(DEFAULT_PAIR_FORM_PORT));
const codeInput = ref('');
const localErrorCode = ref<PairFormValidationError | null>(null);

function clearSensitiveInputs(): void {
  codeInput.value = '';
}

function errorTextFor(code: PairFormValidationError | null): string {
  switch (code) {
    case 'missing_host':
      return t('cup_pair_err_missing_host');
    case 'invalid_host':
      return t('cup_pair_err_invalid_host');
    case 'invalid_port':
      return t('cup_pair_err_invalid_port');
    case 'invalid_code':
      return t('cup_pair_err_invalid_code');
    default:
      return '';
  }
}

function handleClose(): void {
  clearSensitiveInputs();
  localErrorCode.value = null;
  emit('close');
}

function handleSubmit(): void {
  if (props.submitting) return;
  const result = validatePairFormInput({
    host: hostInput.value,
    port: portInput.value,
    code: codeInput.value,
  });
  if (!result.ok) {
    localErrorCode.value = result.errorCode;
    return;
  }
  localErrorCode.value = null;
  const payload = result.value;
  clearSensitiveInputs();
  emit('submit', payload);
}

function handleOverlayKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    handleClose();
  }
}

watch(
  () => props.initialHostChar,
  (char) => {
    if (char && hostInput.value.length === 0) {
      hostInput.value = char;
    }
  },
);

onMounted(() => {
  void nextTick(() => {
    hostInputRef.value?.focus();
  });
});

onUnmounted(() => {
  clearSensitiveInputs();
});
</script>

<template>
  <div
    class="cup-pair-backdrop"
    data-testid="cup-pair-form-overlay"
    role="dialog"
    aria-modal="true"
    :aria-label="t('cup_pair_form_dialog_aria')"
    @click.self="handleClose"
    @keydown="handleOverlayKeyDown"
  >
    <section class="cup-pair-card" data-testid="cup-pair-form-card">
      <header class="cup-pair-header">
        <div class="cup-pair-title-group">
          <span class="cup-pair-eyebrow">{{ t('cup_pair_form_eyebrow') }}</span>
          <h2 class="cup-pair-title">{{ t('cup_pair_form_title') }}</h2>
        </div>
        <button
          type="button"
          class="cup-pair-close"
          data-testid="cup-pair-form-close"
          :aria-label="t('cup_pair_form_close_aria')"
          @click="handleClose"
        >
          ✕
        </button>
      </header>

      <p v-if="notice" class="cup-pair-notice" data-testid="cup-pair-form-notice" role="status">
        {{ notice }}
      </p>

      <form class="cup-pair-form" data-testid="cup-pair-form" @submit.prevent="handleSubmit">
        <label class="cup-pair-field">
          <span class="cup-pair-label">{{ t('cup_pair_form_host_label') }}</span>
          <input
            ref="hostInputRef"
            v-model="hostInput"
            type="text"
            class="cup-pair-input"
            data-testid="cup-pair-host-input"
            name="liva_pair_host"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="192.168.1.25"
            :disabled="submitting"
          />
        </label>

        <label class="cup-pair-field">
          <span class="cup-pair-label">{{ t('cup_pair_form_port_label') }}</span>
          <input
            v-model="portInput"
            type="text"
            inputmode="numeric"
            class="cup-pair-input"
            data-testid="cup-pair-port-input"
            name="liva_pair_port"
            autocomplete="off"
            spellcheck="false"
            placeholder="9443"
            :disabled="submitting"
          />
        </label>

        <label class="cup-pair-field">
          <span class="cup-pair-label">{{ t('cup_pair_form_code_label') }}</span>
          <input
            v-model="codeInput"
            type="password"
            inputmode="numeric"
            maxlength="7"
            class="cup-pair-input cup-pair-input--pin"
            data-testid="cup-pair-code-input"
            name="liva_pair_pin"
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            placeholder="••••••"
            :disabled="submitting"
          />
        </label>

        <p
          v-if="localErrorCode || errorMessage"
          class="cup-pair-error"
          data-testid="cup-pair-form-error"
          role="alert"
        >
          {{ localErrorCode ? errorTextFor(localErrorCode) : errorMessage }}
        </p>

        <div class="cup-pair-actions">
          <button
            type="button"
            class="cup-pair-btn cup-pair-btn--secondary"
            data-testid="cup-pair-cancel-btn"
            :disabled="submitting"
            @click="handleClose"
          >
            {{ t('cup_pair_form_cancel') }}
          </button>
          <button
            type="submit"
            class="cup-pair-btn cup-pair-btn--primary"
            data-testid="cup-pair-submit-btn"
            :disabled="submitting"
          >
            {{ submitting ? t('cup_pair_form_submitting') : t('cup_pair_form_submit') }}
          </button>
        </div>
      </form>

      <p class="cup-pair-hint" data-testid="cup-pair-form-hint">
        {{ t('cup_pair_form_hint') }}
      </p>
    </section>
  </div>
</template>

<style scoped>
.cup-pair-backdrop {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 64px 16px 24px;
  background: rgba(2, 6, 23, 0.84);
  z-index: 26;
}

.cup-pair-card {
  width: min(100%, 348px);
  border-radius: 18px;
  padding: 18px 18px 16px;
  background: rgba(15, 23, 42, 0.96);
  border: 1px solid rgba(56, 189, 248, 0.4);
  box-shadow: 0 18px 42px rgba(0, 0, 0, 0.68);
  color: #f8fafc;
}

.cup-pair-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
}

.cup-pair-title-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cup-pair-eyebrow {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: #38bdf8;
}

.cup-pair-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: #f8fafc;
}

.cup-pair-close {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(30, 41, 59, 0.9);
  color: #e2e8f0;
  font-size: 13px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.cup-pair-notice {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: 10px;
  background: rgba(30, 64, 175, 0.35);
  border: 1px solid rgba(96, 165, 250, 0.45);
  color: #dbeafe;
  font-size: 12px;
  line-height: 1.4;
}

.cup-pair-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.cup-pair-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.cup-pair-label {
  font-size: 12px;
  font-weight: 500;
  color: rgba(203, 213, 225, 0.92);
}

.cup-pair-input {
  width: 100%;
  box-sizing: border-box;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid rgba(148, 163, 184, 0.38);
  background: rgba(2, 6, 23, 0.85);
  color: #f8fafc;
  font-family: ui-monospace, 'Cascadia Mono', 'SFMono-Regular', monospace;
  font-size: 13.5px;
  outline: none;
}

.cup-pair-input:focus {
  border-color: #38bdf8;
  box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.32);
}

.cup-pair-input--pin {
  letter-spacing: 0.24em;
}

.cup-pair-error {
  margin: 2px 0 0;
  padding: 7px 10px;
  border-radius: 8px;
  background: rgba(153, 27, 27, 0.42);
  border: 1px solid rgba(248, 113, 113, 0.65);
  color: #fecaca;
  font-size: 12px;
  line-height: 1.35;
}

.cup-pair-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.cup-pair-btn {
  padding: 8px 14px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  border: 1px solid transparent;
}

.cup-pair-btn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.cup-pair-btn--secondary {
  background: rgba(30, 41, 59, 0.85);
  border-color: rgba(148, 163, 184, 0.35);
  color: #e2e8f0;
}

.cup-pair-btn--primary {
  background: #0284c7;
  border-color: rgba(125, 211, 252, 0.65);
  color: #f8fafc;
}

.cup-pair-hint {
  margin: 12px 0 0;
  padding-top: 10px;
  border-top: 1px solid rgba(148, 163, 184, 0.14);
  font-size: 11px;
  line-height: 1.45;
  color: rgba(148, 163, 184, 0.88);
}
</style>
