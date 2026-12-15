import { describe, it, expect, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import SmartDriveConfirmModal from '../../src/components/SmartDriveConfirmModal.vue';
import {
  useSmartDriveConfirm,
  type SmartDrivePendingPlan,
} from '../../src/composables/useSmartDriveConfirm';

const SAMPLE_PLAN: SmartDrivePendingPlan = {
  planId: 'plan-17',
  kind: 'organize',
  count: 3,
  summary: '1 tệp xoá, 1 tệp di chuyển, 1 tệp đổi tên',
  operations: [
    { op: 'delete', source: 'E:/Downloads/temp-cache.tmp', detail: '12 MB' },
    {
      op: 'move',
      source: 'E:/Downloads/bao-cao.pdf',
      destination: 'E:/Documents/bao-cao.pdf',
    },
    {
      op: 'rename',
      source: 'E:/Downloads/IMG_001.jpg',
      destination: 'E:/Downloads/2026-12-15-hoa-don.jpg',
    },
  ],
  fingerprint: 'a'.repeat(64),
  expiresInSecs: 240,
};

describe('SmartDriveConfirmModal.vue (K271 / N29)', () => {
  it('hiển thị đầy đủ danh sách xoá / di chuyển / đổi tên và phát sự kiện xác nhận với planId + fingerprint + confirmed=true', async () => {
    const wrapper = mount(SmartDriveConfirmModal, {
      props: {
        plan: SAMPLE_PLAN,
        busy: false,
        errorMessage: null,
      },
    });

    expect(wrapper.find('[data-testid="smart-drive-confirm-dialog"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="smart-drive-plan-count"]').text()).toContain('3 mục');
    expect(wrapper.find('[data-testid="smart-drive-plan-count"]').text()).toContain('240s');

    const badges = wrapper.findAll('[data-testid="smart-drive-op-badge"]').map((n) => n.text());
    expect(badges).toEqual(['Xoá', 'Chuyển', 'Đổi tên']);

    const listText = wrapper.find('[data-testid="smart-drive-operations-list"]').text();
    expect(listText).toContain('E:/Downloads/temp-cache.tmp');
    expect(listText).toContain('E:/Downloads/bao-cao.pdf');
    expect(listText).toContain('E:/Documents/bao-cao.pdf');
    expect(listText).toContain('E:/Downloads/IMG_001.jpg');
    expect(listText).toContain('E:/Downloads/2026-12-15-hoa-don.jpg');

    await wrapper.find('[data-testid="smart-drive-confirm-btn"]').trigger('click');
    const confirmEvents = wrapper.emitted('confirm');
    expect(confirmEvents).toHaveLength(1);
    expect(confirmEvents?.[0]?.[0]).toEqual({
      planId: 'plan-17',
      fingerprint: 'a'.repeat(64),
      confirmed: true,
    });

    await wrapper.find('[data-testid="smart-drive-cancel-btn"]').trigger('click');
    const cancelEvents = wrapper.emitted('cancel');
    expect(cancelEvents).toHaveLength(1);
    expect(cancelEvents?.[0]?.[0]).toEqual({ planId: 'plan-17' });
  });

  it('fail-closed: vô hiệu hoá nút xác nhận khi thiếu fingerprint, không có thao tác hoặc đang busy, và hiện banner lỗi', async () => {
    const missingFp = mount(SmartDriveConfirmModal, {
      props: {
        plan: { ...SAMPLE_PLAN, fingerprint: '   ' },
        busy: false,
      },
    });
    const confirmBtn = missingFp.find('[data-testid="smart-drive-confirm-btn"]');
    expect((confirmBtn.element as HTMLButtonElement).disabled).toBe(true);
    await confirmBtn.trigger('click');
    expect(missingFp.emitted('confirm')).toBeUndefined();

    const busyWithError = mount(SmartDriveConfirmModal, {
      props: {
        plan: SAMPLE_PLAN,
        busy: true,
        errorMessage: 'Kế hoạch đã bị thay đổi sau khi xem (sai fingerprint).',
      },
    });
    expect(busyWithError.find('[data-testid="smart-drive-confirm-error"]').text()).toContain(
      'sai fingerprint',
    );
    expect(
      (busyWithError.find('[data-testid="smart-drive-confirm-btn"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (busyWithError.find('[data-testid="smart-drive-cancel-btn"]').element as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('không render khi plan = null', () => {
    const wrapper = mount(SmartDriveConfirmModal, {
      props: { plan: null },
    });
    expect(wrapper.find('[data-testid="smart-drive-confirm-dialog"]').exists()).toBe(false);
  });
});

describe('useSmartDriveConfirm (K271 / N29)', () => {
  it('chạy đủ vòng đời pending_plans -> confirm_apply -> response / error / cancel_plan và chống bấm đúp', () => {
    const sendMsg = vi.fn();
    const ctrl = useSmartDriveConfirm(sendMsg);

    ctrl.refreshPendingPlans();
    expect(sendMsg).toHaveBeenCalledWith('smart_drive:pending_plans', {});

    const pendingRes = ctrl.handleGatewayEvent('smart_drive:pending_plans_response', {
      plans: [SAMPLE_PLAN],
    });
    expect(pendingRes.handled).toBe(true);
    expect(ctrl.pendingPlan.value?.planId).toBe('plan-17');

    ctrl.confirmPlan();
    ctrl.confirmPlan(); // bấm đúp khi đang busy phải bị chặn
    expect(sendMsg).toHaveBeenCalledTimes(2);
    expect(sendMsg).toHaveBeenLastCalledWith('smart_drive:confirm_apply', {
      planId: 'plan-17',
      fingerprint: 'a'.repeat(64),
      confirmed: true,
    });
    expect(ctrl.busy.value).toBe(true);

    // Nếu backend từ chối (ví dụ sai fingerprint / hết hạn), giữ thẻ và hiện lỗi
    const errRes = ctrl.handleGatewayEvent('smart_drive:confirm_apply_error', {
      error: 'Kế hoạch đã hết hạn.',
    });
    expect(errRes.handled).toBe(true);
    expect(errRes.assistantMessage).toBe('Kế hoạch đã hết hạn.');
    expect(ctrl.busy.value).toBe(false);
    expect(ctrl.errorMessage.value).toBe('Kế hoạch đã hết hạn.');
    expect(ctrl.pendingPlan.value?.planId).toBe('plan-17');

    // Khi thực thi thành công, xoá thẻ và trả thông điệp chi tiết
    ctrl.confirmPlan();
    const okRes = ctrl.handleGatewayEvent('smart_drive:confirm_apply_response', {
      applied: true,
      planId: 'plan-17',
      detail: 'Đã thực thi 3 thao tác an toàn.',
    });
    expect(okRes.handled).toBe(true);
    expect(okRes.assistantMessage).toBe('Đã thực thi 3 thao tác an toàn.');
    expect(ctrl.pendingPlan.value).toBeNull();
    expect(ctrl.busy.value).toBe(false);
    expect(ctrl.errorMessage.value).toBeNull();

    // Huỷ kế hoạch
    ctrl.handleGatewayEvent('smart_drive:pending_plans_response', { plans: [SAMPLE_PLAN] });
    ctrl.cancelPlan();
    expect(sendMsg).toHaveBeenLastCalledWith('smart_drive:cancel_plan', { planId: 'plan-17' });
    ctrl.handleGatewayEvent('smart_drive:cancel_plan_response', {
      cancelled: true,
      planId: 'plan-17',
    });
    expect(ctrl.pendingPlan.value).toBeNull();
    expect(ctrl.busy.value).toBe(false);
  });
});
