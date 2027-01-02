<script setup lang="ts">
/**
 * SystemView.vue — Giám sát Hệ thống (KD34: ngôn ngữ dễ hiểu cho người mới)
 * =========================================================================
 * Chỉ hiển thị 6 thành phần có nguồn đo thật từ lõi Rust (`system_status.rs`),
 * bỏ hẳn hai thẻ ảo cũ ("Gateway" đã gỡ từ 09/2026 và "Orchestrator" không tồn
 * tại trong lõi). Nói rõ thành phần nào đang tắt do người dùng chưa bật hay
 * không áp dụng trên máy. Mọi thông số kỹ thuật nằm trong mục mở rộng.
 */
import { ref, computed, onMounted, onUnmounted, onActivated, onDeactivated } from "vue";
import { useGateway } from "../../composables/useGateway";
import { useI18n } from "../../composables/useI18n";
import { profileHardware, type HardwareProfile } from "../../utils/HardwareDetector";

interface HealthProbe { status?: string; latencyMs?: number; detail?: string }
interface HealthChecks {
  gateway?: HealthProbe & { wsClients?: number; skillsLoaded?: number };
  aiEngine?: HealthProbe;
  orchestrator?: HealthProbe;
  voiceEngine?: HealthProbe;
  memory?: HealthProbe;
  vramGuard?: HealthProbe & { isYielded?: boolean };
  whisper?: HealthProbe;
  remoteControl?: {
    enabled?: boolean;
    telegram?: { status?: string };
    zalo?: { status?: string };
  };
}
interface OsStats {
  networkStatus?: string;
  diskInfo?: string;
  cpuModel?: string;
  totalRamGB?: number;
}
interface TelemetryEntry { level: string; time: number | string; message: string }
interface SystemStatusExt {
  healthChecks?: HealthChecks;
  osStats?: OsStats;
  telemetry?: TelemetryEntry[];
  engineMode?: string;
  rssMemory?: number;
  uptime?: number;
  memoryUsage?: number;
  model?: string;
}

const gateway = useGateway();
const { t, currentLang } = useI18n();
const isVi = computed(() => currentLang?.value !== 'en-US');
const hardware = ref<HardwareProfile | null>(null);
const hc = computed(() => (gateway.systemStatus.value as SystemStatusExt)?.healthChecks || null);
const osStats = computed<OsStats>(() => (gateway.systemStatus.value as SystemStatusExt)?.osStats || {});
const telemetry = computed<TelemetryEntry[]>(() => (gateway.systemStatus.value as SystemStatusExt)?.telemetry || []);
const preflightReport = computed(() => gateway.preflightReport.value);

type ServiceStatus =
  | 'online'
  | 'offline'
  | 'degraded'
  | 'loading'
  | 'standby'
  | 'not_configured'
  | 'busy'
  | 'unknown';

interface SvcCard {
  id: string;
  name: string;
  status: ServiceStatus;
  latencyMs: number;
  detail: string;
  rawDetail: string;
  critical: boolean;
  optional: boolean;
}

function formatDecimalText(text: string): string {
  if (!isVi.value) return text;
  return text.replace(/(\d+)\.(\d+)/g, '$1,$2');
}

function formatBytesFriendly(bytes: number | undefined): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '--';
  if (bytes >= 1024 ** 3) {
    const gb = (bytes / 1024 ** 3).toFixed(2);
    return `${isVi.value ? gb.replace('.', ',') : gb} GB`;
  }
  return `${Math.round(bytes / 1048576)} MB`;
}

