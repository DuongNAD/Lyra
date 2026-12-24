declare module "three" {
  export class Object3D {
    name: string;
    parent: Object3D | null;
    animations: unknown[];
    geometry?: { dispose: () => void };
    isMesh?: boolean;
    material?: unknown;
    position: Vector3;
    rotation: {
      x: number;
      y: number;
      z: number;
    };
    quaternion: Quaternion;
    scale: Vector3;
    matrixWorld?: { elements: ArrayLike<number> };
    visible: boolean;
    renderOrder: number;
    frustumCulled: boolean;
    children: Object3D[];
    clear: () => void;
    skeleton?: { dispose: () => void };
    add: (...objects: unknown[]) => void;
    remove: (...objects: unknown[]) => void;
    updateMatrixWorld: (force?: boolean) => void;
    updateWorldMatrix: (updateParents: boolean, updateChildren: boolean) => void;
    getWorldPosition: (target: Vector3) => Vector3;
    getWorldQuaternion: (target: Quaternion) => Quaternion;
    getWorldScale: (target: Vector3) => Vector3;
    worldToLocal: (vector: Vector3) => Vector3;
    traverse: (callback: (object: Object3D) => void) => void;
  }

  export class Scene extends Object3D {
    add: (...objects: unknown[]) => void;
    remove: (...objects: unknown[]) => void;
  }

  export class PerspectiveCamera extends Object3D {
    constructor(fov: number, aspect: number, near: number, far: number);
    aspect: number;
    /** Góc mở dọc, tính bằng độ — cần để suy ra khung nhìn tại mặt phẳng nhân vật đứng */
    fov: number;
    lookAt: (x: number, y: number, z: number) => void;
    updateProjectionMatrix: () => void;
  }

  export class WebGLRenderer {
    constructor(parameters: { canvas: HTMLCanvasElement; alpha?: boolean; antialias?: boolean });
    capabilities?: {
      getMaxAnisotropy: () => number;
    };
    dispose: () => void;
    forceContextLoss: () => void;
    render: (scene: Scene, camera: PerspectiveCamera) => void;
    compileAsync: (object: Object3D, camera: PerspectiveCamera, targetScene?: Scene) => Promise<unknown>;
    initTexture: (texture: Texture) => void;
    localClippingEnabled: boolean;
    setClearColor: (color: number, alpha?: number) => void;
    setPixelRatio: (ratio: number) => void;
    setSize: (width: number, height: number) => void;
    toneMapping: ToneMapping;
  }

  export type ToneMapping = number;
  export const NoToneMapping: 0;
  export const LinearFilter: number;
  export const LinearMipmapLinearFilter: number;

  export class Clock {
    getDelta: () => number;
  }

  export class Vector2 {
    x: number;
    y: number;
  }

  export class Vector3 {
    constructor(x?: number, y?: number, z?: number);
    x: number;
    y: number;
    z: number;
    set: (x: number, y: number, z: number) => this;
    copy: (v: Vector3) => this;
    add: (vector: Vector3) => this;
    addScaledVector: (vector: Vector3, scale: number) => this;
    sub: (vector: Vector3) => this;
    subVectors: (a: Vector3, b: Vector3) => this;
    crossVectors: (a: Vector3, b: Vector3) => this;
    negate: () => this;
    multiplyScalar: (scalar: number) => this;
    divideScalar: (scalar: number) => this;
    dot: (v: Vector3) => number;
    length: () => number;
    distanceTo: (v: Vector3) => number;
    lerp: (v: Vector3, alpha: number) => this;
    applyQuaternion: (q: Quaternion) => this;
    applyMatrix4: (m: Matrix4) => this;
    crossVectors: (a: Vector3, b: Vector3) => this;
    applyAxisAngle: (axis: Vector3, angle: number) => this;
    lengthSq: () => number;
    setFromMatrixPosition: (m: Matrix4) => this;
    transformDirection: (m: Matrix4) => this;
    unproject: (camera: PerspectiveCamera) => this;
    fromArray: (array: ArrayLike<number>, offset?: number) => this;
    clone: () => Vector3;
    setY: (y: number) => this;
    normalize: () => this;
    angleTo: (v: Vector3) => number;
    lerpVectors: (a: Vector3, b: Vector3, alpha: number) => this;
    /** Chiếu điểm world → toạ độ clip [-1,1] của camera (dùng để suy ra hộp bao trên màn hình) */
    project: (camera: PerspectiveCamera) => this;
  }

  export class Euler {
    constructor(x?: number, y?: number, z?: number, order?: string);
    x: number;
    y: number;
    z: number;
    order: string;
    set: (x: number, y: number, z: number, order?: string) => this;
    setFromQuaternion: (q: Quaternion, order?: string) => this;
  }

  export class Matrix4 {
    constructor();
    elements: number[];
    fromArray: (array: ArrayLike<number>, offset?: number) => this;
    decompose: (position: Vector3, quaternion: Quaternion, scale: Vector3) => this;
    makeBasis: (x: Vector3, y: Vector3, z: Vector3) => this;
    multiply: (m: Matrix4) => this;
    transpose: () => this;
    copy: (m: Matrix4) => this;
    clone: () => Matrix4;
  }

  export class Quaternion {
    constructor(x?: number, y?: number, z?: number, w?: number);
    x: number;
    y: number;
    z: number;
    w: number;
    set: (x: number, y: number, z: number, w: number) => this;
    copy: (q: Quaternion) => this;
    clone: () => Quaternion;
    identity: () => this;
    multiply: (q: Quaternion) => this;
    premultiply: (q: Quaternion) => this;
    setFromRotationMatrix: (m: Matrix4) => this;
    invert: () => this;
    normalize: () => this;
    dot: (q: Quaternion) => number;
    length: () => number;
    slerp: (qb: Quaternion, t: number) => this;
    slerpQuaternions: (a: Quaternion, b: Quaternion, t: number) => this;
    angleTo: (q: Quaternion) => number;
    setFromAxisAngle: (axis: Vector3, angle: number) => this;
    setFromUnitVectors: (from: Vector3, to: Vector3) => this;
    setFromEuler: (euler: Euler) => this;
    fromArray: (array: ArrayLike<number>, offset?: number) => this;
  }

  export class Box3 {
    min: { x: number; y: number; z: number };
    max: { x: number; y: number; z: number };
    getCenter: (target: Vector3) => Vector3;
    getSize: (target: Vector3) => Vector3;
    setFromObject: (object: Object3D) => this;
  }

  export class Group extends Object3D {}

  export class Plane {
    constructor(normal?: Vector3, constant?: number);
    normal: Vector3;
    constant: number;
    distanceToPoint: (point: Vector3) => number;
    setFromNormalAndCoplanarPoint: (normal: Vector3, point: Vector3) => this;
  }

  export class AnimationMixer {
    constructor(root: Object3D);
    clipAction: (clip: unknown) => { play: () => void };
    stopAllAction: () => void;
    update: (delta: number) => void;
  }

  export class Light extends Object3D {
    intensity: number;
    color: { getHex: () => number };
  }

  export class AmbientLight extends Light {
    constructor(color: number, intensity?: number);
  }

  export class HemisphereLight extends Light {
    constructor(skyColor: number, groundColor: number, intensity?: number);
  }

  export class DirectionalLight extends Light {
    constructor(color: number, intensity?: number);
  }

  /** Ảnh gốc của texture; nhiều texture dùng chung một `Source` thì chỉ đẩy lên chip đồ hoạ một lần. */
  export class Source {
    constructor(data?: unknown);
    data: unknown;
    version: number;
  }
  export class Texture {
    source: Source;
    dispose: () => void;
    needsUpdate: boolean;
    isTexture?: boolean;
    anisotropy?: number;
    generateMipmaps?: boolean;
    minFilter?: number;
    magFilter?: number;
    isDataTexture?: boolean;
    isCompressedTexture?: boolean;
    isCubeTexture?: boolean;
    isDepthTexture?: boolean;
    isFramebufferTexture?: boolean;
    isRenderTargetTexture?: boolean;
    isVideoTexture?: boolean;
    mipmaps?: unknown[];
  }

  export class DataTexture extends Texture {
    constructor(data: ArrayLike<number>, width: number, height: number);
  }

  export class CanvasTexture extends Texture {
    constructor(canvas: HTMLCanvasElement);
  }

  export const DoubleSide: number;
  export const AdditiveBlending: number;
  export const SRGBColorSpace: string;

  export class Color {
    constructor(color?: number);
    r: number;
    g: number;
    b: number;
    setRGB: (r: number, g: number, b: number, colorSpace?: string) => Color;
    copy: (color: Color) => Color;
    clone: () => Color;
    multiplyScalar: (scalar: number) => Color;
  }

  export class BufferAttribute {
    constructor(array: ArrayLike<number>, itemSize: number);
    count: number;
    needsUpdate: boolean;
    setXYZ: (index: number, x: number, y: number, z: number) => BufferAttribute;
    setXYZW: (index: number, x: number, y: number, z: number, w: number) => BufferAttribute;
  }
  export class Float32BufferAttribute extends BufferAttribute {}

  export class BufferGeometry {
    setAttribute: (name: string, attribute: BufferAttribute) => BufferGeometry;
    getAttribute: (name: string) => BufferAttribute;
    setIndex: (index: number[]) => BufferGeometry;
    setDrawRange: (start: number, count: number) => void;
    dispose: () => void;
  }
  export class CircleGeometry extends BufferGeometry {
    constructor(radius?: number, segments?: number);
  }
  export class CylinderGeometry extends BufferGeometry {
    constructor(
      radiusTop: number,
      radiusBottom: number,
      height: number,
      radialSegments?: number,
      heightSegments?: number,
      openEnded?: boolean,
    );
  }
  export class RingGeometry extends BufferGeometry {
    constructor(innerRadius?: number, outerRadius?: number, thetaSegments?: number);
  }

  export class PlaneGeometry {
    constructor(width?: number, height?: number);
    dispose: () => void;
  }

  export class MeshBasicMaterial extends Material {
    constructor(parameters?: {
      color?: number;
      wireframe?: boolean;
      map?: Texture | null;
      transparent?: boolean;
      opacity?: number;
      depthWrite?: boolean;
      vertexColors?: boolean;
      side?: number;
      toneMapped?: boolean;
    });
    map?: Texture;
    color: Color;
    opacity: number;
  }

  export class Mesh extends Object3D {
    constructor(geometry?: unknown, material?: unknown);
    geometry: { dispose: () => void };
    material: Material | Material[];
    onBeforeRender: (renderer: { getSize?: (target: Vector2) => Vector2 }) => void;
  }

  export class Material {
    clippingPlanes: Plane[] | null;
    dispose: () => void;
  }

  export class PointsMaterial extends Material {
    constructor(parameters?: {
      color?: Color;
      size?: number;
      transparent?: boolean;
      opacity?: number;
      blending?: number;
      depthWrite?: boolean;
    });
    opacity: number;
  }

  export class Points extends Object3D {
    constructor(geometry: BufferGeometry, material: PointsMaterial);
  }

  export class ShaderMaterial extends Material {
    uniforms: Record<string, { value: unknown }>;
    constructor(parameters?: {
      uniforms?: Record<string, { value: unknown }>;
      vertexShader?: string;
      fragmentShader?: string;
      transparent?: boolean;
      depthWrite?: boolean;
      side?: number;
      blending?: number;
    });
  }
}

