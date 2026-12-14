import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { Color, Matrix4, Quaternion, Vector3 } from 'three';
import { planOperations } from './agent-contract.ts';
import { validateProject } from './core/model.ts';
import type { GeometryKind, Material, Operation, Part, Project, Shell, Vec2, Vec3 } from './core/types.ts';
import {
  assertCriteriaUnchanged,
  canonicalCriteriaHash,
  canonicalCriteriaJson,
  deepFreeze,
  parseCriteria,
  type CriteriaDefinition,
  type CriterionDefinition,
  type DeepReadonly,
  type LoadedCriteria,
} from './criteria.ts';
import { errorDetails } from './errors.ts';
import {
  evaluateMesh,
  type CriterionResult,
  type EvaluateOptions,
  type EvaluationReport,
} from './evaluate.ts';
import { exportGLB } from './export.ts';
import { boundsOf } from './glb-limits.ts';
import { readAccessor, readGLB, sceneGraph, triangles, type GLTFDocument } from './gltf-read.ts';
import type { DetachedFinding } from './verify-detached.ts';
import type { ClipSummary } from './clip-report.ts';
import { Workspace } from './workspace.ts';

export const IMPROVE_FORMAT = 'agent-meshes/improve/1' as const;

export type StopReason =
  | 'all-passed'
  | 'max-iterations'
  | 'stalled'
  | 'unrecoverable'
  | 'criteria-mutated';

export type ImproveStepResult =
  | { kind: 'operations'; summary: string; targetedCriteria: string[]; operations: unknown[] }
  | { kind: 'project'; summary: string; targetedCriteria: string[]; project: Project }
  | { kind: 'glb'; summary: string; targetedCriteria: string[]; glb: Uint8Array | string }
  | { kind: 'abort'; reason: string; targetedCriteria?: string[] };

export interface ImproveContext {
  iteration: number;
  criteria: DeepReadonly<CriteriaDefinition>;
  evaluation: EvaluationReport;
  project?: DeepReadonly<Project>;
  glbPath: string;
  workDir: string;
  history: ReadonlyArray<ImproveIterationRecord>;
}

export interface ImproveDelta {
  resolved: string[];
  regressed: string[];
  remaining: string[];
}

export interface ImproveIterationRecord {
  iteration: number;
  targetedCriteria: string[];
  improveSummary: string;
  operationsApplied: number;
  beforeSha256: string;
  afterSha256: string;
  delta: ImproveDelta;
  evaluation: EvaluationReport;
}

export interface ImproveReport {
  format: typeof IMPROVE_FORMAT;
  ok: boolean;
  stopReason: StopReason;
  criteriaId: string;
  criteriaSha256: string;
  maxIterations: number;
  stallLimit: number;
  initialEvaluation: EvaluationReport;
  finalEvaluation: EvaluationReport;
  iterations: ImproveIterationRecord[];
  finalMeshPath: string;
  finalProjectPath?: string;
  error?: { code: string; message: string };
}

export interface RunImprovementLoopOptions {
  criteria: CriteriaDefinition | LoadedCriteria;
  outDir: string;
  project?: Project;
  workspaceDir?: string;
  expectRevision?: number;
  glbBytes?: Uint8Array;
  strategy?: 'auto' | 'command' | 'custom';
  improver?: Improver;
  improverCommand?: string;
  maxIterations?: number;
  stallLimit?: number;
  evaluateOptions?: Omit<EvaluateOptions, 'project'>;
}

export type Improver = (context: ImproveContext) => Promise<ImproveStepResult>;

const ROUND_GEOMETRY_KINDS = new Set<GeometryKind>(['sphere', 'cylinder', 'cone', 'capsule', 'lathe']);
const DEFAULT_SCENE_FINISH = { metalness: 0.08, roughness: 0.65 };
const DEFAULT_SCHEMA_FINISH = { metalness: 0, roughness: 0.65 };

function isLoadedCriteria(value: CriteriaDefinition | LoadedCriteria): value is LoadedCriteria {
  return Boolean(
    value
    && typeof value === 'object'
    && 'criteria' in value
    && 'canonicalSha256' in value
    && 'rawSha256' in value,
  );
}

