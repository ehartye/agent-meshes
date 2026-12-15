import { describe, expect, it } from 'vitest';
import { Box3, Color, Mesh, MeshStandardMaterial, SkinnedMesh, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { applyOperation, createProject, validateProject } from '../src/core/model.ts';
import { buildScene } from '../src/render/scene.ts';
import { exportGLB, verifyGLB } from '../src/export.ts';
import { shellField } from '../src/render/shell.ts';
import { patternColor } from '../src/render/pattern.ts';

function twoSpheres(bound = true) {
  let p = createProject('blob');
  if (bound) {
    p = applyOperation(p, { op: 'bone.add', bone: { name: 'a', position: [-0.4, 0.5, 0] } });
    p = applyOperation(p, { op: 'bone.add', bone: { name: 'b', position: [0.4, 0.5, 0] } });
  }
  p = applyOperation(p, { op: 'add', part: { name: 'left', geometry: { type: 'sphere', size: [0.6, 0.6, 0.6] }, position: [-0.4, 0.5, 0], color: '#ff0000', ...(bound ? { binding: { type: 'rigid', bone: 'a' } } : {}) } });
  p = applyOperation(p, { op: 'add', part: { name: 'right', geometry: { type: 'sphere', size: [0.6, 0.6, 0.6] }, position: [0.4, 0.5, 0], color: '#0000ff', ...(bound ? { binding: { type: 'rigid', bone: 'b' } } : {}) } });
  return applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['left', 'right'], blend: 0.5, resolution: 32 } });
}

