import { DataTexture, Float32BufferAttribute, LinearFilter, LinearMipmapLinearFilter, RepeatWrapping, RGBAFormat, SRGBColorSpace, Vector2 } from 'three';
import type { BufferGeometry, MeshStandardMaterial } from 'three';

const SIZE = 256;

interface FurBuffers {
  albedo: Uint8Array;
  normal: Uint8Array;
}

let cached: FurBuffers | null = null;

/** Deterministic Mulberry32 PRNG for reproducible hair-fiber synthesis. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthesize seamlessly tileable 256x256 two-scale fur height/sheen and tangent-space normal
 * buffers: broad overlapping V-tapered fur clumps (legible across mipmaps at full-body view)
 * overlaid with crisp fine guard hairs (legible up close). Fibers flow along +V (+Y).
 */
function buildFurBuffers(): FurBuffers {
  if (cached) return cached;
  const height = new Float32Array(SIZE * SIZE).fill(0.42);
  const sheen = new Float32Array(SIZE * SIZE).fill(0.89);
  const rand = mulberry32(0x5f0a7e31 ^ 0x3b9aca07);

  // Layer 1: ~260 overlapping tapered fur clumps/locks (5-11 px wide x 36-64 px long).
  const clumps = 260;
  for (let c = 0; c < clumps; c++) {
    const x0 = rand() * SIZE;
    const y0 = rand() * SIZE;
    const len = 36 + rand() * 28;
    const baseHalfW = 2.6 + rand() * 2.9;
    const waveAmp = (rand() - 0.5) * 2.6;
    const wavePhase = rand() * Math.PI * 2;
    const clumpHeight = 0.24 + rand() * 0.52;
    const clumpSheen = 0.78 + rand() * 0.21;
    const steps = Math.ceil(len * 1.25);
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      // Fuller base tapering smoothly to a pointed lock tip.
      const taper = Math.sin(Math.PI * Math.pow(t, 0.75));
      const y = y0 + t * len;
      const x = x0 + Math.sin(t * Math.PI * 1.3 + wavePhase) * waveAmp;
      const r = Math.max(0.8, baseHalfW * (0.25 + 0.75 * taper));
      const iy = ((Math.floor(y) % SIZE) + SIZE) % SIZE;
      const minDx = Math.floor(-r - 0.5), maxDx = Math.ceil(r + 0.5);
      for (let dx = minDx; dx <= maxDx; dx++) {
        const px = Math.floor(x) + dx;
        const dist = Math.abs(px + 0.5 - x) / r;
        if (dist >= 1) continue;
        const dome = (1 - dist * dist) * taper;
        const ix = ((px % SIZE) + SIZE) % SIZE;
        const idx = iy * SIZE + ix;
        const alpha = dome * 0.45;
        height[idx] = height[idx] * (1 - alpha) + (clumpHeight * (0.55 + 0.45 * dome)) * alpha;
        sheen[idx] = sheen[idx] * (1 - alpha) + (clumpSheen * (0.93 + 0.07 * dome)) * alpha;
      }
    }
  }

  // Layer 2: ~3,000 fine tapered guard hairs (0.9-1.8 px wide x 18-36 px long) riding over clumps.
  const strands = 3000;
  for (let s = 0; s < strands; s++) {
    const x0 = rand() * SIZE;
    const y0 = rand() * SIZE;
    const len = 18 + rand() * 18;
    const halfWidth = 0.5 + rand() * 0.45;
    const waveAmp = (rand() - 0.5) * 1.5;
    const wavePhase = rand() * Math.PI * 2;
    const strandHeight = 0.30 + rand() * 0.70;
    const strandSheen = 0.82 + rand() * 0.18;
    const steps = Math.ceil(len * 1.4);
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const taper = Math.sin(Math.PI * t);
      const y = y0 + t * len;
      const x = x0 + Math.sin(t * Math.PI * 1.5 + wavePhase) * waveAmp;
      const r = Math.max(0.45, halfWidth * (0.4 + 0.6 * taper));
      const iy = ((Math.floor(y) % SIZE) + SIZE) % SIZE;
      const minDx = Math.floor(-r - 0.5), maxDx = Math.ceil(r + 0.5);
      for (let dx = minDx; dx <= maxDx; dx++) {
        const px = Math.floor(x) + dx;
        const dist = Math.abs(px + 0.5 - x) / r;
        if (dist >= 1) continue;
        const falloff = (1 - dist * dist) * taper;
        const ix = ((px % SIZE) + SIZE) % SIZE;
        const idx = iy * SIZE + ix;
        const alpha = falloff * 0.58;
        height[idx] = height[idx] * (1 - alpha) + strandHeight * alpha;
        sheen[idx] = sheen[idx] * (1 - alpha) + strandSheen * alpha;
      }
    }
  }

  const albedo = new Uint8Array(SIZE * SIZE * 4);
  const normal = new Uint8Array(SIZE * SIZE * 4);
  const strength = 2.4;
  for (let y = 0; y < SIZE; y++) {
    const ym = (y - 1 + SIZE) % SIZE, yp = (y + 1) % SIZE;
    for (let x = 0; x < SIZE; x++) {
      const xm = (x - 1 + SIZE) % SIZE, xp = (x + 1) % SIZE;
      const idx = y * SIZE + x;
      const val = Math.max(196, Math.min(255, Math.round(sheen[idx] * 255)));
      albedo[idx * 4 + 0] = val;
      albedo[idx * 4 + 1] = val;
      albedo[idx * 4 + 2] = Math.max(192, Math.min(255, val - 3));
      albedo[idx * 4 + 3] = 255;

      const dHdu = (height[y * SIZE + xp] - height[y * SIZE + xm]) * strength;
      const dHdv = (height[yp * SIZE + x] - height[ym * SIZE + x]) * (strength * 0.65);
      let nx = -dHdu, ny = -dHdv, nz = 1;
      const inv = 1 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      normal[idx * 4 + 0] = Math.round((nx * 0.5 + 0.5) * 255);
      normal[idx * 4 + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normal[idx * 4 + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normal[idx * 4 + 3] = 255;
    }
  }
  cached = { albedo, normal };
  return cached;
}

/**
 * Ensure a fur-textured geometry has valid UVs and orthonormalized unit tangents (W in {-1, 1})
 * so normal maps shade smoothly and glTF validation reports zero tangent warnings or errors.
 */
export function ensureFurTangents(geometry: BufferGeometry): void {
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
  if (!geometry.getAttribute('uv')) {
    const pos = geometry.getAttribute('position');
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      uvs[i * 2] = Math.atan2(Math.abs(pos.getX(i)), pos.getZ(i)) * 1.5;
      uvs[i * 2 + 1] = pos.getY(i) * 4;
    }
    geometry.setAttribute('uv', new Float32BufferAttribute(uvs, 2));
  }
  if (geometry.index) geometry.computeTangents();
  else {
    const count = geometry.getAttribute('position').count;
    geometry.setAttribute('tangent', new Float32BufferAttribute(new Float32Array(count * 4), 4));
  }
  const tan = geometry.getAttribute('tangent');
  const nor = geometry.getAttribute('normal');
  for (let i = 0; i < tan.count; i++) {
    const nx = nor.getX(i), ny = nor.getY(i), nz = nor.getZ(i);
    let tx = tan.getX(i), ty = tan.getY(i), tz = tan.getZ(i);
    let tw = tan.getW(i) >= 0 ? 1 : -1;
    const dot = tx * nx + ty * ny + tz * nz;
    tx -= dot * nx; ty -= dot * ny; tz -= dot * nz;
    let len = Math.hypot(tx, ty, tz);
    if (!Number.isFinite(len) || len < 1e-5) {
      if (Math.abs(nx) < 0.9) { tx = 1 - nx * nx; ty = -nx * ny; tz = -nx * nz; }
      else { tx = -ny * nx; ty = 1 - ny * ny; tz = -ny * nz; }
      len = Math.hypot(tx, ty, tz);
      tw = 1;
    }
    tan.setXYZW(i, tx / len, ty / len, tz / len, tw);
  }
  tan.needsUpdate = true;
}

/** Attach seamlessly tileable two-scale fur albedo sheen and tangent-space normal maps to a material. */
export function applyFurTextures(material: MeshStandardMaterial): void {
  const { albedo, normal } = buildFurBuffers();
  const map = new DataTexture(albedo, SIZE, SIZE, RGBAFormat);
  map.colorSpace = SRGBColorSpace;
  map.wrapS = map.wrapT = RepeatWrapping;
  map.magFilter = LinearFilter;
  map.minFilter = LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.flipY = false;
  map.userData.furTextureId = 'fur-albedo-v2';
  map.needsUpdate = true;

  const normalMap = new DataTexture(normal, SIZE, SIZE, RGBAFormat);
  normalMap.wrapS = normalMap.wrapT = RepeatWrapping;
  normalMap.magFilter = LinearFilter;
  normalMap.minFilter = LinearMipmapLinearFilter;
  normalMap.generateMipmaps = true;
  normalMap.flipY = false;
  normalMap.userData.furTextureId = 'fur-normal-v2';
  normalMap.needsUpdate = true;

  material.map = map;
  material.normalMap = normalMap;
  material.normalScale = new Vector2(0.46, 0.46);
  material.needsUpdate = true;
}
