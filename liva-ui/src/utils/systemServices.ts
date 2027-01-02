/**
 * systemServices.ts — Nguồn chung cho danh sách & số đếm thành phần hệ thống (KD38)
 * =================================================================================
 * Cả `DashboardApp.vue` và `SystemView.vue` đều gọi chung hàm tại đây để hai màn
 * hình luôn hiển thị đúng cùng một con số (6 thành phần có nguồn đo thật từ
 * `liva-native-core/src/system_status.rs`, bỏ hẳn thẻ ảo Gateway và Orchestrator).
 */

export type SystemServiceId =
  | "ai"
  | "memory"
  | "voice"
  | "stt"
  | "vram"
  | "telegram";

export type SystemServiceStatus =
  | "online"
  | "offline"
  | "degraded"
  | "loading"
  | "standby"
  | "not_configured"
  | "busy"
  | "unknown";

export interface SystemHealthProbe {
  status?: string;
  latencyMs?: number;
  detail?: string;
}

export interface SystemHealthChecks {
  gateway?: SystemHealthProbe & { wsClients?: number; skillsLoaded?: number };
  aiEngine?: SystemHealthProbe;
  orchestrator?: SystemHealthProbe;
  voiceEngine?: SystemHealthProbe;
  memory?: SystemHealthProbe;
  vramGuard?: SystemHealthProbe & { isYielded?: boolean };
  whisper?: SystemHealthProbe;
  remoteControl?: {
    enabled?: boolean;
    telegram?: { status?: string };
    zalo?: { status?: string };
  };
}

export interface SystemServiceEntry {
  id: SystemServiceId;
  status: SystemServiceStatus;
  latencyMs: number;
  rawDetail?: string;
  critical: boolean;
  optional: boolean;
}

export interface SystemServicesSummary {
  entries: SystemServiceEntry[];
  online: number;
  total: number;
}

export const SYSTEM_SERVICE_COUNT = 6;

const VALID_STATUSES: ReadonlySet<string> = new Set<SystemServiceStatus>([
  "online",
  "offline",
  "degraded",
  "loading",
  "standby",
  "not_configured",
  "busy",
  "unknown",
]);

/** 'busy' tính là đang chạy khoẻ: lõi đang giữ khoá vì đang phục vụ lượt hỏi đáp. */
export function isSystemServiceHealthy(status: string | undefined): boolean {
  return status === "online" || status === "busy";
}

function normalizeStatus(raw: string | undefined): SystemServiceStatus {
  if (!raw) return "offline";
  return VALID_STATUSES.has(raw) ? (raw as SystemServiceStatus) : "offline";
}

function makeDefaultEntries(status: SystemServiceStatus): SystemServiceEntry[] {
  return [
    { id: "ai", status, latencyMs: -1, critical: true, optional: false },
    { id: "memory", status, latencyMs: -1, critical: true, optional: false },
    { id: "voice", status, latencyMs: -1, critical: true, optional: false },
    { id: "stt", status, latencyMs: -1, critical: false, optional: false },
    { id: "vram", status, latencyMs: -1, critical: false, optional: true },
    { id: "telegram", status, latencyMs: -1, critical: false, optional: true },
  ];
}

export function resolveSystemServiceEntries(
  healthChecks: SystemHealthChecks | null | undefined,
  isConnected: boolean,
): SystemServiceEntry[] {
  if (!isConnected) return makeDefaultEntries("offline");
  if (!healthChecks) return makeDefaultEntries("loading");

  const vramStatus: SystemServiceStatus = healthChecks.vramGuard
    ? healthChecks.vramGuard.status
      ? normalizeStatus(healthChecks.vramGuard.status)
      : healthChecks.vramGuard.isYielded
        ? "degraded"
        : "online"
    : "offline";

  const tgEnabled = Boolean(healthChecks.remoteControl?.enabled);
  const tgStatus: SystemServiceStatus = tgEnabled
    ? healthChecks.remoteControl?.telegram?.status === "online"
      ? "online"
      : "standby"
    : "not_configured";
  const tgRaw = tgEnabled
    ? `Telegram: ${healthChecks.remoteControl?.telegram?.status || "standby"}`
    : undefined;

  return [
    {
      id: "ai",
      status: normalizeStatus(healthChecks.aiEngine?.status),
      latencyMs: healthChecks.aiEngine?.latencyMs ?? -1,
      rawDetail: healthChecks.aiEngine?.detail,
      critical: true,
      optional: false,
    },
    {
      id: "memory",
      status: normalizeStatus(healthChecks.memory?.status),
      latencyMs: -1,
      rawDetail: healthChecks.memory?.detail,
      critical: true,
      optional: false,
    },
    {
      id: "voice",
      status: normalizeStatus(healthChecks.voiceEngine?.status),
      latencyMs: healthChecks.voiceEngine?.latencyMs ?? -1,
      rawDetail: healthChecks.voiceEngine?.detail,
      critical: true,
      optional: false,
    },
    {
      id: "stt",
      status: normalizeStatus(healthChecks.whisper?.status),
      latencyMs: -1,
      rawDetail: healthChecks.whisper?.detail,
      critical: false,
      optional: false,
    },
    {
      id: "vram",
      status: vramStatus,
      latencyMs: -1,
      rawDetail: healthChecks.vramGuard?.detail,
      critical: false,
      optional: true,
    },
    {
      id: "telegram",
      status: tgStatus,
      latencyMs: -1,
      rawDetail: tgRaw,
      critical: false,
      optional: true,
    },
  ];
}

export function summarizeSystemServices(
  healthChecks: SystemHealthChecks | null | undefined,
  isConnected = true,
): SystemServicesSummary {
  const entries = resolveSystemServiceEntries(healthChecks, isConnected);
  const online = entries.filter((entry) => isSystemServiceHealthy(entry.status)).length;
  return {
    entries,
    online,
    total: entries.length,
  };
}
