import { expect, it } from 'vitest';
import { Box3, Quaternion, SkinnedMesh, Vector3 } from 'three';
import type { Project } from '../src/core/types.ts';
import { validateProject } from '../src/core/model.ts';
import { buildScene } from '../src/render/scene.ts';
import { addQuadrupedBody } from '../src/recipes/quadruped-body.ts';

for (const species of ['equine', 'vulpine'] as const) {
  it(`${species} body remains connected to its animated head and tail rig`, () => {
    const project: Project = { version: 1, name: species, parts: [], clips: [], shells: [], bones: [
      { name: 'root', parent: null, position: [0, 0, 0], rotation: [0, 0, 0, 1], pose: [0, 0, 0, 1] },
    ] };
    addQuadrupedBody(project, species);
    expect(project.parts.length).toBeGreaterThan(10);
    expect(validateProject(project)).toEqual(project);
    expect(project.bones.map(b => b.name).sort()).toEqual(['head', 'root', 'tail']);
    for (const part of project.parts) {
      expect(part.binding?.type).toBe('rigid');
      if (part.binding?.type === 'rigid') expect(['root', 'head', 'tail']).toContain(part.binding.bone);
    }
    const built = buildScene(project);
    try {
      const vertex = (name: string) => {
        const mesh = built.objects.get(name) as SkinnedMesh;
        return mesh.applyBoneTransform(0, new Vector3().fromBufferAttribute(mesh.geometry.getAttribute('position'), 0)).applyMatrix4(mesh.matrixWorld);
      };
      const before = new Map(project.parts.map(part => [part.name, vertex(part.name)]));
      for (const joint of ['head', 'tail']) built.bones.get(joint)!.quaternion.copy(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.2));
      built.root.updateMatrixWorld(true);
      for (const part of project.parts) {
        const moved = vertex(part.name).distanceTo(before.get(part.name)!);
        if (part.binding?.type === 'rigid' && part.binding.bone === 'root') expect(moved).toBeLessThan(1e-8);
      }
      expect(vertex('nose').distanceTo(before.get('nose')!)).toBeGreaterThan(0.03);
      expect(vertex('tail_tip').distanceTo(before.get('tail_tip')!)).toBeGreaterThan(0.03);
    } finally { built.dispose(); }
  });
}

it('vulpine eyes sit inside the skull, inner ears recess inside outer ears, and no back_mantle slab exists', () => {
  const project: Project = { version: 1, name: 'vulpine', parts: [], clips: [], shells: [], bones: [
    { name: 'root', parent: null, position: [0, 0, 0], rotation: [0, 0, 0, 1], pose: [0, 0, 0, 1] },
  ] };
  addQuadrupedBody(project, 'vulpine');

  // 1. No flat yellow spine slab perched on the back
  expect(project.parts.some(p => p.name === 'back_mantle')).toBe(false);

  const built = buildScene(project);
  try {
    built.root.updateMatrixWorld(true);
    const worldBox = (name: string) => {
      const mesh = built.objects.get(name) as SkinnedMesh;
      expect(mesh, `missing mesh ${name}`).toBeDefined();
      const pos = mesh.geometry.getAttribute('position');
      const box = new Box3();
      const v = new Vector3();
      for (let i = 0; i < pos.count; i++) {
        mesh.applyBoneTransform(i, v.fromBufferAttribute(pos, i)).applyMatrix4(mesh.matrixWorld);
        box.expandByPoint(v);
      }
      return box;
    };

    // 2. Eyes seated inside the head_shape ellipsoid (normalized distance <= 1.0)
    const headBox = worldBox('head_shape');
    const headCenter = headBox.getCenter(new Vector3());
    const headRadii = headBox.getSize(new Vector3()).multiplyScalar(0.5);
    for (const eyeName of ['eye_L', 'eye_R']) {
      const eyeCenter = worldBox(eyeName).getCenter(new Vector3());
      const normDistSq =
        ((eyeCenter.x - headCenter.x) / headRadii.x) ** 2 +
        ((eyeCenter.y - headCenter.y) / headRadii.y) ** 2 +
        ((eyeCenter.z - headCenter.z) / headRadii.z) ** 2;
      expect(Math.sqrt(normDistSq), `${eyeName} sits outside head_shape`).toBeLessThanOrEqual(1.0);
    }

    // 3. Inner ears stay nested below outer ear tips and do not protrude forward of outer ears
    for (const side of ['L', 'R']) {
      const outerBox = worldBox(`ear_${side}`);
      const innerBox = worldBox(`ear_inner_${side}`);
      expect(innerBox.max.y, `ear_inner_${side} tip rises too close to ear_${side}`).toBeLessThanOrEqual(outerBox.max.y - 0.03);
      expect(innerBox.max.z, `ear_inner_${side} protrudes forward of ear_${side}`).toBeLessThanOrEqual(outerBox.max.z + 0.015);
    }
  } finally { built.dispose(); }
});

