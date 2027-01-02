import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildCupMcpToolManifest,
  CUP_CAMERA_COOLDOWN_MS,
  CUP_CAMERA_PRE_CAPTURE_NOTICE_MS,
  CUP_EXPRESSION_DEFAULT_HOLD_MS,
  CUP_EXPRESSION_DEFAULT_INTENSITY,
  CUP_MCP_EXPRESSION_ALLOWLIST,
  CUP_MCP_PROTOCOL_VERSION,
  CUP_MCP_SERVER_NAME,
  CUP_MCP_WLED_ALLOWED_PATHS,
  CUP_PHOTO_MAX_RAW_BYTES,
  CupMcpUiDelegate,
  dataUrlToJpegBase64,
  DEFAULT_CAMERA_TOOL_ENABLED,
  estimateBase64DecodedBytes,
  getDefaultCameraNoticeMessage,
  parseCameraNoticeParams,
  parseCaptureFrameParams,
  parseSetExpressionParams,
  type CapturedJpegFrame,
  type CupCameraNoticeState,
  type CupExpressionName,
  type CupUiStatusSnapshot,
} from '../../src/cup/cupMcpDelegate';

function makeSnapshot(overrides: Partial<CupUiStatusSnapshot> = {}): CupUiStatusSnapshot {
  return {
    sleeping: false,
    connectionState: 'connected',
    paired: true,
    presenceState: 'present',
    activeExpression: 'neutral',
    cameraNoticeVisible: false,
    shutterClosed: false,
    ...overrides,
  };
}

function fakeJpegFrame(bytes: number, width = 640, height = 480): CapturedJpegFrame {
  // Chuỗi base64 hợp lệ, độ dài khớp kích thước byte mục tiêu (không dùng chuỗi ngẫu nhiên entropy cao).
  const b64Len = Math.ceil(bytes / 3) * 4;
  return {
    mimeType: 'image/jpeg',
    base64: 'A'.repeat(b64Len),
    width,
    height,
    bytes,
  };
}

