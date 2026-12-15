import { Quaternion, Vector3 } from 'three';
import type { Project, Vec3, Quat, Track } from '../core/types.ts';
import { validateProject } from '../core/model.ts';
import { footPath, solveLeg } from './gait.ts';
import { addQuadrupedBody } from './quadruped-body.ts';
import { refineEquineSkin } from './equine-skin.ts';

type Species = 'equine' | 'vulpine';
const identity: Quat = [0, 0, 0, 1];
const v = (p: Vec3) => new Vector3(...p);
const tuple = (p: Vector3) => p.toArray() as Vec3;
const hinge = (angle: number) => new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), angle);

/** Touchdown phase of each foot within one cycle (LF/RF fore, LH/RH hind). */
export interface Footfall { LF: number; RF: number; LH: number; RH: number }
export interface GaitSettings {
  duration: number; stride: number; lift: number; stance: number;
  /** Trunk rise amplitude, cycles of rise per stride, and where in the stride the rise peaks. */
  bob: number; bobs: number; bobShift: number;
  /** Fraction of the swing spent lifting and again lowering the foot; between, it holds tucked at `lift`. Omitted: a sine arc. */
  gather?: number;
  /** Shared stride phase for a brief collected pose; each leg eases to it from its own lift-off. */
  gatherPhase?: number;
  /** How far a tucked fore hoof swings back and a hind hoof forward (meters), scaled by the same profile as the lift. */
  tuck?: [fore: number, hind: number];
  /** Carpus (or wrist) and hock recovery fold at full lift, radians about +X; positive folds a fore cannon back. */
  fold?: [fore: number, hind: number];
  /** Toe roll during recovery; stance remains level. Radians about +X, fore then hind. */
  footRoll?: [fore: number, hind: number];
  /** Trunk pitch nose-down at the top of the leap (radians); level whenever a foot is on the ground. */
  pitch?: number;
  footfall: Footfall;
}
// Walk: lateral sequence LH, LF, RH, RF. Trot: diagonal pairs. Gallop: transverse, right lead,
// hind legs strike first, no foot is down for more than 30% of the stride, at most three are down
// together, and the last 30% is a gathered suspension with every leg folded under the trunk.
const walkOrder: Footfall = { LH: 0, LF: 0.25, RH: 0.5, RF: 0.75 };
const trotOrder: Footfall = { LF: 0, RH: 0, RF: 0.5, LH: 0.5 };
const gallopOrder: Footfall = { LH: 0, RH: 0.12, LF: 0.28, RF: 0.40 };
const recoveryFold: [number, number] = [0.48, -0.20];
const smoothstep = (t: number) => { const u = Math.max(0, Math.min(1, t)); return u * u * (3 - 2 * u); };
/** In-place cycles: forward travel speed is stride / (stance * duration). */
export const quadrupedGaits: Record<Species, Record<string, GaitSettings>> = {
  equine: {
    walk: { duration: 1.6, stride: 0.42, lift: 0.10, stance: 0.72, bob: 0.008, bobs: 2, bobShift: 0, footfall: walkOrder },
    trot: { duration: 1.0, stride: 0.60, lift: 0.15, stance: 0.56, bob: 0.018, bobs: 2, bobShift: 0, footfall: trotOrder },
    // Hind recovery peaks late and fore recovery early, meeting briefly in collected flight.
    // Hooves roll with the folded legs and return level before contact; no held recovery pose.
    gallop: { duration: 0.7, stride: 0.655, lift: 0.44, stance: 0.30, bob: 0.008, bobs: 1, bobShift: 0.35, gather: 0.5, gatherPhase: 0.84, tuck: [0.12, 0.14], fold: [0.95, -0.65], footRoll: [0.61, -0.44], pitch: 0.105, footfall: gallopOrder },
  },
  vulpine: {
    walk: { duration: 1.2, stride: 0.30, lift: 0.08, stance: 0.72, bob: 0.005, bobs: 2, bobShift: 0, footfall: walkOrder },
    trot: { duration: 0.8, stride: 0.42, lift: 0.19, stance: 0.56, bob: 0.022, bobs: 2, bobShift: 0, fold: [0.95, -0.45], footfall: trotOrder },
    gallop: { duration: 0.55, stride: 0.44, lift: 0.32, stance: 0.30, bob: 0.03, bobs: 1, bobShift: 0.35, gather: 0.25, tuck: [0.18, 0.14], fold: [1.5, -0.7], pitch: 0.105, footfall: gallopOrder },
  },
};
export const defaultQuadrupedGaits = ['walk', 'trot'] as const;
export const defaultVulpineClips = ['walk', 'trot', 'gallop', 'idle', 'pounce'] as const;
export const vulpineBehaviorClips = ['idle', 'pounce'] as const;

