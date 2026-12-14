import { describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import {
  DEFAULT_PAIR_FORM_PORT,
  shouldOpenPairFormOnKeyDown,
  validatePairFormInput,
} from '../../src/cup/cupPairForm';
import CupPairFormOverlay from '../../src/cup/CupPairFormOverlay.vue';
import CupApp from '../../src/cup/CupApp.vue';
import { MockCupTransport } from '../../src/cup/CupTransport';
import { logger } from '../../src/utils/logger';

const CupAppStubs = {
  VRMEngine: { template: '<div data-testid="vrm-stub" />' },
  CupStageBackdrop: { template: '<div data-testid="stage-stub" />' },
};

describe('K251 cupPairForm.ts — kiểm định biểu mẫu dự phòng bàn phím USB', () => {
  it('chấp nhận host/port/code hợp lệ và chuẩn hoá mã XXX-XXX về 6 chữ số', () => {
    expect(DEFAULT_PAIR_FORM_PORT).toBe(9443);
    expect(
      validatePairFormInput({
        host: ' 192.168.1.40 ',
        port: '9443',
        code: '314-159',
      }),
    ).toEqual({
      ok: true,
      value: {
        host: '192.168.1.40',
        port: 9443,
        code: '314159',
      },
    });
  });

  it('trả mã lỗi chính xác cho từng trường không hợp lệ mà không chứa PIN', () => {
    expect(validatePairFormInput({ host: '  ', port: 9443, code: '123456' })).toEqual({
      ok: false,
      errorCode: 'missing_host',
    });
    expect(validatePairFormInput({ host: 'http://bad', port: 9443, code: '123456' })).toEqual({
      ok: false,
      errorCode: 'invalid_host',
    });
    expect(validatePairFormInput({ host: '192.168.1.40', port: '0', code: '123456' })).toEqual({
      ok: false,
      errorCode: 'invalid_port',
    });
    expect(validatePairFormInput({ host: '192.168.1.40', port: '9443', code: '12345' })).toEqual({
      ok: false,
      errorCode: 'invalid_code',
    });
  });

  it('chỉ mở Form B bằng phím khi unpaired, không xung đột phím Space / I / F1 / Escape / modifier', () => {
    const baseState = { isUnpaired: true, isFormOpen: false, isInfoOpen: false };
    const noMod = { ctrlKey: false, metaKey: false, altKey: false };

    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: 'F2', code: 'F2' }, baseState)).toBe(true);
    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: 'Enter', code: 'Enter' }, baseState)).toBe(true);
    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: '1', code: 'Digit1' }, baseState)).toBe(true);

    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: ' ', code: 'Space' }, baseState)).toBe(false);
    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: 'i', code: 'KeyI' }, baseState)).toBe(false);
    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: 'F1', code: 'F1' }, baseState)).toBe(false);
    expect(shouldOpenPairFormOnKeyDown({ ...noMod, key: 'Escape', code: 'Escape' }, baseState)).toBe(false);
    expect(
      shouldOpenPairFormOnKeyDown({ ctrlKey: true, metaKey: false, altKey: false, key: '1', code: 'Digit1' }, baseState),
    ).toBe(false);
    expect(
      shouldOpenPairFormOnKeyDown({ ...noMod, key: 'F2', code: 'F2' }, { ...baseState, isUnpaired: false }),
    ).toBe(false);
    expect(
      shouldOpenPairFormOnKeyDown({ ...noMod, key: 'F2', code: 'F2' }, { ...baseState, isFormOpen: true }),
    ).toBe(false);
    expect(
      shouldOpenPairFormOnKeyDown({ ...noMod, key: 'F2', code: 'F2' }, { ...baseState, isInfoOpen: true }),
    ).toBe(false);
  });
});