function freezeLoadedCriteria(input: CriteriaDefinition | LoadedCriteria): LoadedCriteria {
  if (isLoadedCriteria(input)) {
    return {
      ...input,
      criteria: deepFreeze(input.criteria),
    };
  }
  const parsed = parseCriteria(input);
  const canonicalSha256 = canonicalCriteriaHash(parsed);
  return {
    criteria: deepFreeze(structuredClone(parsed)),
    rawSha256: canonicalSha256,
    canonicalSha256,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function cleanMaterialRecord(mat: Partial<Material> & { metalness: number; roughness: number }): Material {
  const out: Material = {
    metalness: mat.metalness,
    roughness: mat.roughness,
  };
  if (mat.name !== undefined) out.name = mat.name;
  if (mat.opacity !== undefined) out.opacity = mat.opacity;
  if (mat.transmission !== undefined) out.transmission = mat.transmission;
  if (mat.ior !== undefined) out.ior = mat.ior;
  if (mat.doubleSided !== undefined) out.doubleSided = mat.doubleSided;
  if (mat.emissive !== undefined) out.emissive = mat.emissive;
  if (mat.emissiveStrength !== undefined) out.emissiveStrength = mat.emissiveStrength;
  return out;
}

function materialsEquivalent(a: Material | undefined, b: Material): boolean {
  const ma = cleanMaterialRecord(a ? { ...DEFAULT_SCHEMA_FINISH, ...a } : DEFAULT_SCENE_FINISH);
  const mb = cleanMaterialRecord(b);
  return JSON.stringify(ma) === JSON.stringify(mb);
}

interface PartBox {
  min: Vec3;
  max: Vec3;
  center: Vec3;
}

function collectGlbPartBoxes(doc: GLTFDocument): Map<string, PartBox> {
  const { world } = sceneGraph(doc.json);
  const identity = new Matrix4();
  const v = new Vector3();
  const boxes = new Map<string, { min: Vec3; max: Vec3 }>();
  for (const [index, matrix] of world) {
    const node = doc.json.nodes?.[index];
    if (!node || node.mesh === undefined) continue;
    const mesh = doc.json.meshes?.[node.mesh];
    if (!mesh) continue;
    const name = node.name || mesh.name || `node ${index}`;
    const m = node.skin !== undefined ? identity : matrix;
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let count = 0;
    for (const primitive of mesh.primitives) {
      if (![4, 5, 6].includes(primitive.mode ?? 4)) continue;
      if (primitive.extensions?.KHR_draco_mesh_compression) continue;
      const positions = readAccessor(doc, primitive.attributes.POSITION);
      const order = triangles(doc, primitive, positions.count);
      for (const idx of order) {
        count++;
        v.set(positions.data[idx * 3], positions.data[idx * 3 + 1], positions.data[idx * 3 + 2]).applyMatrix4(m);
        min[0] = Math.min(min[0], v.x);
        min[1] = Math.min(min[1], v.y);
        min[2] = Math.min(min[2], v.z);
        max[0] = Math.max(max[0], v.x);
        max[1] = Math.max(max[1], v.y);
        max[2] = Math.max(max[2], v.z);
      }
    }
    if (!count) continue;
    const existing = boxes.get(name);
    if (existing) {
      for (let k = 0; k < 3; k++) {
        existing.min[k] = Math.min(existing.min[k], min[k]);
        existing.max[k] = Math.max(existing.max[k], max[k]);
      }
    } else {
      boxes.set(name, { min, max });
    }
  }
  const out = new Map<string, PartBox>();
  for (const [name, b] of boxes) {
    out.set(name, {
      min: b.min,
      max: b.max,
      center: [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2],
    });
  }
  return out;
}

function partWorldMatrix(partsByName: Map<string, DeepReadonly<Part>>, partName: string): Matrix4 {
  const chain: DeepReadonly<Part>[] = [];
  let cur = partsByName.get(partName);
  const seen = new Set<string>();
  while (cur && !seen.has(cur.name)) {
    seen.add(cur.name);
    chain.unshift(cur);
    cur = cur.parent ? partsByName.get(cur.parent) : undefined;
  }
  const world = new Matrix4();
  const local = new Matrix4();
  for (const node of chain) {
    local.compose(
      new Vector3(node.position[0], node.position[1], node.position[2]),
      new Quaternion(node.rotation[0], node.rotation[1], node.rotation[2], node.rotation[3]),
      new Vector3(node.scale[0], node.scale[1], node.scale[2]),
    );
    world.multiply(local);
  }
  return world;
}

function worldDeltaToLocal(
  partsByName: Map<string, DeepReadonly<Part>>,
  parentName: string | null,
  worldDelta: Vec3,
): Vec3 {
  if (!parentName) return worldDelta;
  const parentWorld = partWorldMatrix(partsByName, parentName);
  const inv = parentWorld.clone().invert();
  const origin = new Vector3(0, 0, 0).applyMatrix4(inv);
  const shifted = new Vector3(worldDelta[0], worldDelta[1], worldDelta[2]).applyMatrix4(inv);
  return [shifted.x - origin.x, shifted.y - origin.y, shifted.z - origin.z];
}

function directionBetweenBoxes(a: PartBox, b: PartBox): Vec3 | null {
  const dir: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    if (a.max[k] < b.min[k]) dir[k] = b.min[k] - a.max[k];
    else if (a.min[k] > b.max[k]) dir[k] = b.max[k] - a.min[k];
  }
  const len = Math.hypot(dir[0], dir[1], dir[2]);
  if (len > 1e-6) return [dir[0] / len, dir[1] / len, dir[2] / len];
  const cd: Vec3 = [b.center[0] - a.center[0], b.center[1] - a.center[1], b.center[2] - a.center[2]];
  const clen = Math.hypot(cd[0], cd[1], cd[2]);
  if (clen > 1e-6) return [cd[0] / clen, cd[1] / clen, cd[2] / clen];
  return null;
}

export async function builtinAutoImprover(context: ImproveContext): Promise<ImproveStepResult> {
  if (!context.project) {
    return {
      kind: 'abort',
      reason: 'AUTO_REPAIR_REQUIRES_PROJECT: --strategy auto requires a Project or Workspace input; supply --project, --workspace, or use --strategy command.',
    };
  }

  const project = context.project;
  const failingResults = context.evaluation.results.filter(r => !r.ok);
  if (failingResults.length === 0) {
    return {
      kind: 'abort',
      reason: 'No failing criteria to repair.',
    };
  }

  const criteriaById = new Map(context.criteria.criteria.map(c => [c.id, c]));
  const partsByName = new Map(project.parts.map(p => [p.name, p]));
  const shelledParts = new Set((project.shells ?? []).flatMap(s => [...s.parts, ...(s.cut ?? [])]));
  const isUnrigged = project.bones.length === 0 && project.parts.every(p => !p.binding);

  type PartPatch = {
    position?: Vec3;
    scale?: Vec3;
    color?: string;
    material?: Material;
    geometry?: Part['geometry'];
  };
  const partPatches = new Map<string, PartPatch>();
  const ensurePatch = (name: string): PartPatch => {
    let p = partPatches.get(name);
    if (!p) {
      p = {};
      partPatches.set(name, p);
    }
    return p;
  };

  const extraOperations: Operation[] = [];
  const targetedCriteria: string[] = [];
  const summaryNotes: string[] = [];

  // Read GLB once lazily when needed for bounds or per-part boxes.
  let glbDocCache: GLTFDocument | undefined;
  const getGlbDoc = async (): Promise<GLTFDocument> => {
    if (!glbDocCache) {
      const bytes = await readFile(context.glbPath);
      glbDocCache = readGLB(bytes);
    }
    return glbDocCache;
  };

  // 1. Transform composition: bounds-pivot (expectHeight, expectPivot) + ground-contact
  const failingBounds = failingResults.find(r => r.type === 'bounds-pivot');
  const failingGround = failingResults.find(r => r.type === 'ground-contact');

  let scaleRatio = 1;
  const rootShift: Vec3 = [0, 0, 0];

  if ((failingBounds || failingGround) && isUnrigged) {
    const doc = await getGlbDoc();
    const bounds = boundsOf(doc);

    if (failingBounds) {
      const crit = criteriaById.get(failingBounds.id);
      if (crit && crit.type === 'bounds-pivot') {
        const tol = crit.tolerance ?? 0.001;
        if (crit.expectHeight !== undefined && Math.abs(bounds.size[1] - crit.expectHeight) > tol && bounds.size[1] > 1e-9) {
          scaleRatio = crit.expectHeight / bounds.size[1];
        }
      }
    }

    const postCenter: Vec3 = [bounds.center[0] * scaleRatio, bounds.center[1] * scaleRatio, bounds.center[2] * scaleRatio];
    const postBaseCenter: Vec3 = [bounds.baseCenter[0] * scaleRatio, bounds.baseCenter[1] * scaleRatio, bounds.baseCenter[2] * scaleRatio];
    const postYMin = bounds.yMin * scaleRatio;

    if (failingBounds) {
      const crit = criteriaById.get(failingBounds.id);
      if (crit && crit.type === 'bounds-pivot' && crit.expectPivot !== undefined) {
        const target = crit.expectPivot === 'center' ? postCenter : postBaseCenter;
        const tol = crit.tolerance ?? 0.001;
        if (scaleRatio !== 1 || Math.max(Math.abs(target[0]), Math.abs(target[1]), Math.abs(target[2])) > tol) {
          rootShift[0] = -target[0];
          rootShift[1] = -target[1];
          rootShift[2] = -target[2];
        }
      }
    }

    if (failingGround) {
      const crit = criteriaById.get(failingGround.id);
      if (crit && crit.type === 'ground-contact') {
        const floorY = crit.floorY ?? 0;
        const tol = crit.tolerance ?? 0.01;
        const measuredYMin = typeof failingGround.measured.yMin === 'number'
          ? failingGround.measured.yMin * scaleRatio
          : postYMin;
        const currentYMin = measuredYMin + rootShift[1];
        if (Math.abs(currentYMin - floorY) > tol) {
          rootShift[1] = floorY - measuredYMin;
        }
      }
    }

    const hasRootTransform = Math.abs(scaleRatio - 1) > 1e-9 || Math.hypot(rootShift[0], rootShift[1], rootShift[2]) > 1e-9;
    if (hasRootTransform) {
      let appliedRoot = false;
      for (const part of project.parts) {
        if (part.parent !== null) continue;
        const patch = ensurePatch(part.name);
        if (Math.abs(scaleRatio - 1) > 1e-9) {
          patch.scale = [part.scale[0] * scaleRatio, part.scale[1] * scaleRatio, part.scale[2] * scaleRatio];
        }
        patch.position = [
          part.position[0] * scaleRatio + rootShift[0],
          part.position[1] * scaleRatio + rootShift[1],
          part.position[2] * scaleRatio + rootShift[2],
        ];
        appliedRoot = true;
      }
      if (appliedRoot) {
        if (failingBounds) targetedCriteria.push(failingBounds.id);
        if (failingGround) targetedCriteria.push(failingGround.id);
        if (Math.abs(scaleRatio - 1) > 1e-9) summaryNotes.push(`scale height x${scaleRatio.toFixed(4)}`);
        if (Math.hypot(rootShift[0], rootShift[1], rootShift[2]) > 1e-9) {
          summaryNotes.push(`translate root parts [${rootShift.map(n => n.toFixed(4)).join(', ')}]`);
        }
      }
    }
  }

  // 2. part-connectivity (DETACHED_PART)
  for (const res of failingResults) {
    if (res.type !== 'part-connectivity') continue;
    const rawFindings = Array.isArray(res.measured.findings)
      ? (res.measured.findings as DetachedFinding[])
      : [];
    if (rawFindings.length === 0) continue;

    const doc = await getGlbDoc();
    const partBoxes = collectGlbPartBoxes(doc);
    let movedAny = false;

    for (const df of rawFindings) {
      if (df.code !== 'DETACHED_PART' || df.parts.length === 0 || !df.nearest) continue;
      const nearestBox = partBoxes.get(df.nearest);
      if (!nearestBox) continue;

      // Combine world AABB of the detached group.
      const groupSet = new Set(df.parts);
      const groupMin: Vec3 = [Infinity, Infinity, Infinity];
      const groupMax: Vec3 = [-Infinity, -Infinity, -Infinity];
      let hasAnyBox = false;
      for (const name of df.parts) {
        const b = partBoxes.get(name);
        if (!b) continue;
        hasAnyBox = true;
        for (let k = 0; k < 3; k++) {
          groupMin[k] = Math.min(groupMin[k], b.min[k]);
          groupMax[k] = Math.max(groupMax[k], b.max[k]);
        }
      }
      if (!hasAnyBox) continue;
      const groupBox: PartBox = {
        min: groupMin,
        max: groupMax,
        center: [(groupMin[0] + groupMax[0]) / 2, (groupMin[1] + groupMax[1]) / 2, (groupMin[2] + groupMax[2]) / 2],
      };

      const dir = directionBetweenBoxes(groupBox, nearestBox);
      if (!dir) continue;

      const shiftMeters = df.gap * scaleRatio + 0.005;
      const postScaleWorldDelta: Vec3 = [dir[0] * shiftMeters, dir[1] * shiftMeters, dir[2] * shiftMeters];

      // Move top-most unbound parts of the detached group.
      for (const partName of df.parts) {
        const part = partsByName.get(partName);
        if (!part || part.binding) continue;
        if (part.parent && groupSet.has(part.parent)) continue;
        const patch = ensurePatch(part.name);
        if (part.parent === null) {
          const basePos = patch.position ?? [
            part.position[0] * scaleRatio + rootShift[0],
            part.position[1] * scaleRatio + rootShift[1],
            part.position[2] * scaleRatio + rootShift[2],
          ];
          patch.position = [
            basePos[0] + postScaleWorldDelta[0],
            basePos[1] + postScaleWorldDelta[1],
            basePos[2] + postScaleWorldDelta[2],
          ];
        } else {
          // Parent transform may include scaleRatio via root part; divide by scaleRatio before mapping through pre-scale parent matrix.
          const preScaleWorldDelta: Vec3 = [
            postScaleWorldDelta[0] / scaleRatio,
            postScaleWorldDelta[1] / scaleRatio,
            postScaleWorldDelta[2] / scaleRatio,
          ];
          const localDelta = worldDeltaToLocal(partsByName, part.parent, preScaleWorldDelta);
          const basePos = patch.position ?? [...part.position];
          patch.position = [
            basePos[0] + localDelta[0],
            basePos[1] + localDelta[1],
            basePos[2] + localDelta[2],
          ];
        }
        movedAny = true;
      }
    }

    if (movedAny) {
      targetedCriteria.push(res.id);
      summaryNotes.push('close detached part gap');
    }
  }

  // 3. material-style (LATHE_PROFILE_INWARD, partRules, requireNamedMaterials)
  let requireNamedMaterials = false;
  const partRulesByPart = new Map<string, Array<{
    color?: string;
    colorTolerance?: number;
    metalnessRange?: readonly number[];
    roughnessRange?: readonly number[];
    opacityRange?: readonly number[];
    doubleSided?: boolean;
  }>>();
  for (const crit of context.criteria.criteria) {
    if (crit.type === 'material-style') {
      if (crit.requireNamedMaterials) requireNamedMaterials = true;
      for (const rule of crit.partRules ?? []) {
        const list = partRulesByPart.get(rule.part) ?? [];
        list.push(rule);
        partRulesByPart.set(rule.part, list);
      }
    }
  }
  const protectedRuleParts = new Set(partRulesByPart.keys());
  const materialSatisfiesPartRules = (partName: string, colorHex: string, mat: Material): boolean => {
    const rules = partRulesByPart.get(partName);
    if (!rules || rules.length === 0) return true;
    for (const rule of rules) {
      if (rule.color !== undefined) {
        const tol = rule.colorTolerance ?? 0.02;
        const cActual = new Color(colorHex);
        const cExpected = new Color(rule.color);
        const dist = Math.hypot(cActual.r - cExpected.r, cActual.g - cExpected.g, cActual.b - cExpected.b);
        if (dist > tol) return false;
      }
      if (rule.metalnessRange && (mat.metalness < rule.metalnessRange[0] || mat.metalness > rule.metalnessRange[1])) {
        return false;
      }
      if (rule.roughnessRange && (mat.roughness < rule.roughnessRange[0] || mat.roughness > rule.roughnessRange[1])) {
        return false;
      }
      const opacity = mat.opacity ?? 1;
      if (rule.opacityRange && (opacity < rule.opacityRange[0] || opacity > rule.opacityRange[1])) {
        return false;
      }
      const doubleSided = Boolean(mat.doubleSided ?? false);
      if (rule.doubleSided !== undefined && doubleSided !== rule.doubleSided) {
        return false;
      }
    }
    return true;
  };

  for (const res of failingResults) {
    if (res.type !== 'material-style') continue;
    const crit = criteriaById.get(res.id);
    if (!crit || crit.type !== 'material-style') continue;
    let fixedMaterialCriterion = false;

    for (const finding of res.findings) {
      if (finding.code === 'LATHE_PROFILE_INWARD' && finding.target) {
        const part = partsByName.get(finding.target);
        if (!part || part.binding || part.geometry.type !== 'lathe' || !part.geometry.profile) continue;
        const patch = ensurePatch(part.name);
        const curGeom = patch.geometry ?? part.geometry;
        if (curGeom.type !== 'lathe' || !curGeom.profile) continue;
        const reversedProfile = [...curGeom.profile].reverse().map(([r, y]) => [r, y] as Vec2);
        const n = reversedProfile.length;
        const nextGeom: Part['geometry'] = {
          ...(structuredClone(curGeom) as Part['geometry']),
          profile: reversedProfile,
        };
        if (curGeom.corners && curGeom.corners.length > 0) {
          nextGeom.corners = curGeom.corners.map(i => n - 1 - i).sort((a, b) => a - b);
        }
        patch.geometry = nextGeom;
        fixedMaterialCriterion = true;
        summaryNotes.push(`reverse inward lathe ${part.name}`);
      }
    }

    if (crit.partRules) {
      for (const rule of crit.partRules) {
        const part = partsByName.get(rule.part);
        if (!part) continue;
        const patch = ensurePatch(part.name);

        if (rule.color !== undefined && part.color.toLowerCase() !== rule.color.toLowerCase()) {
          patch.color = rule.color;
          fixedMaterialCriterion = true;
        }

        const effectiveCurrent: DeepReadonly<Material> = patch.material ?? part.material ?? DEFAULT_SCENE_FINISH;
        const matCandidate: Partial<Material> & { metalness: number; roughness: number } = {
          ...DEFAULT_SCHEMA_FINISH,
          ...(patch.material ?? part.material),
        };
        let matChanged = false;

        if (rule.metalnessRange) {
          const effVal = effectiveCurrent.metalness;
          const outOfRange = effVal < rule.metalnessRange[0] || effVal > rule.metalnessRange[1];
          const clamped = clamp(matCandidate.metalness, rule.metalnessRange[0], rule.metalnessRange[1]);
          if (outOfRange || clamped !== matCandidate.metalness) {
            matCandidate.metalness = clamped;
            matChanged = true;
          }
        }
        if (rule.roughnessRange) {
          const effVal = effectiveCurrent.roughness;
          const outOfRange = effVal < rule.roughnessRange[0] || effVal > rule.roughnessRange[1];
          const clamped = clamp(matCandidate.roughness, rule.roughnessRange[0], rule.roughnessRange[1]);
          if (outOfRange || clamped !== matCandidate.roughness) {
            matCandidate.roughness = clamped;
            matChanged = true;
          }
        }
        if (rule.opacityRange) {
          const effOpacity = effectiveCurrent.opacity ?? 1;
          const curOpacity = matCandidate.opacity ?? 1;
          const outOfRange = effOpacity < rule.opacityRange[0] || effOpacity > rule.opacityRange[1];
          const clamped = clamp(curOpacity, rule.opacityRange[0], rule.opacityRange[1]);
          if (outOfRange || clamped !== curOpacity) {
            matCandidate.opacity = clamped;
            matChanged = true;
          }
        }
        if (rule.doubleSided !== undefined) {
          const effDoubleSided = Boolean(effectiveCurrent.doubleSided ?? false);
          if (effDoubleSided !== rule.doubleSided || Boolean(matCandidate.doubleSided ?? false) !== rule.doubleSided) {
            matCandidate.doubleSided = rule.doubleSided;
            matChanged = true;
          }
        }

        if (matChanged) {
          patch.material = cleanMaterialRecord(matCandidate);
          fixedMaterialCriterion = true;
        }
      }
    }

    if (crit.requireNamedMaterials && res.findings.some(f => f.code === 'UNNAMED_MATERIAL')) {
      for (const part of project.parts) {
        if (part.geometry.type === 'group' || shelledParts.has(part.name)) continue;
        const patch = ensurePatch(part.name);
        const curMat = patch.material ?? part.material;
        if (!curMat?.name?.trim()) {
          patch.material = cleanMaterialRecord({
            ...DEFAULT_SCHEMA_FINISH,
            ...curMat,
            name: `${part.name}_mat`,
          });
          fixedMaterialCriterion = true;
        }
      }
      for (const shell of project.shells ?? []) {
        if (!shell.material?.name?.trim()) {
          extraOperations.push({
            op: 'shell.set',
            shell: {
              ...(structuredClone(shell) as Shell),
              material: cleanMaterialRecord({
                ...DEFAULT_SCHEMA_FINISH,
                ...shell.material,
                name: `${shell.name}_mat`,
              }),
            },
          });
          fixedMaterialCriterion = true;
        }
      }
    }

    if (fixedMaterialCriterion) {
      targetedCriteria.push(res.id);
      summaryNotes.push('update material style');
    }
  }

  // 4. geometry-budget (maxMaterials, maxTriangles)
  for (const res of failingResults) {
    if (res.type !== 'geometry-budget') continue;
    const crit = criteriaById.get(res.id);
    if (!crit || crit.type !== 'geometry-budget') continue;
    let fixedBudget = false;

    const meshParts = project.parts.filter(p => p.geometry.type !== 'group' && !shelledParts.has(p.name));

    if (crit.maxMaterials !== undefined && res.findings.some(f => f.target === 'maxMaterials')) {
      const budget = crit.maxMaterials;
      // Group mesh parts by effective color + vertexColors flag (pattern) to unify materials first without changing colors.
      type MatGroup = {
        key: string;
        color: string;
        parts: DeepReadonly<Part>[];
        canonicalMat: Material;
        protectedCount: number;
        hasProtectedCanonical: boolean;
      };
      const byColor = new Map<string, MatGroup>();
      for (const part of meshParts) {
        const patch = partPatches.get(part.name);
        const effColor = (patch?.color ?? part.color).toLowerCase();
        const effMat = patch?.material ?? part.material;
        const isProtected = protectedRuleParts.has(part.name);
        const hasPattern = Boolean(part.pattern);
        const key = `${effColor}:${hasPattern ? 'pat' : 'plain'}`;
        let group = byColor.get(key);
        const candidateMat = cleanMaterialRecord({
          ...(effMat ? { ...DEFAULT_SCHEMA_FINISH, ...effMat } : DEFAULT_SCENE_FINISH),
          ...(requireNamedMaterials && !effMat?.name ? { name: `shared_${effColor.slice(1)}` } : {}),
        });
        if (!group) {
          group = {
            key,
            color: effColor,
            parts: [],
            canonicalMat: candidateMat,
            protectedCount: 0,
            hasProtectedCanonical: isProtected,
          };
          byColor.set(key, group);
        } else if (isProtected && !group.hasProtectedCanonical) {
          group.canonicalMat = cleanMaterialRecord({
            ...candidateMat,
            ...(!candidateMat.name && group.canonicalMat.name ? { name: group.canonicalMat.name } : {}),
          });
          group.hasProtectedCanonical = true;
        } else if (effMat?.name && !group.canonicalMat.name) {
          group.canonicalMat = cleanMaterialRecord({ ...group.canonicalMat, name: effMat.name });
        }
        group.parts.push(part);
        if (isProtected) group.protectedCount++;
      }

      // First unify materials within each color group (when compatible with partRules).
      let matChangedInGroups = false;
      for (const group of byColor.values()) {
        for (const part of group.parts) {
          if (!materialSatisfiesPartRules(part.name, group.color, group.canonicalMat)) continue;
          const patch = ensurePatch(part.name);
          const curMat = patch.material ?? part.material;
          if (!materialsEquivalent(curMat, group.canonicalMat)) {
            patch.material = cleanMaterialRecord(group.canonicalMat);
            matChangedInGroups = true;
          }
        }
      }

      // If distinct material groups still exceed maxMaterials, merge smallest compatible groups into primary group.
      const groups = [...byColor.values()].sort(
        (a, b) => (b.protectedCount > 0 ? 1 : 0) - (a.protectedCount > 0 ? 1 : 0) || b.parts.length - a.parts.length,
      );
      if (groups.length > budget) {
        const primary = groups[0];
        const primaryMat = cleanMaterialRecord({
          ...primary.canonicalMat,
          ...(requireNamedMaterials && !primary.canonicalMat.name ? { name: 'shared_mat' } : {}),
        });
        if (!primary.canonicalMat.name && requireNamedMaterials) {
          for (const part of primary.parts) {
            if (!materialSatisfiesPartRules(part.name, primary.color, primaryMat)) continue;
            const patch = ensurePatch(part.name);
            patch.material = cleanMaterialRecord(primaryMat);
          }
        }
        let remainingCount = groups.length;
        for (let idx = groups.length - 1; idx >= 1 && remainingCount > budget; idx--) {
          const g = groups[idx];
          if (g.parts.some(p => !materialSatisfiesPartRules(p.name, primary.color, primaryMat))) continue;
          for (const part of g.parts) {
            const patch = ensurePatch(part.name);
            patch.color = primary.color;
            patch.material = cleanMaterialRecord(primaryMat);
            matChangedInGroups = true;
          }
          remainingCount--;
        }
      }

      if (matChangedInGroups) {
        fixedBudget = true;
        summaryNotes.push(`merge materials toward maxMaterials=${budget}`);
      }
    }

    if (crit.maxTriangles !== undefined && res.findings.some(f => f.target === 'maxTriangles')) {
      let reducedSegments = false;
      for (const part of meshParts) {
        if (part.binding) continue;
        const patch = partPatches.get(part.name);
        const curGeom = patch?.geometry ?? part.geometry;
        if (!ROUND_GEOMETRY_KINDS.has(curGeom.type)) continue;
        if (curGeom.segments <= 6) continue;
        const nextSegments = Math.max(6, Math.floor(curGeom.segments * 0.7));
        if (nextSegments < curGeom.segments) {
          const targetPatch = ensurePatch(part.name);
          targetPatch.geometry = {
            ...(structuredClone(curGeom) as Part['geometry']),
            segments: nextSegments,
          };
          reducedSegments = true;
        }
      }
      if (reducedSegments) {
        fixedBudget = true;
        summaryNotes.push(`reduce round part segments toward maxTriangles=${crit.maxTriangles}`);
      }
    }

    if (fixedBudget) targetedCriteria.push(res.id);
  }

  // 5. clip-quality (loop-discontinuity)
  for (const res of failingResults) {
    if (res.type !== 'clip-quality') continue;
    const clips = Array.isArray(res.measured.clips) ? (res.measured.clips as ClipSummary[]) : [];
    const seenKeys = new Set<string>();
    let fixedClip = false;

    for (const clipSummary of clips) {
      const loopCheck = clipSummary.checks.find(c => c.id === 'loop-discontinuity' && c.status === 'fail');
      if (!loopCheck) continue;
      const projectClip = project.clips.find(c => c.name === clipSummary.clip);
      if (!projectClip) continue;

      for (const cf of loopCheck.findings) {
        if (!cf.property) continue;
        const track = projectClip.tracks.find(t => t.bone === cf.bone && t.property === cf.property);
        if (!track || track.keys.length === 0) continue;
        const firstKey = track.keys.find(k => Math.abs(k.time) <= 1e-6) ?? track.keys[0];
        const lastKey = track.keys.find(k => Math.abs(k.time - projectClip.duration) <= 1e-6);
        if (lastKey && JSON.stringify(lastKey.value) === JSON.stringify(firstKey.value)) continue;

        const keyId = `${projectClip.name}\0${cf.bone}\0${cf.property}`;
        if (seenKeys.has(keyId)) continue;
        seenKeys.add(keyId);

        extraOperations.push({
          op: 'clip.key.set',
          name: projectClip.name,
          bone: cf.bone,
          property: cf.property,
          time: projectClip.duration,
          value: [...firstKey.value] as Vec3 | [number, number, number, number],
        });
        fixedClip = true;
      }
    }

    if (fixedClip) {
      targetedCriteria.push(res.id);
      summaryNotes.push('align clip end keys with start keys');
    }
  }

  // Materialize accumulated part updates into Operation[]
  const operations: Operation[] = [];
  for (const [partName, patch] of partPatches) {
    const changes: Record<string, unknown> = {};
    if (patch.position !== undefined) changes.position = patch.position;
    if (patch.scale !== undefined) changes.scale = patch.scale;
    if (patch.color !== undefined) changes.color = patch.color;
    if (patch.material !== undefined) changes.material = patch.material;
    if (patch.geometry !== undefined) changes.geometry = patch.geometry;
    if (Object.keys(changes).length > 0) {
      operations.push({
        op: 'update',
        name: partName,
        changes: changes as Extract<Operation, { op: 'update' }>['changes'],
      });
    }
  }
  operations.push(...extraOperations);

  if (operations.length === 0) {
    return {
      kind: 'abort',
      targetedCriteria: failingResults.map(r => r.id),
      reason: `No automated repair available for remaining failing criteria: ${failingResults.map(r => `${r.id} (${r.type})`).join(', ')}`,
    };
  }

  const uniqueTargets = [...new Set(targetedCriteria)];
  return {
    kind: 'operations',
    targetedCriteria: uniqueTargets,
    summary: summaryNotes.join('; ') || `Apply ${operations.length} automated repair operation(s)`,
    operations,
  };
}

function runCommand(
  command: string,
  cwd: string,
  env: Record<string, string>,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, {
      shell: true,
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectPromise);
    child.on('close', code => resolvePromise({ exitCode: code, stdout, stderr }));
  });
}

