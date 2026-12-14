import { describe, expect, it, vi } from 'vitest';
import type * as THREE from 'three';
import {
  computeFxaaResolution,
  createAvatarFxaaComposer,
  type AvatarFxaaComposerDeps,
} from '../../src/utils/avatarFxaaComposer';
import {
  DEFAULT_AVATAR_RENDER_PROFILE,
  PI_AVATAR_RENDER_PROFILE,
  resolveCupRenderProfile,
} from '../../src/cup/cupRenderProfile';

describe('K202 Phần 2 — avatarFxaaComposer (?aa=fxaa)', () => {
  it('computeFxaaResolution tính đúng 1/(w*dpr), 1/(h*dpr) và chống chia 0 / NaN', () => {
    const [rx, ry] = computeFxaaResolution(1080, 2400, 0.75);
    expect(rx).toBeCloseTo(1 / 810, 8);
    expect(ry).toBeCloseTo(1 / 1800, 8);

    const [safeX, safeY] = computeFxaaResolution(0, -50, Number.NaN);
    expect(safeX).toBe(1);
    expect(safeY).toBe(1);
  });

  it('KHÔNG khởi tạo EffectComposer khi fxaa=false (mặc định desktop & pi)', () => {
    const ctorSpy = vi.fn();
    const deps: AvatarFxaaComposerDeps = {
      EffectComposerCtor: ctorSpy as unknown as AvatarFxaaComposerDeps['EffectComposerCtor'],
    };

    const renderer = {} as THREE.WebGLRenderer;
    const scene = {} as THREE.Scene;
    const camera = {} as THREE.PerspectiveCamera;

    expect(DEFAULT_AVATAR_RENDER_PROFILE.fxaa).toBe(false);
    expect(PI_AVATAR_RENDER_PROFILE.fxaa).toBe(false);
    expect(
      createAvatarFxaaComposer(false, renderer, scene, camera, 1080, 2400, 0.75, deps)
    ).toBeNull();
    expect(ctorSpy).not.toHaveBeenCalled();
  });

  it('khởi tạo đúng chuỗi RenderPass -> OutputPass -> ShaderPass(FXAAShader), cập nhật resolution khi resize và dọn sạch khi dispose', () => {
    const passes: string[] = [];
    const setPixelRatio = vi.fn();
    const setSize = vi.fn();
    const render = vi.fn();
    const composerDispose = vi.fn();
    const outputDispose = vi.fn();
    const shaderDispose = vi.fn();
    const matDispose = vi.fn();
    const resolutionSet = vi.fn();

    class FakeEffectComposer {
      constructor(public renderer: unknown) {}
      addPass(p: { kind: string }) {
        passes.push(p.kind);
      }
      setPixelRatio = setPixelRatio;
      setSize = setSize;
      render = render;
      dispose = composerDispose;
    }
    class FakeRenderPass {
      kind = 'render';
      constructor(public scene: unknown, public camera: unknown) {}
    }
    class FakeOutputPass {
      kind = 'output';
      dispose = outputDispose;
    }
    class FakeShaderPass {
      kind = 'fxaa';
      material = {
        uniforms: {
          resolution: {
            value: { x: 0, y: 0, set: resolutionSet },
          },
        },
        dispose: matDispose,
      };
      dispose = shaderDispose;
      constructor(public shader: unknown) {}
    }

    const cfg = resolveCupRenderProfile({ search: '?profile=pi&aa=fxaa&scale=0.85', metaContent: '' });
    expect(cfg.fxaa).toBe(true);
    expect(cfg.antialias).toBe(false);

    const handle = createAvatarFxaaComposer(
      cfg.fxaa,
      {} as THREE.WebGLRenderer,
      {} as THREE.Scene,
      {} as THREE.PerspectiveCamera,
      1080,
      2400,
      0.85,
      {
        EffectComposerCtor: FakeEffectComposer as unknown as AvatarFxaaComposerDeps['EffectComposerCtor'],
        RenderPassCtor: FakeRenderPass as unknown as AvatarFxaaComposerDeps['RenderPassCtor'],
        OutputPassCtor: FakeOutputPass as unknown as AvatarFxaaComposerDeps['OutputPassCtor'],
        ShaderPassCtor: FakeShaderPass as unknown as AvatarFxaaComposerDeps['ShaderPassCtor'],
        fxaaShader: { name: 'FXAAShader' },
      }
    );

    expect(handle).not.toBeNull();
    // Thứ tự bắt buộc của Three.js r152+: OutputPass TRƯỚC FXAAShader để FXAA nhận sRGB
    expect(passes).toEqual(['render', 'output', 'fxaa']);
    expect(setPixelRatio).toHaveBeenCalledWith(0.85);
    expect(setSize).toHaveBeenCalledWith(1080, 2400);
    expect(resolutionSet).toHaveBeenLastCalledWith(1 / (1080 * 0.85), 1 / (2400 * 0.85));

    handle!.render();
    expect(render).toHaveBeenCalledTimes(1);

    handle!.resize(810, 1800, 1);
    expect(setPixelRatio).toHaveBeenLastCalledWith(1);
    expect(setSize).toHaveBeenLastCalledWith(810, 1800);
    expect(resolutionSet).toHaveBeenLastCalledWith(1 / 810, 1 / 1800);
    expect(handle!.resolution[0]).toBeCloseTo(1 / 810, 8);
    expect(handle!.resolution[1]).toBeCloseTo(1 / 1800, 8);

    handle!.dispose();
    expect(shaderDispose).toHaveBeenCalledTimes(1);
    expect(matDispose).toHaveBeenCalledTimes(1);
    expect(outputDispose).toHaveBeenCalledTimes(1);
    expect(composerDispose).toHaveBeenCalledTimes(1);
  });
});
