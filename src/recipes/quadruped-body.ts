import { Quaternion, Vector3 } from 'three';
import type { GeometryKind, Material, Project, Quat, Vec3 } from '../core/types.ts';

const identity: Quat = [0, 0, 0, 1];
const rotation = (axis: Vec3, angle: number) => new Quaternion().setFromAxisAngle(new Vector3(...axis).normalize(), angle).toArray() as Quat;

/** Body geometry shares the same root-space landmarks as the quadruped limb rig. */
export function addQuadrupedBody(project: Project, species: 'equine' | 'vulpine'): void {
  function bone(name: string, position: Vec3) {
    project.bones.push({ name, parent: 'root', position, rotation: [...identity], pose: [...identity] });
  }
  function part(name: string, shape: GeometryKind, size: Vec3, position: Vec3, color: string, joint = 'root', orient: Quat = identity, segments = 10, material?: Material) {
    project.parts.push({ name, geometry: { type: shape, size, segments }, position, rotation: [...orient], scale: [1, 1, 1], color, parent: null, binding: { type: 'rigid', bone: joint }, ...(material ? { material } : {}) });
  }
  function segment(name: string, from: Vec3, to: Vec3, width: number, color: string, joint: string, depth = width) {
    const direction = new Vector3(...to).sub(new Vector3(...from));
    const center = new Vector3(...from).add(new Vector3(...to)).multiplyScalar(0.5).toArray() as Vec3;
    part(name, 'capsule', [width, direction.length(), depth], center, color, joint, new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), direction.normalize()).toArray() as Quat);
  }
  function lathe(name: string, size: Vec3, position: Vec3, color: string, profile: [number, number][], joint = 'root', orient: Quat = identity, segments = 14) {
    project.parts.push({ name, geometry: { type: 'lathe', size, segments, profile }, position, rotation: [...orient], scale: [1, 1, 1], color, parent: null, binding: { type: 'rigid', bone: joint } });
  }
  function alignY(dir: Vec3): Quat {
    return new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(...dir).normalize()).toArray() as Quat;
  }
  if (species === 'vulpine') {
    const rust = '#c86432', rustTuft = '#ba5a2c', dark = '#352c30', cream = '#f3dfc1', creamTuft = '#e2ccb0', buff = '#e8be8b';
    const furFinish: Material = { metalness: 0, roughness: 0.88 };
    const noseFinish: Material = { metalness: 0, roughness: 0.28 };
    const eyeFinish: Material = { metalness: 0, roughness: 0.12 };
    const rustFur = { type: 'fur' as const, color: '#e6a06a', size: 0.05, axis: 'z' as const };
    const creamFur = { type: 'fur' as const, color: '#f3dfc1', size: 0.05, axis: 'z' as const };
    const tuftProfile: [number, number][] = [[0.01, -0.5], [0.48, -0.28], [0.46, -0.02], [0.28, 0.26], [0.06, 0.46], [0.01, 0.5]];
    const tuft = (name: string, size: Vec3, position: Vec3, color: string, dir: Vec3, joint: string) => {
      project.parts.push({
        name,
        geometry: { type: 'lathe', size, segments: 12, profile: tuftProfile },
        position, rotation: alignY(dir), scale: [1, 1, 1], color,
        material: { ...furFinish },
        pattern: color === creamTuft ? { ...creamFur } : { ...rustFur },
        parent: null, binding: { type: 'rigid', bone: joint },
      });
    };
    // One continuous sculpted lathe torso with tapered neck and cream chest/belly inside the smooth skin.
    lathe('body', [0.68, 1.36, 0.58], [0, 1.055, -0.08], rust, [[0.08, -0.5], [0.34, -0.44], [0.48, -0.32], [0.45, -0.10], [0.50, 0.16], [0.48, 0.36], [0.32, 0.46], [0.10, 0.5]], 'root', alignY([0, -0.015, 1]), 20);
    part('chest_fur', 'sphere', [0.48, 0.54, 0.46], [0, 0.99, 0.48], cream, 'root', identity, 16);
    part('underbelly', 'sphere', [0.40, 0.22, 0.86], [0, 0.84, -0.04], cream, 'root', identity, 16);
    lathe('neck_base', [0.52, 0.48, 0.54], [0, 1.285, 0.585], rust, [[0.48, -0.5], [0.44, -0.15], [0.37, 0.20], [0.30, 0.5]], 'root', alignY([0, 0.33, 0.29]), 16);
    lathe('throat_fur', [0.38, 0.44, 0.34], [0, 1.22, 0.68], cream, [[0.48, -0.5], [0.42, -0.10], [0.32, 0.25], [0.22, 0.5]], 'root', alignY([0, 0.34, 0.24]), 16);
    // Broad overlapping fur-lock plumes hugging the chest bib and neck scruff.
    tuft('chest_ruff', [0.24, 0.30, 0.16], [0, 0.88, 0.63], creamTuft, [0, -0.94, 0.34], 'root');
    for (const side of [-1, 1]) {
      const s = side < 0 ? 'L' : 'R';
      tuft(`chest_tuft_${s}`, [0.19, 0.26, 0.14], [side * 0.115, 0.92, 0.59], creamTuft, [side * 0.18, -0.94, 0.29], 'root');
      tuft(`scruff_tuft_${s}`, [0.15, 0.34, 0.18], [side * 0.20, 1.24, 0.42], rustTuft, [side * 0.12, -0.22, -0.97], 'root');
    }
    bone('head', [0, 1.34, 0.66]);
    part('head_shape', 'sphere', [0.62, 0.48, 0.64], [0, 1.51, 0.85], rust, 'head', identity, 18);
    lathe('snout_bridge', [0.34, 0.50, 0.24], [0, 1.45, 1.15], rust, [[0.48, -0.5], [0.44, -0.15], [0.30, 0.20], [0.16, 0.44], [0.06, 0.5]], 'head', alignY([0, -0.14, 1]), 16);
    lathe('muzzle', [0.32, 0.46, 0.20], [0, 1.39, 1.13], cream, [[0.46, -0.5], [0.42, -0.10], [0.28, 0.25], [0.14, 0.45], [0.05, 0.5]], 'head', alignY([0, -0.06, 1]), 16);
    part('nose', 'sphere', [0.11, 0.085, 0.09], [0, 1.425, 1.40], dark, 'head', identity, 14, noseFinish);
    for (const side of [-1, 1]) {
      const s = side < 0 ? 'L' : 'R';
      const earQuat = new Quaternion()
        .setFromAxisAngle(new Vector3(0, 0, 1), -side * 0.22)
        .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.12));
      const earRot = earQuat.toArray() as Quat;
      const earPos = new Vector3(side * 0.185, 1.88, 0.78);
      const earInnerPos = new Vector3(0, -0.04, 0.026).applyQuaternion(earQuat).add(earPos);
      lathe(`ear_${s}`, [0.26, 0.52, 0.13], earPos.toArray() as Vec3, dark, [[0.26, -0.5], [0.48, -0.22], [0.42, 0.05], [0.24, 0.32], [0.04, 0.5]], 'head', earRot, 14);
      project.parts.at(-1)!.material = { ...furFinish };
      lathe(`ear_inner_${s}`, [0.16, 0.35, 0.09], earInnerPos.toArray() as Vec3, buff, [[0.20, -0.5], [0.46, -0.20], [0.38, 0.08], [0.18, 0.34], [0.03, 0.5]], 'head', earRot, 14);
      project.parts.at(-1)!.material = { ...furFinish };
      lathe(`cheek_${s}`, [0.19, 0.34, 0.21], [side * 0.175, 1.415, 0.91], cream, [[0.06, -0.5], [0.34, -0.20], [0.46, 0.05], [0.32, 0.30], [0.06, 0.5]], 'head', alignY([side * 0.42, -0.18, -0.89]), 14);
      // Swept-back plush cream cheek-ruff locks tucked naturally into the jowls.
      tuft(`cheek_tuft_${s}`, [0.16, 0.26, 0.14], [side * 0.275, 1.435, 0.81], creamTuft, [side * 0.62, -0.14, -0.77], 'head');
      tuft(`cheek_tuft_low_${s}`, [0.14, 0.22, 0.12], [side * 0.245, 1.38, 0.85], creamTuft, [side * 0.56, -0.32, -0.76], 'head');
      part(`eye_${s}`, 'sphere', [0.092, 0.102, 0.098], [side * 0.148, 1.560, 1.094], dark, 'head', identity, 14, eyeFinish);
      part(`eye_glint_${s}`, 'sphere', [0.026, 0.028, 0.024], [side * 0.156, 1.578, 1.136], cream, 'head', identity, 12, eyeFinish);
    }
    bone('tail', [0, 1.07, -0.70]);
    const tailDir = new Vector3(0, 0.10, -1).normalize();
    const tailRot = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), tailDir).toArray() as Quat;
    const tailAt = (dist: number): Vec3 => [0, 1.07 + tailDir.y * dist, -0.70 + tailDir.z * dist];
    lathe('tail_brush', [0.42, 0.90, 0.42], tailAt(0.40), rust, [[0.24, -0.5], [0.45, -0.22], [0.50, 0.06], [0.44, 0.32], [0.34, 0.5]], 'tail', tailRot, 18);
    lathe('tail_tip', [0.42, 0.44, 0.42], tailAt(1.05), cream, [[0.34, -0.5], [0.30, -0.15], [0.18, 0.20], [0.06, 0.42], [0.005, 0.5]], 'tail', tailRot, 18);
    for (const side of [-1, 1]) {
      const s = side < 0 ? 'L' : 'R';
      tuft(`tail_tuft_${s}`, [0.13, 0.38, 0.18], [side * 0.155, 1.11, -1.02], rustTuft, [side * 0.14, 0.08, -0.99], 'tail');
    }
    return;
  }

  const chestnut = '#a56743', warm = '#c68c58', dark = '#2a2225', cream = '#ead9b2';
  const coatFinish: Material = { metalness: 0, roughness: 0.74 };
  const hairFinish: Material = { metalness: 0, roughness: 0.78 };
  const eyeFinish: Material = { metalness: 0, roughness: 0.12 };
  const nostrilFinish: Material = { metalness: 0, roughness: 0.45 };
  const horsehairPattern = { type: 'fur' as const, color: '#46383b', size: 0.04, axis: 'y' as const };
  part('body', 'sphere', [0.82, 0.85, 1.72], [0, 1.55, -0.10], chestnut);
  part('chest', 'sphere', [0.73, 0.86, 0.64], [0, 1.53, 0.55], chestnut);
  part('haunches', 'sphere', [0.87, 0.80, 0.70], [0, 1.58, -0.68], chestnut);
  part('back_highlight', 'sphere', [0.65, 0.20, 1.32], [0, 1.92, -0.15], warm);
  // The neck belongs to the trunk; a nod pivots the skull at the poll, not the shoulder.
  segment('neck_base', [0, 1.55, 0.52], [0, 2.20, 0.93], 0.58, chestnut, 'root', 0.68);
  segment('neck_crest', [0, 1.88, 0.64], [0, 2.39, 0.99], 0.35, warm, 'root', 0.44);
  segment('mane', [0, 1.89, 0.36], [0, 2.45, 0.86], 0.13, dark, 'root', 0.27);
  bone('head', [0, 2.34, 1.01]);
  part('head_shape', 'sphere', [0.44, 0.50, 0.48], [0, 2.36, 1.12], chestnut, 'head', identity, 16);
  segment('long_face', [0, 2.35, 1.18], [0, 2.00, 1.51], 0.34, chestnut, 'head', 0.38);
  part('muzzle', 'sphere', [0.39, 0.28, 0.36], [0, 1.99, 1.52], dark, 'head', identity, 14);
  part('nose', 'sphere', [0.25, 0.18, 0.075], [0, 2.03, 1.675], dark, 'head', identity, 12);
  segment('blaze', [0, 2.455, 1.270], [0, 2.135, 1.545], 0.085, cream, 'head', 0.045);
  project.parts.at(-1)!.material = { ...coatFinish };
  lathe('forelock', [0.16, 0.34, 0.12], [0, 2.57, 1.21], dark, [[0.01, -0.5], [0.46, -0.25], [0.48, 0.05], [0.28, 0.32], [0.06, 0.48], [0.01, 0.5]], 'head', alignY([0, -0.72, 0.69]), 14);
  project.parts.at(-1)!.material = { ...hairFinish };
  project.parts.at(-1)!.pattern = { ...horsehairPattern };
  for (const side of [-1, 1]) {
    const s = side < 0 ? 'L' : 'R';
    const earQuat = new Quaternion()
      .setFromAxisAngle(new Vector3(0, 0, 1), -side * 0.18)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.10));
    const earRot = earQuat.toArray() as Quat;
    const earPos = new Vector3(side * 0.145, 2.64, 0.99);
    const earInnerPos = new Vector3(0, -0.035, 0.022).applyQuaternion(earQuat).add(earPos);
    lathe(`ear_${s}`, [0.15, 0.33, 0.11], earPos.toArray() as Vec3, chestnut, [[0.01, -0.5], [0.42, -0.32], [0.48, -0.05], [0.28, 0.28], [0.04, 0.48], [0.01, 0.5]], 'head', earRot, 16);
    project.parts.at(-1)!.material = { ...coatFinish };
    lathe(`ear_inner_${s}`, [0.085, 0.22, 0.045], earInnerPos.toArray() as Vec3, cream, [[0.01, -0.5], [0.42, -0.32], [0.48, -0.05], [0.28, 0.28], [0.04, 0.48], [0.01, 0.5]], 'head', earRot, 14);
    project.parts.at(-1)!.material = { ...coatFinish };
    part(`eye_${s}`, 'sphere', [0.075, 0.092, 0.102], [side * 0.190, 2.385, 1.212], '#1e191c', 'head', identity, 14, eyeFinish);
    part(`eye_glint_${s}`, 'sphere', [0.021, 0.025, 0.025], [side * 0.218, 2.405, 1.242], cream, 'head', identity, 12, eyeFinish);
    part(`nostril_${s}`, 'sphere', [0.036, 0.068, 0.085], [side * 0.142, 2.025, 1.622], '#1d191d', 'head', identity, 12, nostrilFinish);
  }
  bone('tail', [0, 1.78, -0.98]);
  segment('tail_base', [0, 1.78, -0.98], [0, 1.46, -1.17], 0.17, chestnut, 'tail');
  segment('tail_hair', [0, 1.48, -1.15], [0, 0.79, -1.30], 0.24, dark, 'tail', 0.29);
  segment('tail_tip', [0, 0.86, -1.28], [0, 0.42, -1.33], 0.17, dark, 'tail', 0.22);
}
