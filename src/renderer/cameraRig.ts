import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { type TerrainGridMetrics } from './terrainMath';

export interface CameraPose {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly near: number;
  readonly far: number;
  readonly minDistance: number;
  readonly maxDistance: number;
}

export interface ViewportRectLike {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Converts client pointer coordinates to Three.js Normalized Device Coordinates in [-1, 1]. */
export function computeNdcFromClient(
  clientX: number,
  clientY: number,
  rect: ViewportRectLike,
): [number, number] | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
  const ndcY = 1 - ((clientY - rect.top) / rect.height) * 2;
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
  return [ndcX === 0 ? 0 : ndcX, ndcY === 0 ? 0 : ndcY];
}

/** Computes a balanced 3/4 geographic overview pose framing the entire terrain domain & aspect ratio. */
export function computeOverviewPose(
  metrics: TerrainGridMetrics,
  minZ: number,
  maxZ: number,
  fovDeg = 45,
  aspect = 16 / 9,
): CameraPose {
  const safeMinZ = Number.isFinite(minZ) ? minZ * metrics.verticalExaggeration : 0;
  const safeMaxZ = Number.isFinite(maxZ) ? maxZ * metrics.verticalExaggeration : 0;
  const midY = 0.5 * (safeMinZ + safeMaxZ);
  const relief = Math.max(1, safeMaxZ - safeMinZ);
  const radius = Math.hypot(metrics.halfW, metrics.halfD, relief * 0.5);

  const halfVFovRad = (Math.max(15, Math.min(85, fovDeg)) * Math.PI) / 360;
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? Math.max(0.4, Math.min(4.0, aspect)) : 16 / 9;
  const halfHFovRad = Math.atan(Math.tan(halfVFovRad) * safeAspect);
  const effectiveHalfFovRad = Math.min(halfVFovRad, halfHFovRad);
  const fitDistance = (radius / Math.sin(effectiveHalfFovRad)) * 0.96;

  const azimuthRad = Math.PI * 0.22; // South-East 3/4 view looking North-West across valley
  const elevationRad = Math.PI * 0.23; // ~41 deg grazing angle shows topography & geology skirts
  const horizDist = fitDistance * Math.cos(elevationRad);
  const posX = Math.sin(azimuthRad) * horizDist;
  const posY = midY + fitDistance * Math.sin(elevationRad);
  const posZ = Math.cos(azimuthRad) * horizDist;

  const maxExtent = Math.max(metrics.widthM, metrics.depthM, relief);
  const near = Math.max(0.5, maxExtent * 0.002);
  const far = Math.max(2500, fitDistance * 4.5, maxExtent * 12);
  const minDistance = Math.max(metrics.dx * 8, maxExtent * 0.06);
  const maxDistance = Math.max(fitDistance * 2.8, maxExtent * 3.5);

  return {
    position: [posX, posY, posZ],
    target: [0, midY, 0],
    near,
    far,
    minDistance,
    maxDistance,
  };
}

/** Clamps the orbit/pan target inside the terrain footprint so the map stays reachable. */
export function clampCameraTarget(
  target: readonly [number, number, number],
  metrics: TerrainGridMetrics,
  minZ: number,
  maxZ: number,
): [number, number, number] {
  const safeMinY = (Number.isFinite(minZ) ? minZ : 0) * metrics.verticalExaggeration;
  const safeMaxY = (Number.isFinite(maxZ) ? maxZ : 0) * metrics.verticalExaggeration;
  const padX = metrics.halfW * 1.05;
  const padZ = metrics.halfD * 1.05;
  const x = Math.max(-padX, Math.min(padX, target[0]));
  const y = Math.max(safeMinY - 10, Math.min(safeMaxY + 40, target[1]));
  const z = Math.max(-padZ, Math.min(padZ, target[2]));
  return [x, y, z];
}

/**
 * Orbit/Pan PerspectiveCamera controller with ground-plane panning, domain target clamping,
 * and headless-safe NDC ray construction for terrain cell picking.
 */