function parseStepResult(raw: unknown): ImproveStepResult {
  if (!raw || typeof raw !== 'object' || !('kind' in raw)) {
    throw new Error('Improver command output must be a JSON object with a "kind" field');
  }
  const obj = raw as Record<string, unknown>;
  switch (obj.kind) {
    case 'operations':
      if (typeof obj.summary !== 'string' || !Array.isArray(obj.targetedCriteria) || !Array.isArray(obj.operations)) {
        throw new Error('Improver "operations" result requires summary, targetedCriteria[], and operations[]');
      }
      return {
        kind: 'operations',
        summary: obj.summary,
        targetedCriteria: obj.targetedCriteria.map(String),
        operations: obj.operations,
      };
    case 'project':
      if (typeof obj.summary !== 'string' || !Array.isArray(obj.targetedCriteria) || !obj.project || typeof obj.project !== 'object') {
        throw new Error('Improver "project" result requires summary, targetedCriteria[], and project');
      }
      return {
        kind: 'project',
        summary: obj.summary,
        targetedCriteria: obj.targetedCriteria.map(String),
        project: obj.project as Project,
      };
    case 'glb':
      if (typeof obj.summary !== 'string' || !Array.isArray(obj.targetedCriteria) || typeof obj.glb !== 'string') {
        throw new Error('Improver "glb" result requires summary, targetedCriteria[], and glb path string');
      }
      return {
        kind: 'glb',
        summary: obj.summary,
        targetedCriteria: obj.targetedCriteria.map(String),
        glb: obj.glb,
      };
    case 'abort':
      if (typeof obj.reason !== 'string') {
        throw new Error('Improver "abort" result requires reason string');
      }
      return {
        kind: 'abort',
        reason: obj.reason,
        ...(Array.isArray(obj.targetedCriteria) ? { targetedCriteria: obj.targetedCriteria.map(String) } : {}),
      };
    default:
      throw new Error(`Unknown improver result kind: ${String(obj.kind)}`);
  }
}