function humanizeProbeDetail(
  id: string,
  status: ServiceStatus,
  rawDetail: string | undefined,
): string {
  const raw = (rawDetail ?? '').trim();
  if (status === 'loading') return t('sys_checking');
  if (status === 'offline' && !raw) return t('sys_status_disconnected');

  if (id === 'ai') {
    if (status === 'busy') return t('sys_detail_ai_busy');
    if (status === 'offline') return t('sys_detail_ai_offline');
    if (raw) {
      const gpuMatch = /(\d+)\s*lớp\s*GPU/i.exec(raw);
      if (gpuMatch && Number(gpuMatch[1]) > 0) return t('sys_detail_ai_gpu');
      if (gpuMatch && Number(gpuMatch[1]) === 0) return t('sys_detail_ai_cpu');
    }
    return t('sys_detail_ai_ready');
  }

  if (id === 'memory') {
    if (status === 'offline') return t('sys_detail_mem_offline');
    const factsMatch = /(\d+)\s*ký\s*ức/i.exec(raw);
    if (factsMatch) {
      return status === 'degraded'
        ? t('sys_detail_mem_limited', { count: factsMatch[1] })
        : t('sys_detail_mem_ready_count', { count: factsMatch[1] });
    }
    return status === 'degraded' ? t('sys_detail_mem_degraded') : t('sys_detail_mem_ready');
  }

  if (id === 'voice') {
    if (status === 'busy') return t('sys_detail_voice_busy');
    if (status === 'degraded' || status === 'offline') return t('sys_detail_voice_limited');
    return t('sys_detail_voice_ready');
  }

  if (id === 'stt') {
    if (status === 'busy') return t('sys_detail_stt_busy');
    if (status === 'offline') return t('sys_detail_stt_offline');
    if (status === 'not_configured') return t('sys_not_enabled');
    if (status === 'unknown') return t('sys_detail_stt_unknown');
    if (/parakeet/i.test(raw)) return t('sys_detail_stt_parakeet');
    if (/nemotron/i.test(raw)) return t('sys_detail_stt_nemotron');
    return t('sys_detail_stt_ready');
  }

  if (id === 'vram') {
    if (status === 'unknown') return t('sys_detail_gpu_cpu_only');
    if (status === 'degraded') return t('sys_detail_gpu_yielded');
    const vramMatch = /VRAM\s+(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)\s*GB\s*\((\d+)%\)/i.exec(raw);
    if (vramMatch) {
      const used = isVi.value ? vramMatch[1].replace('.', ',') : vramMatch[1];
      const total = isVi.value ? vramMatch[2].replace('.', ',') : vramMatch[2];
      return t('sys_detail_gpu_vram', { used, total, pct: vramMatch[3] });
    }
    return raw ? formatDecimalText(raw) : t('sys_detail_gpu_ready');
  }

  if (id === 'telegram') {
    if (status === 'not_configured') return t('sys_detail_remote_off');
    if (status === 'online') return t('sys_detail_remote_on');
    if (status === 'standby') return t('sys_detail_remote_standby');
    return t('sys_detail_remote_off');
  }

  return raw ? formatDecimalText(raw) : '--';
}

function makeCard(
  id: string,
  name: string,
  status: string | undefined,
  latencyMs: number | undefined,
  rawDetail: string | undefined,
  critical: boolean,
  optional: boolean,
): SvcCard {
  const st = (status || 'offline') as ServiceStatus;
  return {
    id,
    name,
    status: st,
    latencyMs: latencyMs ?? -1,
    detail: humanizeProbeDetail(id, st, rawDetail),
    rawDetail: rawDetail ? formatDecimalText(rawDetail) : '--',
    critical,
    optional,
  };
}

function defaultCards(s: ServiceStatus): SvcCard[] {
  const raw = s === 'loading' ? t('sys_checking') : t('sys_status_disconnected');
  return [
    makeCard('ai', t('sys_svc_ai'), s, -1, raw, true, false),
    makeCard('memory', t('sys_svc_memory'), s, -1, raw, true, false),
    makeCard('voice', t('sys_svc_voice'), s, -1, raw, true, false),
    makeCard('stt', t('sys_svc_stt'), s, -1, raw, false, false),
    makeCard('vram', t('sys_svc_gpu'), s, -1, raw, false, true),
    makeCard('telegram', t('sys_svc_remote'), s, -1, raw, false, true),
  ];
}

