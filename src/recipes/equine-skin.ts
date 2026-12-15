import { Quaternion, Vector3 } from 'three';
import type { Project, Quat } from '../core/types.ts';

/** Preserve the horse's material boundaries when the flesh is meshed as a smooth shell. */
export function refineEquineSkin(project: Project): void {
  const part = (name: string) => project.parts.find(p => p.name === name)!;
  const hairFinish = { metalness: 0, roughness: 0.78 };
  const horsehairPattern = { type: 'fur' as const, color: '#46383b', size: 0.04, axis: 'y' as const };
  // A narrower crest leaves a readable throat and jaw instead of a swollen neck/chest union.
  part('body').geometry.size = [0.76, 0.78, 1.78];
  part('chest').geometry.size = [0.64, 0.78, 0.64];
  part('haunches').geometry.size = [0.79, 0.77, 0.74];
  part('neck_base').geometry.size[0] = 0.44;
  part('neck_base').geometry.size[2] = 0.54;
  part('neck_crest').geometry.size[0] = 0.29;
  part('neck_crest').geometry.size[2] = 0.34;
  part('neck_crest').color = part('body').color;
  // Sculpted dorsal mane crest flowing along the neck ridge.
  const mane = part('mane');
  mane.geometry = {
    type: 'lathe',
    size: [0.11, 0.84, 0.18],
    segments: 16,
    profile: [[0.01, -0.5], [0.28, -0.40], [0.48, -0.15], [0.50, 0.15], [0.36, 0.40], [0.06, 0.5]],
  };
  mane.position = [0, 2.18, 0.65];
  mane.rotation = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(0, 0.56, 0.50).normalize()).toArray() as Quat;
  mane.material = { ...hairFinish };
  mane.pattern = { ...horsehairPattern };
  // One tapered lock replaces the two blunt capsules. Local +Y points toward the dock.
  const tail = part('tail_hair');
  tail.geometry = { type: 'lathe', size: [0.23, 1.02, 0.19], segments: 20,
    profile: [[0, -0.5], [0.11, -0.45], [0.34, -0.26], [0.50, 0.08], [0.40, 0.40], [0.26, 0.5]] };
  tail.position = [0, 0.99, -1.24];
  tail.rotation = new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(0, 0.98, 0.15).normalize()).toArray() as Quat;
  tail.material = { ...hairFinish };
  tail.pattern = { ...horsehairPattern };
  project.parts = project.parts.filter(p => p.name !== 'tail_tip');
  for (const hoof of project.parts.filter(p => p.name.endsWith('_foot'))) {
    hoof.color = '#262022';
    hoof.material = { metalness: 0.04, roughness: 0.42 };
    hoof.geometry.profile = [[0, -0.5], [0.50, -0.5], [0.50, -0.15], [0.40, 0.4], [0.28, 0.5], [0, 0.5]];
  }
}