/** The settings a recipe caller may replace per gait, in the units of the gait tables: stride, lift and bob in metres, stance as a fraction of the cycle, duration in seconds per cycle (not accepted for the biped, whose cycle time follows --speed). */
export const gaitSettings = ['stride', 'lift', 'stance', 'bob', 'duration'] as const;
export type GaitSetting = typeof gaitSettings[number];
export type GaitOverride = Partial<Record<GaitSetting, number>>;
/** Run a leg solve; when the caller replaced gait settings for this clip, an unreachable target is rethrown naming them. */
export function withGaitContext<T>(species: string, clip: string, given: GaitOverride | undefined, solve: () => T): T {
  const entries = Object.entries(given ?? {});
  if (!entries.length) return solve();
  try { return solve(); } catch (error) {
    const named = entries.map(([setting, value]) => `gait-params ${clip}.${setting}=${value}`).join(', ');
    throw new Error(`Cannot build the ${species} ${clip} clip with ${named}: ${(error as Error).message}. Reduce stride, lift or bob`, { cause: error });
  }
}

export interface QuadrupedOptions {
  /** Smooth body skin; equine hair, ears and hard hooves retain distinct geometry. */ shell?: boolean;
  /** Validated per-gait replacements of stride, lift, stance, bob and duration; settings not given keep the table value. */ gaitParams?: Record<string, GaitOverride>;
}
export function createQuadruped(species: Species, name: string, gaits?: readonly string[], options: QuadrupedOptions = {}): Project {
  const requestedClips = gaits ?? (species === 'vulpine' ? defaultVulpineClips : defaultQuadrupedGaits);
  const isVulpineBehavior = (clip: string) => species === 'vulpine' && (vulpineBehaviorClips as readonly string[]).includes(clip);
  for (const gait of requestedClips) if (!Object.hasOwn(quadrupedGaits[species], gait) && !isVulpineBehavior(gait)) throw new Error(`Unknown ${species} gait: ${gait}`);
  const horse = species === 'equine';
  const useShell = options.shell ?? true;
  const project: Project = { version: 1, name, parts: [], bones: [{ name: 'root', parent: null, position: [0, 0, 0], rotation: [...identity], pose: [...identity] }], clips: [] };
  addQuadrupedBody(project, species);
  const legs: { names: string[]; points: Vec3[]; front: boolean; left: boolean }[] = [];
  for (const side of [-1, 1]) for (const front of [true, false]) {
    const prefix = `leg_${side < 0 ? 'L' : 'R'}_${front ? 'front' : 'rear'}`;
    const x = side * (front ? (horse ? 0.26 : 0.28) : 0.30);
    const points: Vec3[] = horse
      ? front ? [[x, 1.43, 0.62], [x, 1.08, 0.42], [x, 0.60, 0.65], [x, 0.20, 0.65], [x, 0.085, 0.71]]
        : [[x, 1.48, -0.69], [x, 1.06, -0.43], [x, 0.62, -0.80], [x, 0.20, -0.72], [x, 0.085, -0.64]]
      : front ? [[x, 1.00, 0.45], [x, 0.65, 0.30], [x, 0.22, 0.50], [x, 0.085, 0.54]]
        : [[x, 1.04, -0.52], [x, 0.70, -0.31], [x, 0.31, -0.61], [x, 0.085, -0.55]];
    const joints = front ? ['shoulder', 'elbow', horse ? 'carpus' : 'wrist'] : ['hip', 'stifle', 'hock'];
    if (horse) joints.push('fetlock');
    joints.push(horse ? 'hoof' : 'paw');
    const names = joints.map(joint => `${prefix}_${joint}`);
    legs.push({ names, points, front, left: side < 0 });
    points.forEach((point, index) => {
      project.bones.push({ name: names[index], parent: index ? names[index - 1] : 'root', position: index ? tuple(v(point).sub(v(points[index - 1]))) : point, rotation: [...identity], pose: [...identity] });
      const width = index === 0 ? (horse ? 0.25 : 0.19) : index === 1 ? (horse ? 0.16 : 0.11) : (horse ? 0.09 : 0.078);
      const color = horse ? (index < 2 ? '#a56743' : '#33282a') : (index === 0 ? '#c86432' : '#352c30');
      if (index < points.length - 1) {
        const end = points[index + 1], direction = v(end).sub(v(point)), length = direction.length();
        project.parts.push({ name: `${prefix}_${['upper', 'shin', 'cannon', 'pastern'][index]}`, geometry: { type: 'capsule', size: [width, length, width], segments: 10 }, position: tuple(v(point).add(v(end)).multiplyScalar(0.5)), rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), direction.normalize()).toArray() as Quat, scale: [1, 1, 1], color, parent: null, binding: index === 0 && !useShell ? { type: 'linear', bones: [names[0], names[1]], axis: 'y', range: [length * 0.1, length * 0.48] } : { type: 'rigid', bone: names[index] } });
        project.parts.push({ name: `${names[index]}_cover`, geometry: { type: 'sphere', size: [width, width, width], segments: 10 }, position: point, rotation: [...identity], scale: [1, 1, 1], color, parent: null, binding: { type: 'rigid', bone: names[index] } });
        if (!horse && !front && index === 0) {
          const s = side < 0 ? 'L' : 'R';
          project.parts.push({
            name: `breech_tuft_${s}`,
            geometry: { type: 'lathe', size: [0.15, 0.28, 0.16], segments: 12, profile: [[0.01, -0.5], [0.48, -0.28], [0.46, -0.02], [0.28, 0.26], [0.06, 0.46], [0.01, 0.5]] },
            position: [side * 0.285, 0.91, -0.56],
            rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(side * 0.10, -0.82, -0.56).normalize()).toArray() as Quat,
            scale: [1, 1, 1], color: '#ba5a2c',
            material: { metalness: 0, roughness: 0.88 },
            pattern: { type: 'fur', color: '#e6a06a', size: 0.05, axis: 'z' },
            parent: null, binding: { type: 'rigid', bone: names[0] },
          });
        }
      } else {
        const hoof = horse && useShell;
        if (!horse && useShell) {
          // Sloped dark-furred pastern inside the skin shell plus a crisp ankle bridge onto the paw.
          const pasternFrom = new Vector3(point[0], 0.105, point[2] - 0.008);
          const pasternTo = new Vector3(point[0], 0.032, point[2] + 0.026);
          const pasternDir = pasternTo.clone().sub(pasternFrom);
          project.parts.push({
            name: `${prefix}_pastern`,
            geometry: { type: 'capsule', size: [0.090, pasternDir.length(), 0.090], segments: 10 },
            position: tuple(pasternFrom.clone().add(pasternTo).multiplyScalar(0.5)),
            rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), pasternDir.normalize()).toArray() as Quat,
            scale: [1, 1, 1], color: '#352c30', parent: null, binding: { type: 'rigid', bone: names[index] },
          });
          const ankleFrom = new Vector3(point[0], 0.110, point[2] - 0.006);
          const ankleTo = new Vector3(point[0], 0.028, point[2] + 0.026);
          const ankleDir = ankleTo.clone().sub(ankleFrom);
          project.parts.push({
            name: `${prefix}_ankle_fur`,
            geometry: { type: 'capsule', size: [0.078, ankleDir.length(), 0.084], segments: 12 },
            position: tuple(ankleFrom.clone().add(ankleTo).multiplyScalar(0.5)),
            rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), ankleDir.normalize()).toArray() as Quat,
            scale: [1, 1, 1], color: '#352c30',
            material: { metalness: 0, roughness: 0.88 },
            parent: null, binding: { type: 'rigid', bone: names[index] },
          });
          // Low-profile metacarpal/sole pad + four forward-arching oval fox toes with dark claws.
          project.parts.push({
            name: `${prefix}_foot`,
            geometry: { type: 'lathe', size: [0.104, 0.048, 0.122], segments: 14, profile: [[0, -0.5], [0.46, -0.5], [0.50, -0.15], [0.44, 0.25], [0.24, 0.5], [0, 0.5]] },
            position: [point[0], 0.025, point[2] + 0.022],
            rotation: [...identity], scale: [1, 1, 1], color: '#2a2226',
            material: { metalness: 0, roughness: 0.9 },
            parent: null, binding: { type: 'rigid', bone: names[index] },
          });
          const toes: { dx: number; y: number; dz: number; size: Vec3; yaw: number; clawDz: number }[] = [
            { dx: -0.042, y: 0.022, dz: 0.054, size: [0.033, 0.040, 0.066], yaw: -0.16, clawDz: 0.036 },
            { dx: -0.015, y: 0.024, dz: 0.074, size: [0.035, 0.043, 0.074], yaw: -0.04, clawDz: 0.040 },
            { dx: 0.015, y: 0.024, dz: 0.074, size: [0.035, 0.043, 0.074], yaw: 0.04, clawDz: 0.040 },
            { dx: 0.042, y: 0.022, dz: 0.054, size: [0.033, 0.040, 0.066], yaw: 0.16, clawDz: 0.036 },
          ];
          toes.forEach((toe, d) => {
            const dx = side * toe.dx, yaw = side * toe.yaw;
            const toeRot = new Quaternion()
              .setFromAxisAngle(new Vector3(0, 1, 0), yaw)
              .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.14))
              .toArray() as Quat;
            project.parts.push({
              name: `${prefix}_toe_${d}`,
              geometry: { type: 'sphere', size: toe.size, segments: 12 },
              position: [point[0] + dx, toe.y, point[2] + toe.dz],
              rotation: toeRot, scale: [1, 1, 1], color: '#352c30',
              material: { metalness: 0, roughness: 0.88 },
              parent: null, binding: { type: 'rigid', bone: names[index] },
            });
            const clawDir = new Vector3(Math.sin(yaw), -0.25, Math.cos(yaw)).normalize();
            project.parts.push({
              name: `${prefix}_claw_${d}`,
              geometry: { type: 'cone', size: [0.011, 0.026, 0.012], segments: 8 },
              position: [point[0] + dx + Math.sin(yaw) * 0.008, 0.014, point[2] + toe.dz + toe.clawDz],
              rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), clawDir).toArray() as Quat,
              scale: [1, 1, 1], color: '#1a1518',
              material: { metalness: 0.05, roughness: 0.4 },
              parent: null, binding: { type: 'rigid', bone: names[index] },
            });
          });
        } else {
          project.parts.push({
            name: `${prefix}_foot`,
            geometry: hoof
              ? { type: 'lathe', size: [0.19, 0.15, 0.21], segments: 16, profile: [[0.42, -0.5], [0.5, -0.1], [0.44, 0.3], [0.28, 0.5]] }
              : { type: horse ? 'box' : 'sphere', size: horse ? [0.17, 0.17, 0.23] : [0.13, 0.11, 0.18], segments: 10 },
            position: [point[0], hoof ? 0.075 : (horse ? point[1] : 0.056), point[2] + (horse ? 0.025 : 0.022)],
            rotation: [...identity], scale: [1, 1, 1], color: horse ? '#463c40' : '#352c30', parent: null, binding: { type: 'rigid', bone: names[index] },
          });
        }
      }
    });
  }

  if (useShell) {
    // The flat highlight stripe would ride on the barrel as a lighter patch with an occlusion rim; the skin is one colour there.
    project.parts = project.parts.filter(part => part.name !== 'back_highlight');
    if (horse) refineEquineSkin(project);
    // Small details, silhouette fur locks, and hard material boundaries must not dissolve into the flesh field.
    const separate = horse ? /eye|glint|nostril|^mane$|^forelock$|^blaze$|^ear_|^tail_hair$|_foot$/ : /eye|glint|^nose$|^ear_|_tuft|_ruff$|_(ankle_fur|foot|toe_\d|claw_\d)$/;
    const skin = project.parts.filter(part => !separate.test(part.name)).map(part => part.name);
    project.shells = [{
      name: 'skin', parts: skin, blend: horse ? 0.04 : 0.038,
      ...(horse
        ? { colorBlend: 0.025, material: { metalness: 0, roughness: 0.74 }, pattern: { type: 'fur', color: '#cc8d5c', size: 0.035, axis: 'z' } }
        : { colorBlend: 0.022, material: { metalness: 0, roughness: 0.88 }, pattern: { type: 'fur', color: '#f2b078', size: 0.05, axis: 'z' } }),
      resolution: horse ? 96 : 84,
    }];
  }
  // The trunk pitches about the midpoint of shoulders and hips, not the ground origin, so the body does not lurch.
  const pivot = v(legs[0].points[0]).add(v(legs[1].points[0])).multiplyScalar(0.5).setX(0);
  const ensureQuatContinuity = (tracks: Track[]) => {
    for (const track of tracks) if (track.property === 'rotation') {
      for (let i = 1; i < track.keys.length; i++) {
        const prev = track.keys[i - 1].value, curr = track.keys[i].value;
        if (curr.reduce((sum, n, j) => sum + n * prev[j], 0) < 0) track.keys[i].value = curr.map(n => -n) as Quat;
      }
      track.keys.at(-1)!.value = [...track.keys[0].value];
    }
  };
  const solveVulpineBehaviorLeg = (
    points: Vec3[], front: boolean, rootPos: Vector3, rootQuat: Quaternion,
    worldTarget: Vector3, foldAngle: number, footRollAngle: number,
  ): Quat[] => {
    const invRoot = rootQuat.clone().invert();
    const localTarget = worldTarget.clone().sub(rootPos).applyQuaternion(invRoot);
    const localDistal = invRoot.clone().multiply(hinge(foldAngle));
    const lowerOffset = v(points[3]).sub(v(points[2])).applyQuaternion(localDistal);
    const middleTarget = localTarget.clone().sub(lowerOffset);
    const solved = solveLeg(points[0], points[1], points[2], tuple(middleTarget), [0, 0, front ? -1 : 1]);
    const parent = new Quaternion().fromArray(solved.upper).multiply(new Quaternion().fromArray(solved.lower));
    const wristRot = parent.invert().multiply(localDistal).toArray() as Quat;
    const pawRot = localDistal.clone().invert().multiply(invRoot).multiply(hinge(footRollAngle)).toArray() as Quat;
    return [solved.upper, solved.lower, wristRot, pawRot];
  };
  const addVulpineIdle = () => {
    const duration = 2.4, frames = Math.ceil(duration * 120);
    const tracks: Track[] = [
      { bone: 'root', property: 'position', keys: [] },
      { bone: 'root', property: 'rotation', keys: [] },
      ...legs.flatMap(leg => leg.names.map(bone => ({ bone, property: 'rotation' as const, keys: [] }))),
      { bone: 'head', property: 'rotation', keys: [] },
      { bone: 'tail', property: 'rotation', keys: [] },
    ];
    for (let frame = 0; frame <= frames; frame++) {
      const phase = frame === frames ? 0 : frame / frames, time = (frame / frames) * duration;
      const breathY = 0.014 * (1 - Math.cos(2 * Math.PI * 2 * phase));
      const trunkZ = 0.010 * Math.sin(2 * Math.PI * phase);
      const trunkPitch = hinge(-0.016 * Math.sin(2 * Math.PI * phase));
      const rootPos = pivot.clone().sub(pivot.clone().applyQuaternion(trunkPitch)).add(new Vector3(0, breathY, trunkZ));
      let track = 0;
      tracks[track++].keys.push({ time, value: tuple(rootPos) });
      tracks[track++].keys.push({ time, value: trunkPitch.toArray() as Quat });
      for (const leg of legs) {
        const vals = solveVulpineBehaviorLeg(leg.points, leg.front, rootPos, trunkPitch, v(leg.points.at(-1)!), 0, 0);
        for (const value of vals) tracks[track++].keys.push({ time, value });
      }
      const env = 0.5 * (1 - Math.cos(2 * Math.PI * phase));
      const look = Math.sin(2 * Math.PI * phase);
      const headYaw = 0.30 * look * (0.4 + 0.6 * env);
      const headRoll = 0.13 * look * env;
      const headPitch = -0.07 * Math.sin(2 * Math.PI * 2 * phase) * env;
      const headQuat = new Quaternion()
        .setFromAxisAngle(new Vector3(0, 1, 0), headYaw)
        .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), headPitch))
        .multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), headRoll));
      tracks[track++].keys.push({ time, value: headQuat.toArray() as Quat });
      const tailQuat = new Quaternion()
        .setFromAxisAngle(new Vector3(0, 1, 0), 0.16 * Math.sin(2 * Math.PI * phase))
        .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), 0.05 * (1 - Math.cos(2 * Math.PI * phase))));
      tracks[track].keys.push({ time, value: tailQuat.toArray() as Quat });
    }
    ensureQuatContinuity(tracks);
    project.clips.push({ name: 'idle', duration, tracks });
  };
  const addVulpinePounce = () => {
    const duration = 1.2, frames = Math.ceil(duration * 120);
    const tracks: Track[] = [
      { bone: 'root', property: 'position', keys: [] },
      { bone: 'root', property: 'rotation', keys: [] },
      ...legs.flatMap(leg => leg.names.map(bone => ({ bone, property: 'rotation' as const, keys: [] }))),
      { bone: 'head', property: 'rotation', keys: [] },
      { bone: 'tail', property: 'rotation', keys: [] },
    ];
    const windowBell = (t: number, a: number, peak: number, b: number) => {
      if (t <= a || t >= b) return 0;
      return t < peak ? smoothstep((t - a) / (peak - a)) : smoothstep((b - t) / (b - peak));
    };
    for (let frame = 0; frame <= frames; frame++) {
      const phase = frame === frames ? 0 : frame / frames, time = (frame / frames) * duration;
      const crouch = windowBell(phase, 0.0, 0.22, 0.34);
      const leap = windowBell(phase, 0.30, 0.53, 0.77);
      const absorb = windowBell(phase, 0.74, 0.85, 1.0);
      const trunkY = -0.105 * crouch + 0.31 * leap - 0.055 * absorb;
      const trunkZ = -0.065 * crouch + 0.055 * leap - 0.02 * absorb;
      const launchPitch = windowBell(phase, 0.28, 0.40, 0.53);
      const divePitch = windowBell(phase, 0.51, 0.65, 0.76);
      const pitchAngle = -0.06 * crouch - 0.24 * launchPitch + 0.25 * divePitch;
      const trunkPitch = hinge(pitchAngle);
      const rootPos = pivot.clone().sub(pivot.clone().applyQuaternion(trunkPitch)).add(new Vector3(0, trunkY, trunkZ));
      let track = 0;
      tracks[track++].keys.push({ time, value: tuple(rootPos) });
      tracks[track++].keys.push({ time, value: trunkPitch.toArray() as Quat });
      for (const leg of legs) {
        const restFoot = v(leg.points.at(-1)!);
        const air = leg.front ? windowBell(phase, 0.27, 0.50, 0.74) : windowBell(phase, 0.30, 0.54, 0.80);
        const rise = (leg.front ? 0.38 : 0.36) * air;
        const reachZ = leg.front
          ? (-0.10 * windowBell(phase, 0.27, 0.44, 0.58) + 0.08 * windowBell(phase, 0.52, 0.64, 0.74))
          : (-0.06 * windowBell(phase, 0.30, 0.44, 0.58) + 0.09 * windowBell(phase, 0.54, 0.67, 0.80));
        const worldTarget = new Vector3(restFoot.x, restFoot.y + rise, restFoot.z + reachZ);
        const foldAngle = leg.front ? 1.10 * air : -0.60 * air;
        // Keep paw level near floor contact so low-profile toes/claws never dip below y=0.
        const footRollAngle = (leg.front ? 0.22 : -0.18) * air * air;
        const vals = solveVulpineBehaviorLeg(leg.points, leg.front, rootPos, trunkPitch, worldTarget, foldAngle, footRollAngle);
        for (const value of vals) tracks[track++].keys.push({ time, value });
      }
      const headPitch = 0.20 * crouch + 0.14 * launchPitch - 0.12 * divePitch + 0.08 * absorb;
      tracks[track++].keys.push({ time, value: hinge(headPitch).toArray() as Quat });
      const tailPitch = -0.18 * crouch - 0.38 * leap - 0.10 * absorb;
      tracks[track].keys.push({ time, value: hinge(tailPitch).toArray() as Quat });
    }
    ensureQuatContinuity(tracks);
    project.clips.push({ name: 'pounce', duration, tracks });
  };
  for (const gait of requestedClips) {
    if (gait === 'idle') { addVulpineIdle(); continue; }
    if (gait === 'pounce') { addVulpinePounce(); continue; }
    const given = options.gaitParams?.[gait];
    const settings = { ...quadrupedGaits[species][gait], ...given };
    const tracks: Track[] = [{ bone: 'root', property: 'position', keys: [] }, ...(settings.pitch ? [{ bone: 'root', property: 'rotation' as const, keys: [] }] : []), ...legs.flatMap(leg => leg.names.map(bone => ({ bone, property: 'rotation' as const, keys: [] }))), { bone: 'head', property: 'rotation', keys: [] }, { bone: 'tail', property: 'rotation', keys: [] }];
    // The flight window: after the last foot leaves until the first foot lands again.
    const flightStart = Math.max(...Object.values(settings.footfall)) + settings.stance, flightEnd = Math.min(...Object.values(settings.footfall)) + 1;
    const frames = Math.ceil(settings.duration * 120);
    for (let frame = 0; frame <= frames; frame++) {
      const phase = frame === frames ? 0 : frame / frames, time = frame / frames * settings.duration;
      // Low trunk rise (twice per cycle for walk and trot, once for gallop); IK compensates so stance feet do not bob.
      const bob = settings.bob * (1 - Math.cos(2 * Math.PI * (settings.bobs * phase - settings.bobShift)));
      let track = 0;
      if (settings.pitch) {
        const flight = phase < flightStart || phase > flightEnd ? 0 : Math.sin(Math.PI * (phase - flightStart) / (flightEnd - flightStart)) ** 2;
        const pitch = hinge(settings.pitch * flight);
        tracks[track++].keys.push({ time, value: tuple(pivot.clone().sub(pivot.clone().applyQuaternion(pitch)).add(new Vector3(0, bob, 0))) });
        tracks[track++].keys.push({ time, value: pitch.toArray() as Quat });
      } else tracks[track++].keys.push({ time, value: [0, bob, 0] });
      for (const leg of legs) {
        const { points, front, left } = leg;
        // A foot's cycle starts at its touchdown, so its offset is the complement of its footfall phase.
        const touchdown = settings.footfall[`${left ? 'L' : 'R'}${front ? 'F' : 'H'}` as keyof Footfall];
        const cycle = (phase + 1 - touchdown) % 1;
        const path = footPath(cycle, settings.stride, settings.lift, settings.stance);
        const u = cycle <= settings.stance ? 0 : (cycle - settings.stance) / (1 - settings.stance);
        // Walk/trot use a sine arc. Gathering gaits either hold a tuck or peak briefly in a shared flight phase.
        let swing = u === 0 ? 0 : settings.gather ? smoothstep(Math.min(u, 1 - u) / settings.gather) : Math.sin(Math.PI * u) ** 2;
        if (settings.gatherPhase !== undefined && u > 0) {
          const peak = ((settings.gatherPhase - touchdown - settings.stance + 1) % 1) / (1 - settings.stance);
          const side = u < peak ? u / peak : (1 - u) / (1 - peak);
          // Clear the floor promptly, then ease into the brief gathered pose. Both endpoint velocities stay zero.
          swing = smoothstep(side / (0.55 + 0.45 * side));
        }
        if (settings.gather || settings.gatherPhase !== undefined) path[1] = settings.lift * swing;
        // Tucked hooves swing back under the chest and forward under the belly while they are held up.
        if (settings.tuck) path[2] += swing * (front ? -settings.tuck[0] : settings.tuck[1]);
        // Carpus/hock recovery folds are coupled to foot lift, not free oscillators.
        const distal = hinge(swing * (settings.fold ?? recoveryFold)[front ? 0 : 1]);
        const pastern = distal.clone().multiply(hinge(horse ? -0.12 * swing : 0));
        const foot = points.at(-1)!;
        const target = v(foot).add(v(path)); target.y -= bob;
        const lowerOffset = v(points[3]).sub(v(points[2])).applyQuaternion(distal);
        if (horse) lowerOffset.add(v(points[4]).sub(v(points[3])).applyQuaternion(pastern));
        const middleTarget = target.clone().sub(lowerOffset);
        const solved = withGaitContext(species, gait, given, () => solveLeg(points[0], points[1], points[2], tuple(middleTarget), [0, 0, front ? -1 : 1]));
        const parent = new Quaternion().fromArray(solved.upper).multiply(new Quaternion().fromArray(solved.lower));
        const values: Quat[] = [solved.upper, solved.lower, parent.invert().multiply(distal).toArray() as Quat];
        if (horse) values.push(distal.clone().invert().multiply(pastern).toArray() as Quat);
        values.push((horse ? pastern : distal).clone().invert().multiply(hinge(swing * (settings.footRoll?.[front ? 0 : 1] ?? 0))).toArray() as Quat);
        for (const value of values) tracks[track++].keys.push({ time, value });
      }
      tracks[track++].keys.push({ time, value: hinge((gait === 'walk' ? 0.022 : gait === 'gallop' ? 0.05 : horse ? 0.007 : 0.038) * Math.sin(2 * Math.PI * (settings.bobs * phase - settings.bobShift))).toArray() as Quat });
      tracks[track].keys.push({ time, value: new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (!horse && gait === 'trot' ? 0.13 : horse ? 0.035 : 0.07) * Math.sin(2 * Math.PI * (!horse && gait === 'trot' ? 2 : 1) * phase)).toArray() as Quat });
    }
    project.clips.push({ name: gait, duration: settings.duration, tracks });
  }
  return validateProject(JSON.parse(JSON.stringify(project)));
}