export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  private controls: OrbitControls | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndcVec = new THREE.Vector2();
  private readonly targetVec = new THREE.Vector3(0, 0, 0);
  private boundsMetrics: TerrainGridMetrics | null = null;
  private boundsMinZ = 0;
  private boundsMaxZ = 0;
  private primaryOrbitEnabled = true;
  private onUserCameraMove: (() => void) | null = null;
  private userInteracting = false;
  private readonly lastUserCamPos = new THREE.Vector3();

  constructor(fovDeg = 45, aspect = 16 / 9) {
    this.camera = new THREE.PerspectiveCamera(fovDeg, aspect, 1, 5000);
    this.camera.position.set(220, 260, 320);
    this.camera.lookAt(this.targetVec);
    this.camera.updateMatrixWorld(true);
  }

  /** Attaches OrbitControls to a canvas/DOM element when mounted in a browser. */
  attach(domElement: HTMLElement): void {
    this.detach();
    const controls = new OrbitControls(this.camera, domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = false;
    controls.minPolarAngle = 0.08;
    controls.maxPolarAngle = Math.PI * 0.485;
    controls.rotateSpeed = 0.85;
    controls.panSpeed = 0.9;
    controls.zoomSpeed = 1.05;
    controls.target.copy(this.targetVec);
    controls.update();
    controls.addEventListener('start', () => {
      this.userInteracting = true;
      this.lastUserCamPos.copy(this.camera.position);
    });
    controls.addEventListener('change', () => {
      if (!this.userInteracting) return;
      if (this.camera.position.distanceToSquared(this.lastUserCamPos) > 0.25) {
        this.lastUserCamPos.copy(this.camera.position);
        this.onUserCameraMove?.();
      }
    });
    controls.addEventListener('end', () => { this.userInteracting = false; });
    this.controls = controls;
    this.setPrimaryOrbitEnabled(this.primaryOrbitEnabled);

    if (this.boundsMetrics) {
      const pose = computeOverviewPose(this.boundsMetrics, this.boundsMinZ, this.boundsMaxZ, this.camera.fov, this.camera.aspect);
      controls.minDistance = pose.minDistance;
      controls.maxDistance = pose.maxDistance;
    }
  }

  /** Enables or disables left-drag / 1-finger orbit while keeping right-drag pan & zoom active. */
  setPrimaryOrbitEnabled(enabled: boolean): void {
    this.primaryOrbitEnabled = enabled;
    if (!this.controls) return;
    this.controls.mouseButtons.LEFT = enabled ? THREE.MOUSE.ROTATE : null;
    this.controls.touches.ONE = enabled ? THREE.TOUCH.ROTATE : null;
  }

  setOnUserCameraMove(cb: (() => void) | null): void {
    this.onUserCameraMove = cb;
  }

  detach(): void {
    this.userInteracting = false;
    if (this.controls) {
      this.controls.dispose();
      this.controls = null;
    }
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  /** Positions the camera to frame the active terrain domain and sets zoom/pan limits. */
  frameTerrain(metrics: TerrainGridMetrics, minZ: number, maxZ: number): CameraPose {
    this.boundsMetrics = metrics;
    this.boundsMinZ = minZ;
    this.boundsMaxZ = maxZ;

    const pose = computeOverviewPose(metrics, minZ, maxZ, this.camera.fov, this.camera.aspect);
    this.camera.near = pose.near;
    this.camera.far = pose.far;
    this.camera.position.set(pose.position[0], pose.position[1], pose.position[2]);
    this.targetVec.set(pose.target[0], pose.target[1], pose.target[2]);
    this.camera.lookAt(this.targetVec);
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld(true);

    if (this.controls) {
      this.controls.minDistance = pose.minDistance;
      this.controls.maxDistance = pose.maxDistance;
      this.controls.target.copy(this.targetVec);
      this.controls.update();
    }
    return pose;
  }

  /** Smoothly centers the camera onto a specific world point (e.g., newly placed or clicked building). */
  focusPoint(worldX: number, worldY: number, worldZ: number, zoomDistanceM = 95): void {
    const dist = Math.max(20, zoomDistanceM);
    const offset = this.camera.position.clone().sub(this.targetVec);
    if (offset.lengthSq() < 1) offset.set(dist * 0.55, dist * 0.65, dist * 0.55);
    else offset.setLength(Math.min(offset.length(), dist));
    this.setPose([worldX + offset.x, worldY + Math.max(offset.y, dist * 0.35), worldZ + offset.z], [worldX, worldY, worldZ]);
  }

  /** Directly sets camera position and look-at target (useful for presets and deterministic tests). */
  setPose(position: readonly [number, number, number], target: readonly [number, number, number]): void {
    this.camera.position.set(position[0], position[1], position[2]);
    this.targetVec.set(target[0], target[1], target[2]);
    this.camera.lookAt(this.targetVec);
    this.camera.updateMatrixWorld(true);
    if (this.controls) {
      this.controls.target.copy(this.targetVec);
      this.controls.update();
    }
  }

  /** Advances OrbitControls damping and clamps pan target to domain bounds. */
  update(): void {
    if (!this.controls) return;
    this.controls.update();
    if (this.boundsMetrics) {
      const clamped = clampCameraTarget(
        [this.controls.target.x, this.controls.target.y, this.controls.target.z],
        this.boundsMetrics,
        this.boundsMinZ,
        this.boundsMaxZ,
      );
      this.controls.target.set(clamped[0], clamped[1], clamped[2]);
    }
    this.targetVec.copy(this.controls.target);
    this.camera.updateMatrixWorld();
  }

  /** Builds a world-space ray from Normalized Device Coordinates ([-1, 1]) without requiring WebGL. */
  buildRayFromNdc(
    ndcX: number,
    ndcY: number,
    outOrigin: THREE.Vector3,
    outDirection: THREE.Vector3,
  ): void {
    this.camera.updateMatrixWorld();
    this.ndcVec.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndcVec, this.camera);
    outOrigin.copy(this.raycaster.ray.origin);
    outDirection.copy(this.raycaster.ray.direction).normalize();
  }

  getTarget(): THREE.Vector3 {
    return this.targetVec.clone();
  }

  dispose(): void {
    this.detach();
  }
}
