/**
 * cupModelDiagnostics.ts — Chẩn đoán model & bộ đèn thực đã nạp trên `cup.html` (KA91 / N82 phần 1)
 * ==============================================================================================
 * - Mặc định TẮT: chỉ bật khi URL có `?fps=1` (dùng chung cờ `isCupFpsHudEnabled` với `cupFpsMonitor.ts`).
 * - Không sửa tệp avatar (`VRMEngine.vue`, `use3DModel.ts`, `avatarWorker.ts`, `avatarLighting.ts`):
 *   lắng nghe thụ động `console.info` theo đúng marker log sẵn có của `VRMEngine.vue` (`KA75`)
 *   và `use3DModel.ts`.
 * - Phần nào engine chưa xuất (ví dụ `lightRig` trên đường worker, số vật liệu MToon/PBR)
 *   bắt buộc hiển thị `"chưa biết"`, tuyệt đối không đoán và không báo như đạt.
 */

import { BELLATRIX_VRM_FILENAME } from '../utils/avatarDefaultModel';
import { isCupFpsHudEnabled } from './cupFpsMonitor';

/** Khớp `scripts/lib/pi-bench-matrix-core.mjs#MODEL_LOADED_LOG_MARKER` và `VRMEngine.vue`. */
export const MODEL_LOADED_LOG_MARKER = 'Model loaded successfully';

/** Khớp log trong `use3DModel.ts` khi nạp VRM trên luồng chính (đường dự phòng). */
export const VRM_ADDED_LOG_MARKER = 'VRM model added to scene';

export type CupModelDiagStatus = 'primary' | 'fallback' | 'unknown';
export type CupLightRig = 'toon' | 'pbr';

export interface CupMaterialCounts {
  readonly mtoon: number;
  readonly pbr: number;
}

export interface CupModelDiagnosticsRaw {
  readonly modelPath: string | null;
  readonly lightRig: CupLightRig | null;
  readonly materialCounts: CupMaterialCounts | null;
}

export interface CupModelDiagnosticsInput extends CupModelDiagnosticsRaw {
  readonly expectedPrimaryFilename?: string;
  readonly coolRimRequested?: boolean;
}

export interface CupModelDiagnosticsState {
  readonly modelPath: string | null;
  readonly status: CupModelDiagStatus;
  readonly isFallback: boolean;
  readonly expectedPrimaryFilename: string;
  readonly lightRig: CupLightRig | null;
  readonly materialCounts: CupMaterialCounts | null;
  readonly coolRimRequested: boolean | null;
  readonly modelLine: string;
  readonly warningLine: string | null;
  readonly lightingLine: string;
}

export type CupModelDiagListener = (snapshot: CupModelDiagnosticsRaw) => void;

export function extractModelBasename(modelPath: string): string {
  const withoutQuery = modelPath.trim().split(/[?#]/, 1)[0] ?? '';
  const normalized = withoutQuery.replace(/\\/g, '/');
  const parts = normalized.split('/').filter((seg) => seg.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

export function isPrimaryAvatarModel(
  modelPath: string,
  expectedPrimaryFilename: string = BELLATRIX_VRM_FILENAME,
): boolean {
  const actual = extractModelBasename(modelPath).toLowerCase();
  const expected = expectedPrimaryFilename.trim().toLowerCase();
  return actual.length > 0 && expected.length > 0 && actual === expected;
}

export function evaluateCupModelDiagnostics(
  input: CupModelDiagnosticsInput,
): CupModelDiagnosticsState {
  const expectedPrimaryFilename = input.expectedPrimaryFilename ?? BELLATRIX_VRM_FILENAME;
  const cleanPath =
    typeof input.modelPath === 'string' && input.modelPath.trim().length > 0
      ? input.modelPath.trim()
      : null;

  let status: CupModelDiagStatus = 'unknown';
  let isFallback = false;
  let modelLine = 'Model: chưa biết';
  let warningLine: string | null = null;

  if (cleanPath !== null) {
    modelLine = `Model: ${cleanPath}`;
    if (isPrimaryAvatarModel(cleanPath, expectedPrimaryFilename)) {
      status = 'primary';
      isFallback = false;
      warningLine = null;
    } else {
      status = 'fallback';
      isFallback = true;
      warningLine = `CẢNH BÁO: đang lùi model (mặc định: ${expectedPrimaryFilename})`;
    }
  }

  const rigText = input.lightRig ?? 'chưa biết';
  const matText = input.materialCounts
    ? `MToon ${input.materialCounts.mtoon} / PBR ${input.materialCounts.pbr}`
    : 'chưa biết';
  const coolRimRequested =
    typeof input.coolRimRequested === 'boolean' ? input.coolRimRequested : null;
  let rimSuffix = '';
  if (coolRimRequested !== null) {
    const rimLabel = coolRimRequested ? 'bật' : 'tắt';
    const toonNote =
      coolRimRequested && input.lightRig === 'toon' ? ' (không tác dụng trên toon)' : '';
    rimSuffix = ` · rim yêu cầu: ${rimLabel}${toonNote}`;
  }
  const lightingLine = `Đèn: ${rigText} · Vật liệu: ${matText}${rimSuffix}`;

  return {
    modelPath: cleanPath,
    status,
    isFallback,
    expectedPrimaryFilename,
    lightRig: input.lightRig,
    materialCounts: input.materialCounts,
    coolRimRequested,
    modelLine,
    warningLine,
    lightingLine,
  };
}

/**
 * Đọc `modelPath` từ đối số log `logger.info('[VRMEngine]', 'Model loaded successfully', { modelPath })`
 * (cùng hợp đồng marker với `scripts/lib/pi-bench-matrix-core.mjs#extractLoadedModelPath`).
 */
export function parseModelLoadedLogArgs(args: readonly unknown[]): string | null {
  const hasMarker = args.some(
    (item) => typeof item === 'string' && item.includes(MODEL_LOADED_LOG_MARKER),
  );
  if (!hasMarker) return null;
  for (const item of args) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const candidate = (item as Record<string, unknown>).modelPath;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim();
      }
    }
  }
  return null;
}

/**
 * Đọc `lightRig` (và số vật liệu nếu tương lai có xuất) từ log
 * `logger.info('[use3DModel]', 'VRM model added to scene', { path, lightRig, ... })`.
 */
export function parseVrmAddedLogArgs(
  args: readonly unknown[],
): { lightRig: CupLightRig | null; materialCounts: CupMaterialCounts | null } | null {
  const hasMarker = args.some(
    (item) => typeof item === 'string' && item.includes(VRM_ADDED_LOG_MARKER),
  );
  if (!hasMarker) return null;
  let lightRig: CupLightRig | null = null;
  let materialCounts: CupMaterialCounts | null = null;
  for (const item of args) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.lightRig === 'toon' || rec.lightRig === 'pbr') {
      lightRig = rec.lightRig;
    }
    const mtoon = rec.mtoonCount;
    const pbr = rec.pbrCount;
    if (
      typeof mtoon === 'number' &&
      Number.isFinite(mtoon) &&
      mtoon >= 0 &&
      typeof pbr === 'number' &&
      Number.isFinite(pbr) &&
      pbr >= 0
    ) {
      materialCounts = { mtoon: Math.round(mtoon), pbr: Math.round(pbr) };
    }
  }
  return { lightRig, materialCounts };
}

