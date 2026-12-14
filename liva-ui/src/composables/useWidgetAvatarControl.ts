import { ref, watch, onUnmounted, onDeactivated, type Ref } from 'vue';
import { AvatarControlTagStream, type AvatarAction } from '../utils/avatarControlTags';
import {
  getAvatarAnimation,
  getAvatarAnimationByKey,
  resolveLyraClipForEmotion,
  resolveLyraClipForIntent,
} from '../utils/avatarAnimationRegistry';
import type { GestureName } from './useAvatarAnimation';

import type { VisemeCue } from '../utils/speakerFrame';

/** Các API mà engine avatar (VRM/Live2D) expose qua defineExpose */
export interface AvatarEngineApi {
  triggerMotion?: () => void;
  startAudioLipSync?: (analyser: AnalyserNode) => void;
  stopAudioLipSync?: () => void;
  setExpression?: (emotion: string) => void;
  captureFrameForAI?: () => string | null;
  isCameraOn?: { value: boolean };
  setScreenPosition?: (nx: number, ny: number) => void;
  setScale?: (scale: number) => void;
  getScreenBounds?: () => { x: number; y: number; width: number; height: number } | null;
  moveTo?: (x: number, y: number, options?: { run?: boolean }) => void;
  jump?: () => void;
  stopMoving?: () => void;
  setWander?: (enabled: boolean) => void;
  playGesture?: (name: GestureName) => void;
  setThinking?: (active: boolean) => void;
  setListening?: (active: boolean) => void;
  setSpeaking?: (active: boolean) => void;
  notifyUserSpeechPause?: (pauseDurationMs?: number) => void;
  notifySpeechSegmentBoundary?: (pauseDurationMs?: number) => void;
  notifyTurnYield?: () => void;
  onBargeIn?: () => void;
  inspectScreenPoint?: (x: number, y: number) => void;
  clearInspection?: () => void;
  dockToCorner?: (corner?: 'left' | 'right' | 'auto') => void;
  setVisemeTimeline?: (turnEpoch: number, cues: VisemeCue[]) => void;
  scheduleChunk?: (startTimeSec: number, durationSec: number) => void;
  syncClock?: (clockOffset: number) => void;
  flush?: (seqId?: number) => void;
  resetVisemes?: () => void;
}

export interface UseWidgetAvatarControlOptions {
  isThinking: Ref<boolean>;
  toolPresentationActive: Ref<boolean>;
  engineRef: Ref<AvatarEngineApi | null>;
}

/**
 * useWidgetAvatarControl
 * ======================
 * Quản lý trạng thái chuyển động, cảm xúc, wander gating, và các lệnh control tag
 * của Avatar. 
 */
