import {
  Mesh,
  MeshBasicMaterial,
  Plane,
  Raycaster,
  RingGeometry,
  Vector2,
  Vector3,
  type PerspectiveCamera,
  type Scene,
} from "three";
import type { CameraTransition } from "./camera-transition";
import { lookFlyCamera } from "./fly";

const center = new Vector2();

export class AtlasMove {
  active = false;
  readonly marker = new Mesh(
    new RingGeometry(0.19, 0.31, 48),
    new MeshBasicMaterial({ color: "white", depthWrite: false }),
  );
  private readonly ray = new Raycaster();
  private readonly floor = new Plane(new Vector3(0, 1, 0));
  private readonly point = new Vector3();
  private eyeHeight = 1.65;
  private sampledAt = -Infinity;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly camera: PerspectiveCamera,
    scene: Scene,
    private readonly transition: CameraTransition,
    private readonly surfaceAt: (ray: Raycaster) => Vector3 | undefined,
  ) {
    this.marker.rotation.x = -Math.PI / 2;
    this.marker.visible = false;
    scene.add(this.marker);
    document.addEventListener("pointerlockchange", this.releaseLateLock);
  }

  private releaseLateLock = () => {
    if (!this.active && document.pointerLockElement === this.canvas)
      document.exitPointerLock();
  };

  start(floor: number) {
    this.active = true;
    this.floor.constant = -floor;
    this.eyeHeight = Math.max(0.9, Math.min(3, this.camera.position.y - floor));
    this.canvas.focus({ preventScroll: true });
    try {
      void this.canvas.requestPointerLock?.()?.catch(() => {});
    } catch {
      // Mouse motion over the canvas also works in browsers that deny lock.
    }
  }

  look(event: PointerEvent) {
    if (!this.active || this.transition.active) return;
    if (event.movementX || event.movementY)
      lookFlyCamera(this.camera, -event.movementX, -event.movementY);
  }

  update(now: number) {
    if (!this.active || now - this.sampledAt < 40) return;
    this.sampledAt = now;
    this.camera.updateMatrixWorld();
    this.ray.setFromCamera(center, this.camera);
    const hit =
      this.surfaceAt(this.ray) ??
      this.ray.ray.intersectPlane(this.floor, this.point);
    this.marker.visible = !!hit && this.camera.position.distanceTo(hit) < 40;
    if (hit && this.marker.visible) {
      this.marker.position.copy(hit);
      this.marker.position.y += 0.025;
    }
  }

  walk(now: number, reducedMotion: boolean) {
    if (!this.active || this.transition.active) return;
    this.sampledAt = -Infinity;
    this.update(now);
    if (!this.marker.visible) return;
    const target = this.camera.clone();
    target.position.copy(this.marker.position);
    target.position.y += this.eyeHeight - 0.025;
    this.transition.start(target, now, 480);
    if (reducedMotion) this.transition.finish();
  }

  stop() {
    this.active = false;
    this.marker.visible = false;
    this.sampledAt = -Infinity;
    if (document.pointerLockElement === this.canvas) document.exitPointerLock();
  }

  dispose() {
    this.stop();
    document.removeEventListener("pointerlockchange", this.releaseLateLock);
    this.marker.removeFromParent();
    this.marker.geometry.dispose();
    this.marker.material.dispose();
  }
}