it('equine eyes sit inside the skull, inner ears recess inside outer ears, and nostrils seat into the muzzle', () => {
  const project: Project = { version: 1, name: 'equine', parts: [], clips: [], shells: [], bones: [
    { name: 'root', parent: null, position: [0, 0, 0], rotation: [0, 0, 0, 1], pose: [0, 0, 0, 1] },
  ] };
  addQuadrupedBody(project, 'equine');

  const built = buildScene(project);
  try {
    built.root.updateMatrixWorld(true);
    const worldBox = (name: string) => {
      const mesh = built.objects.get(name) as SkinnedMesh;
      expect(mesh, `missing mesh ${name}`).toBeDefined();
      const pos = mesh.geometry.getAttribute('position');
      const box = new Box3();
      const v = new Vector3();
      for (let i = 0; i < pos.count; i++) {
        mesh.applyBoneTransform(i, v.fromBufferAttribute(pos, i)).applyMatrix4(mesh.matrixWorld);
        box.expandByPoint(v);
      }
      return box;
    };

    // 1. Eyes seated inside head_shape ellipsoid (normalized distance <= 1.0)
    const headBox = worldBox('head_shape');
    const headCenter = headBox.getCenter(new Vector3());
    const headRadii = headBox.getSize(new Vector3()).multiplyScalar(0.5);
    for (const eyeName of ['eye_L', 'eye_R']) {
      const eyeCenter = worldBox(eyeName).getCenter(new Vector3());
      const normDistSq =
        ((eyeCenter.x - headCenter.x) / headRadii.x) ** 2 +
        ((eyeCenter.y - headCenter.y) / headRadii.y) ** 2 +
        ((eyeCenter.z - headCenter.z) / headRadii.z) ** 2;
      expect(Math.sqrt(normDistSq), `${eyeName} sits outside head_shape`).toBeLessThanOrEqual(1.0);
    }

    // 2. Inner ears stay nested below outer ear tips and do not float ahead of outer ears
    for (const side of ['L', 'R']) {
      const outerBox = worldBox(`ear_${side}`);
      const innerBox = worldBox(`ear_inner_${side}`);
      expect(innerBox.max.y, `ear_inner_${side} tip rises too close to ear_${side}`).toBeLessThanOrEqual(outerBox.max.y - 0.02);
      expect(innerBox.max.z, `ear_inner_${side} protrudes ahead of ear_${side}`).toBeLessThanOrEqual(outerBox.max.z + 0.015);
    }

    // 3. Nostrils seat inside muzzle ellipsoid (normalized distance <= 1.0)
    const muzzleBox = worldBox('muzzle');
    const muzzleCenter = muzzleBox.getCenter(new Vector3());
    const muzzleRadii = muzzleBox.getSize(new Vector3()).multiplyScalar(0.5);
    for (const nostrilName of ['nostril_L', 'nostril_R']) {
      const nCenter = worldBox(nostrilName).getCenter(new Vector3());
      const normDistSq =
        ((nCenter.x - muzzleCenter.x) / muzzleRadii.x) ** 2 +
        ((nCenter.y - muzzleCenter.y) / muzzleRadii.y) ** 2 +
        ((nCenter.z - muzzleCenter.z) / muzzleRadii.z) ** 2;
      expect(Math.sqrt(normDistSq), `${nostrilName} sits outside muzzle`).toBeLessThanOrEqual(1.0);
    }
  } finally { built.dispose(); }
});
