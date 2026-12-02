import * as THREE from 'three';
import { type QualityPresetConfig, type RenderFrameTransfer } from './rendererContracts';

export const SCENE_SKY_HEX = 0xcfe0ee;
export const SCENE_GROUND_HEX = 0x4b463c;
export const SCENE_SUN_HEX = 0xfff6e5;
export const SCENE_SKY_AMBIENT_HEX = 0xaecae6;
export const SCENE_SUN_DIR = new THREE.Vector3(0.55, 0.72, 0.42).normalize();

export function isDetachedRenderFrame(frame: RenderFrameTransfer): boolean {
  return (
    frame.waterDepth.buffer.byteLength === 0 ||
    frame.velX.buffer.byteLength === 0 ||
    frame.velY.buffer.byteLength === 0 ||
    frame.surfaceMoisture.buffer.byteLength === 0 ||
    (frame.snowSwe !== undefined && frame.snowSwe.buffer.byteLength === 0) ||
    frame.edgeCurtainRgba.buffer.byteLength === 0
  );
}

/** Acquires a strict WebGL2 context and configures a Three.js WebGLRenderer for the active quality tier. */
export function createWebGl2Renderer(
  canvas: HTMLCanvasElement,
  quality: QualityPresetConfig,
): THREE.WebGLRenderer {
  const powerPreference: WebGLPowerPreference =
    quality.id === 'pi5' ? 'low-power' : 'high-performance';
  const gl = canvas.getContext('webgl2', {
    antialias: quality.antialias,
    alpha: false,
    depth: true,
    powerPreference,
    preserveDrawingBuffer: false,
  });
  if (!gl) {
    throw new Error('WebGL2 context is unavailable in this browser or environment.');
  }

  const renderer = new THREE.WebGLRenderer({
    canvas,
    context: gl,
    antialias: quality.antialias,
    alpha: false,
    powerPreference,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  return renderer;
}

/** Applies pixel-ratio ceiling and shadow-map toggle for the active quality preset. */
export function applyQualitySettingsToRenderer(
  renderer: THREE.WebGLRenderer,
  sunLight: THREE.DirectionalLight,
  quality: QualityPresetConfig,
): void {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
  renderer.setPixelRatio(Math.min(dpr, quality.maxPixelRatio));
  renderer.shadowMap.enabled = quality.shadowsEnabled;
  if (quality.shadowsEnabled) {
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
  } else {
    sunLight.castShadow = false;
  }
}
