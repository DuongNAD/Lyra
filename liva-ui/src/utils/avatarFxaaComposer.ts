/**
 * avatarFxaaComposer.ts — Hậu kỳ FXAA tuỳ chọn cho hồ sơ `pi` (`?aa=fxaa`, K202 Phần 2)
 * =====================================================================================
 * Chỉ khởi tạo khi `renderProfile.fxaa === true` (`?profile=pi&aa=fxaa`). Khi `fxaa === false`
 * (mặc định của cả desktop lẫn Pi), hàm `createAvatarFxaaComposer()` KHÔNG được gọi và đường vẽ
 * `renderer.render(scene, camera)` giữ nguyên 100%.
 *
 * Thứ tự pass chuẩn Three.js r152+:
 *   `RenderPass(scene, camera)` → `OutputPass()` (tone mapping + chuyển linear→sRGB)
 *   → `ShaderPass(FXAAShader)` (FXAA yêu cầu đầu vào sRGB để tính luma chính xác).
 */
import type * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { FXAAShader } from 'three/examples/jsm/shaders/FXAAShader.js';

export interface AvatarFxaaComposerHandle {
  render(): void;
  resize(width: number, height: number, dpr: number): void;
  dispose(): void;
  readonly resolution: readonly [number, number];
}

export interface AvatarFxaaComposerDeps {
  EffectComposerCtor?: typeof EffectComposer;
  RenderPassCtor?: typeof RenderPass;
  OutputPassCtor?: typeof OutputPass;
  ShaderPassCtor?: typeof ShaderPass;
  fxaaShader?: unknown;
}

/** Tính cặp uniform `resolution = (1 / (w * dpr), 1 / (h * dpr))` an toàn trước giá trị biên. */
export function computeFxaaResolution(
  width: number,
  height: number,
  dpr: number
): readonly [number, number] {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const safeW = Number.isFinite(width) && width > 0 ? width : 1;
  const safeH = Number.isFinite(height) && height > 0 ? height : 1;
  const pixelW = Math.max(1, safeW * safeDpr);
  const pixelH = Math.max(1, safeH * safeDpr);
  return [1 / pixelW, 1 / pixelH] as const;
}

/**
 * Tạo pipeline `EffectComposer` + `RenderPass` + `OutputPass` + `ShaderPass(FXAAShader)`.
 * Trả về `null` nếu `enabled === false` (không tạo thêm render target hay pass nào).
 */
export function createAvatarFxaaComposer(
  enabled: boolean,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.PerspectiveCamera,
  width: number,
  height: number,
  dpr: number,
  deps: AvatarFxaaComposerDeps = {}
): AvatarFxaaComposerHandle | null {
  if (!enabled) return null;

  const EffectComposerCtor = deps.EffectComposerCtor ?? EffectComposer;
  const RenderPassCtor = deps.RenderPassCtor ?? RenderPass;
  const OutputPassCtor = deps.OutputPassCtor ?? OutputPass;
  const ShaderPassCtor = deps.ShaderPassCtor ?? ShaderPass;
  const shader = deps.fxaaShader ?? FXAAShader;

  const composer = new EffectComposerCtor(renderer);
  const renderPass = new RenderPassCtor(scene, camera);
  const outputPass = new OutputPassCtor();
  const fxaaPass = new ShaderPassCtor(shader);

  composer.addPass(renderPass);
  composer.addPass(outputPass);
  composer.addPass(fxaaPass);

  let currentResolution: readonly [number, number] = [1, 1];

  const applySize = (w: number, h: number, pixelRatio: number): void => {
    const safeDpr = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
    const safeW = Number.isFinite(w) && w > 0 ? w : 1;
    const safeH = Number.isFinite(h) && h > 0 ? h : 1;
    composer.setPixelRatio(safeDpr);
    composer.setSize(safeW, safeH);
    currentResolution = computeFxaaResolution(safeW, safeH, safeDpr);
    const resUniform = fxaaPass.material?.uniforms?.resolution;
    if (resUniform?.value && typeof resUniform.value.set === 'function') {
      resUniform.value.set(currentResolution[0], currentResolution[1]);
    }
  };

  applySize(width, height, dpr);

  return {
    render() {
      composer.render();
    },
    resize(w: number, h: number, pixelRatio: number) {
      applySize(w, h, pixelRatio);
    },
    dispose() {
      fxaaPass.dispose?.();
      fxaaPass.material?.dispose?.();
      outputPass.dispose?.();
      renderPass.dispose?.();
      composer.dispose();
    },
    get resolution() {
      return currentResolution;
    },
  };
}