describe('organic shell', () => {
  it('stores a shell in the project and validates its members', () => {
    const p = twoSpheres();
    expect(p.shells).toEqual([{ name: 'body', parts: ['left', 'right'], blend: 0.5, resolution: 32 }]);
    expect(validateProject(JSON.parse(JSON.stringify(p)))).toEqual(p);
    expect(() => applyOperation(p, { op: 'shell.set', shell: { name: 'x', parts: ['left', 'nope'], blend: 0.1, resolution: 32 } })).toThrow(/Unknown shell part: nope/);
    expect(applyOperation(p, { op: 'shell.remove', name: 'body' }).shells).toEqual([]);
    expect(() => applyOperation(p, { op: 'shell.set', shell: { name: 'left', parts: ['left'], blend: 0.1, resolution: 32 } })).toThrow(/distinct/i);
    expect(() => applyOperation(p, { op: 'remove', name: 'left' })).toThrow(/shell body/);
  });

  it('blends the members into one field with a neck between them', () => {
    const p = twoSpheres();
    const field = shellField(p, p.shells![0]);
    // Each sphere centre is deep inside; the midpoint between them is inside only because of the blend.
    expect(field([-0.4, 0.5, 0])).toBeLessThan(-0.2);
    expect(field([0, 0.5, 0])).toBeLessThan(0);
    expect(field([0, 1.2, 0])).toBeGreaterThan(0);
    const sharp = shellField(p, { ...p.shells![0], blend: 0.001 });
    expect(sharp([0, 0.5, 0])).toBeGreaterThan(0);
  });

  it('renders the shell as one skinned mesh that replaces its members', () => {
    const built = buildScene(twoSpheres());
    try {
      const meshes: Mesh[] = []; built.root.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
      expect(meshes.map(m => m.name)).toEqual(['body']);
      const shell = meshes[0];
      expect(shell).toBeInstanceOf(SkinnedMesh);
      const box = new Box3().setFromBufferAttribute(shell.geometry.getAttribute('position') as never);
      expect(box.min.x).toBeLessThan(-0.6); expect(box.max.x).toBeGreaterThan(0.6);
      expect(shell.geometry.getAttribute('color')).toBeTruthy();
      expect(shell.geometry.getAttribute('skinWeight')).toBeTruthy();
      // A vertex on the far left is red and owned by bone a; on the far right, blue and owned by b.
      const pos = shell.geometry.getAttribute('position'), col = shell.geometry.getAttribute('color'), idx = shell.geometry.getAttribute('skinIndex'), w = shell.geometry.getAttribute('skinWeight');
      let left = 0, right = 0;
      for (let i = 0; i < pos.count; i++) { if (pos.getX(i) < pos.getX(left)) left = i; if (pos.getX(i) > pos.getX(right)) right = i; }
      expect(col.getX(left)).toBeGreaterThan(0.9); expect(col.getZ(left)).toBeLessThan(0.1);
      expect(col.getZ(right)).toBeGreaterThan(0.9);
      const bones = [...built.bones.keys()];
      expect(bones[idx.getX(left)]).toBe('a'); expect(w.getX(left)).toBeGreaterThan(0.95);
      expect(bones[idx.getX(right)]).toBe('b'); expect(w.getX(right)).toBeGreaterThan(0.95);
    } finally { built.dispose(); }
  });

  it('darkens vertex colors in crevices with distance-field ambient occlusion', () => {
    const built = buildScene(twoSpheres(false));
    try {
      const shell = built.root.getObjectByName('body') as Mesh;
      const pos = shell.geometry.getAttribute('position'), col = shell.geometry.getAttribute('color');
      // The neck between the spheres sits near x = 0 at mid height; the outer poles are at |x| > 0.65.
      let neck = -1, pole = -1;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i);
        if (Math.abs(x) < 0.06 && Math.abs(y - 0.5) < 0.08 && (neck < 0 || pos.getZ(i) > pos.getZ(neck))) neck = i;
        if (x > 0.6 && (pole < 0 || x > pos.getX(pole))) pole = i;
      }
      expect(neck).toBeGreaterThanOrEqual(0); expect(pole).toBeGreaterThanOrEqual(0);
      const brightness = (i: number) => col.getX(i) + col.getY(i) + col.getZ(i);
      expect(brightness(neck)).toBeLessThan(brightness(pole) * 0.85);
      expect(brightness(pole)).toBeGreaterThan(0.9);
    } finally { built.dispose(); }
  });

  it('renders an unbound shell as a plain mesh', () => {
    const built = buildScene(twoSpheres(false));
    try {
      const meshes: Mesh[] = []; built.root.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
      expect(meshes).toHaveLength(1);
      expect(meshes[0]).not.toBeInstanceOf(SkinnedMesh);
      expect(meshes[0].geometry.getAttribute('normal')).toBeTruthy();
    } finally { built.dispose(); }
  });

  it('exports a shelled rig as a valid GLB whose only mesh is the shell', async () => {
    const bytes = await exportGLB(twoSpheres());
    expect((await verifyGLB(bytes)).errors).toBe(0);
    const gltf = await new GLTFLoader().parseAsync(bytes.slice().buffer, '');
    const names: string[] = []; gltf.scene.traverse(o => { if (o instanceof Mesh) names.push(o.name); });
    expect(names).toEqual(['body']);
  });

  it('paints a pattern over the blended colors before ambient occlusion, in world space', () => {
    const p = twoSpheres(false);
    const dots = { type: 'dots' as const, color: '#00ff00', size: 0.2 };
    const built = buildScene(applyOperation(p, { op: 'shell.set', shell: { ...p.shells![0], pattern: dots } }));
    try {
      const shell = built.root.getObjectByName('body') as Mesh;
      const pos = shell.geometry.getAttribute('position'), col = shell.geometry.getAttribute('color');
      let inked = 0, plain = 0;
      for (let i = 0; i < pos.count; i++) {
        const point: [number, number, number] = [pos.getX(i), pos.getY(i), pos.getZ(i)];
        // Green where the dot lands, member color elsewhere; both scaled by the same occlusion term, so hue survives.
        if (Math.abs(pos.getX(i)) < 0.15) continue;
        const expected = patternColor(dots, new Color(pos.getX(i) < 0 ? '#ff0000' : '#0000ff'), point);
        const green = col.getY(i) > col.getX(i) + col.getZ(i);
        if (expected.g > 0.5) { expect(green).toBe(true); inked++; } else { expect(green).toBe(false); plain++; }
      }
      expect(inked).toBeGreaterThan(20); expect(plain).toBeGreaterThan(20);
      expect(shell.userData.pattern).toEqual(dots);
    } finally { built.dispose(); }
  });
  it('produces the same geometry as before when no cut is given', () => {
    const built = buildScene(twoSpheres());
    try {
      const g = (built.root.getObjectByName('body') as Mesh).geometry;
      expect(g.getAttribute('position').count).toBe(648);
      expect(g.index!.count).toBe(3876);
    } finally { built.dispose(); }
  });
  it('colorBlend 0 paints hard patches by member ownership without touching the skin weights', () => {
    const p = twoSpheres();
    const built = buildScene(applyOperation(p, { op: 'shell.set', shell: { ...p.shells![0], colorBlend: 0 } })), soft = buildScene(p);
    try {
      const shell = built.root.getObjectByName('body') as Mesh, pos = shell.geometry.getAttribute('position'), col = shell.geometry.getAttribute('color');
      const hues = new Set<string>();
      for (let i = 0; i < pos.count; i++) {
        // Occlusion scales all three channels alike, so the normalised color is exactly one member's.
        const peak = Math.max(col.getX(i), col.getY(i), col.getZ(i));
        hues.add([col.getX(i), col.getY(i), col.getZ(i)].map(c => Math.round(c / peak * 100) / 100).join());
      }
      expect([...hues].sort()).toEqual(['0,0,1', '1,0,0']);
      const before = (soft.root.getObjectByName('body') as Mesh).geometry;
      expect(shell.geometry.getAttribute('skinWeight').array).toEqual(before.getAttribute('skinWeight').array);
      expect(shell.geometry.getAttribute('skinIndex').array).toEqual(before.getAttribute('skinIndex').array);
    } finally { built.dispose(); soft.dispose(); }
  });
  it('blends colors across half the blend radius by default, exactly as before', () => {
    const built = buildScene(twoSpheres());
    try {
      const col = (built.root.getObjectByName('body') as Mesh).geometry.getAttribute('color');
      let mixed = 0, digest = 0;
      for (let i = 0; i < col.count; i++) { if (col.getX(i) > 0.05 && col.getZ(i) > 0.05) mixed++; digest = (digest * 31 + Math.round((col.getX(i) + col.getZ(i) * 7) * 1e4)) % 1_000_000_007; }
      expect(mixed).toBeGreaterThan(50);
      expect(digest).toMatchInlineSnapshot(`998657526`);
    } finally { built.dispose(); }
  });
});