describe('cupMcpDelegate.ts — Hợp đồng MCP UI & Quyền riêng tư (QD-D21-CUP-MCP)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('bảng khai báo tool mặc định v1 tắt cứng cup_take_photo, đặt server "cup" và khoá SSRF cho cup_set_led', () => {
    expect(CUP_MCP_SERVER_NAME).toBe('cup');
    expect(CUP_MCP_PROTOCOL_VERSION).toBe('2024-11-05');
    expect(DEFAULT_CAMERA_TOOL_ENABLED).toBe(false);
    expect(CUP_MCP_WLED_ALLOWED_PATHS).toEqual(['/json/state', '/json/info']);

    // Mặc định v1: tuyệt đối KHÔNG có cup_take_photo trong tools/list
    const v1Manifest = buildCupMcpToolManifest();
    expect(v1Manifest.map((t) => t.name)).toEqual([
      'cup_set_expression',
      'cup_set_led',
      'cup_set_outfit',
      'cup_get_status',
    ]);
    expect(v1Manifest.map((t) => t.qualifiedName)).toEqual([
      'cup/cup_set_expression',
      'cup/cup_set_led',
      'cup/cup_set_outfit',
      'cup/cup_get_status',
    ]);
    expect(v1Manifest.every((t) => t.execPolicy === 'auto')).toBe(true);

    // Chống SSRF: cup_set_led không nhận url/host/ip và cấm additionalProperties
    const ledTool = v1Manifest.find((t) => t.name === 'cup_set_led');
    expect(ledTool).toBeDefined();
    const ledProps = (ledTool?.inputSchema.properties ?? {}) as Record<string, unknown>;
    expect(ledTool?.inputSchema.additionalProperties).toBe(false);
    expect('url' in ledProps).toBe(false);
    expect('host' in ledProps).toBe(false);
    expect('ip' in ledProps).toBe(false);

    // GĐ5 opt-in: thêm cup_take_photo với ExecPolicy 'ask' (ProposeOnly)
    const g5Manifest = buildCupMcpToolManifest({ cameraToolEnabled: true });
    const photoTool = g5Manifest.find((t) => t.name === 'cup_take_photo');
    expect(photoTool).toBeDefined();
    expect(photoTool?.qualifiedName).toBe('cup/cup_take_photo');
    expect(photoTool?.execPolicy).toBe('ask');
  });

  it('set_outfit thay đúng bộ được gọi tên, không có thì kể các bộ đang có', async () => {
    const outfit = (id: string, ten: string) => ({ id, ten, tep: `${id}.vrm`, nhanVat: 'lyra' });
    const items = [outfit('goc', 'Đồ thường ngày'), outfit('cy-noel', 'Áo Noel')];
    let worn = items[0];
    const wear = vi.fn((next: (typeof items)[number]) => {
      worn = next;
    });
    const options = { applyExpression: vi.fn(), getUiState: () => makeSnapshot(), onCameraNoticeChange: vi.fn() };
    const delegate = new CupMcpUiDelegate({ ...options, wardrobe: { closet: () => ({ items, worn }), wear } });
    const ask = (target: CupMcpUiDelegate, outfitName: unknown) =>
      target.handleRequest({
        type: 'mcp_ui_request',
        req_id: 'o1',
        action: 'set_outfit',
        params: { outfit: outfitName },
      });

    expect(await ask(delegate, 'đồ noel đi')).toMatchObject({
      ok: true,
      result: { outfit: 'Áo Noel', message: 'Đang thay sang bộ "Áo Noel"' },
    });
    expect(await ask(delegate, 'áo noel')).toMatchObject({ ok: true, result: { message: 'Đang mặc sẵn bộ "Áo Noel"' } });
    expect(wear).toHaveBeenCalledTimes(1);

    const missing = await ask(delegate, 'áo dài');
    expect(missing).toMatchObject({ ok: false, error_code: 'OUTFIT_NOT_FOUND' });
    expect(missing.error).toContain('Đồ thường ngày, Áo Noel');
    for (const bad of [undefined, 3, 'x'.repeat(81)]) {
      expect(await ask(delegate, bad)).toMatchObject({ ok: false, error_code: 'INVALID_PARAMS' });
    }
    const empty = new CupMcpUiDelegate(options);
    expect(await ask(empty, 'đồ noel')).toMatchObject({ ok: false, error_code: 'NO_WARDROBE' });

    const status = await delegate.handleRequest({ type: 'mcp_ui_request', req_id: 's1', action: 'get_ui_status' });
    expect(status.result).toMatchObject({ outfit: 'Áo Noel', outfits: ['Đồ thường ngày', 'Áo Noel'] });
  });

  it('set_expression chỉ nhận đúng 6 biểu cảm trong allowlist, kiểm biên tham số và từ chối khi cốc đang ngủ', async () => {
    let sleeping = false;
    let activeExpression: CupExpressionName = 'neutral';
    const applyExpression = vi.fn((emotion: CupExpressionName) => {
      activeExpression = emotion;
    });
    const delegate = new CupMcpUiDelegate({
      applyExpression,
      getUiState: () => makeSnapshot({ sleeping, activeExpression }),
      onCameraNoticeChange: vi.fn(),
    });

    for (const emotion of CUP_MCP_EXPRESSION_ALLOWLIST) {
      const res = await delegate.handleRequest({
        type: 'mcp_ui_request',
        req_id: `expr-${emotion}`,
        action: 'set_expression',
        params: { emotion },
      });
      expect(res.ok).toBe(true);
      expect(res.result).toEqual({
        emotion,
        intensity: CUP_EXPRESSION_DEFAULT_INTENSITY,
        hold_ms: CUP_EXPRESSION_DEFAULT_HOLD_MS,
        applied: true,
      });
      expect(applyExpression).toHaveBeenLastCalledWith(
        emotion,
        CUP_EXPRESSION_DEFAULT_INTENSITY,
        CUP_EXPRESSION_DEFAULT_HOLD_MS,
      );
    }

    // Tham số tuỳ chỉnh hợp lệ (cả chữ hoa đầu được chuẩn hoá)
    const custom = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'expr-custom',
      action: 'set_expression',
      params: { emotion: ' Happy ', intensity: 0.6, hold_ms: 2500 },
    });
    expect(custom.ok).toBe(true);
    expect(applyExpression).toHaveBeenLastCalledWith('happy', 0.6, 2500);

    // Từ chối biểu cảm lạ hoặc tham số ngoài biên
    applyExpression.mockClear();
    const invalidCases: Array<Record<string, unknown> | undefined> = [
      undefined,
      { emotion: 'evil_script' },
      { emotion: '../happy' },
      { emotion: 123 },
      { emotion: 'happy', intensity: -0.1 },
      { emotion: 'happy', intensity: 1.5 },
      { emotion: 'happy', intensity: Number.NaN },
      { emotion: 'happy', hold_ms: 100 },
      { emotion: 'happy', hold_ms: 20_000 },
      { emotion: 'happy', hold_ms: 1500.5 },
    ];
    for (const bad of invalidCases) {
      const res = await delegate.handleRequest({
        type: 'mcp_ui_request',
        req_id: 'expr-bad',
        action: 'set_expression',
        params: bad,
      });
      expect(res.ok).toBe(false);
      expect(res.error_code).toBe('INVALID_PARAMS');
    }
    expect(applyExpression).not.toHaveBeenCalled();

    // Khi đang ngủ (mất kết nối LIVA) -> trả CUP_SLEEPING, không gọi VRMEngine
    sleeping = true;
    const sleepRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'expr-sleep',
      action: 'set_expression',
      params: { emotion: 'surprised' },
    });
    expect(sleepRes.ok).toBe(false);
    expect(sleepRes.error_code).toBe('CUP_SLEEPING');
    expect(applyExpression).not.toHaveBeenCalled();
  });

  it('get_ui_status luôn trả đủ trạng thái UI sạch (không rò rỉ bí mật) kể cả khi cốc đang ngủ', async () => {
    const delegate = new CupMcpUiDelegate({
      applyExpression: vi.fn(),
      getUiState: () =>
        makeSnapshot({
          sleeping: true,
          connectionState: 'reconnecting',
          activeExpression: 'relaxed',
          cameraNoticeVisible: false,
          shutterClosed: true,
        }),
      onCameraNoticeChange: vi.fn(),
    });

    const res = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'status-1',
      action: 'get_ui_status',
    });
    expect(res).toEqual({
      type: 'mcp_ui_response',
      req_id: 'status-1',
      ok: true,
      result: {
        sleeping: true,
        connection_state: 'reconnecting',
        paired: true,
        presence_state: 'present',
        active_expression: 'relaxed',
        camera_tool_enabled: false,
        camera_notice_visible: false,
        shutter_closed: true,
      },
    });
  });

  it('camera_notice bật/tắt biểu ngữ đúng pha, tự ẩn theo duration_ms và từ chối tham số lỗi', async () => {
    vi.useFakeTimers();
    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: (n) => notices.push(n),
    });

    const showRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'notice-1',
      action: 'camera_notice',
      params: { visible: true, phase: 'preparing', message: 'Cảnh báo chụp ảnh', duration_ms: 1500 },
    });
    expect(showRes.ok).toBe(true);
    expect(notices.at(-1)).toEqual({
      visible: true,
      phase: 'preparing',
      message: 'Cảnh báo chụp ảnh',
    });

    vi.advanceTimersByTime(1500);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });

    const badNotice = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'notice-bad',
      action: 'camera_notice',
      params: { visible: 'yes' },
    });
    expect(badNotice.ok).toBe(false);
    expect(badNotice.error_code).toBe('INVALID_PARAMS');
    expect(parseCameraNoticeParams({ visible: true, phase: 'bad' }).ok).toBe(false);
    expect(parseCameraNoticeParams({ visible: true, duration_ms: 99_999 }).ok).toBe(false);
    delegate.dispose();
  });

  it('capture_frame bị tắt cứng mặc định ở v1 (TOOL_DISABLED_IN_V1) và không chạm camera hay biểu ngữ', async () => {
    const captureSpy = vi.fn(async () => fakeJpegFrame(12_000));
    const noticeSpy = vi.fn();
    const delegate = new CupMcpUiDelegate({
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: noticeSpy,
      captureFrame: captureSpy,
    });

    expect(delegate.isCameraToolEnabled).toBe(false);
    const res = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-v1',
      action: 'capture_frame',
    });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('TOOL_DISABLED_IN_V1');
    expect(captureSpy).not.toHaveBeenCalled();
    expect(noticeSpy).not.toHaveBeenCalled();
  });

  it('GĐ5 capture_frame cưỡng chế: kiểm nắp che, bật cảnh báo >= 500 ms trước khi chụp, nén <= 180 KiB, cooldown 10 s và luôn tắt cảnh báo', async () => {
    let nowMs = 100_000;
    let shutterClosed = true;
    const trace: string[] = [];
    const seenQualities: number[] = [];

    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      now: () => nowMs,
      sleep: async (ms) => {
        trace.push(`sleep:${ms}`);
        nowMs += ms;
      },
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot({ shutterClosed }),
      onCameraNoticeChange: (n) => {
        trace.push(`notice:${n.visible ? n.phase : 'hidden'}`);
      },
      captureFrame: async ({ quality }) => {
        seenQualities.push(quality);
        trace.push(`capture:q${quality}`);
        // Mức đầu (75) vượt 180 KiB -> phải tự hạ chất lượng xuống 55 để vừa khung 256 KiB
        if (quality > 60) {
          return fakeJpegFrame(CUP_PHOTO_MAX_RAW_BYTES + 20_000);
        }
        return fakeJpegFrame(42_000);
      },
    });

    // 1. Nắp che vật lý đang đóng -> chặn ngay, không bật cảnh báo hay chụp
    const shutterRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-shutter',
      action: 'capture_frame',
    });
    expect(shutterRes.ok).toBe(false);
    expect(shutterRes.error_code).toBe('CAMERA_SHUTTER_CLOSED');
    expect(trace).toEqual([]);

    // 2. Mở nắp che -> chụp thành công theo đúng thứ tự riêng tư bắt buộc
    shutterClosed = false;
    const okRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-ok',
      action: 'capture_frame',
      params: { max_width: 640, quality: 75 },
    });
    expect(okRes.ok).toBe(true);
    expect(seenQualities).toEqual([75, 55]);
    expect(okRes.result?.mime_type).toBe('image/jpeg');
    expect(okRes.result?.bytes).toBeLessThanOrEqual(CUP_PHOTO_MAX_RAW_BYTES);
    expect(trace).toEqual([
      'notice:preparing',
      `sleep:${CUP_CAMERA_PRE_CAPTURE_NOTICE_MS}`,
      'notice:capturing',
      'capture:q75',
      'capture:q55',
      'notice:hidden',
    ]);
    // Khẳng định cảnh báo hiển thị VÀ chờ đủ 500 ms TRƯỚC mọi lời gọi chụp
    expect(trace.indexOf('notice:preparing')).toBeLessThan(trace.indexOf('capture:q75'));
    expect(trace.indexOf(`sleep:${CUP_CAMERA_PRE_CAPTURE_NOTICE_MS}`)).toBeLessThan(
      trace.indexOf('capture:q75'),
    );
    expect(trace.at(-1)).toBe('notice:hidden');

    // 3. Gọi lại trong thời gian cooldown (< 10 s) -> bị chặn CAMERA_COOLDOWN
    nowMs += CUP_CAMERA_COOLDOWN_MS - 1_000;
    const coolRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-cool',
      action: 'capture_frame',
    });
    expect(coolRes.ok).toBe(false);
    expect(coolRes.error_code).toBe('CAMERA_COOLDOWN');
  });

  it('GĐ5 capture_frame chặn 2 lượt song song, báo PHOTO_TOO_LARGE khi vượt trần ở mọi mức nén và tắt biểu ngữ khi exception', async () => {
    let releaseCapture!: () => void;
    const notices: CupCameraNoticeState[] = [];
    const concurrentDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: () =>
        new Promise<CapturedJpegFrame | null>((resolve, reject) => {
          releaseCapture = () => reject(new Error('camera unplugged'));
          void resolve;
        }),
    });

    const firstPromise = concurrentDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-1',
      action: 'capture_frame',
    });
    await Promise.resolve();
    const secondRes = await concurrentDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-2',
      action: 'capture_frame',
    });
    expect(secondRes.ok).toBe(false);
    expect(secondRes.error_code).toBe('CAPTURE_IN_PROGRESS');

    releaseCapture();
    const firstRes = await firstPromise;
    expect(firstRes.ok).toBe(false);
    expect(firstRes.error_code).toBe('CAMERA_CAPTURE_FAILED');
    expect(concurrentDelegate.isCaptureInFlight).toBe(false);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });

    // Mọi mức nén đều vượt 180 KiB -> PHOTO_TOO_LARGE
    const oversizeDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: vi.fn(),
      captureFrame: async () => fakeJpegFrame(CUP_PHOTO_MAX_RAW_BYTES + 10_000),
    });
    const oversizeRes = await oversizeDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'cap-big',
      action: 'capture_frame',
    });
    expect(oversizeRes.ok).toBe(false);
    expect(oversizeRes.error_code).toBe('PHOTO_TOO_LARGE');

    // Hành động lạ & parser biên
    const unknownRes = await oversizeDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'bad-act',
      action: 'run_shell' as unknown as 'get_ui_status',
    });
    expect(unknownRes.ok).toBe(false);
    expect(unknownRes.error_code).toBe('UNKNOWN_ACTION');
    expect(parseCaptureFrameParams({ max_width: 1280 }).ok).toBe(false);
    expect(parseCaptureFrameParams({ quality: 99 }).ok).toBe(false);
    expect(parseSetExpressionParams({ emotion: 'happy' }).ok).toBe(true);
  });

  it('dataUrlToJpegBase64 chỉ chấp nhận image/jpeg base64 hợp lệ và tính đúng số byte gốc', () => {
    expect(estimateBase64DecodedBytes('')).toBe(0);
    expect(estimateBase64DecodedBytes('QUJD')).toBe(3); // "ABC"
    expect(estimateBase64DecodedBytes('QUI=')).toBe(2); // "AB"
    expect(estimateBase64DecodedBytes('QQ==')).toBe(1); // "A"

    const ok = dataUrlToJpegBase64('data:image/jpeg;base64,QUJD');
    expect(ok).toEqual({ mimeType: 'image/jpeg', base64: 'QUJD', bytes: 3 });

    expect(dataUrlToJpegBase64('data:image/png;base64,QUJD')).toBeNull();
    expect(dataUrlToJpegBase64('data:image/jpeg;base64,')).toBeNull();
    expect(dataUrlToJpegBase64('data:image/jpeg;base64,not valid!')).toBeNull();
  });

  it('LD28-01: kiểm lại shutterClosed và dispose() sau giấc ngủ cảnh báo 500ms, và không khoá camera khi đồng hồ NTP nhảy lùi', async () => {
    // 1. Nắp che camera đóng giữa giấc ngủ cảnh báo -> KHÔNG được gọi captureFrame
    let shutterClosed = false;
    let resumeSleep!: () => void;
    const captureSpy = vi.fn(async () => fakeJpegFrame(1024));
    const notices: CupCameraNoticeState[] = [];
    const shutterDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 500,
      sleep: () =>
        new Promise<void>((resolve) => {
          resumeSleep = resolve;
        }),
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot({ shutterClosed }),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: captureSpy,
    });

    const shutterPromise = shutterDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-shutter',
      action: 'capture_frame',
    });
    await Promise.resolve();
    shutterClosed = true;
    resumeSleep();
    const shutterRes = await shutterPromise;
    expect(shutterRes.ok).toBe(false);
    expect(shutterRes.error_code).toBe('CAMERA_SHUTTER_CLOSED');
    expect(captureSpy).not.toHaveBeenCalled();
    expect(shutterDelegate.isCaptureInFlight).toBe(false);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });

    // 2. dispose() gọi giữa giấc ngủ cảnh báo -> KHÔNG được gọi captureFrame
    let resumeDisposeSleep!: () => void;
    const disposedCaptureSpy = vi.fn(async () => fakeJpegFrame(1024));
    const disposeDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 500,
      sleep: () =>
        new Promise<void>((resolve) => {
          resumeDisposeSleep = resolve;
        }),
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: vi.fn(),
      captureFrame: disposedCaptureSpy,
    });

    const disposePromise = disposeDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-dispose',
      action: 'capture_frame',
    });
    await Promise.resolve();
    disposeDelegate.dispose();
    resumeDisposeSleep();
    const disposeRes = await disposePromise;
    expect(disposeRes.ok).toBe(false);
    expect(disposeRes.error_code).toBe('DELEGATE_DISPOSED');
    expect(disposedCaptureSpy).not.toHaveBeenCalled();

    // 3. Đồng hồ NTP nhảy lùi sau lượt chụp -> không khoá camera vô thời hạn
    let clockMs = 1_700_000_000_000;
    const ntpCaptureSpy = vi.fn(async () => fakeJpegFrame(1024));
    const ntpDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      cooldownMs: 3_000,
      now: () => clockMs,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: vi.fn(),
      captureFrame: ntpCaptureSpy,
    });

    const first = await ntpDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-ntp-1',
      action: 'capture_frame',
    });
    expect(first.ok).toBe(true);
    // Đồng hồ tường nhảy lùi 10 phút sau khi đồng bộ NTP trên Pi không RTC
    clockMs -= 600_000;
    const second = await ntpDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-ntp-2',
      action: 'capture_frame',
    });
    expect(second.ok).toBe(true);
    expect(ntpCaptureSpy).toHaveBeenCalledTimes(2);

    // 4. dispose() trong lúc await captureFrame() -> trả DELEGATE_DISPOSED và không phát khung ảnh
    const midDisposeDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: vi.fn(),
      captureFrame: async () => {
        midDisposeDelegate.dispose();
        return fakeJpegFrame(1024);
      },
    });
    const midDisposeRes = await midDisposeDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-mid-dispose',
      action: 'capture_frame',
    });
    expect(midDisposeRes.ok).toBe(false);
    expect(midDisposeRes.error_code).toBe('DELEGATE_DISPOSED');

    // 5. Nắp che đóng giữa vòng thử nén bậc thang -> dừng ngay trả CAMERA_SHUTTER_CLOSED
    let shutterStepClosed = false;
    let attempt = 0;
    const stepShutterDelegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot({ shutterClosed: shutterStepClosed }),
      onCameraNoticeChange: vi.fn(),
      captureFrame: async () => {
        attempt += 1;
        shutterStepClosed = true;
        // Lượt đầu quá cỡ để sang lượt thử chất lượng kế tiếp
        return fakeJpegFrame(CUP_PHOTO_MAX_RAW_BYTES + 4096);
      },
    });
    const stepShutterRes = await stepShutterDelegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'ld28-step-shutter',
      action: 'capture_frame',
    });
    expect(attempt).toBe(1);
    expect(stepShutterRes.ok).toBe(false);
    expect(stepShutterRes.error_code).toBe('CAMERA_SHUTTER_CLOSED');
  });

  it('camera_notice có duration_ms không tự ẩn biểu ngữ khi capture_frame đang chạy (N7)', async () => {
    vi.useFakeTimers();
    try {
      let releaseCapture!: (frame: CapturedJpegFrame) => void;
      const notices: CupCameraNoticeState[] = [];
      const delegate = new CupMcpUiDelegate({
        cameraToolEnabled: true,
        preCaptureNoticeMs: 0,
        sleep: async () => undefined,
        applyExpression: vi.fn(),
        getUiState: () => makeSnapshot(),
        onCameraNoticeChange: (n) => notices.push(n),
        captureFrame: () =>
          new Promise<CapturedJpegFrame>((resolve) => {
            releaseCapture = resolve;
          }),
      });

      const capturePromise = delegate.handleRequest({
        type: 'mcp_ui_request',
        req_id: 'n7-cap',
        action: 'capture_frame',
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(delegate.isCaptureInFlight).toBe(true);

      const noticeRes = await delegate.handleRequest({
        type: 'mcp_ui_request',
        req_id: 'n7-notice',
        action: 'camera_notice',
        params: { visible: true, phase: 'capturing', duration_ms: 500 },
      });
      expect(noticeRes.ok).toBe(true);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(notices.at(-1)?.visible).toBe(true);

      releaseCapture(fakeJpegFrame(1024));
      const captureRes = await capturePromise;
      expect(captureRes.ok).toBe(true);
      expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });
      delegate.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('KD22: camera_notice visible=false giữa lúc chụp bị từ chối và giữ nguyên biểu ngữ tới khi chụp xong', async () => {
    let releaseCapture!: (frame: CapturedJpegFrame) => void;
    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: () =>
        new Promise<CapturedJpegFrame>((resolve) => {
          releaseCapture = resolve;
        }),
    });

    const capturePromise = delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-cap-ok',
      action: 'capture_frame',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(delegate.isCaptureInFlight).toBe(true);
    const countBeforeHide = notices.length;
    const expectedCapturing = {
      visible: true,
      phase: 'capturing' as const,
      message: getDefaultCameraNoticeMessage('capturing'),
    };
    expect(notices.at(-1)).toEqual(expectedCapturing);

    // Bridge hết giờ photo_timeout gửi lệnh ẩn tường minh trong lúc UI vẫn đang chụp -> phải từ chối
    const hideRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-hide-mid',
      action: 'camera_notice',
      params: { visible: false, phase: 'idle', message: '' },
    });
    expect(hideRes.ok).toBe(false);
    expect(hideRes.error_code).toBe('CAPTURE_IN_PROGRESS');
    expect(hideRes.error).toBeTruthy();
    expect(notices.length).toBe(countBeforeHide);
    expect(notices.at(-1)).toEqual(expectedCapturing);

    // Chụp xong -> biểu ngữ tự tắt trong finally; sau đó lệnh ẩn hoạt động lại bình thường
    releaseCapture(fakeJpegFrame(1024));
    const captureRes = await capturePromise;
    expect(captureRes.ok).toBe(true);
    expect(delegate.isCaptureInFlight).toBe(false);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });

    const hideAfterRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-hide-after',
      action: 'camera_notice',
      params: { visible: false },
    });
    expect(hideAfterRes.ok).toBe(true);
    delegate.dispose();
  });

  it('KD22: từ chối ẩn giữa lúc chụp nhưng vẫn tắt biểu ngữ khi chụp lỗi', async () => {
    let failCapture!: (err: Error) => void;
    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: () =>
        new Promise<CapturedJpegFrame>((_resolve, reject) => {
          failCapture = reject;
        }),
    });

    const capturePromise = delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-cap-err',
      action: 'capture_frame',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(delegate.isCaptureInFlight).toBe(true);

    const hideRes = await delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-hide-during-err',
      action: 'camera_notice',
      params: { visible: false },
    });
    expect(hideRes.ok).toBe(false);
    expect(hideRes.error_code).toBe('CAPTURE_IN_PROGRESS');
    expect(notices.at(-1)?.visible).toBe(true);

    failCapture(new Error('camera io timeout'));
    const captureRes = await capturePromise;
    expect(captureRes.ok).toBe(false);
    expect(captureRes.error_code).toBe('CAMERA_CAPTURE_FAILED');
    expect(delegate.isCaptureInFlight).toBe(false);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });
    delegate.dispose();
  });

  it('KD22: camera_notice visible=true với chữ hoặc pha khác giữa lúc chụp không làm mất chữ đang báo chụp', async () => {
    let releaseCapture!: (frame: CapturedJpegFrame) => void;
    const notices: CupCameraNoticeState[] = [];
    const delegate = new CupMcpUiDelegate({
      cameraToolEnabled: true,
      preCaptureNoticeMs: 0,
      sleep: async () => undefined,
      applyExpression: vi.fn(),
      getUiState: () => makeSnapshot(),
      onCameraNoticeChange: (n) => notices.push(n),
      captureFrame: () =>
        new Promise<CapturedJpegFrame>((resolve) => {
          releaseCapture = resolve;
        }),
    });

    const capturePromise = delegate.handleRequest({
      type: 'mcp_ui_request',
      req_id: 'kd22-cap-overwrite',
      action: 'capture_frame',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(delegate.isCaptureInFlight).toBe(true);
    const expectedCapturing = {
      visible: true,
      phase: 'capturing' as const,
      message: getDefaultCameraNoticeMessage('capturing'),
    };
    const countBeforeOverwrite = notices.length;
    expect(notices.at(-1)).toEqual(expectedCapturing);

    const overwritePayloads: Array<Record<string, unknown>> = [
      { visible: true, phase: 'capturing', message: 'Đang đồng bộ dữ liệu' },
      { visible: true, phase: 'done' },
      { visible: true, phase: 'idle', message: 'Đã xong' },
      { visible: true, phase: 'capturing', message: '   ' },
    ];
    for (const [idx, params] of overwritePayloads.entries()) {
      const res = await delegate.handleRequest({
        type: 'mcp_ui_request',
        req_id: `kd22-overwrite-${idx}`,
        action: 'camera_notice',
        params,
      });
      expect(res.ok).toBe(false);
      expect(res.error_code).toBe('CAPTURE_IN_PROGRESS');
      expect(notices.length).toBe(countBeforeOverwrite);
      expect(notices.at(-1)).toEqual(expectedCapturing);
    }

    releaseCapture(fakeJpegFrame(1024));
    const captureRes = await capturePromise;
    expect(captureRes.ok).toBe(true);
    expect(notices.at(-1)).toEqual({ visible: false, phase: 'idle', message: '' });
    delegate.dispose();
  });
});
