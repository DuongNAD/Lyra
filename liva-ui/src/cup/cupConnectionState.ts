/**
 * cupConnectionState.ts — Suy diễn trạng thái hiển thị & chế độ ngủ của trang Cốc (D20)
 * ======================================================================================
 * Gộp trạng thái WebSocket loopback (`CupConnectionState`) và trạng thái cầu nối Body Link
 * (`CupControlStatusInbound`) thành 4 nhóm hiển thị rõ ràng:
 *   - `connecting`    (Đang nối)
 *   - `reconnecting`  (Nối lại)
 *   - `unpaired`      (Chưa ghép đôi)
 *   - `connected`     (Đã nối · Đã ghép đôi)
 *
 * Quy tắc ngủ (GĐ5): khi mất kết nối với LIVA (`reconnecting` hoặc mất WebSocket cầu nối),
 * `isSleeping = true` để nhân vật "ngủ" và màn tối dần; tự tỉnh (`isSleeping = false`) khi nối lại.
 */
import type { CupConnectionState, CupControlStatusInbound } from './CupTransport';
import { translateCup } from './cupI18n';

export type CupUiConnectionState = 'connecting' | 'reconnecting' | 'unpaired' | 'connected';

export interface CupUiStateSnapshot {
  connectionState: CupUiConnectionState;
  paired: boolean;
  isSleeping: boolean;
  connectionLabel: string;
  pairedLabel: string;
  reconnectDetail: string | null;
}

export function deriveCupUiState(
  transportState: CupConnectionState,
  bridgeStatus: CupControlStatusInbound | null,
  hasEverConnected: boolean,
  connectFailed = false,
): CupUiStateSnapshot {
  const paired = bridgeStatus?.paired ?? false;
  const pairedLabel = paired ? translateCup('cup_paired') : translateCup('cup_unpaired');

  // Trước khi lượt kết nối đầu tiên bắt đầu/thất bại: hiển thị đang nối, chưa ngủ.
  if (transportState === 'disconnected' && !hasEverConnected && !connectFailed && !bridgeStatus) {
    return {
      connectionState: 'connecting',
      paired: false,
      isSleeping: false,
      connectionLabel: translateCup('cup_conn_connecting'),
      pairedLabel: translateCup('cup_unpaired'),
      reconnectDetail: null,
    };
  }

  // Mất kênh cầu nối cục bộ sau khi đã từng nối hoặc kết nối đầu tiên thất bại
  if (transportState === 'disconnected') {
    if (bridgeStatus && !bridgeStatus.paired) {
      return {
        connectionState: 'unpaired',
        paired: false,
        isSleeping: true,
        connectionLabel: translateCup('cup_unpaired'),
        pairedLabel: translateCup('cup_unpaired'),
        reconnectDetail: null,
      };
    }
    return {
      connectionState: hasEverConnected || paired ? 'reconnecting' : 'reconnecting',
      paired,
      isSleeping: true,
      connectionLabel:
        hasEverConnected || paired ? translateCup('cup_conn_reconnecting') : translateCup('cup_conn_lost'),
      pairedLabel,
      reconnectDetail: null,
    };
  }

  if (transportState === 'connecting' || !bridgeStatus) {
    return {
      connectionState: 'connecting',
      paired,
      isSleeping: false,
      connectionLabel: translateCup('cup_conn_connecting'),
      pairedLabel,
      reconnectDetail: null,
    };
  }

  if (!bridgeStatus.paired || bridgeStatus.connection === 'unpaired' || bridgeStatus.connection === 'pairing') {
    return {
      connectionState: 'unpaired',
      paired: false,
      isSleeping: false,
      connectionLabel:
        bridgeStatus.connection === 'pairing' ? translateCup('cup_conn_pairing') : translateCup('cup_unpaired'),
      pairedLabel: translateCup('cup_unpaired'),
      reconnectDetail: null,
    };
  }

  if (bridgeStatus.connection === 'reconnecting') {
    const attempt = typeof bridgeStatus.attempt === 'number' && bridgeStatus.attempt > 0
      ? translateCup('cup_reconnect_attempt', { attempt: bridgeStatus.attempt })
      : null;
    return {
      connectionState: 'reconnecting',
      paired: true,
      isSleeping: true,
      connectionLabel: translateCup('cup_conn_reconnecting'),
      pairedLabel: translateCup('cup_paired'),
      reconnectDetail: attempt,
    };
  }

  if (bridgeStatus.connection === 'connecting') {
    return {
      connectionState: 'connecting',
      paired: true,
      isSleeping: false,
      connectionLabel: translateCup('cup_conn_connecting'),
      pairedLabel: translateCup('cup_paired'),
      reconnectDetail: null,
    };
  }

  return {
    connectionState: 'connected',
    paired: true,
    isSleeping: false,
    connectionLabel: translateCup('cup_conn_connected'),
    pairedLabel: translateCup('cup_paired'),
    reconnectDetail: null,
  };
}