describe('K251 CupPairFormOverlay.vue & tích hợp Form B trong CupApp.vue', () => {
  it('ẩn mã PIN với type=password + autocomplete=off, xoá sạch PIN ngay sau submit hoặc Esc', async () => {
    const wrapper = mount(CupPairFormOverlay, {
      props: { notice: 'Không có camera' },
    });

    const hostInput = wrapper.find('[data-testid="cup-pair-host-input"]');
    const portInput = wrapper.find('[data-testid="cup-pair-port-input"]');
    const codeInput = wrapper.find('[data-testid="cup-pair-code-input"]');

    expect(codeInput.attributes('type')).toBe('password');
    expect(codeInput.attributes('autocomplete')).toBe('off');
    expect(codeInput.attributes('inputmode')).toBe('numeric');
    expect(wrapper.find('[data-testid="cup-pair-form-close"]').attributes('aria-label')).toBeTruthy();

    // Báo lỗi từng trường mà không phản hồi PIN
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);

    await hostInput.setValue('http://bad');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);

    await hostInput.setValue('192.168.1.50');
    await portInput.setValue('99999');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);

    await portInput.setValue('9443');
    await codeInput.setValue('1234');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').text()).not.toContain('1234');

    // Submit hợp lệ -> phát sự kiện và xoá sạch PIN khỏi input ngay lập tức
    await codeInput.setValue('567-890');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.emitted('submit')).toEqual([
      [{ host: '192.168.1.50', port: 9443, code: '567890' }],
    ]);
    expect((codeInput.element as HTMLInputElement).value).toBe('');

    // Nhấn phím thường không đóng overlay, nhấn Escape đóng overlay
    await wrapper.find('[data-testid="cup-pair-form-overlay"]').trigger('keydown', { key: 'Tab' });
    expect(wrapper.emitted('close')).toBeUndefined();
    await wrapper.find('[data-testid="cup-pair-form-overlay"]').trigger('keydown', { key: 'Escape' });
    expect(wrapper.emitted('close')).toHaveLength(1);

    // prop initialHostChar watch khi host đang rỗng & submitting=true chặn gửi lặp & hiển thị errorMessage prop
    await hostInput.setValue('');
    await wrapper.setProps({
      initialHostChar: '1',
      submitting: true,
      errorMessage: 'Lỗi ghép đôi thử nghiệm',
    });
    expect((hostInput.element as HTMLInputElement).value).toBe('1');
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').text()).toContain('Lỗi ghép đôi');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    expect(wrapper.emitted('submit')).toHaveLength(1);
    await wrapper.setProps({ submitting: false });
    await wrapper.find('[data-testid="cup-pair-cancel-btn"]').trigger('click');
    expect(wrapper.emitted('close')).toHaveLength(2);
    wrapper.unmount();
  });

  it('ẩn mặc định trên CupApp khi unpaired, mở khi nhấn phím USB F2, gửi pair_submit không log PIN và đóng khi ghép xong', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const transport = new MockCupTransport();

    const wrapper = mount(CupApp, {
      props: { transport },
      global: { stubs: CupAppStubs },
    });
    await flushPromises();

    // Khi connected -> nhấn F2 KHÔNG mở Form B
    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', code: 'F2' }));
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    // Chuyển unpaired -> vẫn ẩn mặc định cho tới khi nhấn phím
    transport.emitControl({ type: 'status', connection: 'unpaired', paired: false });
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    // Nhấn phím '1' -> mở Form B với ký tự đầu '1' trong ô Host
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', code: 'Digit1' }));
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(true);
    expect(
      (wrapper.find('[data-testid="cup-pair-host-input"]').element as HTMLInputElement).value,
    ).toBe('1');

    // Nhập IP và PIN rồi submit -> gửi pair_submit không có server_fp, 0 log PIN
    await wrapper.find('[data-testid="cup-pair-host-input"]').setValue('192.168.1.88');
    await wrapper.find('[data-testid="cup-pair-code-input"]').setValue('829-410');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    await flushPromises();

    expect(transport.sentControls).toContainEqual({
      type: 'pair_submit',
      host: '192.168.1.88',
      port: 9443,
      code: '829410',
    });

    // Nhận pairing_result ok=false lúc Form B đang mở -> báo lỗi an toàn & mở lại nút gửi
    transport.emitControl({
      type: 'pairing_result',
      ok: false,
      error_code: 'ErrPairLocked',
      message: 'sai ma 829410',
    });
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);

    // Nhận pairing_result ok=true -> đóng Form B
    transport.emitControl({ type: 'pairing_result', ok: true, device_id: 'cup-test-1' });
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    // Nhánh lỗi Form B: sendControl throw và transport mất kết nối
    transport.emitControl({ type: 'status', connection: 'unpaired', paired: false });
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', code: 'F2' }));
    await flushPromises();

    const sendErrSpy = vi.spyOn(transport, 'sendControl').mockImplementation(() => {
      throw new Error('send_fail');
    });
    await wrapper.find('[data-testid="cup-pair-host-input"]').setValue('192.168.1.88');
    await wrapper.find('[data-testid="cup-pair-code-input"]').setValue('111222');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);
    sendErrSpy.mockRestore();

    transport.disconnect();
    await wrapper.find('[data-testid="cup-pair-code-input"]').setValue('111222');
    await wrapper.find('[data-testid="cup-pair-form"]').trigger('submit');
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-error"]').exists()).toBe(true);

    // Gọi openPairForm khi đã paired là no-op
    transport.emitControl({ type: 'status', connection: 'connected', paired: true });
    await flushPromises();
    (wrapper.vm as unknown as { openPairForm: () => void }).openPairForm();
    await flushPromises();
    expect(wrapper.find('[data-testid="cup-pair-form-overlay"]').exists()).toBe(false);

    const allLogs = [
      ...warnSpy.mock.calls.flat().map(String),
      ...infoSpy.mock.calls.flat().map(String),
    ].join('\n');
    expect(allLogs).not.toContain('829410');
    expect(allLogs).not.toContain('829-410');

    wrapper.unmount();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });
});