/** A red sphere with a thin green cylinder standing through its centre along y, subtracted by the shell. */
function pierced(bound = true) {
  let p = createProject('ring');
  if (bound) p = applyOperation(p, { op: 'bone.add', bone: { name: 'a', position: [0, 0.5, 0] } });
  p = applyOperation(p, { op: 'add', part: { name: 'ball', geometry: { type: 'sphere', size: [1, 1, 1] }, position: [0, 0.5, 0], color: '#ff0000', ...(bound ? { binding: { type: 'rigid', bone: 'a' } } : {}) } });
  p = applyOperation(p, { op: 'add', part: { name: 'drill', geometry: { type: 'cylinder', size: [0.3, 2, 0.3] }, position: [0, 0.5, 0], color: '#00ff00' } });
  return applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['ball'], cut: ['drill'], blend: 0.1, resolution: 32 } });
}

describe('shell cut', () => {
  it('stores cut parts and validates them against members', () => {
    const p = pierced();
    expect(p.shells![0].cut).toEqual(['drill']);
    expect(validateProject(JSON.parse(JSON.stringify(p)))).toEqual(p);
    expect(() => applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['ball'], cut: ['ball'], blend: 0.1, resolution: 32 } })).toThrow(/both a member and a cutter/i);
    expect(() => applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['ball'], cut: ['nope'], blend: 0.1, resolution: 32 } })).toThrow(/Unknown shell cutter: nope/);
    expect(() => applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['ball'], cut: ['drill', 'drill'], blend: 0.1, resolution: 32 } })).toThrow(/twice/);
    expect(() => applyOperation(p, { op: 'remove', name: 'drill' })).toThrow(/shell body/);
    expect(applyOperation(p, { op: 'shell.set', shell: { name: 'body', parts: ['ball'], blend: 0.1, resolution: 32 } }).shells![0].cut).toBeUndefined();
  });

  it('subtracts the cutter from the field so the centre is empty and the wall is inside', () => {
    const p = pierced();
    const field = shellField(p, p.shells![0]);
    expect(field([0, 0.5, 0])).toBeGreaterThan(0);
    expect(field([0, 0.9, 0])).toBeGreaterThan(0);
    expect(field([0.35, 0.5, 0])).toBeLessThan(0);
    expect(field([0, 0.5, -0.35])).toBeLessThan(0);
    const solid = shellField(p, { ...p.shells![0], cut: [] });
    expect(solid([0, 0.5, 0])).toBeLessThan(-0.4);
  });

  it('meshes the hole wall and takes colors and weights only from members', () => {
    const built = buildScene(pierced());
    try {
      const meshes: Mesh[] = []; built.root.traverse(o => { if (o instanceof Mesh) meshes.push(o); });
      expect(meshes.map(m => m.name)).toEqual(['body']);
      const g = meshes[0].geometry;
      const pos = g.getAttribute('position'), col = g.getAttribute('color'), idx = g.getAttribute('skinIndex'), w = g.getAttribute('skinWeight');
      let wall = 0;
      for (let i = 0; i < pos.count; i++) {
        const r = Math.hypot(pos.getX(i), pos.getZ(i));
        if (r < 0.25 && Math.abs(pos.getY(i) - 0.5) < 0.3) wall++;
        expect(col.getY(i)).toBeLessThan(0.05);
        expect(idx.getX(i)).toBe(0); expect(w.getX(i)).toBeCloseTo(1, 5);
      }
      expect(wall).toBeGreaterThan(20);
    } finally { built.dispose(); }
  });

  it('keeps the cutter out of the exported GLB', async () => {
    const bytes = await exportGLB(pierced(false));
    expect((await verifyGLB(bytes)).errors).toBe(0);
    const gltf = await new GLTFLoader().parseAsync(bytes.slice().buffer, '');
    const names: string[] = []; gltf.scene.traverse(o => { if (o instanceof Mesh) names.push(o.name); });
    expect(names).toEqual(['body']);
  });

  it('applies fine hair-fiber textures, UVs and unit tangents without lumpy vertex displacement when pattern type is fur', async () => {
    const plain = twoSpheres(false);
    const furry = applyOperation(plain, {
      op: 'shell.set',
      shell: { ...plain.shells![0], pattern: { type: 'fur', color: '#eda872', size: 0.04, axis: 'z' } },
    });
    const bPlain = buildScene(plain), bFurry = buildScene(furry);
    try {
      const mPlain = bPlain.objects.get('body') as Mesh;
      const mFurry = bFurry.objects.get('body') as Mesh;
      const p0 = mPlain.geometry.getAttribute('position'), p1 = mFurry.geometry.getAttribute('position');
      expect(p1.count).toBe(p0.count);
      let maxDelta = 0;
      for (let i = 0; i < p0.count; i++) {
        maxDelta = Math.max(maxDelta, Math.hypot(p1.getX(i) - p0.getX(i), p1.getY(i) - p0.getY(i), p1.getZ(i) - p0.getZ(i)));
      }
      expect(maxDelta).toBe(0);
      expect(mFurry.geometry.getAttribute('uv')).toBeTruthy();
      const tan = mFurry.geometry.getAttribute('tangent');
      expect(tan).toBeTruthy();
      for (let i = 0; i < tan.count; i++) {
        expect(Math.hypot(tan.getX(i), tan.getY(i), tan.getZ(i))).toBeCloseTo(1, 4);
        expect(Math.abs(tan.getW(i))).toBe(1);
      }
      const mat = mFurry.material as MeshStandardMaterial;
      expect(mat.map).toBeTruthy();
      expect(mat.normalMap).toBeTruthy();
    } finally { bPlain.dispose(); bFurry.dispose(); }
    const bytes = await exportGLB(furry);
    const json = JSON.parse(Buffer.from(bytes.subarray(20, 20 + Buffer.from(bytes).readUInt32LE(12))).toString('utf8'));
    expect(json.images).toHaveLength(2);
    const report = await verifyGLB(bytes);
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
  });

  it('applies shared fur textures and unit tangents to standalone fur-patterned parts without duplicating GLB images', async () => {
    const base = twoSpheres(false);
    const withTuft = applyOperation(
      applyOperation(base, {
        op: 'shell.set',
        shell: { ...base.shells![0], material: { metalness: 0, roughness: 0.88 }, pattern: { type: 'fur', color: '#eda872', size: 0.05, axis: 'z' } },
      }),
      {
        op: 'add',
        part: {
          name: 'ruff_tuft',
          geometry: { type: 'lathe', size: [0.2, 0.3, 0.2], segments: 12, profile: [[0.02, -0.5], [0.45, -0.1], [0.2, 0.3], [0.02, 0.5]] },
          position: [0, 0.6, 0.5], color: '#f3dfc1',
          material: { metalness: 0, roughness: 0.88 },
          pattern: { type: 'fur', color: '#fff3e0', size: 0.05, axis: 'z' },
        },
      },
    );
    const built = buildScene(withTuft);
    try {
      const tuft = built.objects.get('ruff_tuft') as Mesh;
      const mat = tuft.material as MeshStandardMaterial;
      expect(mat.map).toBeTruthy();
      expect(mat.normalMap).toBeTruthy();
      expect(mat.normalScale.x).toBeGreaterThanOrEqual(0.4);
      const tan = tuft.geometry.getAttribute('tangent');
      expect(tan).toBeTruthy();
      for (let i = 0; i < tan.count; i++) {
        expect(Math.hypot(tan.getX(i), tan.getY(i), tan.getZ(i))).toBeCloseTo(1, 4);
        expect(Math.abs(tan.getW(i))).toBe(1);
      }
    } finally { built.dispose(); }
    const bytes = await exportGLB(withTuft);
    const json = JSON.parse(Buffer.from(bytes.subarray(20, 20 + Buffer.from(bytes).readUInt32LE(12))).toString('utf8'));
    expect(json.images).toHaveLength(2);
    expect(json.materials).toHaveLength(1);
    const report = await verifyGLB(bytes);
    expect(report.errors).toBe(0);
    expect(report.warnings).toBe(0);
  });
});