// Chỉ giữ 6 thành phần có nguồn đo thật trong `liva-native-core/src/system_status.rs`.
// Không hiển thị thẻ "Gateway" (đã bỏ từ 09/2026) hay "Orchestrator" (không tồn tại trong lõi).
const services = computed<SvcCard[]>(() => {
  const h = hc.value;
  const conn = gateway.isConnected.value;
  if (!conn) return defaultCards('offline');
  if (!h) return defaultCards('loading');

  const tgEnabled = Boolean(h.remoteControl?.enabled);
  const tgStatus: ServiceStatus = tgEnabled
    ? (h.remoteControl?.telegram?.status === 'online' ? 'online' : 'standby')
    : 'not_configured';
  const tgRaw = tgEnabled
    ? `Telegram: ${h.remoteControl?.telegram?.status || 'standby'}`
    : t('sys_not_enabled');

  return [
    makeCard('ai', t('sys_svc_ai'), h.aiEngine?.status, h.aiEngine?.latencyMs, h.aiEngine?.detail, true, false),
    makeCard('memory', t('sys_svc_memory'), h.memory?.status, -1, h.memory?.detail, true, false),
    makeCard('voice', t('sys_svc_voice'), h.voiceEngine?.status, h.voiceEngine?.latencyMs, h.voiceEngine?.detail, true, false),
    makeCard('stt', t('sys_svc_stt'), h.whisper?.status, -1, h.whisper?.detail, false, false),
    makeCard(
      'vram',
      t('sys_svc_gpu'),
      h.vramGuard?.status || (h.vramGuard?.isYielded ? 'degraded' : 'online'),
      -1,
      h.vramGuard?.detail,
      false,
      true,
    ),
    makeCard('telegram', t('sys_svc_remote'), tgStatus, -1, tgRaw, false, true),
  ];
});

// 'busy' tính là khoẻ: lõi đang bận vì đang phục vụ lượt trò chuyện.
const KHOE = new Set<ServiceStatus>(['online', 'busy']);

const activeCount = computed(() => services.value.filter((s) => KHOE.has(s.status)).length);

const healthScore = computed(() => {
  const crit = services.value.filter((s) => s.critical);
  const ok = crit.filter((s) => KHOE.has(s.status)).length;
  const pct = Math.round((ok / Math.max(crit.length, 1)) * 100);
  return {
    score: pct,
    kind: pct === 100 ? 'healthy' : pct >= 50 ? 'degraded' : 'critical',
    label: pct === 100 ? t('sys_healthy') : pct >= 50 ? t('sys_degraded') : t('sys_critical'),
    color: pct === 100 ? 'var(--color-success)' : pct >= 50 ? 'var(--color-warning)' : 'var(--color-danger)',
  };
});

// Giải thích minh bạch các thành phần không chạy cùng lúc với điểm sức khoẻ (KD34 mục 4)
const inactiveExplanations = computed<string[]>(() => {
  if (!gateway.isConnected.value) return [t('sys_note_disconnected')];
  if (!hc.value) return [];

  const notes: string[] = [];
  const userOff = services.value.filter((s) => s.status === 'not_configured');
  if (userOff.length) {
    notes.push(t('sys_note_user_disabled', { names: userOff.map((s) => s.name).join(', ') }));
  }
  const notApplicable = services.value.filter((s) => s.status === 'unknown');
  if (notApplicable.length) {
    notes.push(t('sys_note_not_applicable', { names: notApplicable.map((s) => s.name).join(', ') }));
  }
  const standby = services.value.filter((s) => s.status === 'standby');
  if (standby.length) {
    notes.push(t('sys_note_standby', { names: standby.map((s) => s.name).join(', ') }));
  }
  const troubled = services.value.filter((s) => s.status === 'offline' || s.status === 'degraded');
  if (troubled.length) {
    notes.push(t('sys_note_troubled', { names: troubled.map((s) => s.name).join(', ') }));
  }
  return notes;
});

// Metrics thân thiện & kỹ thuật
const uptime = computed(() => {
  const u = (gateway.systemStatus.value as SystemStatusExt)?.uptime;
  if (!u) return '--';
  const h = Math.floor(u / 3600);
  const m = Math.floor((u % 3600) / 60);
  const s = Math.floor(u % 60);
  if (isVi.value) {
    return h > 0 ? `${h} giờ ${m} phút` : `${m} phút ${s} giây`;
  }
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
});
const ramUsingFriendly = computed(() =>
  formatBytesFriendly((gateway.systemStatus.value as SystemStatusExt)?.rssMemory),
);
const commitMem = computed(() =>
  formatBytesFriendly((gateway.systemStatus.value as SystemStatusExt)?.memoryUsage),
);
const rssMem = computed(() =>
  formatBytesFriendly((gateway.systemStatus.value as SystemStatusExt)?.rssMemory),
);
const engineMode = computed(() =>
  (gateway.systemStatus.value as SystemStatusExt)?.engineMode === 'native'
    ? 'Native (in-process)'
    : '--',
);
const aiModel = computed<string>(() =>
  String((gateway.systemStatus.value as SystemStatusExt)?.model || '--'),
);
const capabilityMeta = computed<string>(() => {
  const detail = hc.value?.gateway?.detail;
  return detail ? detail.replace(/^0\s*client\s*·\s*/i, '') : '--';
});