export function commandImprover(command: string): Improver {
  if (!command.trim()) {
    throw Object.assign(new Error('Improver command must be non-empty'), { code: 'CLI_ARGUMENT_ERROR' });
  }
  return async (context: ImproveContext): Promise<ImproveStepResult> => {
    await mkdir(context.workDir, { recursive: true });
    const criteriaJsonPath = join(context.workDir, 'criteria.json');
    const evaluationJsonPath = join(context.workDir, 'evaluation.json');
    const modelGlbPath = join(context.workDir, 'model.glb');
    const projectJsonPath = join(context.workDir, 'project.mesh.json');

    await writeFile(criteriaJsonPath, canonicalCriteriaJson(context.criteria as CriteriaDefinition), 'utf8');
    await writeFile(evaluationJsonPath, JSON.stringify(context.evaluation, null, 2), 'utf8');
    const currentGlb = await readFile(context.glbPath);
    await writeFile(modelGlbPath, currentGlb);

    const env: Record<string, string> = {
      AGENT_MESHES_CRITERIA_JSON: criteriaJsonPath,
      AGENT_MESHES_EVALUATION_JSON: evaluationJsonPath,
      AGENT_MESHES_MODEL_GLB: modelGlbPath,
      AGENT_MESHES_ITERATION: String(context.iteration),
      AGENT_MESHES_WORK_DIR: context.workDir,
    };
    if (context.project) {
      await writeFile(projectJsonPath, JSON.stringify(context.project, null, 2), 'utf8');
      env.AGENT_MESHES_PROJECT_JSON = projectJsonPath;
    }

    let execResult: { exitCode: number | null; stdout: string; stderr: string };
    try {
      execResult = await runCommand(command, context.workDir, env);
    } catch (error) {
      return {
        kind: 'abort',
        reason: `COMMAND_IMPROVER_SPAWN_ERROR: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (execResult.exitCode !== 0) {
      return {
        kind: 'abort',
        reason: `COMMAND_IMPROVER_FAILED (exit ${execResult.exitCode}): ${execResult.stderr.trim() || execResult.stdout.trim() || 'no output'}`,
      };
    }

    const trimmed = execResult.stdout.trim();
    if (!trimmed) {
      return {
        kind: 'abort',
        reason: 'COMMAND_IMPROVER_EMPTY_OUTPUT: command exited 0 without JSON ImproveStepResult on stdout',
      };
    }

    try {
      const parsed = JSON.parse(trimmed);
      return parseStepResult(parsed);
    } catch (error) {
      return {
        kind: 'abort',
        reason: `COMMAND_IMPROVER_INVALID_OUTPUT: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };
}

function criterionDistance(result: CriterionResult, criterion: CriterionDefinition | undefined): number | null {
  if (result.ok) return 0;
  if (!criterion) return result.findings.length;

  switch (criterion.type) {
    case 'geometry-budget': {
      let total = 0;
      let hasNumeric = false;
      const m = result.measured as Record<string, unknown>;
      const pairs: Array<[number | undefined, unknown]> = [
        [criterion.maxTriangles, m.triangles],
        [criterion.maxMaterials, m.materials],
        [criterion.maxMeshes, m.meshes],
        [criterion.maxClips, m.clips],
        [criterion.maxTracks, m.maxTracks],
        [criterion.maxKeys, m.maxKeys],
      ];
      for (const [limit, actual] of pairs) {
        if (limit !== undefined && typeof actual === 'number' && Number.isFinite(actual)) {
          total += Math.max(0, actual - limit);
          hasNumeric = true;
        }
      }
      return hasNumeric ? total : result.findings.length;
    }
    case 'bounds-pivot': {
      const bounds = result.measured.bounds as { size?: Vec3; center?: Vec3; baseCenter?: Vec3 } | undefined;
      if (!bounds?.size) return null;
      let total = 0;
      if (criterion.expectHeight !== undefined) {
        total += Math.abs(bounds.size[1] - criterion.expectHeight);
      }
      if (criterion.expectPivot !== undefined) {
        const at = criterion.expectPivot === 'center' ? bounds.center : bounds.baseCenter;
        if (at) total += Math.max(Math.abs(at[0]), Math.abs(at[1]), Math.abs(at[2]));
      }
      if (criterion.expectSize !== undefined) {
        total += Math.max(
          Math.abs(bounds.size[0] - criterion.expectSize[0]),
          Math.abs(bounds.size[1] - criterion.expectSize[1]),
          Math.abs(bounds.size[2] - criterion.expectSize[2]),
        );
      }
      return total;
    }
    case 'part-connectivity': {
      const df = Array.isArray(result.measured.findings) ? (result.measured.findings as DetachedFinding[]) : [];
      if (df.length > 0) {
        return df.reduce((sum, f) => sum + (typeof f.gap === 'number' ? f.gap : 0), 0);
      }
      return result.findings.length;
    }
    case 'ground-contact': {
      const delta = result.measured.delta;
      return typeof delta === 'number' && Number.isFinite(delta) ? delta : null;
    }
    case 'proportions': {
      let total = result.findings.length * 0.01;
      for (const f of result.findings) {
        if (typeof f.actual === 'number' && Array.isArray(f.expected) && f.expected.length === 2) {
          const [lo, hi] = f.expected as [number, number];
          if (f.actual < lo) total += lo - f.actual;
          else if (f.actual > hi) total += f.actual - hi;
        } else if (f.actual && typeof f.actual === 'object') {
          const rec = f.actual as Record<string, unknown>;
          if (typeof rec.asymmetry === 'number') total += rec.asymmetry;
          if (typeof rec.maxAsymmetry === 'number') total += rec.maxAsymmetry;
        }
      }
      return total;
    }
    case 'material-style':
    case 'silhouette-continuity':
    case 'required-nodes':
    case 'enclosure-clearance':
    case 'gltf-valid':
    case 'face-contract':
      return result.findings.length;
    case 'render-framing': {
      let total = result.findings.length;
      const views = result.measured.views as Record<string, { coverage?: number; borderForegroundPixels?: number }> | undefined;
      if (views) {
        const minC = criterion.minCoverage ?? 0.02;
        const maxC = criterion.maxCoverage ?? 0.95;
        for (const v of Object.values(views)) {
          if (typeof v.coverage === 'number') {
            if (v.coverage < minC) total += minC - v.coverage;
            if (v.coverage > maxC) total += v.coverage - maxC;
          }
          if (typeof v.borderForegroundPixels === 'number') total += v.borderForegroundPixels * 0.001;
        }
      }
      return total;
    }
    case 'render-part-visibility': {
      let total = result.findings.length;
      const pixels = result.measured.pixels as Record<string, number> | undefined;
      if (pixels) {
        for (const [k, bounds] of Object.entries(criterion.parts)) {
          const px = pixels[k] ?? 0;
          if (bounds.minPixels !== undefined && px < bounds.minPixels) total += bounds.minPixels - px;
          if (bounds.maxPixels !== undefined && px > bounds.maxPixels) total += px - bounds.maxPixels;
        }
      }
      return total;
    }
    case 'clip-quality': {
      let total = result.findings.length;
      for (const f of result.findings) {
        if (typeof f.actual === 'number' && typeof f.expected === 'number') {
          total += Math.max(0, f.actual - f.expected);
        }
      }
      return total;
    }
    case 'garment-penetration': {
      const pairs = Array.isArray(result.measured.pairs) ? (result.measured.pairs as Array<{ depth?: number }>) : [];
      if (pairs.length > 0) {
        return pairs.reduce((sum, p) => sum + (typeof p.depth === 'number' ? p.depth : 0), 0) + result.findings.length;
      }
      return result.findings.length;
    }
    case 'pose-deformation':
      return result.findings.length;
    default:
      return result.findings.length;
  }
}

function hasMetricProgress(
  prevEval: EvaluationReport,
  nextEval: EvaluationReport,
  delta: ImproveDelta,
  beforeSha256: string,
  afterSha256: string,
  criteriaById: Map<string, CriterionDefinition>,
): boolean {
  if (afterSha256 === beforeSha256 && delta.resolved.length === 0) {
    return false;
  }
  if (delta.resolved.length > 0 || nextEval.failingIds.length < prevEval.failingIds.length) {
    return true;
  }
  if (afterSha256 !== beforeSha256 && delta.regressed.length === 0) {
    const prevById = new Map(prevEval.results.map(r => [r.id, r]));
    const nextById = new Map(nextEval.results.map(r => [r.id, r]));
    for (const id of nextEval.failingIds) {
      const prevRes = prevById.get(id);
      const nextRes = nextById.get(id);
      if (!prevRes || !nextRes) continue;
      const crit = criteriaById.get(id);
      const dPrev = criterionDistance(prevRes, crit);
      const dNext = criterionDistance(nextRes, crit);
      if (dPrev !== null && dNext !== null && dNext < dPrev - 1e-9) {
        return true;
      }
    }
  }
  return false;
}

function computeDelta(prevEval: EvaluationReport, nextEval: EvaluationReport): ImproveDelta {
  const prevFailing = new Set(prevEval.failingIds);
  const nextFailing = new Set(nextEval.failingIds);
  const resolved = prevEval.failingIds.filter(id => !nextFailing.has(id));
  const regressed = nextEval.failingIds.filter(id => !prevFailing.has(id));
  const remaining = [...nextEval.failingIds];
  return { resolved, regressed, remaining };
}

function extractAbortCode(reason: string): string {
  const match = /^([A-Z][A-Z0-9_]+)\b/.exec(reason.trim());
  return match ? match[1] : 'IMPROVER_ABORTED';
}

export async function runImprovementLoop(options: RunImprovementLoopOptions): Promise<ImproveReport> {
  const maxIterations = options.maxIterations ?? 5;
  const stallLimit = options.stallLimit ?? 2;
  if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
    throw Object.assign(new Error('maxIterations must be a positive integer'), { code: 'CLI_ARGUMENT_ERROR' });
  }
  if (!Number.isInteger(stallLimit) || stallLimit <= 0) {
    throw Object.assign(new Error('stallLimit must be a positive integer'), { code: 'CLI_ARGUMENT_ERROR' });
  }

  const inputCount = [
    options.project !== undefined,
    options.workspaceDir !== undefined,
    options.glbBytes !== undefined,
  ].filter(Boolean).length;
  if (inputCount !== 1) {
    throw Object.assign(
      new Error('runImprovementLoop requires exactly one input source: project, workspaceDir, or glbBytes'),
      { code: 'CLI_ARGUMENT_ERROR' },
    );
  }

  const strategy = options.strategy
    ?? (options.improver ? 'custom' : options.improverCommand !== undefined ? 'command' : 'auto');
  let improver: Improver;
  if (strategy === 'auto') {
    improver = builtinAutoImprover;
  } else if (strategy === 'command') {
    if (!options.improverCommand?.trim()) {
      throw Object.assign(new Error('improverCommand is required when strategy is "command"'), { code: 'CLI_ARGUMENT_ERROR' });
    }
    improver = commandImprover(options.improverCommand);
  } else if (strategy === 'custom') {
    if (!options.improver) {
      throw Object.assign(new Error('improver callback is required when strategy is "custom"'), { code: 'CLI_ARGUMENT_ERROR' });
    }
    improver = options.improver;
  } else {
    throw Object.assign(new Error(`Unknown improvement strategy: ${String(strategy)}`), { code: 'CLI_ARGUMENT_ERROR' });
  }

  const loadedCriteria = freezeLoadedCriteria(options.criteria);
  const criteriaById = new Map(loadedCriteria.criteria.criteria.map(c => [c.id, c as CriterionDefinition]));
  const outDir = resolve(options.outDir);
  await mkdir(outDir, { recursive: true });

  const finalMeshPath = join(outDir, 'final-model.glb');
  const finalEvalPath = join(outDir, 'final-evaluation.json');
  const reportPath = join(outDir, 'improve-report.json');
  const maybeFinalProjectPath = join(outDir, 'final-project.mesh.json');

  let workspace: Workspace | undefined;
  let expectedRevision = options.expectRevision;
  let currentProject: Project | undefined;
  let currentGlb: Uint8Array;

  try {
    if (options.workspaceDir !== undefined) {
      workspace = new Workspace(options.workspaceDir);
      const state = workspace.read();
      currentProject = validateProject(structuredClone(state.project));
      if (expectedRevision === undefined) expectedRevision = state.revision;
      currentGlb = await exportGLB(currentProject);
    } else if (options.project !== undefined) {
      currentProject = validateProject(structuredClone(options.project));
      currentGlb = await exportGLB(currentProject);
    } else {
      readGLB(options.glbBytes!);
      currentGlb = new Uint8Array(options.glbBytes!);
    }

    // Iteration 0: baseline evaluation
    const iter0Dir = join(outDir, 'iter-00');
    await mkdir(iter0Dir, { recursive: true });
    let prevGlbPath = join(iter0Dir, 'model.glb');
    await writeFile(prevGlbPath, currentGlb);

    const initialEvaluation = await evaluateMesh(currentGlb, loadedCriteria, {
      ...options.evaluateOptions,
      ...(currentProject ? { project: currentProject } : {}),
    });
    await writeFile(join(iter0Dir, 'evaluation.json'), JSON.stringify(initialEvaluation, null, 2), 'utf8');

    let currentEvaluation = initialEvaluation;
    const iterations: ImproveIterationRecord[] = [];
    let stopReason: StopReason = 'all-passed';
    let reportError: { code: string; message: string } | undefined;

    const finalizeOutputs = async (
      finalOk: boolean,
      reason: StopReason,
      err?: { code: string; message: string },
    ): Promise<ImproveReport> => {
      await writeFile(finalMeshPath, currentGlb);
      let finalProjectPath: string | undefined;
      if (currentProject) {
        finalProjectPath = maybeFinalProjectPath;
        await writeFile(finalProjectPath, JSON.stringify(currentProject, null, 2), 'utf8');
      }
      await writeFile(finalEvalPath, JSON.stringify(currentEvaluation, null, 2), 'utf8');
      const report: ImproveReport = {
        format: IMPROVE_FORMAT,
        ok: finalOk,
        stopReason: reason,
        criteriaId: loadedCriteria.criteria.id,
        criteriaSha256: loadedCriteria.canonicalSha256,
        maxIterations,
        stallLimit,
        initialEvaluation,
        finalEvaluation: currentEvaluation,
        iterations,
        finalMeshPath,
        ...(finalProjectPath ? { finalProjectPath } : {}),
        ...(err ? { error: err } : {}),
      };
      await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
      return report;
    };

    try {
      await assertCriteriaUnchanged(loadedCriteria);
    } catch (error) {
      return await finalizeOutputs(false, 'criteria-mutated', {
        code: 'CRITERIA_MUTATED',
        message: error instanceof Error ? error.message : String(error),
      });
    }

    if (initialEvaluation.ok) {
      return await finalizeOutputs(true, 'all-passed');
    }

    let stallCount = 0;

    for (let i = 1; i <= maxIterations; i++) {
      try {
        await assertCriteriaUnchanged(loadedCriteria);
      } catch (error) {
        stopReason = 'criteria-mutated';
        reportError = {
          code: 'CRITERIA_MUTATED',
          message: error instanceof Error ? error.message : String(error),
        };
        break;
      }

      const iterTag = `iter-${String(i).padStart(2, '0')}`;
      const iterDir = join(outDir, iterTag);
      const workDir = join(iterDir, 'work');
      await mkdir(iterDir, { recursive: true });
      await mkdir(workDir, { recursive: true });

      const ctx: ImproveContext = {
        iteration: i,
        criteria: loadedCriteria.criteria,
        evaluation: currentEvaluation,
        ...(currentProject ? { project: deepFreeze(structuredClone(currentProject)) } : {}),
        glbPath: prevGlbPath,
        workDir,
        history: iterations,
      };

      let step: ImproveStepResult;
      try {
        step = await improver(ctx);
      } catch (error) {
        try {
          await assertCriteriaUnchanged(loadedCriteria);
        } catch (mutErr) {
          stopReason = 'criteria-mutated';
          reportError = {
            code: 'CRITERIA_MUTATED',
            message: mutErr instanceof Error ? mutErr.message : String(mutErr),
          };
          break;
        }
        const details = errorDetails(error);
        stopReason = 'unrecoverable';
        reportError = { code: details.code, message: details.message };
        break;
      }

      try {
        await assertCriteriaUnchanged(loadedCriteria);
      } catch (error) {
        stopReason = 'criteria-mutated';
        reportError = {
          code: 'CRITERIA_MUTATED',
          message: error instanceof Error ? error.message : String(error),
        };
        break;
      }

      if (step.kind === 'abort') {
        stopReason = 'unrecoverable';
        reportError = {
          code: extractAbortCode(step.reason),
          message: step.reason,
        };
        break;
      }

      const beforeSha256 = currentEvaluation.meshSha256;
      let nextProject: Project | undefined = currentProject;
      let nextGlb: Uint8Array;
      let operationsApplied = 0;

      try {
        if (step.kind === 'operations') {
          if (!currentProject) {
            throw Object.assign(
              new Error('Improver returned operations, but the improvement loop has no Project backing'),
              { code: 'UNRECOVERABLE_STEP' },
            );
          }
          operationsApplied = step.operations.length;
          const planned = planOperations(currentProject, step.operations);
          nextProject = planned.project;
          if (workspace) {
            const tx = workspace.transact(editor => {
              editor.replace(planned.project);
            }, expectedRevision);
            expectedRevision = tx.revision;
            nextProject = tx.project;
          }
          nextGlb = await exportGLB(nextProject);
        } else if (step.kind === 'project') {
          const validated = validateProject(structuredClone(step.project));
          if (workspace) {
            const tx = workspace.transact(editor => {
              editor.replace(validated);
            }, expectedRevision);
            expectedRevision = tx.revision;
            nextProject = tx.project;
          } else {
            nextProject = validated;
          }
          nextGlb = await exportGLB(nextProject);
        } else {
          // step.kind === 'glb'
          if (typeof step.glb === 'string') {
            const glbFilePath = isAbsolute(step.glb) ? step.glb : resolve(workDir, step.glb);
            nextGlb = new Uint8Array(await readFile(glbFilePath));
          } else {
            nextGlb = new Uint8Array(step.glb);
          }
          readGLB(nextGlb);
          nextProject = undefined;
        }
      } catch (error) {
        const details = errorDetails(error);
        stopReason = 'unrecoverable';
        reportError = { code: details.code, message: details.message };
        break;
      }

      const nextGlbPath = join(iterDir, 'model.glb');
      await writeFile(nextGlbPath, nextGlb);
      const nextEvaluation = await evaluateMesh(nextGlb, loadedCriteria, {
        ...options.evaluateOptions,
        ...(nextProject ? { project: nextProject } : {}),
      });
      await writeFile(join(iterDir, 'evaluation.json'), JSON.stringify(nextEvaluation, null, 2), 'utf8');

      currentProject = nextProject;
      currentGlb = nextGlb;
      prevGlbPath = nextGlbPath;

      const afterSha256 = nextEvaluation.meshSha256;
      const delta = computeDelta(currentEvaluation, nextEvaluation);
      const progress = hasMetricProgress(
        currentEvaluation,
        nextEvaluation,
        delta,
        beforeSha256,
        afterSha256,
        criteriaById,
      );

      currentEvaluation = nextEvaluation;
      iterations.push({
        iteration: i,
        targetedCriteria: step.targetedCriteria,
        improveSummary: step.summary,
        operationsApplied,
        beforeSha256,
        afterSha256,
        delta,
        evaluation: nextEvaluation,
      });

      // Strict stopping condition check order:
      if (nextEvaluation.ok) {
        stopReason = 'all-passed';
        break;
      }
      if (!progress) {
        stallCount++;
      } else {
        stallCount = 0;
      }
      if (stallCount >= stallLimit || (afterSha256 === beforeSha256 && operationsApplied === 0)) {
        stopReason = 'stalled';
        break;
      }
      if (i >= maxIterations) {
        stopReason = 'max-iterations';
        break;
      }
    }

    const ok = stopReason === 'all-passed' && currentEvaluation.ok;
    return await finalizeOutputs(ok, stopReason, reportError);
  } finally {
    workspace?.close();
  }
}