export class CupModelDiagnosticsMonitor {
  private readonly listeners = new Set<CupModelDiagListener>();
  private snapshot: CupModelDiagnosticsRaw = {
    modelPath: null,
    lightRig: null,
    materialCounts: null,
  };

  getRawSnapshot(): CupModelDiagnosticsRaw {
    return { ...this.snapshot };
  }

  recordLogArgs(args: readonly unknown[]): boolean {
    let changed = false;
    const loadedPath = parseModelLoadedLogArgs(args);
    if (loadedPath !== null && loadedPath !== this.snapshot.modelPath) {
      this.snapshot = { ...this.snapshot, modelPath: loadedPath };
      changed = true;
    }
    const vrmAdded = parseVrmAddedLogArgs(args);
    if (vrmAdded !== null) {
      const nextRig = vrmAdded.lightRig ?? this.snapshot.lightRig;
      const nextMats = vrmAdded.materialCounts ?? this.snapshot.materialCounts;
      const matsChanged =
        nextMats?.mtoon !== this.snapshot.materialCounts?.mtoon ||
        nextMats?.pbr !== this.snapshot.materialCounts?.pbr;
      if (nextRig !== this.snapshot.lightRig || matsChanged) {
        this.snapshot = {
          ...this.snapshot,
          lightRig: nextRig,
          materialCounts: nextMats,
        };
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
    return changed;
  }

  subscribe(listener: CupModelDiagListener): () => void {
    this.listeners.add(listener);
    listener(this.getRawSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  reset(): void {
    this.snapshot = {
      modelPath: null,
      lightRig: null,
      materialCounts: null,
    };
    this.emit();
  }

  private emit(): void {
    const copy = this.getRawSnapshot();
    for (const listener of this.listeners) {
      listener(copy);
    }
  }
}

const singletonModelDiagMonitor = new CupModelDiagnosticsMonitor();

export function getCupModelDiagnosticsMonitor(): CupModelDiagnosticsMonitor {
  return singletonModelDiagMonitor;
}

interface ConsoleInfoLike {
  info: (...args: unknown[]) => void;
}

let installedModelDiagUninstall: (() => void) | null = null;

/**
 * Cài bộ nghe thụ động `console.info` **chỉ khi `?fps=1` được bật**.
 * Mọi lời gọi `console.info` vẫn đi tiếp nguyên vẹn sang hàm gốc.
 */
export function installCupModelDiagnosticsIfEnabled(options?: {
  search?: string | null;
  consoleTarget?: ConsoleInfoLike;
  monitor?: CupModelDiagnosticsMonitor;
}): (() => void) | null {
  if (!isCupFpsHudEnabled(options?.search)) {
    return null;
  }
  const useDefaultTarget = !options?.consoleTarget && !options?.monitor;
  if (useDefaultTarget && installedModelDiagUninstall) {
    return installedModelDiagUninstall;
  }

  const target = options?.consoleTarget ?? console;
  const monitor = options?.monitor ?? singletonModelDiagMonitor;
  const originalInfo = target.info;

  const wrappedInfo = (...args: unknown[]): void => {
    try {
      monitor.recordLogArgs(args);
    } catch {
      // Bộ chẩn đoán thụ động tuyệt đối không làm gãy luồng log của app.
    }
    originalInfo.apply(target, args);
  };

  target.info = wrappedInfo;

  const uninstall = (): void => {
    if (target.info === wrappedInfo) {
      target.info = originalInfo;
    }
    if (useDefaultTarget && installedModelDiagUninstall === uninstall) {
      installedModelDiagUninstall = null;
    }
  };

  if (useDefaultTarget) {
    installedModelDiagUninstall = uninstall;
  }
  return uninstall;
}
