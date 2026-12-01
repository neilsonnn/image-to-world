import {
  QuadraticBezierCurve3,
  Quaternion,
  Vector3,
  type PerspectiveCamera,
} from "three";
import { cameraMatrix } from "../../../core/cameras";
import type { AtlasRound } from "../../../core/schema";

type Placement = NonNullable<AtlasRound["placement"]>;
export const atlasCameraTravelMs = 950;

/** Editor overlay in world coordinates, independent of the rendered scene. */
export class AtlasCameraTrail {
  private shot?: Placement;
  private start = 0;
  private route = new QuadraticBezierCurve3();
  private from = new Quaternion();
  private to = new Quaternion();
  private rotation = new Quaternion();
  private position = new Vector3();
  private world = new Vector3();
  private projected = new Vector3();
  private scale = new Vector3();
  private corners: Vector3[] = [];

  draw(
    canvas: HTMLCanvasElement,
    shot: Placement,
    camera: PerspectiveCamera,
    now: number,
    reducedMotion: boolean,
  ) {
    if (this.shot !== shot) {
      this.shot = shot;
      this.start = now;
      cameraMatrix(shot.from).decompose(this.route.v0, this.from, this.scale);
      cameraMatrix(shot.target).decompose(this.route.v2, this.to, this.scale);
      this.route.v1.copy(this.route.v0).lerp(this.route.v2, 0.5);
      this.route.v1.y += Math.min(
        0.8,
        this.route.v0.distanceTo(this.route.v2) * 0.3,
      );
      const { width, height, fx, fy, cx, cy } = shot.target.intrinsics;
      this.corners = [
        [0, 0],
        [width, 0],
        [width, height],
        [0, height],
      ].map(([x, y]) =>
        new Vector3((x - cx) / fx, -(y - cy) / fy, -1).multiplyScalar(0.4),
      );
    }
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || !width || !height) return;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const project = (point: Vector3) => {
      this.projected.copy(point).applyMatrix4(camera.matrixWorldInverse);
      if (this.projected.z > -camera.near) return;
      this.projected.applyMatrix4(camera.projectionMatrix);
      return [
        ((1 + this.projected.x) * width) / 2,
        ((1 - this.projected.y) * height) / 2,
      ] as const;
    };
    const progress = reducedMotion
      ? 1
      : Math.min((now - this.start) / atlasCameraTravelMs, 1);
    const eased = 1 - (1 - progress) ** 3;
    this.route.getPoint(eased, this.position);
    this.rotation.copy(this.from).slerp(this.to, eased);
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#82e8de";
    ctx.shadowColor = "#47e4d9";
    ctx.shadowBlur = 7;
    ctx.setLineDash([5, 5]);
    ctx.globalAlpha = 0.7;
    ctx.beginPath();
    let joined = false;
    for (let i = 0; i <= 24; i++) {
      const point = project(this.route.getPoint((i / 24) * eased, this.world));
      if (point) {
        if (joined) ctx.lineTo(...point);
        else ctx.moveTo(...point);
      }
      joined = !!point;
    }
    ctx.stroke();

    const origin = project(this.position);
    const corners = this.corners.map((corner) =>
      project(
        this.world
          .copy(corner)
          .applyQuaternion(this.rotation)
          .add(this.position),
      ),
    );
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    const segment = (a: typeof origin, b: typeof origin) => {
      if (!a || !b) return;
      ctx.moveTo(...a);
      ctx.lineTo(...b);
    };
    ctx.beginPath();
    corners.forEach((corner, i) => {
      segment(origin, corner);
      segment(corner, corners[(i + 1) % corners.length]);
    });
    ctx.stroke();
    if (origin) {
      ctx.fillStyle = "#b2fff4";
      ctx.beginPath();
      ctx.arc(...origin, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (
      origin &&
      origin[0] >= 0 &&
      origin[0] <= width &&
      origin[1] >= 0 &&
      origin[1] <= height
    )
      return origin;
  }
}