let timer: ReturnType<typeof setInterval> | null = null;
const startPoll = () => {
  if (!timer) {
    gateway.sendMsg('get_system_status');
    timer = setInterval(() => gateway.sendMsg('get_system_status'), 3000);
  }
};
const stopPoll = () => {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
};
onMounted(() => {
  hardware.value = profileHardware();
  gateway.sendMsg('get_preflight_status');
});
onActivated(startPoll);
onDeactivated(stopPoll);
onUnmounted(stopPoll);

function badgeCls(s: ServiceStatus) {
  if (s === 'online' || s === 'busy') return 'badge-success';
  if (s === 'degraded') return 'badge-warning';
  if (s === 'loading' || s === 'standby' || s === 'unknown') return 'badge-info';
  if (s === 'not_configured') return 'badge-muted';
  return 'badge-danger';
}

function badgeTxt(s: ServiceStatus) {
  switch (s) {
    case 'online': return t('sys_status_online');
    case 'busy': return t('sys_status_busy');
    case 'degraded': return t('sys_status_degraded');
    case 'loading': return t('sys_status_loading');
    case 'standby': return t('sys_status_standby');
    case 'unknown': return t('sys_status_unknown');
    case 'not_configured': return t('sys_status_not_configured');
    default: return t('sys_status_offline');
  }
}
</script>