declare module "three/examples/jsm/loaders/GLTFLoader.js" {
  import type { Object3D } from "three";

  export class GLTFLoader {
    register: (callback: (parser: unknown) => unknown) => void;
    load: (
      path: string,
      onLoad: (gltf: { userData: Record<string, unknown>; scene: Object3D }) => void,
      onProgress?: (event: ProgressEvent<EventTarget>) => void,
      onError?: (error: unknown) => void,
    ) => void;
  }
}

declare module "three/examples/jsm/loaders/FBXLoader.js" {
  import type { Group } from "three";

  export class FBXLoader {
    load: (
      path: string,
      onLoad: (fbx: Group) => void,
      onProgress?: (event: ProgressEvent<EventTarget>) => void,
      onError?: (error: unknown) => void,
    ) => void;
  }
}

declare module "three/examples/jsm/postprocessing/EffectComposer.js" {
  import type { WebGLRenderer } from "three";

  export class EffectComposer {
    constructor(renderer: WebGLRenderer);
    addPass: (pass: unknown) => void;
    setPixelRatio: (pixelRatio: number) => void;
    setSize: (width: number, height: number) => void;
    render: (deltaTime?: number) => void;
    dispose: () => void;
  }
}

declare module "three/examples/jsm/postprocessing/RenderPass.js" {
  import type { PerspectiveCamera, Scene } from "three";

  export class RenderPass {
    constructor(scene: Scene, camera: PerspectiveCamera);
    dispose?: () => void;
  }
}

declare module "three/examples/jsm/postprocessing/OutputPass.js" {
  export class OutputPass {
    constructor();
    dispose: () => void;
  }
}

declare module "three/examples/jsm/postprocessing/ShaderPass.js" {
  export interface FxaaResolutionUniform {
    value: {
      x: number;
      y: number;
      set: (x: number, y: number) => void;
    };
  }

  export class ShaderPass {
    constructor(shader: unknown);
    material: {
      uniforms: Record<string, { value: unknown } | undefined> & {
        resolution?: FxaaResolutionUniform;
      };
      dispose?: () => void;
    };
    dispose?: () => void;
  }
}

declare module "three/examples/jsm/shaders/FXAAShader.js" {
  export const FXAAShader: Record<string, unknown>;
}
