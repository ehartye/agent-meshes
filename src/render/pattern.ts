import { BufferAttribute, Color, Vector3 } from 'three';
import type { BufferGeometry, Matrix4 } from 'three';
import type { Pattern, Vec3 } from '../core/types.ts';

/**
 * Procedural surface patterns evaluated per vertex in world space. Pure and deterministic, so the
 * authoring render, the export and the browser viewer all paint the same dots on the same spots.
 */
const AXES = { x: 0, y: 1, z: 2 } as const;
const cache = new Map<string, Color>();
const scratch = new Color();

/** Deterministic integer-lattice hash in [-1, 1] for smooth procedural fur strands. */
function latticeHash(ix: number, iy: number, iz: number): number {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(iz, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 2147483647.5 - 1;
}

/** Smooth 3D trilinear value noise in [-1, 1]. */
function valueNoise3D(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy), uz = fz * fz * (3 - 2 * fz);
  const c000 = latticeHash(ix, iy, iz), c100 = latticeHash(ix + 1, iy, iz);
  const c010 = latticeHash(ix, iy + 1, iz), c110 = latticeHash(ix + 1, iy + 1, iz);
  const c001 = latticeHash(ix, iy, iz + 1), c101 = latticeHash(ix + 1, iy, iz + 1);
  const c011 = latticeHash(ix, iy + 1, iz + 1), c111 = latticeHash(ix + 1, iy + 1, iz + 1);
  const x00 = c000 + (c100 - c000) * ux, x10 = c010 + (c110 - c010) * ux;
  const x01 = c001 + (c101 - c001) * ux, x11 = c011 + (c111 - c011) * ux;
  const y0 = x00 + (x10 - x00) * uy, y1 = x01 + (x11 - x01) * uy;
  return y0 + (y1 - y0) * uz;
}

/**
 * Deterministic 2-octave domain-warped anisotropic fur grain in [-1, 1], stretched along `axis`
 * (default y) and spaced by `size` across the two perpendicular axes.
 */
export function furGrain(pattern: Pattern, point: Vec3): number {
  const [ox, oy, oz] = pattern.offset ?? [0, 0, 0];
  const p: Vec3 = [point[0] - ox, point[1] - oy, point[2] - oz];
  const axis = AXES[pattern.axis ?? 'y'];
  const [a, b] = [0, 1, 2].filter(i => i !== axis);
  const s = pattern.size;
  const along = p[axis] / (s * 4.5);
  const ca = p[a] / s, cb = p[b] / s;
  const warpA = 0.28 * valueNoise3D(along * 0.7 + 11.3, ca * 0.45, cb * 0.45);
  const warpB = 0.28 * valueNoise3D(along * 0.7 - 7.1, ca * 0.45 + 3.7, cb * 0.45);
  const broad = valueNoise3D(along, ca + warpA, cb + warpB);
  const fine = valueNoise3D(along * 2.1 + 5.2, (ca + warpA) * 2.3, (cb + warpB) * 2.3);
  const raw = Math.max(-1, Math.min(1, (broad * 0.65 + fine * 0.35) * 1.75));
  return raw >= 0 ? raw ** 0.7 : -((-raw) ** 0.85);
}

/** True where the pattern's ink lands at a world point. */
export function patternHit(pattern: Pattern, point: Vec3): boolean {
  const [ox, oy, oz] = pattern.offset ?? [0, 0, 0];
  const p: Vec3 = [point[0] - ox, point[1] - oy, point[2] - oz], s = pattern.size;
  const axis = AXES[pattern.axis ?? 'y'];
  switch (pattern.type) {
    case 'dots': return Math.hypot(...p.map(v => v - Math.round(v / s) * s)) <= s * 0.3;
    case 'stripes': return Math.floor(p[axis] / (s / 2)) % 2 === 0;
    case 'checks': { const [a, b] = [0, 1, 2].filter(i => i !== axis); return (Math.floor(p[a] / s) + Math.floor(p[b] / s)) % 2 === 0; }
    case 'fur': return furGrain(pattern, point) > 0;
  }
}
/** The pattern's ink color where it lands, otherwise the base. The returned Color is shared; copy it before mutating. */
export function patternColor(pattern: Pattern, base: Color, point: Vec3): Color {
  if (pattern.type === 'fur') {
    let ink = cache.get(pattern.color);
    if (!ink) cache.set(pattern.color, ink = new Color(pattern.color));
    const g = furGrain(pattern, point);
    const lum = 0.299 * base.r + 0.587 * base.g + 0.114 * base.b;
    const tint = Math.max(0, g) * 0.14 * Math.min(1, Math.max(0, (lum - 0.24) * 2.5));
    const shade = 1 + g * 0.05;
    scratch.copy(base).lerp(ink, tint).multiplyScalar(shade);
    scratch.r = Math.max(0, Math.min(1, scratch.r));
    scratch.g = Math.max(0, Math.min(1, scratch.g));
    scratch.b = Math.max(0, Math.min(1, scratch.b));
    return scratch;
  }
  if (!patternHit(pattern, point)) return base;
  let ink = cache.get(pattern.color);
  if (!ink) cache.set(pattern.color, ink = new Color(pattern.color));
  return ink;
}

/**
 * Base colors live in a `color_1` attribute (glTF COLOR_1): rgb is the un-patterned color of each
 * vertex and a is its shade (ambient occlusion for shells, 1 for parts). The visible `color`
 * attribute (COLOR_0) is always pattern(base.rgb) * base.a, so any pattern can be re-baked from
 * the base later, in the viewer, without a remesh, and baking `null` restores the original look.
 */
export function uniformBase(count: number, color: Color): BufferAttribute {
  const base = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) base.set([color.r, color.g, color.b, 1], i * 4);
  return new BufferAttribute(base, 4);
}
/** Write `color` from `color_1` through the pattern, sampling world points as positions times `matrix`. */
export function bakePattern(geometry: BufferGeometry, pattern: Pattern | null | undefined, matrix: Matrix4): void {
  const base = geometry.getAttribute('color_1'), positions = geometry.getAttribute('position');
  if (!base || base.itemSize !== 4 || base.count !== positions.count) throw new Error('bakePattern needs a color_1 base attribute with one rgba per vertex');
  let out = geometry.getAttribute('color') as BufferAttribute | undefined;
  if (!out || out.count !== positions.count || out.itemSize !== 3) { out = new BufferAttribute(new Float32Array(positions.count * 3), 3); geometry.setAttribute('color', out); }
  const p = new Vector3(), c = new Color();
  for (let i = 0; i < positions.count; i++) {
    p.fromBufferAttribute(positions, i).applyMatrix4(matrix);
    c.setRGB(base.getX(i), base.getY(i), base.getZ(i));
    const ink = pattern ? patternColor(pattern, c, [p.x, p.y, p.z]) : c, shade = base.getW(i);
    out.setXYZ(i, ink.r * shade, ink.g * shade, ink.b * shade);
  }
  out.needsUpdate = true;
}