<template>
  <div class="system-view animate-fadeIn">
    <div class="page-header">
      <h1 class="section-title">{{ t('sys_title') }}</h1>
      <p class="page-desc">{{ t('sys_desc') }}</p>
    </div>

    <!-- Health Banner -->
    <div class="health-banner" :style="{ '--hc': healthScore.color }">
      <div class="h-ring">
        <svg viewBox="0 0 36 36"><circle cx="18" cy="18" r="15.5" fill="none" stroke="var(--border-default)" stroke-width="3"/>
        <circle cx="18" cy="18" r="15.5" fill="none" :stroke="healthScore.color" stroke-width="3" stroke-linecap="round" :stroke-dasharray="`${healthScore.score * 0.975} 97.5`" transform="rotate(-90 18 18)" style="transition:stroke-dasharray .8s"/></svg>
        <span class="h-score">{{ healthScore.score }}</span>
      </div>
      <div class="h-info">
        <span class="h-label" :style="{ color: healthScore.color }">{{ healthScore.label }}</span>
        <span class="h-sub">{{ t('sys_running_ratio', { active: activeCount, total: services.length }) }}</span>
        <ul v-if="inactiveExplanations.length" class="h-notes" data-testid="sys-inactive-summary">
          <li v-for="(note, idx) in inactiveExplanations" :key="idx">{{ note }}</li>
        </ul>
      </div>
      <div class="h-meta">
        <div class="hm"><span class="hm-l">{{ t('sys_uptime') }}</span><span class="hm-v">{{ uptime }}</span></div>
        <div class="hm"><span class="hm-l">{{ t('sys_ram_used') }}</span><span class="hm-v">{{ ramUsingFriendly }}</span></div>
        <div class="hm"><span class="hm-l">{{ t('sys_model') }}</span><span class="hm-v model-t" :title="aiModel">{{ aiModel }}</span></div>
      </div>
    </div>

    <!-- Service Cards (chỉ 6 thành phần có thật từ lõi) -->
    <div class="section-subtitle" style="margin-top:var(--space-lg)">
      {{ t('sys_service_health', { count: activeCount, total: services.length }) }}
    </div>
    <div class="svc-grid">
      <div v-for="svc in services" :key="svc.id" :class="['svc-card', svc.status]" :data-testid="`svc-card-${svc.id}`">
        <div :class="['svc-strip', svc.status]"></div>
        <div class="svc-body">
          <div class="svc-top">
            <div class="svc-info">
              <h3 class="svc-name">{{ svc.name }}</h3>
              <p class="svc-detail" :title="svc.detail">{{ svc.detail }}</p>
            </div>
            <span :class="['dot', svc.status]"></span>
          </div>
          <div class="svc-bottom">
            <span :class="['badge', badgeCls(svc.status)]">{{ badgeTxt(svc.status) }}</span>
            <span class="svc-lat" v-if="svc.latencyMs >= 0">{{ svc.latencyMs }} ms</span>
          </div>
        </div>
      </div>
    </div>

    <!-- Kiểm tra tài nguyên trước khi chạy -->
    <div class="section-subtitle" style="margin-top:var(--space-lg)">{{ t('sys_preflight_title') }}</div>
    <div class="card preflight-card" data-testid="preflight-report">
      <div v-if="!preflightReport" class="preflight-empty">{{ t('sys_preflight_loading') }}</div>
      <div v-else-if="!preflightReport.items.length" class="preflight-empty">{{ t('sys_preflight_empty') }}</div>
      <div v-else class="preflight-list">
        <div v-for="item in preflightReport.items" :key="item.name" class="preflight-row">
          <span :class="['preflight-mark', item.available === true ? 'ok' : item.available === false ? 'missing' : 'unknown']">
            {{ item.available === true ? '✓' : item.available === false ? '✗' : '?' }}
          </span>
          <div class="preflight-body">
            <div class="preflight-name">{{ item.name }}</div>
            <div class="preflight-status">{{ formatDecimalText(item.status) }}</div>
            <div v-if="item.consequence" class="preflight-consequence">{{ item.consequence }}</div>
          </div>
          <span :class="['badge', item.available === true ? 'badge-success' : item.available === false ? 'badge-danger' : 'badge-warning']">
            {{ item.available === true ? t('sys_pf_ready') : item.available === false ? t('sys_pf_missing') : t('sys_pf_unconfigured') }}
          </span>
        </div>
      </div>
    </div>

    <!-- Chi tiết kỹ thuật (thu gọn mặc định để người mới không bị ngợp) -->
    <details class="card tech-details" data-testid="sys-tech-details">
      <summary class="tech-summary">{{ t('sys_tech_details_title') }}</summary>
      <div class="tech-body">
        <div class="tech-metrics-grid">
          <div class="hw-box">
            <div class="hw-hdr"><span class="hw-title">{{ t('sys_tech_runtime') }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_engine') }}</span><span class="hw-v">{{ engineMode }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_heap') }}</span><span class="hw-v">{{ commitMem }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_rss') }}</span><span class="hw-v">{{ rssMem }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_tech_capabilities') }}</span><span class="hw-v hw-sm" :title="capabilityMeta">{{ capabilityMeta }}</span></div>
          </div>

          <div class="hw-box" v-if="hardware">
            <div class="hw-hdr"><span class="hw-title">{{ t('sys_system') }} &amp; {{ t('sys_cpu') }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_os') }}</span><span class="hw-v">{{ hardware.os }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_network') }}</span><span class="hw-v">{{ osStats.networkStatus || '...' }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_disk') }}</span><span class="hw-v hw-sm" :title="osStats.diskInfo">{{ osStats.diskInfo ? formatDecimalText(osStats.diskInfo) : '...' }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_cpu') }}</span><span class="hw-v hw-sm" :title="osStats.cpuModel">{{ osStats.cpuModel || '...' }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_cores') }}</span><span class="hw-v">{{ hardware.cores }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_ram') }}</span><span class="hw-v">{{ osStats.totalRamGB || hardware.ram }} GB</span></div>
          </div>

          <div class="hw-box" v-if="hardware">
            <div class="hw-hdr"><span class="hw-title">{{ t('sys_gpu') }}</span></div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_gpu') }}</span><span class="hw-v hw-sm" :title="hardware.gpu">{{ hardware.gpu }}</span></div>
            <div class="hw-row">
              <span class="hw-l">{{ t('sys_type') }}</span>
              <span :class="['badge', hardware.isWeakGPU ? 'badge-warning' : 'badge-success']" style="font-size:10px">
                {{ hardware.isWeakGPU ? t('sys_gpu_integrated') : t('sys_gpu_discrete') }}
              </span>
            </div>
            <div class="hw-row"><span class="hw-l">{{ t('sys_api') }}</span><span class="hw-v">{{ hardware.webglVersion }}</span></div>
          </div>
        </div>

        <div class="tech-probes">
          <div class="tech-sub-heading">{{ t('sys_tech_raw_probes') }}</div>
          <ul class="tech-probe-list">
            <li v-for="svc in services" :key="`raw-${svc.id}`">
              <strong>{{ svc.name }}:</strong>
              <span>{{ svc.rawDetail }}</span>
            </li>
          </ul>
        </div>

        <div class="tech-logs">
          <div class="tech-sub-heading">{{ t('sys_event') }}</div>
          <div class="logs-card">
            <div v-if="!telemetry.length" class="empty-logs">{{ t('sys_stable') }}</div>
            <div v-else class="log-list">
              <div v-for="(log, i) in telemetry" :key="i" :class="['log-item', log.level]">
                <span class="log-t">{{ new Date(log.time).toLocaleTimeString() }}</span>
                <span class="log-m">{{ log.message }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </details>
  </div>
</template>

<style scoped>
.system-view { padding: var(--space-lg); overflow-y: auto; height: 100%; }

.preflight-card { padding: var(--space-sm) var(--space-md); }
.preflight-list { display: flex; flex-direction: column; }
.preflight-row { display: grid; grid-template-columns: 24px minmax(0, 1fr) auto; gap: var(--space-sm); align-items: start; padding: var(--space-sm) 0; border-bottom: 1px solid var(--border-subtle); }
.preflight-row:last-child { border-bottom: 0; }
.preflight-mark { font-size: 16px; font-weight: 800; line-height: 20px; }
.preflight-mark.ok { color: var(--color-success); }
.preflight-mark.missing { color: var(--color-danger); }
.preflight-mark.unknown { color: var(--color-warning); }
.preflight-body { min-width: 0; }
.preflight-name { color: var(--text-primary); font-size: 13px; font-weight: 700; }
.preflight-status { color: var(--text-secondary); font-size: 12px; margin-top: 2px; overflow-wrap: anywhere; }
.preflight-consequence { color: var(--text-muted); font-size: 11px; line-height: 1.45; margin-top: 4px; }
.preflight-empty { color: var(--text-muted); font-size: 12px; padding: var(--space-sm) 0; }

.page-header { margin-bottom: var(--space-md); }
.page-desc { color: var(--text-secondary); font-size: 13px; margin-top: 4px; }

/* Banner */
.health-banner { display:flex; align-items:center; gap:var(--space-lg); padding:var(--space-lg); background:var(--bg-secondary); border:1px solid var(--border-default); border-radius:var(--radius-lg); position:relative; overflow:hidden; }
.health-banner::before { content:''; position:absolute; top:-40px; right:-40px; width:120px; height:120px; background:var(--hc); opacity:.06; border-radius:50%; filter:blur(40px); }
.h-ring { position:relative; width:64px; height:64px; flex-shrink:0; }
.h-ring svg { width:100%; height:100%; }
.h-score { position:absolute; top:50%; left:50%; transform:translate(-50%,-50%); font-size:16px; font-weight:800; color:var(--text-primary); }
.h-info { display:flex; flex-direction:column; gap:3px; min-width:0; flex:1 1 auto; }
.h-label { font-size:18px; font-weight:700; text-transform:uppercase; letter-spacing:1px; }
.h-sub { font-size:12.5px; color:var(--text-secondary); font-weight:500; }
.h-notes { list-style:none; margin:4px 0 0; padding:0; display:flex; flex-direction:column; gap:2px; font-size:11.5px; color:var(--text-muted); line-height:1.4; }
.h-meta { margin-left:auto; display:flex; gap:var(--space-md); flex-wrap:wrap; flex-shrink:0; }
.hm { display:flex; flex-direction:column; align-items:flex-end; gap:2px; }
.hm-l { font-size:10px; color:var(--text-muted); text-transform:uppercase; letter-spacing:.5px; font-weight:600; }
.hm-v { font-size:12px; font-weight:600; color:var(--text-primary); }
.model-t { max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* Service Grid */
.svc-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(220px,1fr)); gap:var(--space-sm); }
.svc-card { display:flex; background:var(--bg-secondary); border:1px solid var(--border-default); border-radius:var(--radius-md); overflow:hidden; transition:all var(--transition-fast); }
.svc-card:hover { border-color:rgba(124,58,237,.3); box-shadow:var(--shadow-glow); }
.svc-strip { width:3px; flex-shrink:0; }
.svc-strip.online, .svc-strip.busy { background:var(--color-success); }
.svc-strip.degraded { background:var(--color-warning); }
.svc-strip.loading, .svc-strip.standby, .svc-strip.unknown { background:var(--color-info); }
.svc-strip.offline { background:var(--color-danger); }
.svc-strip.not_configured { background:var(--text-muted); }
.svc-body { flex:1; padding:10px 12px; display:flex; flex-direction:column; gap:8px; min-width:0; }
.svc-top { display:flex; align-items:flex-start; gap:var(--space-sm); }
.svc-info { flex:1; min-width:0; }
.svc-name { font-size:13px; font-weight:600; color:var(--text-primary); }
.svc-detail { font-size:11px; color:var(--text-secondary); margin-top:2px; line-height:1.4; }
.dot { width:8px; height:8px; border-radius:50%; flex-shrink:0; margin-top:4px; }
.dot.online, .dot.busy { background:var(--color-success); box-shadow:0 0 6px var(--color-success); }
.dot.degraded { background:var(--color-warning); }
.dot.loading, .dot.standby, .dot.unknown { background:var(--color-info); }
.dot.offline { background:var(--color-danger); }
.dot.not_configured { background:var(--text-muted); }
.svc-bottom { display:flex; align-items:center; gap:var(--space-sm); }
.svc-lat { margin-left:auto; font-size:10px; font-family:'JetBrains Mono',monospace; color:var(--color-success); font-weight:600; }
.badge-muted { background:rgba(148,163,184,.16); color:var(--text-secondary); border:1px solid var(--border-default); }

