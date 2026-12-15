import { ref } from 'vue';

export interface SmartDrivePlanOperation {
  op: 'delete' | 'move' | 'rename' | string;
  source: string;
  destination?: string;
  detail?: string;
}

export interface SmartDrivePendingPlan {
  planId: string;
  kind: 'clean' | 'organize' | string;
  count: number;
  summary: string;
  operations: SmartDrivePlanOperation[];
  fingerprint: string;
  expiresInSecs: number;
}

export interface SmartDriveConfirmPayload {
  planId: string;
  fingerprint: string;
  confirmed: true;
}

export interface SmartDriveCancelPayload {
  planId: string;
}

type SendCommandFn = (command: string, payload?: Record<string, unknown>) => void;

export function useSmartDriveConfirm(sendMsg: SendCommandFn) {
  const pendingPlan = ref<SmartDrivePendingPlan | null>(null);
  const busy = ref(false);
  const errorMessage = ref<string | null>(null);

  const refreshPendingPlans = () => {
    sendMsg('smart_drive:pending_plans', {});
  };

  const confirmPlan = (payload?: SmartDriveConfirmPayload) => {
    if (busy.value) return;
    const plan = pendingPlan.value;
    const targetPlanId = payload?.planId ?? plan?.planId ?? '';
    const targetFingerprint = payload?.fingerprint ?? plan?.fingerprint ?? '';
    if (!targetPlanId || !targetFingerprint) return;

    busy.value = true;
    errorMessage.value = null;
    sendMsg('smart_drive:confirm_apply', {
      planId: targetPlanId,
      fingerprint: targetFingerprint,
      confirmed: true,
    });
  };

  const cancelPlan = (payload?: SmartDriveCancelPayload) => {
    if (busy.value) return;
    const targetPlanId = payload?.planId ?? pendingPlan.value?.planId ?? '';
    if (!targetPlanId) return;

    busy.value = true;
    errorMessage.value = null;
    sendMsg('smart_drive:cancel_plan', { planId: targetPlanId });
  };

  /**
   * Xử lý các sự kiện phản hồi IPC của miền `smart_drive:*`.
   * Trả `true` nếu sự kiện đã được xử lý, kèm câu phản hồi (nếu cần đẩy vào khung chat).
   */
  const handleGatewayEvent = (
    event: string,
    payload: unknown,
  ): { handled: boolean; assistantMessage?: string } => {
    const obj =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined;

    if (event === 'smart_drive:pending_plans_response') {
      const plans = Array.isArray(obj?.plans)
        ? (obj.plans as SmartDrivePendingPlan[])
        : [];
      pendingPlan.value = plans.length > 0 ? plans[0] : null;
      if (!pendingPlan.value) {
        errorMessage.value = null;
      }
      busy.value = false;
      return { handled: true };
    }

    if (event === 'smart_drive:confirm_apply_response') {
      pendingPlan.value = null;
      busy.value = false;
      errorMessage.value = null;
      const detail =
        typeof obj?.detail === 'string' && obj.detail.trim()
          ? obj.detail
          : 'Đã thực thi kế hoạch dọn ổ đĩa.';
      return { handled: true, assistantMessage: detail };
    }

    if (event === 'smart_drive:confirm_apply_error') {
      busy.value = false;
      const err =
        typeof obj?.error === 'string' && obj.error.trim()
          ? obj.error
          : 'Không thể thực thi kế hoạch SmartDrive.';
      errorMessage.value = err;
      return { handled: true, assistantMessage: err };
    }

    if (event === 'smart_drive:cancel_plan_response') {
      pendingPlan.value = null;
      busy.value = false;
      errorMessage.value = null;
      return { handled: true };
    }

    if (
      event === 'smart_drive:cancel_plan_error' ||
      event === 'smart_drive:pending_plans_error'
    ) {
      busy.value = false;
      return { handled: true };
    }

    return { handled: false };
  };

  return {
    pendingPlan,
    busy,
    errorMessage,
    refreshPendingPlans,
    confirmPlan,
    cancelPlan,
    handleGatewayEvent,
  };
}