export function useWidgetAvatarControl(options: UseWidgetAvatarControlOptions) {
  const { isThinking, toolPresentationActive, engineRef } = options;
  const avatarControlStream = new AvatarControlTagStream();
  const wanderEnabled = ref(true);

  let avatarActionTimer: ReturnType<typeof setTimeout> | null = null;
  let avatarActionActive = false;
  let pendingAvatarAnimationId: number | null = null;
  const avatarAnimationCooldowns = new Map<number, number>();

  const restoreWanderWhenIdle = () => {
    if (!isThinking.value && !avatarActionActive && !toolPresentationActive.value) {
      engineRef.value?.setWander?.(wanderEnabled.value);
    }
  };

  const holdAvatarForAction = (durationMs: number) => {
    avatarActionActive = true;
    engineRef.value?.stopMoving?.();
    engineRef.value?.setWander?.(false);
    if (avatarActionTimer) clearTimeout(avatarActionTimer);
    avatarActionTimer = setTimeout(() => {
      avatarActionTimer = null;
      avatarActionActive = false;
      restoreWanderWhenIdle();
    }, durationMs);
  };

  const executeAvatarAction = (action: AvatarAction, registryDurationMs?: number) => {
    switch (action) {
      case 'wave':
        holdAvatarForAction(registryDurationMs ?? 1_600);
        engineRef.value?.playGesture?.('wave');
        break;
      case 'nod':
        holdAvatarForAction(registryDurationMs ?? 900);
        engineRef.value?.playGesture?.('nod');
        break;
      case 'jump':
        holdAvatarForAction(registryDurationMs ?? 1_000);
        engineRef.value?.jump?.();
        break;
      case 'come_closer':
        holdAvatarForAction(registryDurationMs ?? 4_000);
        engineRef.value?.moveTo?.(0.55, 0.9, { run: false });
        engineRef.value?.playGesture?.('come_closer');
        break;
      case 'step_back':
        holdAvatarForAction(registryDurationMs ?? 4_000);
        engineRef.value?.moveTo?.(0.88, 1, { run: false });
        engineRef.value?.playGesture?.('step_back');
        break;
    }
  };

  const applyAvatarEmotion = (emotion: string) => {
    engineRef.value?.setExpression?.(emotion);
    const clipKey = resolveLyraClipForEmotion(emotion);
    if (clipKey) {
      engineRef.value?.playGesture?.(clipKey);
    }
  };

  const executeConversationIntent = (intent: string): boolean => {
    const clipKey = resolveLyraClipForIntent(intent);
    if (!clipKey) return false;
    const definition = getAvatarAnimationByKey(clipKey);
    if (!definition) return false;

    if (isThinking.value || toolPresentationActive.value) {
      return false;
    }

    const now = Date.now();
    if ((avatarAnimationCooldowns.get(definition.id) ?? 0) > now) return false;
    avatarAnimationCooldowns.set(definition.id, now + definition.cooldownMs);

    if (definition.durationMs > 0 && !definition.loop) {
      holdAvatarForAction(definition.durationMs);
    }
    engineRef.value?.playGesture?.(clipKey);
    return true;
  };

  const executeRegisteredAvatarAnimation = (id: number) => {
    const definition = getAvatarAnimation(id);
    if (!definition?.modelSelectable) return;

    if (isThinking.value || toolPresentationActive.value) {
      pendingAvatarAnimationId = id;
      return;
    }

    const now = Date.now();
    if ((avatarAnimationCooldowns.get(id) ?? 0) > now) return;
    avatarAnimationCooldowns.set(id, now + definition.cooldownMs);

    if (definition.kind === 'emotion') {
      applyAvatarEmotion(definition.key);
    } else if (definition.kind === 'action') {
      executeAvatarAction(definition.key as AvatarAction, definition.durationMs);
    }
  };

  watch(isThinking, (val, previous) => {
    engineRef.value?.setThinking?.(val);
    if (val && engineRef.value?.triggerMotion) {
      engineRef.value.triggerMotion();
    }
    // Đứng yên trong lúc nghĩ để người dùng còn đọc được câu trả lời đang tới;
    // chỉ đi lang thang lại khi không có hành động theo ngữ cảnh đang chạy.
    if (val) {
      engineRef.value?.stopMoving?.();
      engineRef.value?.setWander?.(false);
    } else if (previous) {
      if (pendingAvatarAnimationId !== null && !toolPresentationActive.value) {
        const id = pendingAvatarAnimationId;
        pendingAvatarAnimationId = null;
        executeRegisteredAvatarAnimation(id);
      }
      restoreWanderWhenIdle();
    }
  });

  // Xả hoạt ảnh chờ và khôi phục wander khi trình bày tool kết thúc (K172)
  watch(toolPresentationActive, (val, previous) => {
    if (val) {
      engineRef.value?.setWander?.(false);
    } else if (previous) {
      if (pendingAvatarAnimationId !== null && !isThinking.value) {
        const id = pendingAvatarAnimationId;
        pendingAvatarAnimationId = null;
        executeRegisteredAvatarAnimation(id);
      }
      restoreWanderWhenIdle();
    }
  });

  // Đi lang thang khi rảnh
  watch(engineRef, (engine) => {
    if (!engine) return;
    engine.setThinking?.(isThinking.value);
    engine.setWander?.(
      wanderEnabled.value && !isThinking.value && !toolPresentationActive.value && !avatarActionActive,
    );
  });

  const cleanup = () => {
    if (avatarActionTimer) {
      clearTimeout(avatarActionTimer);
      avatarActionTimer = null;
      avatarActionActive = false;
    }
  };

  onUnmounted(cleanup);
  onDeactivated(cleanup);

  return {
    avatarControlStream,
    restoreWanderWhenIdle,
    applyAvatarEmotion,
    executeAvatarAction,
    executeConversationIntent,
    executeRegisteredAvatarAnimation,
  };
}