/* Technical Details Disclosure */
.tech-details { margin-top:var(--space-lg); padding:var(--space-sm) var(--space-md); }
.tech-summary { cursor:pointer; font-size:13px; font-weight:600; color:var(--text-secondary); padding:4px 0; user-select:none; }
.tech-summary:hover { color:var(--text-primary); }
.tech-body { margin-top:var(--space-md); display:flex; flex-direction:column; gap:var(--space-md); }
.tech-metrics-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:var(--space-md); }
.tech-sub-heading { font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.6px; color:var(--text-muted); margin-bottom:6px; }
.tech-probe-list { list-style:none; margin:0; padding:0; display:flex; flex-direction:column; gap:4px; font-size:11.5px; color:var(--text-secondary); }
.tech-probe-list li { display:flex; gap:6px; flex-wrap:wrap; }
.tech-probe-list strong { color:var(--text-primary); }

@media(max-width:1024px) {
  .tech-metrics-grid { grid-template-columns:repeat(2,1fr); }
  .health-banner { flex-wrap:wrap; gap:var(--space-md); padding:var(--space-md); }
  .h-meta { margin-left:0; width:100%; justify-content:space-between; }
  .hm { align-items:flex-start; }
  .model-t { max-width:220px; }
}
@media(max-width:768px) { .tech-metrics-grid { grid-template-columns:1fr; } .h-meta { justify-content:space-around; } }
.hw-box { display:flex; flex-direction:column; gap:6px; padding:var(--space-sm) var(--space-md); background:var(--bg-inset); border:1px solid var(--border-subtle); border-radius:var(--radius-sm); }
.hw-hdr { display:flex; align-items:center; gap:6px; margin-bottom:2px; }
.hw-title { font-size:9.5px; font-weight:700; text-transform:uppercase; letter-spacing:.8px; color:var(--text-muted); }
.hw-row { display:flex; justify-content:space-between; align-items:center; gap:8px; }
.hw-l { font-size:11px; color:var(--text-muted); white-space:nowrap; }
.hw-v { font-size:11px; font-weight:500; color:var(--text-primary); text-align:right; }
.hw-sm { max-width:160px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }

/* Logs */
.logs-card { padding:var(--space-sm) var(--space-md); max-height:180px; overflow-y:auto; background:var(--bg-inset); border-radius:var(--radius-sm); border:1px solid var(--border-subtle); }
.empty-logs { font-size:12px; color:var(--color-success); text-align:center; padding:var(--space-sm) 0; }
.log-list { display:flex; flex-direction:column; gap:4px; }
.log-item { display:flex; gap:var(--space-md); font-size:11px; font-family:'JetBrains Mono',monospace; padding:3px 6px; border-radius:3px; }
.log-item.info { color:var(--text-primary); }
.log-item.warning,.log-item.warn { color:var(--color-warning); background:rgba(255,171,0,.08); }
.log-item.error { color:var(--color-danger); background:rgba(255,86,48,.08); }
.log-t { color:var(--text-muted); flex-shrink:0; }
.log-m { word-break:break-all; }
</style>
