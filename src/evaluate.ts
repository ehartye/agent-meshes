import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { Box3, Color, Matrix4, Mesh, Vector3, type Object3D } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { z } from 'zod';
import { browserLaunchOptions } from './browser.ts';
import { clipReport } from './clip-report.ts';
import type { Project } from './core/types.ts';
import {
  canonicalCriteriaHash,
  parseCriteria,
  type BoundsPivotCriterion,
  type ClipQualityCriterion,
  type CriteriaDefinition,
  type CriterionCategory,
  type CriterionDefinition,
  type CriterionSeverity,
  type EnclosureClearanceCriterion,
  type FaceContractCriterion,
  type GarmentPenetrationCriterion,
  type GeometryBudgetCriterion,
  type GltfValidCriterion,
  type GroundContactCriterion,
  type LoadedCriteria,
  type MaterialStyleCriterion,
  type PartConnectivityCriterion,
  type PoseDeformationCriterion,
  type ProportionsCriterion,
  type RenderFramingCriterion,
  type RenderPartVisibilityCriterion,
  type RequiredNodesCriterion,
  type SilhouetteContinuityCriterion,
  type VisualRubricCriterion,
} from './criteria.ts';
import { verifyEnclosures } from './enclosure.ts';
import { exportGLB, verifyGLB } from './export.ts';
import { verifyFaceContract } from './face-contract.ts';
import { checkGarments } from './garment-check.ts';
import { auditGeometryBudget } from './geometry-budget.ts';
import { boundsOf, checkLimits, clipStats, type Vec3 } from './glb-limits.ts';
import { readAccessor, readGLB, sceneGraph, triangles, type GLTFDocument, type GLTFMaterial } from './gltf-read.ts';
import { viewerScript } from './preview-html.ts';
import { lintProject } from './project-lint.ts';
import { createPuppet } from './render/puppet.ts';
import { lintSilhouette, silhouette } from './silhouette.ts';
import { checkDetached } from './verify-detached.ts';
import type { ViewName, ViewSpec } from './web/views.ts';

export const EVALUATION_FORMAT = 'agent-meshes/evaluation/1' as const;

export interface CriterionFinding {
  code: string;
  message: string;
  target?: string;
  actual?: unknown;
  expected?: unknown;
  hint?: string;
}

export interface CriterionResult {
  id: string;
  name: string;
  category: CriterionCategory;
  type: CriterionDefinition['type'];
  severity: CriterionSeverity;
  status: 'pass' | 'fail';
  ok: boolean;
  durationMs: number;
  measured: Record<string, unknown>;
  expected: Record<string, unknown>;
  findings: CriterionFinding[];
  remediationHint?: string;
}

export interface EvaluationReport {
  format: typeof EVALUATION_FORMAT;
  ok: boolean;
  criteriaId: string;
  criteriaName: string;
  criteriaSha256: string;
  meshSha256: string;
  evaluatedAt: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    requiredFailed: number;
    advisoryFailed: number;
    byCategory: Record<CriterionCategory, { total: number; passed: number; failed: number }>;
  };
  results: CriterionResult[];
  failingIds: string[];
  renders?: Record<string, { path?: string; width: number; height: number; sha256: string }>;
}

export interface VisualInspectionEntry {
  status: 'pass' | 'fail';
  findings?: CriterionFinding[];
  notes?: string;
  measured?: Record<string, unknown>;
}

export type VisualInspectionMap = Record<string, VisualInspectionEntry>;

export interface VisualJudgeContext {
  criterion: Extract<CriterionDefinition, { type: 'visual-rubric' }>;
  renders: ReadonlyArray<{ view: ViewName; png: Uint8Array }>;
  glbSha256: string;
}

export type VisualJudge = (context: VisualJudgeContext) => Promise<VisualInspectionEntry>;

export interface EvaluateOptions {
  project?: Project;
  inspections?: VisualInspectionMap;
  visualJudge?: VisualJudge;
  renderDir?: string;
  timeoutMs?: number;
}

const criterionFindingSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  target: z.string().optional(),
  actual: z.unknown().optional(),
  expected: z.unknown().optional(),
  hint: z.string().optional(),
}).strict();

const visualInspectionEntrySchema = z.object({
  status: z.enum(['pass', 'fail']),
  findings: z.array(criterionFindingSchema).optional(),
  notes: z.string().optional(),
  measured: z.record(z.string(), z.unknown()).optional(),
}).strict();

const inspectionWrapperSchema = z.object({
  inspections: z.record(z.string().min(1), visualInspectionEntrySchema),
}).strict();

const inspectionDirectSchema = z.record(z.string().min(1), visualInspectionEntrySchema);

export const inspectionFileSchema = z.union([inspectionWrapperSchema, inspectionDirectSchema]);

export function parseInspectionFile(input: unknown): VisualInspectionMap {
  const parsed = inspectionFileSchema.safeParse(input);
  if (!parsed.success) {
    throw Object.assign(
      new Error(`Invalid inspection file: ${parsed.error.issues.map(i => i.message).join('; ')}`),
      { code: 'VALIDATION_ERROR', issues: parsed.error.issues },
    );
  }
  const rawMap: VisualInspectionMap = 'inspections' in parsed.data && isWrappedInspections(parsed.data)
    ? parsed.data.inspections
    : (parsed.data as VisualInspectionMap);

  const normalized: VisualInspectionMap = {};
  for (const [id, entry] of Object.entries(rawMap)) {
    if (entry.status === 'fail' && (!entry.findings || entry.findings.length === 0)) {
      normalized[id] = {
        ...entry,
        findings: [{
          code: 'VISUAL_INSPECTION_FAILED',
          message: entry.notes?.trim() || `Visual inspection failed for criterion "${id}"`,
          target: id,
        }],
      };
    } else {
      normalized[id] = entry;
    }
  }
  return normalized;
}

function isWrappedInspections(value: unknown): value is { inspections: VisualInspectionMap } {
  if (!value || typeof value !== 'object' || !('inspections' in value)) return false;
  const inner = (value as Record<string, unknown>).inspections;
  return Boolean(inner && typeof inner === 'object' && !('status' in inner && typeof (inner as Record<string, unknown>).status === 'string'));
}

function isLoadedCriteria(value: CriteriaDefinition | LoadedCriteria): value is LoadedCriteria {
  return 'criteria' in value && 'canonicalSha256' in value && 'rawSha256' in value;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function errorCodeOf(error: unknown, fallback: string): string {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  return fallback;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Strips embedded images/textures/samplers/material-extensions so Node GLTFLoader never calls browser image decoders. */
function geometryOnly(bytes: Uint8Array): ArrayBuffer {
  const { json, bin } = readGLB(bytes) as { json: Record<string, unknown> & { materials?: { name?: string }[] }; bin?: Uint8Array };
  delete json.images;
  delete json.textures;
  delete json.samplers;
  if (json.materials) json.materials = json.materials.map(material => ({ ...(material.name ? { name: material.name } : {}) }));
  for (const key of ['extensionsUsed', 'extensionsRequired'] as const) {
    const list = json[key] as string[] | undefined;
    if (list) json[key] = list.filter(name => !/^KHR_(materials|texture)_/.test(name));
  }
  const text = new TextEncoder().encode(JSON.stringify(json));
  const pad = (n: number) => (4 - (n % 4)) % 4;
  const jsonLength = text.length + pad(text.length);
  const binLength = bin ? bin.length + pad(bin.length) : 0;
  const total = 12 + 8 + jsonLength + (bin ? 8 + binLength : 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(text, 20);
  out.fill(0x20, 20 + text.length, 20 + jsonLength);
  if (bin) {
    const at = 20 + jsonLength;
    view.setUint32(at, binLength, true);
    view.setUint32(at + 4, 0x004e4942, true);
    out.set(bin, at + 8);
  }
  return out.buffer;
}

interface PartBounds {
  min: Vec3;
  max: Vec3;
  size: Vec3;
}

function collectPartBounds(doc: GLTFDocument): Map<string, PartBounds> {
  const { world } = sceneGraph(doc.json);
  const identity = new Matrix4();
  const v = new Vector3();
  const map = new Map<string, PartBounds>();
  for (const [index, matrix] of world) {
    const node = doc.json.nodes?.[index];
    if (!node || node.mesh === undefined) continue;
    const mesh = doc.json.meshes?.[node.mesh];
    if (!mesh) continue;
    const partName = node.name || mesh.name || `node ${index}`;
    const m = node.skin !== undefined ? identity : matrix;
    const min: Vec3 = [Infinity, Infinity, Infinity];
    const max: Vec3 = [-Infinity, -Infinity, -Infinity];
    let count = 0;
    for (const primitive of mesh.primitives) {
      if (![4, 5, 6].includes(primitive.mode ?? 4)) continue;
      if (primitive.extensions?.KHR_draco_mesh_compression) throw new Error('Draco-compressed geometry needs decoding');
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
    const existing = map.get(partName);
    if (existing) {
      for (let k = 0; k < 3; k++) {
        existing.min[k] = Math.min(existing.min[k], min[k]);
        existing.max[k] = Math.max(existing.max[k], max[k]);
        existing.size[k] = existing.max[k] - existing.min[k];
      }
    } else {
      map.set(partName, {
        min,
        max,
        size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
      });
    }
  }
  return map;
}

function mirrorCounterpartName(name: string): string | null {
  const swapLeft = (tok: string) => (tok === 'LEFT' ? 'RIGHT' : tok[0] === 'L' ? 'Right' : 'right');
  const swapRight = (tok: string) => (tok === 'RIGHT' ? 'LEFT' : tok[0] === 'R' ? 'Left' : 'left');
  const tokenReplacers: Array<[RegExp, (...groups: string[]) => string]> = [
    [/^(.*?)([_.-])(left)([_.-].*|$)$/i, (_m, a, sep, tok, b) => `${a}${sep}${swapLeft(tok)}${b}`],
    [/^(.*?)([_.-])(right)([_.-].*|$)$/i, (_m, a, sep, tok, b) => `${a}${sep}${swapRight(tok)}${b}`],
    [/^(left)([_.-].*)$/i, (_m, tok, rest) => `${swapLeft(tok)}${rest}`],
    [/^(right)([_.-].*)$/i, (_m, tok, rest) => `${swapRight(tok)}${rest}`],
    [/^(Left|LEFT)([A-Z].*)$/, (_m, tok, rest) => `${swapLeft(tok)}${rest}`],
    [/^(Right|RIGHT)([A-Z].*)$/, (_m, tok, rest) => `${swapRight(tok)}${rest}`],
    [/^(.*?)([_.-])([LR])([_.-].*|$)$/, (_m, a, sep, tok, b) => `${a}${sep}${tok === 'L' ? 'R' : 'L'}${b}`],
    [/^([LR])([_.-].+)$/, (_m, tok, rest) => `${tok === 'L' ? 'R' : 'L'}${rest}`],
    [/^(.+?)(Left|Right)$/, (_m, a, tok) => `${a}${tok === 'Left' ? 'Right' : 'Left'}`],
    [/^(.+?)(LEFT|RIGHT)$/, (_m, a, tok) => `${a}${tok === 'LEFT' ? 'RIGHT' : 'LEFT'}`],
  ];
  for (const [re, fn] of tokenReplacers) {
    if (re.test(name)) {
      return name.replace(re, fn);
    }
  }
  return null;
}

function drawnMeshCount(doc: GLTFDocument): number {
  const meshes = new Set<number>();
  for (const index of sceneGraph(doc.json).world.keys()) {
    const mesh = doc.json.nodes?.[index]?.mesh;
    if (mesh !== undefined) meshes.add(mesh);
  }
  return meshes.size;
}

function allSceneMeshes(root: Object3D): Mesh[] {
  const meshes: Mesh[] = [];
  root.traverse(obj => {
    if (obj instanceof Mesh && !obj.userData.outline) meshes.push(obj);
  });
  return meshes;
}

function meshesForPart(root: Object3D, partName: string): Mesh[] {
  const meshes: Mesh[] = [];
  root.traverse(obj => {
    if (obj.name !== partName) return;
    if (obj instanceof Mesh) {
      if (!obj.userData.outline) meshes.push(obj);
    } else {
      obj.traverse(child => {
        if (child instanceof Mesh && !child.userData.outline) meshes.push(child);
      });
    }
  });
  return meshes;
}

function collectWorldVertices(mesh: Mesh): Float64Array {
  const posAttr = mesh.geometry.getAttribute('position');
  const out = new Float64Array(posAttr.count * 3);
  const v = new Vector3();
  for (let i = 0; i < posAttr.count; i++) {
    mesh.getVertexPosition(i, v).applyMatrix4(mesh.matrixWorld);
    out[i * 3] = v.x;
    out[i * 3 + 1] = v.y;
    out[i * 3 + 2] = v.z;
  }
  return out;
}

function computeTriangleNormals(positions: Float64Array, indexArray: Uint32Array): Float64Array {
  const triCount = Math.floor(indexArray.length / 3);
  const normals = new Float64Array(triCount * 3);
  for (let t = 0; t < triCount; t++) {
    const a = indexArray[t * 3] * 3;
    const b = indexArray[t * 3 + 1] * 3;
    const c = indexArray[t * 3 + 2] * 3;
    const abx = positions[b] - positions[a];
    const aby = positions[b + 1] - positions[a + 1];
    const abz = positions[b + 2] - positions[a + 2];
    const acx = positions[c] - positions[a];
    const acy = positions[c + 1] - positions[a + 1];
    const acz = positions[c + 2] - positions[a + 2];
    normals[t * 3] = aby * acz - abz * acy;
    normals[t * 3 + 1] = abz * acx - abx * acz;
    normals[t * 3 + 2] = abx * acy - aby * acx;
  }
  return normals;
}

function triangleIndicesOfMesh(mesh: Mesh): Uint32Array {
  const posAttr = mesh.geometry.getAttribute('position');
  const idx = mesh.geometry.getIndex();
  if (idx) return Uint32Array.from(idx.array);
  return Uint32Array.from({ length: posAttr.count }, (_, i) => i);
}

interface BrowserSession {
  browser: Browser;
  page: Page;
  tempDir: string;
  pageErrors: string[];
  consoleErrors: string[];
}

async function createBrowserSession(timeoutMs?: number): Promise<BrowserSession> {
  const tempDir = await mkdtemp(join(tmpdir(), 'agent-meshes-eval-'));
  let browser: Browser | undefined;
  try {
    const script = await viewerScript();
    await writeFile(join(tempDir, 'viewer.js'), script, 'utf8');
    await writeFile(
      join(tempDir, 'viewer.html'),
      '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden}#stage{width:100vw;height:100vh}</style><div id="stage"></div><script src="viewer.js"></script>',
      'utf8',
    );
    browser = await chromium.launch({ headless: true, ...browserLaunchOptions() });
    const page = await browser.newPage({ viewport: { width: 320, height: 320 }, offline: true });
    if (timeoutMs !== undefined) page.setDefaultTimeout(timeoutMs);
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto(pathToFileURL(join(tempDir, 'viewer.html')).href);
    return { browser, page, tempDir, pageErrors, consoleErrors };
  } catch (error) {
    await browser?.close();
    await rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function saveRenderArtifact(
  renderDir: string | undefined,
  renders: Record<string, { path?: string; width: number; height: number; sha256: string }>,
  key: string,
  pngBytes: Uint8Array,
  width: number,
  height: number,
): Promise<void> {
  const hash = sha256Hex(pngBytes);
  if (renderDir) {
    await mkdir(renderDir, { recursive: true });
    const safeName = `${key.replace(/[^a-z0-9_.-]+/gi, '_')}.png`;
    const filePath = join(renderDir, safeName);
    await writeFile(filePath, pngBytes);
    renders[key] = { path: filePath, width, height, sha256: hash };
  } else {
    renders[key] = { width, height, sha256: hash };
  }
}

function decodeDataUrlPng(dataUrl: string): Uint8Array {
  const comma = dataUrl.indexOf(',');
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

async function evalGltfValid(glbBytes: Uint8Array, criterion: GltfValidCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const verification = await verifyGLB(
    glbBytes,
    criterion.target ? { target: criterion.target, renderVertexBudget: criterion.renderVertexBudget } : undefined,
  );
  const findings: CriterionFinding[] = [];
  if (verification.errors > 0) {
    const errors = (verification.issues.messages as Array<{ severity?: number; code?: string; message?: string; pointer?: string }>)
      .filter(m => m.severity === 0);
    for (const err of errors) {
      findings.push({
        code: err.code || 'GLTF_VALIDATION_ERROR',
        message: err.message || 'glTF validation error',
        ...(err.pointer ? { target: err.pointer } : {}),
      });
    }
    if (findings.length === 0) {
      findings.push({
        code: 'GLTF_VALIDATION_ERROR',
        message: `glTF validator reported ${verification.errors} error(s)`,
        actual: verification.errors,
        expected: 0,
      });
    }
  }
  if (criterion.maxWarnings !== undefined && verification.warnings > criterion.maxWarnings) {
    findings.push({
      code: 'GLTF_WARNINGS_EXCEEDED',
      message: `glTF validator reported ${verification.warnings} warning(s), exceeding maxWarnings (${criterion.maxWarnings})`,
      actual: verification.warnings,
      expected: criterion.maxWarnings,
    });
  }
  if (criterion.forbidBudgetWarnings && verification.geometryBudget?.warnings.length) {
    for (const w of verification.geometryBudget.warnings) {
      findings.push({
        code: w.code,
        message: w.message,
        target: String(w.mesh),
      });
    }
  }
  return {
    findings,
    measured: {
      errors: verification.errors,
      warnings: verification.warnings,
      ...(verification.geometryBudget ? { geometryBudget: verification.geometryBudget } : {}),
    },
    expected: {
      errors: 0,
      ...(criterion.maxWarnings !== undefined ? { maxWarnings: criterion.maxWarnings } : {}),
      ...(criterion.target ? { target: criterion.target, renderVertexBudget: verification.geometryBudget?.renderVertexBudget } : {}),
      ...(criterion.forbidBudgetWarnings ? { forbidBudgetWarnings: true } : {}),
    },
  };
}

function evalGeometryBudget(glbBytes: Uint8Array, doc: GLTFDocument, criterion: GeometryBudgetCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const meshes = drawnMeshCount(doc);
  const findings: CriterionFinding[] = [];
  const limitsInput = {
    ...(criterion.maxTriangles !== undefined ? { maxTriangles: criterion.maxTriangles } : {}),
    ...(criterion.maxMaterials !== undefined ? { maxMaterials: criterion.maxMaterials } : {}),
    ...(criterion.maxClips !== undefined ? { maxClips: criterion.maxClips } : {}),
    ...(criterion.maxTracks !== undefined ? { maxTracks: criterion.maxTracks } : {}),
    ...(criterion.maxKeys !== undefined ? { maxKeys: criterion.maxKeys } : {}),
  };
  const expected: Record<string, unknown> = {
    ...limitsInput,
    ...(criterion.maxMeshes !== undefined ? { maxMeshes: criterion.maxMeshes } : {}),
  };
  try {
    const report = checkLimits(glbBytes, limitsInput);
    for (const check of report.checks) {
      if (!check.ok) {
        findings.push({
          code: 'GEOMETRY_BUDGET_EXCEEDED',
          target: check.name,
          actual: check.actual,
          expected: check.expected,
          message: check.message,
        });
      }
    }
    if (criterion.maxMeshes !== undefined && meshes > criterion.maxMeshes) {
      findings.push({
        code: 'GEOMETRY_BUDGET_EXCEEDED',
        target: 'maxMeshes',
        actual: meshes,
        expected: criterion.maxMeshes,
        message: `${meshes} meshes exceed the budget of ${criterion.maxMeshes}`,
      });
    }
    const clips = clipStats(doc);
    return {
      findings,
      measured: {
        triangles: report.triangles,
        materials: report.materials,
        meshes,
        clips: clips.length,
        maxTracks: Math.max(0, ...clips.map(c => c.tracks)),
        maxKeys: Math.max(0, ...clips.flatMap(c => c.trackKeys.map(t => t.keys))),
      },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'GEOMETRY_BUDGET_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: { meshes }, expected };
  }
}

function evalBoundsPivot(glbBytes: Uint8Array, criterion: BoundsPivotCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const tolerance = criterion.tolerance ?? 0.001;
  const expected: Record<string, unknown> = {
    tolerance,
    ...(criterion.expectPivot !== undefined ? { expectPivot: criterion.expectPivot } : {}),
    ...(criterion.expectHeight !== undefined ? { expectHeight: criterion.expectHeight } : {}),
    ...(criterion.expectSize !== undefined ? { expectSize: criterion.expectSize } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    const report = checkLimits(glbBytes, {
      ...(criterion.expectPivot !== undefined ? { expectPivot: criterion.expectPivot } : {}),
      ...(criterion.expectHeight !== undefined ? { expectHeight: criterion.expectHeight } : {}),
      tolerance,
    });
    for (const check of report.checks) {
      if (!check.ok) {
        findings.push({
          code: check.name === 'expectPivot' ? 'PIVOT_MISMATCH' : 'HEIGHT_MISMATCH',
          target: check.name,
          actual: check.actual,
          expected: check.expected,
          message: check.message,
        });
      }
    }
    if (criterion.expectSize !== undefined) {
      const actual = report.bounds.size;
      const [ex, ey, ez] = criterion.expectSize;
      const diffs = [Math.abs(actual[0] - ex), Math.abs(actual[1] - ey), Math.abs(actual[2] - ez)];
      if (diffs.some(d => d > tolerance)) {
        findings.push({
          code: 'BOUNDS_SIZE_MISMATCH',
          target: 'expectSize',
          actual,
          expected: criterion.expectSize,
          message: `Bounds size [${actual.map(v => v.toFixed(4)).join(', ')}] does not match expected [${criterion.expectSize.join(', ')}] within ±${tolerance} m`,
        });
      }
    }
    return { findings, measured: { bounds: report.bounds }, expected };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'BOUNDS_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

function evalPartConnectivity(doc: GLTFDocument, criterion: PartConnectivityCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const maxGap = criterion.maxGap ?? 0.01;
  const allowAnimatedSkip = criterion.allowAnimatedSkip ?? false;
  const expected: Record<string, unknown> = {
    maxGap,
    allowAnimatedSkip,
    ...(criterion.allowDetached ? { allowDetached: criterion.allowDetached } : {}),
  };
  const report = checkDetached(doc, { tolerance: maxGap, allow: criterion.allowDetached });
  const findings: CriterionFinding[] = [];
  const json = doc.json as GLTFDocument['json'] & { animations?: unknown[] };
  const isAnimatedOrSkinned = Boolean(json.skins?.length || json.animations?.length);

  if (report.skipped) {
    const unreadable = report.skipped.startsWith('geometry could not be read:');
    if (unreadable || !allowAnimatedSkip || !isAnimatedOrSkinned) {
      findings.push({
        code: 'CONNECTIVITY_NOT_EVALUATED',
        message: report.skipped,
        hint: unreadable
          ? 'Ensure GLB geometry uses standard uncompressed accessors'
          : 'Set allowAnimatedSkip: true if skinned/animated rest-pose gaps are intentional',
      });
    }
  } else if (report.parts === 0) {
    findings.push({
      code: 'NO_GEOMETRY',
      message: 'GLB has no mesh parts to evaluate connectivity',
    });
  } else if (!report.ok) {
    for (const f of report.findings) {
      findings.push({
        code: f.code,
        target: f.parts.join(', '),
        actual: f.gap,
        expected: maxGap,
        message: f.message,
        hint: `Move ${f.parts.join(', ')} toward ${f.nearest} so surface gap <= ${maxGap} m`,
      });
    }
  }
  return {
    findings,
    measured: {
      parts: report.parts,
      groups: report.groups,
      skipped: report.skipped ?? null,
      findings: report.findings,
    },
    expected,
  };
}

function evalSilhouetteContinuity(glbBytes: Uint8Array, criterion: SilhouetteContinuityCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const axis = criterion.axis ?? 'y';
  const bins = criterion.bins ?? 100;
  const tolerance = criterion.tolerance ?? 0.001;
  const expected: Record<string, unknown> = {
    axis,
    bins,
    tolerance,
    ...(criterion.center ? { center: criterion.center } : {}),
    ...(criterion.allow ? { allow: criterion.allow } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    const profile = silhouette(glbBytes, { axis, bins, center: criterion.center });
    const notches = lintSilhouette(profile, { allow: criterion.allow, tolerance });
    for (const notch of notches) {
      findings.push({
        code: 'SILHOUETTE_NOTCH',
        actual: { y: notch.y, radius: notch.radius, depth: notch.depth },
        expected: { allow: criterion.allow ?? [], tolerance },
        message: notch.message,
      });
    }
    return {
      findings,
      measured: { axis: profile.axis, min: profile.min, max: profile.max, notches },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'SILHOUETTE_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

function evalRequiredNodes(doc: GLTFDocument, criterion: RequiredNodesCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const graph = sceneGraph(doc.json);
  const skinJoints = new Set<number>();
  for (const skin of doc.json.skins ?? []) {
    for (const joint of skin.joints) skinJoints.add(joint);
  }
  const nodesByName = new Map<string, Array<{ index: number; kind: 'mesh' | 'group' | 'bone'; world: Matrix4 }>>();
  for (const [index, world] of graph.world) {
    const node = doc.json.nodes?.[index];
    if (!node?.name) continue;
    const kind: 'mesh' | 'group' | 'bone' = node.mesh !== undefined ? 'mesh' : skinJoints.has(index) ? 'bone' : 'group';
    nodesByName.set(node.name, [...(nodesByName.get(node.name) ?? []), { index, kind, world }]);
  }

  const findings: CriterionFinding[] = [];
  const resolved: Record<string, unknown> = {};
  const v = new Vector3();

  for (const req of criterion.nodes) {
    const candidates = nodesByName.get(req.name) ?? [];
    if (candidates.length === 0) {
      findings.push({
        code: 'NODE_NOT_FOUND',
        target: req.name,
        expected: req.kind ?? 'any',
        message: `Required node "${req.name}" was not found in the default scene`,
      });
      continue;
    }
    const desiredKind = req.kind ?? 'any';
    const matching = desiredKind === 'any' ? candidates : candidates.filter(c => c.kind === desiredKind);
    if (matching.length === 0) {
      findings.push({
        code: 'NODE_KIND_MISMATCH',
        target: req.name,
        actual: candidates.map(c => c.kind),
        expected: desiredKind,
        message: `Node "${req.name}" exists with kind ${candidates.map(c => c.kind).join('/')}, expected "${desiredKind}"`,
      });
      continue;
    }
    const chosen = matching[0];
    v.setFromMatrixPosition(chosen.world);
    const actualPos: Vec3 = [v.x, v.y, v.z];
    resolved[req.name] = { kind: chosen.kind, position: actualPos };
    if (req.position !== undefined) {
      const tol = req.tolerance ?? 0.001;
      const dist = Math.hypot(actualPos[0] - req.position[0], actualPos[1] - req.position[1], actualPos[2] - req.position[2]);
      if (dist > tol) {
        findings.push({
          code: 'NODE_POSITION_MISMATCH',
          target: req.name,
          actual: actualPos,
          expected: req.position,
          message: `Node "${req.name}" world position [${actualPos.map(x => x.toFixed(4)).join(', ')}] is ${dist.toFixed(4)} m from expected [${req.position.join(', ')}] (tolerance ${tol} m)`,
        });
      }
    }
  }
  return {
    findings,
    measured: { nodes: resolved },
    expected: { nodes: criterion.nodes },
  };
}

async function evalEnclosureClearance(glbBytes: Uint8Array, criterion: EnclosureClearanceCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const requireDeclared = criterion.requireDeclared ?? true;
  const expected = { requireDeclared };
  const findings: CriterionFinding[] = [];
  try {
    const report = await verifyEnclosures(glbBytes);
    if (report.enclosures.length === 0) {
      if (requireDeclared) {
        findings.push({
          code: 'NO_ENCLOSURES_DECLARED',
          message: 'GLB declares no extras.encloses metadata and requireDeclared is true',
        });
      }
      return { findings, measured: { enclosures: 0 }, expected };
    }
    if (!report.ok) {
      for (const enc of report.enclosures) {
        for (const prob of enc.problems) {
          findings.push({
            code: 'ENCLOSURE_CLEARANCE_FAILED',
            target: enc.enclosure,
            actual: enc.closest,
            expected: { clearance: enc.clearance, maxClearance: enc.maxClearance },
            message: `${enc.enclosure}: ${prob}`,
          });
        }
      }
    }
    return {
      findings,
      measured: { enclosures: report.enclosures.length, details: report.enclosures },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'ENCLOSURE_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

async function evalGroundContact(glbBytes: Uint8Array, doc: GLTFDocument, criterion: GroundContactCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const floorY = criterion.floorY ?? 0;
  const tolerance = criterion.tolerance ?? 0.01;
  const expected: Record<string, unknown> = {
    floorY,
    tolerance,
    ...(criterion.clip !== undefined ? { clip: criterion.clip, sampleTime: criterion.sampleTime ?? 0 } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    let yMin: number;
    if (criterion.clip !== undefined) {
      const gltf = await new GLTFLoader().parseAsync(geometryOnly(glbBytes), '');
      const puppet = createPuppet(gltf);
      if (!puppet.clips.includes(criterion.clip)) {
        findings.push({
          code: 'CLIP_NOT_FOUND',
          target: criterion.clip,
          actual: puppet.clips,
          expected: criterion.clip,
          message: `Clip "${criterion.clip}" not found in GLB (clips: ${puppet.clips.join(', ') || 'none'})`,
        });
        return { findings, measured: { clips: puppet.clips }, expected };
      }
      puppet.play(criterion.clip);
      puppet.pause();
      const requested = criterion.sampleTime ?? 0;
      const t = puppet.duration > 0 && requested >= puppet.duration
        ? Math.max(0, puppet.duration - 1e-7)
        : requested;
      puppet.seek(t);
      const box = puppet.bounds();
      if (box.isEmpty()) {
        findings.push({ code: 'NO_GEOMETRY', message: 'GLB has no visible triangles to measure ground contact' });
        return { findings, measured: {}, expected };
      }
      yMin = box.min.y;
    } else {
      const bounds = boundsOf(doc);
      yMin = bounds.yMin;
    }
    const delta = Math.abs(yMin - floorY);
    if (delta > tolerance) {
      findings.push({
        code: 'GROUND_CONTACT_MISMATCH',
        actual: yMin,
        expected: floorY,
        message: `Lowest point yMin is ${yMin.toFixed(5)} m, expected ${floorY} m within ±${tolerance} m (offset ${delta.toFixed(5)} m)`,
        hint: `Translate model vertically by ${(floorY - yMin).toFixed(5)} m`,
      });
    }
    return { findings, measured: { yMin, delta }, expected };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'GROUND_CONTACT_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

function evalProportions(doc: GLTFDocument, criterion: ProportionsCriterion): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const expected: Record<string, unknown> = {
    ...(criterion.widthToHeight ? { widthToHeight: criterion.widthToHeight } : {}),
    ...(criterion.depthToHeight ? { depthToHeight: criterion.depthToHeight } : {}),
    ...(criterion.symmetryX ? { symmetryX: criterion.symmetryX } : {}),
    ...(criterion.partRatios ? { partRatios: criterion.partRatios } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    const bounds = boundsOf(doc);
    const [width, height, depth] = bounds.size;
    const widthToHeight = height > 1e-9 ? width / height : null;
    const depthToHeight = height > 1e-9 ? depth / height : null;

    if (criterion.widthToHeight) {
      if (widthToHeight === null) {
        findings.push({ code: 'DEGENERATE_HEIGHT', target: 'widthToHeight', actual: height, message: 'Model height is near zero; cannot compute widthToHeight ratio' });
      } else if (widthToHeight < criterion.widthToHeight[0] || widthToHeight > criterion.widthToHeight[1]) {
        findings.push({
          code: 'PROPORTION_OUT_OF_RANGE',
          target: 'widthToHeight',
          actual: widthToHeight,
          expected: criterion.widthToHeight,
          message: `widthToHeight ratio is ${widthToHeight.toFixed(4)}, expected within [${criterion.widthToHeight[0]}, ${criterion.widthToHeight[1]}]`,
        });
      }
    }
    if (criterion.depthToHeight) {
      if (depthToHeight === null) {
        findings.push({ code: 'DEGENERATE_HEIGHT', target: 'depthToHeight', actual: height, message: 'Model height is near zero; cannot compute depthToHeight ratio' });
      } else if (depthToHeight < criterion.depthToHeight[0] || depthToHeight > criterion.depthToHeight[1]) {
        findings.push({
          code: 'PROPORTION_OUT_OF_RANGE',
          target: 'depthToHeight',
          actual: depthToHeight,
          expected: criterion.depthToHeight,
          message: `depthToHeight ratio is ${depthToHeight.toFixed(4)}, expected within [${criterion.depthToHeight[0]}, ${criterion.depthToHeight[1]}]`,
        });
      }
    }

    const parts = criterion.symmetryX || criterion.partRatios ? collectPartBounds(doc) : undefined;

    if (criterion.symmetryX && parts) {
      const tol = criterion.symmetryX.tolerance ?? 0.01;
      const ignore = new Set(criterion.symmetryX.ignoreParts ?? []);
      let unionMinX = Infinity;
      let unionMaxX = -Infinity;
      let includedCount = 0;
      for (const [name, box] of parts) {
        if (ignore.has(name)) continue;
        includedCount++;
        unionMinX = Math.min(unionMinX, box.min[0]);
        unionMaxX = Math.max(unionMaxX, box.max[0]);
      }
      if (includedCount > 0) {
        const unionAsym = Math.abs(unionMinX + unionMaxX);
        if (unionAsym > tol) {
          findings.push({
            code: 'SYMMETRY_MISMATCH',
            target: 'overall',
            actual: { minX: unionMinX, maxX: unionMaxX, asymmetry: unionAsym },
            expected: { tolerance: tol },
            message: `Overall X-bounds [${unionMinX.toFixed(4)}, ${unionMaxX.toFixed(4)}] are asymmetric about x=0 by ${unionAsym.toFixed(4)} m (tolerance ${tol} m)`,
          });
        }
      }
      const checkedPairs = new Set<string>();
      for (const [name, box] of parts) {
        if (ignore.has(name)) continue;
        const partner = mirrorCounterpartName(name);
        if (partner !== null && partner !== name) {
          if (ignore.has(partner)) continue;
          const pairKey = name < partner ? `${name}\0${partner}` : `${partner}\0${name}`;
          if (checkedPairs.has(pairKey)) continue;
          checkedPairs.add(pairKey);
          const other = parts.get(partner);
          if (!other) {
            findings.push({
              code: 'SYMMETRY_MISSING_COUNTERPART',
              target: name,
              expected: partner,
              message: `Part "${name}" has no symmetric counterpart "${partner}"`,
            });
            continue;
          }
          const errs = [
            Math.abs(box.min[0] + other.max[0]),
            Math.abs(box.max[0] + other.min[0]),
            Math.abs(box.min[1] - other.min[1]),
            Math.abs(box.max[1] - other.max[1]),
            Math.abs(box.min[2] - other.min[2]),
            Math.abs(box.max[2] - other.max[2]),
          ];
          const maxErr = Math.max(...errs);
          if (maxErr > tol) {
            findings.push({
              code: 'SYMMETRY_MISMATCH',
              target: `${name} / ${partner}`,
              actual: { [name]: box, [partner]: other, maxAsymmetry: maxErr },
              expected: { tolerance: tol },
              message: `Symmetric pair "${name}" and "${partner}" differ across x=0 by ${maxErr.toFixed(4)} m (tolerance ${tol} m)`,
            });
          }
        } else {
          const centerAsym = Math.abs(box.min[0] + box.max[0]);
          if (centerAsym > tol) {
            findings.push({
              code: 'SYMMETRY_MISMATCH',
              target: name,
              actual: { minX: box.min[0], maxX: box.max[0], asymmetry: centerAsym },
              expected: { tolerance: tol },
              message: `Centered part "${name}" X-bounds [${box.min[0].toFixed(4)}, ${box.max[0].toFixed(4)}] are off-center by ${centerAsym.toFixed(4)} m (tolerance ${tol} m)`,
            });
          }
        }
      }
    }

    const measuredRatios: Record<string, number> = {};
    if (criterion.partRatios && parts) {
      for (const ratioSpec of criterion.partRatios) {
        const a = parts.get(ratioSpec.partA);
        if (!a) {
          findings.push({ code: 'PART_NOT_FOUND', target: ratioSpec.partA, message: `Part "${ratioSpec.partA}" not found for partRatios` });
          continue;
        }
        const b = parts.get(ratioSpec.partB);
        if (!b) {
          findings.push({ code: 'PART_NOT_FOUND', target: ratioSpec.partB, message: `Part "${ratioSpec.partB}" not found for partRatios` });
          continue;
        }
        const axis = ratioSpec.axis ?? 'max';
        const extentOf = (pb: PartBounds) => axis === 'x' ? pb.size[0] : axis === 'y' ? pb.size[1] : axis === 'z' ? pb.size[2] : Math.max(pb.size[0], pb.size[1], pb.size[2]);
        const extA = extentOf(a);
        const extB = extentOf(b);
        if (extB <= 1e-9) {
          findings.push({ code: 'DEGENERATE_PART_EXTENT', target: `${ratioSpec.partA}/${ratioSpec.partB}`, actual: extB, message: `Part "${ratioSpec.partB}" extent along "${axis}" is zero` });
          continue;
        }
        const ratio = extA / extB;
        measuredRatios[`${ratioSpec.partA}/${ratioSpec.partB}:${axis}`] = ratio;
        if ((ratioSpec.min !== undefined && ratio < ratioSpec.min) || (ratioSpec.max !== undefined && ratio > ratioSpec.max)) {
          findings.push({
            code: 'PART_RATIO_OUT_OF_RANGE',
            target: `${ratioSpec.partA}/${ratioSpec.partB}`,
            actual: ratio,
            expected: { min: ratioSpec.min, max: ratioSpec.max, axis },
            message: `Ratio ${ratioSpec.partA}/${ratioSpec.partB} (${axis}) is ${ratio.toFixed(4)}, expected within [${ratioSpec.min ?? '-inf'}, ${ratioSpec.max ?? '+inf'}]`,
          });
        }
      }
    }

    return {
      findings,
      measured: { size: bounds.size, widthToHeight, depthToHeight, ...(Object.keys(measuredRatios).length ? { partRatios: measuredRatios } : {}) },
      expected,
    };
  } catch (error) {
    findings.push({ code: errorCodeOf(error, 'PROPORTIONS_ERROR'), message: errorMessageOf(error) });
    return { findings, measured: {}, expected };
  }
}

function evalMaterialStyle(glbBytes: Uint8Array, doc: GLTFDocument, criterion: MaterialStyleCriterion, project?: Project): { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> } {
  const expected: Record<string, unknown> = {
    ...(criterion.requireNamedMaterials !== undefined ? { requireNamedMaterials: criterion.requireNamedMaterials } : {}),
    ...(criterion.forbidInwardLathes !== undefined ? { forbidInwardLathes: criterion.forbidInwardLathes } : {}),
    ...(criterion.forbidVertexColorOnly !== undefined ? { forbidVertexColorOnly: criterion.forbidVertexColorOnly } : {}),
    ...(criterion.partRules ? { partRules: criterion.partRules } : {}),
  };
  const findings: CriterionFinding[] = [];
  const { world } = sceneGraph(doc.json);

  if (criterion.requireNamedMaterials) {
    const checkedMaterials = new Set<number>();
    let unnamedDefault = 0;
    for (const index of world.keys()) {
      const node = doc.json.nodes?.[index];
      if (!node || node.mesh === undefined) continue;
      const mesh = doc.json.meshes?.[node.mesh];
      if (!mesh) continue;
      for (const prim of mesh.primitives) {
        if (prim.material === undefined) {
          unnamedDefault++;
          findings.push({
            code: 'UNNAMED_MATERIAL',
            target: node.name || mesh.name || `node ${index}`,
            message: `Mesh "${node.name || mesh.name || `node ${index}`}" has a primitive with no material assigned`,
          });
          continue;
        }
        if (checkedMaterials.has(prim.material)) continue;
        checkedMaterials.add(prim.material);
        const mat = doc.json.materials?.[prim.material];
        if (!mat?.name || !mat.name.trim()) {
          findings.push({
            code: 'UNNAMED_MATERIAL',
            target: `material[${prim.material}]`,
            message: `Material at index ${prim.material} (on "${node.name || mesh.name || `node ${index}`}") has no name`,
          });
        }
      }
    }
    void unnamedDefault;
  }

  if (criterion.forbidInwardLathes) {
    if (!project) {
      findings.push({
        code: 'PROJECT_REQUIRED_FOR_LINT',
        message: 'forbidInwardLathes requires a Project in EvaluateOptions (--project <file>)',
        hint: 'Provide EvaluateOptions.project or --project <file>',
      });
    } else {
      for (const w of lintProject(project)) {
        findings.push({
          code: w.code,
          target: w.part,
          message: w.message,
          hint: w.hint,
        });
      }
    }
  }

  if (criterion.forbidVertexColorOnly) {
    const budget = auditGeometryBudget(glbBytes, { target: 'uefn' });
    for (const w of budget.warnings) {
      if (w.code === 'VERTEX_COLOUR_ONLY') {
        findings.push({
          code: w.code,
          target: `mesh[${w.mesh}]`,
          message: w.message,
        });
      }
    }
  }

  const partSummary: Record<string, unknown> = {};
  if (criterion.partRules) {
    const nodesByPart = new Map<string, number[]>();
    for (const index of world.keys()) {
      const node = doc.json.nodes?.[index];
      if (!node || node.mesh === undefined) continue;
      const mesh = doc.json.meshes?.[node.mesh];
      if (!mesh) continue;
      const name = node.name || mesh.name || `node ${index}`;
      nodesByPart.set(name, [...(nodesByPart.get(name) ?? []), node.mesh]);
    }
    for (const rule of criterion.partRules) {
      const meshIndices = nodesByPart.get(rule.part);
      if (!meshIndices || meshIndices.length === 0) {
        findings.push({
          code: 'PART_NOT_FOUND',
          target: rule.part,
          message: `Part "${rule.part}" not found in GLB`,
        });
        continue;
      }
      const mats: GLTFMaterial[] = [];
      for (const meshIndex of meshIndices) {
        for (const prim of doc.json.meshes?.[meshIndex]?.primitives ?? []) {
          const mat = prim.material !== undefined ? doc.json.materials?.[prim.material] : undefined;
          mats.push(mat ?? {});
        }
      }
      partSummary[rule.part] = mats.map(m => {
        const pbr = (m.pbrMetallicRoughness ?? {}) as { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number };
        const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
        return {
          name: m.name ?? null,
          baseColorFactor: factor,
          metalness: pbr.metallicFactor ?? 1,
          roughness: pbr.roughnessFactor ?? 1,
          opacity: m.alphaMode === 'BLEND' ? (factor[3] ?? 1) : 1,
          doubleSided: Boolean(m.doubleSided ?? false),
        };
      });
      for (const mat of mats) {
        const pbr = (mat.pbrMetallicRoughness ?? {}) as { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number };
        const factor = pbr.baseColorFactor ?? [1, 1, 1, 1];
        const metalness = pbr.metallicFactor ?? 1;
        const roughness = pbr.roughnessFactor ?? 1;
        const opacity = mat.alphaMode === 'BLEND' ? (factor[3] ?? 1) : 1;
        const doubleSided = Boolean(mat.doubleSided ?? false);

        if (rule.color !== undefined) {
          const tol = rule.colorTolerance ?? 0.02;
          const expColor = new Color(rule.color);
          const dist = Math.hypot(factor[0] - expColor.r, factor[1] - expColor.g, factor[2] - expColor.b);
          if (dist > tol) {
            const actualHex = `#${new Color().setRGB(factor[0], factor[1], factor[2]).getHexString()}`;
            findings.push({
              code: 'MATERIAL_COLOR_MISMATCH',
              target: rule.part,
              actual: actualHex,
              expected: rule.color,
              message: `Part "${rule.part}" color ${actualHex} differs from expected ${rule.color} (linear RGB distance ${dist.toFixed(4)} > tolerance ${tol})`,
            });
          }
        }
        if (rule.metalnessRange && (metalness < rule.metalnessRange[0] || metalness > rule.metalnessRange[1])) {
          findings.push({
            code: 'MATERIAL_PROPERTY_MISMATCH',
            target: `${rule.part}.metalness`,
            actual: metalness,
            expected: rule.metalnessRange,
            message: `Part "${rule.part}" metalness ${metalness} is outside [${rule.metalnessRange[0]}, ${rule.metalnessRange[1]}]`,
          });
        }
        if (rule.roughnessRange && (roughness < rule.roughnessRange[0] || roughness > rule.roughnessRange[1])) {
          findings.push({
            code: 'MATERIAL_PROPERTY_MISMATCH',
            target: `${rule.part}.roughness`,
            actual: roughness,
            expected: rule.roughnessRange,
            message: `Part "${rule.part}" roughness ${roughness} is outside [${rule.roughnessRange[0]}, ${rule.roughnessRange[1]}]`,
          });
        }
        if (rule.opacityRange && (opacity < rule.opacityRange[0] || opacity > rule.opacityRange[1])) {
          findings.push({
            code: 'MATERIAL_PROPERTY_MISMATCH',
            target: `${rule.part}.opacity`,
            actual: opacity,
            expected: rule.opacityRange,
            message: `Part "${rule.part}" opacity ${opacity} is outside [${rule.opacityRange[0]}, ${rule.opacityRange[1]}]`,
          });
        }
        if (rule.doubleSided !== undefined && doubleSided !== rule.doubleSided) {
          findings.push({
            code: 'MATERIAL_PROPERTY_MISMATCH',
            target: `${rule.part}.doubleSided`,
            actual: doubleSided,
            expected: rule.doubleSided,
            message: `Part "${rule.part}" doubleSided is ${doubleSided}, expected ${rule.doubleSided}`,
          });
        }
      }
    }
  }

  return {
    findings,
    measured: {
      materialCount: (doc.json.materials ?? []).length,
      ...(Object.keys(partSummary).length ? { parts: partSummary } : {}),
    },
    expected,
  };
}

async function evalRenderFraming(
  session: BrowserSession,
  glbBase64: string,
  criterion: RenderFramingCriterion,
  renderDir: string | undefined,
  renders: Record<string, { path?: string; width: number; height: number; sha256: string }>,
): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const views = criterion.views ?? (['front', 'side', 'perspective'] as ViewName[]);
  const minCoverage = criterion.minCoverage ?? 0.02;
  const maxCoverage = criterion.maxCoverage ?? 0.95;
  const requireFullyInFrame = criterion.requireFullyInFrame ?? true;
  const width = criterion.width ?? 320;
  const height = criterion.height ?? 320;
  const expected = { views, minCoverage, maxCoverage, requireFullyInFrame, width, height };
  const findings: CriterionFinding[] = [];

  session.pageErrors.length = 0;
  session.consoleErrors.length = 0;
  await session.page.setViewportSize({ width, height });

  const viewMetrics: Record<string, { coverage: number; borderForegroundPixels: number; foregroundPixels: number }> = {};

  try {
    const out = await session.page.evaluate(async ({ glb, views, width, height, capturePng }) => {
      const w = window as unknown as {
        MeshViewer: {
          mount(container: HTMLElement, opts: Record<string, unknown>): Promise<{
            root: { traverse(fn: (obj: unknown) => void): void };
            view(spec: unknown): void;
            idRender(opts: Record<string, unknown>): { width: number; height: number; data: Uint8ClampedArray };
            screenshot(opts?: Record<string, unknown>): string;
            dispose(): void;
          }>;
        };
      };
      const stage = document.getElementById('stage')!;
      const viewer = await w.MeshViewer.mount(stage, {
        glb,
        autoplay: false,
        floor: false,
        background: '#000000',
        quality: 'fast',
      });
      try {
        const glassParts: Record<string, string> = {};
        viewer.root.traverse(obj => {
          const mesh = obj as { isMesh?: boolean; name?: string; material?: unknown; userData?: { outline?: boolean } };
          if (!mesh.isMesh || mesh.userData?.outline) return;
          const slots = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          slots.forEach((mat: { transparent?: boolean; opacity?: number; transmission?: number }, slot: number) => {
            const isGlass = Boolean((mat?.transparent && (mat.opacity ?? 1) < 1) || ((mat?.transmission ?? 0) > 0));
            if (isGlass) glassParts[`${mesh.name ?? ''}#${slot}`] = '#ffffff';
          });
        });

        const results: Array<{
          view: string;
          coverage: number;
          foregroundPixels: number;
          borderForegroundPixels: number;
          idPng?: string;
        }> = [];
        for (const viewName of views) {
          viewer.view(viewName);
          const idImg = viewer.idRender({
            background: '#000000',
            other: '#ffffff',
            parts: glassParts,
            width,
            height,
          });
          let fg = 0;
          let borderFg = 0;
          const d = idImg.data;
          for (let y = 0; y < idImg.height; y++) {
            for (let x = 0; x < idImg.width; x++) {
              const i = (y * idImg.width + x) * 4;
              if (d[i] !== 0 || d[i + 1] !== 0 || d[i + 2] !== 0) {
                fg++;
                if (x === 0 || x === idImg.width - 1 || y === 0 || y === idImg.height - 1) borderFg++;
              }
            }
          }
          results.push({
            view: viewName,
            coverage: fg / (idImg.width * idImg.height),
            foregroundPixels: fg,
            borderForegroundPixels: borderFg,
            ...(capturePng ? { idPng: viewer.screenshot() } : {}),
          });
        }
        return results;
      } finally {
        viewer.dispose();
      }
    }, { glb: glbBase64, views, width, height, capturePng: Boolean(renderDir) });

    const framingErrors = [...session.pageErrors, ...session.consoleErrors];
    if (framingErrors.length > 0) {
      findings.push({
        code: 'RENDER_ERROR',
        message: `Browser error during render-framing: ${framingErrors.join('; ')}`,
      });
    }

    for (const r of out) {
      viewMetrics[r.view] = {
        coverage: r.coverage,
        foregroundPixels: r.foregroundPixels,
        borderForegroundPixels: r.borderForegroundPixels,
      };
      if (r.idPng) {
        await saveRenderArtifact(renderDir, renders, `${criterion.id}_${r.view}`, decodeDataUrlPng(r.idPng), width, height);
      }
      if (r.coverage < minCoverage) {
        findings.push({
          code: 'FRAMING_COVERAGE_TOO_LOW',
          target: r.view,
          actual: r.coverage,
          expected: minCoverage,
          message: `View "${r.view}" foreground coverage ${(r.coverage * 100).toFixed(2)}% is below minCoverage ${(minCoverage * 100).toFixed(2)}%`,
        });
      }
      if (r.coverage > maxCoverage) {
        findings.push({
          code: 'FRAMING_COVERAGE_TOO_HIGH',
          target: r.view,
          actual: r.coverage,
          expected: maxCoverage,
          message: `View "${r.view}" foreground coverage ${(r.coverage * 100).toFixed(2)}% exceeds maxCoverage ${(maxCoverage * 100).toFixed(2)}%`,
        });
      }
      if (requireFullyInFrame && r.borderForegroundPixels > 0) {
        findings.push({
          code: 'FRAMING_CLIPPED_AT_BORDER',
          target: r.view,
          actual: r.borderForegroundPixels,
          expected: 0,
          message: `View "${r.view}" has ${r.borderForegroundPixels} foreground pixel(s) touching the 1px outer frame border`,
        });
      }
    }
    return { findings, measured: { views: viewMetrics }, expected };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'RENDER_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: { views: viewMetrics }, expected };
  }
}

async function evalRenderPartVisibility(
  session: BrowserSession,
  glbBase64: string,
  criterion: RenderPartVisibilityCriterion,
  renderDir: string | undefined,
  renders: Record<string, { path?: string; width: number; height: number; sha256: string }>,
): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const width = criterion.width ?? 320;
  const height = criterion.height ?? 320;
  const expected: Record<string, unknown> = {
    view: criterion.view,
    parts: criterion.parts,
    width,
    height,
    ...(criterion.clip ? { clip: criterion.clip, phase: criterion.phase ?? 0 } : {}),
    ...(criterion.morphs ? { morphs: criterion.morphs } : {}),
  };
  const findings: CriterionFinding[] = [];

  session.pageErrors.length = 0;
  session.consoleErrors.length = 0;
  await session.page.setViewportSize({ width, height });

  try {
    const res = await session.page.evaluate(async ({ glb, viewSpec, clip, phase, morphs, partKeys, width, height, capturePng }) => {
      const w = window as unknown as {
        MeshViewer: {
          mount(container: HTMLElement, opts: Record<string, unknown>): Promise<{
            parts: string[];
            clips: string[];
            morphGroups: string[];
            duration: number;
            morphTargets(name: string): string[];
            object(name: string): { material: unknown };
            play(name?: string): void;
            pause(): void;
            seek(time: number): void;
            setMorph(name: string, target: string, weight: number): void;
            sync(): void;
            view(spec: unknown): void;
            idRender(opts: Record<string, unknown>): { width: number; height: number; data: Uint8ClampedArray };
            screenshot(opts?: Record<string, unknown>): string;
            dispose(): void;
          }>;
          countColors(image: { width: number; height: number; data: Uint8ClampedArray }): Record<string, number>;
        };
      };
      const stage = document.getElementById('stage')!;
      const viewer = await w.MeshViewer.mount(stage, {
        glb,
        autoplay: false,
        floor: false,
        background: '#000000',
        quality: 'fast',
      });
      try {
        const preflightErrors: Array<{ code: string; target: string; message: string; actual?: unknown }> = [];

        for (const key of partKeys) {
          if (viewer.parts.includes(key)) continue;
          const slotMatch = /^(.*)#(\d+)$/.exec(key);
          if (slotMatch && viewer.parts.includes(slotMatch[1])) {
            const mat = viewer.object(slotMatch[1]).material;
            const count = Array.isArray(mat) ? mat.length : 1;
            const slotIdx = Number(slotMatch[2]);
            if (slotIdx >= 0 && slotIdx < count) continue;
          }
          preflightErrors.push({
            code: 'PART_NOT_FOUND',
            target: key,
            actual: viewer.parts,
            message: `Part "${key}" not found in viewer parts (${viewer.parts.join(', ') || 'none'})`,
          });
        }

        if (clip !== undefined && !viewer.clips.includes(clip)) {
          preflightErrors.push({
            code: 'CLIP_NOT_FOUND',
            target: clip,
            actual: viewer.clips,
            message: `Clip "${clip}" not found in viewer clips (${viewer.clips.join(', ') || 'none'})`,
          });
        }

        const morphOwners = new Map<string, string[]>();
        for (const [morphName] of Object.entries(morphs ?? {})) {
          const groupMatches = viewer.morphGroups.filter(g => viewer.morphTargets(g).includes(morphName));
          const partMatches = viewer.parts.filter(p => viewer.morphTargets(p).includes(morphName));
          const owners = [...groupMatches, ...partMatches];
          if (owners.length === 0) {
            preflightErrors.push({
              code: 'MORPH_NOT_FOUND',
              target: morphName,
              message: `Morph target "${morphName}" not found on any mesh or morphGroup`,
            });
          } else {
            morphOwners.set(morphName, owners);
          }
        }

        if (preflightErrors.length > 0) {
          return { preflightErrors, pixelCounts: {} as Record<string, number>, png: undefined };
        }

        if (clip !== undefined) {
          viewer.play(clip);
          viewer.pause();
          const p = phase ?? 0;
          const t = p >= 1 && viewer.duration > 0 ? Math.max(0, viewer.duration - 1e-7) : viewer.duration * p;
          viewer.seek(t);
        }

        for (const [morphName, weight] of Object.entries(morphs ?? {})) {
          for (const owner of morphOwners.get(morphName) ?? []) {
            viewer.setMorph(owner, morphName, weight);
          }
        }
        viewer.sync();
        viewer.view(viewSpec);

        const partColors: Record<string, string> = {};
        partKeys.forEach((key, idx) => {
          partColors[key] = `#${(idx + 2).toString(16).padStart(6, '0')}`;
        });

        const idImage = viewer.idRender({
          background: '#000000',
          other: '#000001',
          parts: partColors,
          width,
          height,
        });
        const counts = w.MeshViewer.countColors(idImage);
        const pixelCounts: Record<string, number> = {};
        for (const [key, hex] of Object.entries(partColors)) {
          pixelCounts[key] = counts[hex] ?? 0;
        }
        return {
          preflightErrors,
          pixelCounts,
          png: capturePng ? viewer.screenshot() : undefined,
        };
      } finally {
        viewer.dispose();
      }
    }, {
      glb: glbBase64,
      viewSpec: criterion.view,
      clip: criterion.clip,
      phase: criterion.phase,
      morphs: criterion.morphs,
      partKeys: Object.keys(criterion.parts),
      width,
      height,
      capturePng: Boolean(renderDir),
    });

    const visibilityErrors = [...session.pageErrors, ...session.consoleErrors];
    if (visibilityErrors.length > 0) {
      findings.push({
        code: 'RENDER_ERROR',
        message: `Browser error during render-part-visibility: ${visibilityErrors.join('; ')}`,
      });
    }

    for (const err of res.preflightErrors) {
      findings.push({
        code: err.code,
        target: err.target,
        ...(err.actual !== undefined ? { actual: err.actual } : {}),
        message: err.message,
      });
    }

    if (res.png) {
      await saveRenderArtifact(renderDir, renders, criterion.id, decodeDataUrlPng(res.png), width, height);
    }

    if (res.preflightErrors.length === 0) {
      for (const [key, bounds] of Object.entries(criterion.parts)) {
        const px = res.pixelCounts[key] ?? 0;
        if (bounds.minPixels !== undefined && px < bounds.minPixels) {
          findings.push({
            code: 'PART_VISIBILITY_TOO_LOW',
            target: key,
            actual: px,
            expected: bounds.minPixels,
            message: `Part "${key}" has ${px} visible pixel(s), below minPixels (${bounds.minPixels})`,
          });
        }
        if (bounds.maxPixels !== undefined && px > bounds.maxPixels) {
          findings.push({
            code: 'PART_VISIBILITY_TOO_HIGH',
            target: key,
            actual: px,
            expected: bounds.maxPixels,
            message: `Part "${key}" has ${px} visible pixel(s), above maxPixels (${bounds.maxPixels})`,
          });
        }
      }
    }

    return { findings, measured: { pixels: res.pixelCounts }, expected };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'RENDER_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

async function evalVisualRubric(
  glbBytes: Uint8Array,
  glbBase64: string,
  meshSha256: string,
  doc: GLTFDocument,
  criterion: VisualRubricCriterion,
  options: EvaluateOptions,
  getSession: () => Promise<BrowserSession>,
  rendersOut: Record<string, { path?: string; width: number; height: number; sha256: string }>,
): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const views = criterion.views ?? (['front', 'side', 'back', 'perspective'] as ViewName[]);
  const expected: Record<string, unknown> = {
    rubric: criterion.rubric,
    views,
    ...(criterion.referencePath ? { referencePath: criterion.referencePath } : {}),
  };

  const inspection = options.inspections?.[criterion.id];
  if (inspection) {
    const findings: CriterionFinding[] = inspection.status === 'fail'
      ? (inspection.findings && inspection.findings.length > 0
        ? inspection.findings
        : [{
            code: 'VISUAL_INSPECTION_FAILED',
            target: criterion.id,
            message: inspection.notes?.trim() || `Visual inspection failed for "${criterion.id}"`,
          }])
      : [];
    return {
      findings,
      measured: {
        source: 'inspection',
        status: inspection.status,
        ...(inspection.notes ? { notes: inspection.notes } : {}),
        ...(inspection.measured ?? {}),
      },
      expected,
    };
  }

  if (!options.visualJudge) {
    return {
      findings: [{
        code: 'VISUAL_INSPECTION_REQUIRED',
        target: criterion.id,
        message: `Visual rubric "${criterion.id}" requires either options.visualJudge or options.inspections["${criterion.id}"]`,
        hint: 'Provide --inspection <file> or EvaluateOptions.visualJudge',
      }],
      measured: { source: 'none' },
      expected,
    };
  }

  const width = 512;
  const height = 512;
  let useFloor = false;
  try {
    const bounds = boundsOf(doc);
    useFloor = !views.includes('bottom') && bounds.yMin >= -0.012;
  } catch {
    useFloor = false;
  }

  try {
    const session = await getSession();
    session.pageErrors.length = 0;
    session.consoleErrors.length = 0;
    await session.page.setViewportSize({ width, height });

    const captured = await session.page.evaluate(async ({ glb, views, useFloor }) => {
      const w = window as unknown as {
        MeshViewer: {
          mount(container: HTMLElement, opts: Record<string, unknown>): Promise<{
            view(spec: unknown): void;
            screenshot(): string;
            dispose(): void;
          }>;
        };
      };
      const stage = document.getElementById('stage')!;
      const viewer = await w.MeshViewer.mount(stage, {
        glb,
        autoplay: false,
        floor: useFloor,
        background: '#dce7eb',
        quality: 'high',
      });
      try {
        const list: Array<{ view: string; dataUrl: string }> = [];
        for (const viewName of views) {
          viewer.view(viewName);
          list.push({ view: viewName, dataUrl: viewer.screenshot() });
        }
        return list;
      } finally {
        viewer.dispose();
      }
    }, { glb: glbBase64, views, useFloor });

    const rubricErrors = [...session.pageErrors, ...session.consoleErrors];
    if (rubricErrors.length > 0) {
      return {
        findings: [{
          code: 'RENDER_ERROR',
          message: `Browser error while capturing views for visual-rubric "${criterion.id}": ${rubricErrors.join('; ')}`,
        }],
        measured: { source: 'visualJudge' },
        expected,
      };
    }

    const renders: Array<{ view: ViewName; png: Uint8Array }> = [];
    for (const item of captured) {
      const png = decodeDataUrlPng(item.dataUrl);
      renders.push({ view: item.view as ViewName, png });
      await saveRenderArtifact(options.renderDir, rendersOut, `${criterion.id}_${item.view}`, png, width, height);
    }

    const verdict = await options.visualJudge({
      criterion,
      renders,
      glbSha256: meshSha256,
    });
    const findings: CriterionFinding[] = verdict.status === 'fail'
      ? (verdict.findings && verdict.findings.length > 0
        ? verdict.findings
        : [{
            code: 'VISUAL_RUBRIC_FAILED',
            target: criterion.id,
            message: verdict.notes?.trim() || `Visual judge failed rubric "${criterion.id}"`,
          }])
      : [];
    return {
      findings,
      measured: {
        source: 'visualJudge',
        status: verdict.status,
        renderedViews: renders.map(r => r.view),
        ...(verdict.notes ? { notes: verdict.notes } : {}),
        ...(verdict.measured ?? {}),
      },
      expected,
    };
  } catch (error) {
    return {
      findings: [{
        code: errorCodeOf(error, 'VISUAL_JUDGE_ERROR'),
        target: criterion.id,
        message: errorMessageOf(error),
      }],
      measured: { source: 'visualJudge' },
      expected,
    };
  }
}

async function evalClipQuality(glbBytes: Uint8Array, criterion: ClipQualityCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const requireAllEvaluated = criterion.requireAllEvaluated ?? true;
  const expected: Record<string, unknown> = {
    requireAllEvaluated,
    ...(criterion.clip !== undefined ? { clip: criterion.clip } : {}),
    ...(criterion.feet !== undefined ? { feet: criterion.feet } : {}),
    ...(criterion.speed !== undefined ? { speed: criterion.speed } : {}),
    ...(criterion.floor !== undefined ? { floor: criterion.floor } : {}),
    ...(criterion.minSupport !== undefined ? { minSupport: criterion.minSupport } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    const report = await clipReport(glbBytes, {
      clip: criterion.clip,
      feet: criterion.feet,
      speed: criterion.speed,
      floor: criterion.floor,
      minSupport: criterion.minSupport,
      loopRotationDeg: criterion.loopRotationDeg,
      loopPositionM: criterion.loopPositionM,
      spikeRatio: criterion.spikeRatio,
      penetrationM: criterion.penetrationM,
      slideFraction: criterion.slideFraction,
    });
    for (const clip of report.clips) {
      for (const check of clip.checks) {
        if (check.status === 'fail') {
          if (check.findings.length > 0) {
            for (const f of check.findings) {
              findings.push({
                code: 'CLIP_CHECK_FAILED',
                target: `${clip.clip}:${check.id}:${f.bone}`,
                actual: f.value,
                expected: f.limit,
                message: `[${clip.clip} / ${f.bone} @ ${f.time}s] ${f.message}`,
              });
            }
          } else {
            findings.push({
              code: 'CLIP_CHECK_FAILED',
              target: `${clip.clip}:${check.id}`,
              actual: check.value,
              expected: check.limit,
              message: `Clip "${clip.clip}" failed ${check.id}`,
            });
          }
        } else if (check.status === 'not-evaluated' && requireAllEvaluated) {
          findings.push({
            code: 'CLIP_CHECK_NOT_EVALUATED',
            target: `${clip.clip}:${check.id}`,
            message: `Clip "${clip.clip}" check "${check.id}" was not evaluated: ${check.reason ?? 'missing prerequisites'}`,
          });
        }
      }
    }
    return {
      findings,
      measured: { summary: report.summary, clips: report.clips },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'CLIP_QUALITY_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

async function evalGarmentPenetration(glbBytes: Uint8Array, criterion: GarmentPenetrationCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const allowEmpty = criterion.allowEmpty ?? false;
  const expected: Record<string, unknown> = {
    allowEmpty,
    ...(criterion.clips ? { clips: criterion.clips } : {}),
    ...(criterion.samples !== undefined ? { samples: criterion.samples } : {}),
    ...(criterion.tolerance !== undefined ? { tolerance: criterion.tolerance } : {}),
    ...(criterion.garments !== undefined ? { garments: criterion.garments } : {}),
    ...(criterion.ignore !== undefined ? { ignore: criterion.ignore } : {}),
  };
  const findings: CriterionFinding[] = [];
  try {
    const report = await checkGarments(glbBytes, {
      clips: criterion.clips,
      samples: criterion.samples,
      tolerance: criterion.tolerance,
      garments: criterion.garments ? new RegExp(criterion.garments) : undefined,
      ignore: criterion.ignore ? new RegExp(criterion.ignore) : undefined,
      crossingDepth: criterion.crossingDepth,
      crossingVertices: criterion.crossingVertices,
    });
    if (!allowEmpty) {
      if (report.parts.garments.length === 0) {
        findings.push({
          code: 'NO_GARMENT_PARTS',
          message: 'No garment parts matched the garment pattern and allowEmpty is false',
        });
      } else if (report.parts.garments.every(g => report.parts.open.includes(g))) {
        findings.push({
          code: 'NO_CLOSED_GARMENTS',
          actual: report.parts.open,
          message: 'None of the matched garment parts are closed/watertight meshes and allowEmpty is false',
        });
      }
      if (report.clips.length === 0) {
        findings.push({
          code: 'NO_CLIPS',
          message: 'GLB has no animation clips to evaluate garment penetration and allowEmpty is false',
        });
      }
    }
    if (!report.ok) {
      for (const pair of report.pairs) {
        findings.push({
          code: 'GARMENT_PENETRATION',
          target: `${pair.part} -> ${pair.into}`,
          actual: { kind: pair.kind, depth: pair.depth, vertices: pair.vertices, clips: pair.clips },
          expected: { tolerance: report.tolerance },
          message: `${pair.kind}: ${pair.part} penetrates ${pair.into} by ${(pair.depth * 1000).toFixed(1)} mm (${pair.vertices} vertices across ${pair.clips.join(', ')})`,
        });
      }
    }
    return {
      findings,
      measured: { parts: report.parts, clips: report.clips, pairs: report.pairs, intrusionCount: report.intrusions.length },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'GARMENT_PENETRATION_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

async function evalFaceContract(glbBytes: Uint8Array, criterion: FaceContractCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const contract = criterion.contract ?? 'arkit-face/1';
  const lidGrid = criterion.lidGrid ?? false;
  const expected = { contract, lidGrid };
  const findings: CriterionFinding[] = [];
  try {
    const report = await verifyFaceContract(glbBytes, { lidGrid });
    if (!report.ok) {
      for (const check of report.checks) {
        if (check.ok) continue;
        findings.push({
          code: 'FACE_CONTRACT_FAILED',
          target: check.id,
          message: check.problems.length > 0 ? check.problems.join('; ') : check.message,
        });
      }
    }
    return {
      findings,
      measured: {
        contract: report.contract,
        validator: report.validator,
        checks: report.checks.map(c => ({ id: c.id, ok: c.ok, message: c.message })),
      },
      expected,
    };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'FACE_CONTRACT_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: {}, expected };
  }
}

async function evalPoseDeformation(glbBytes: Uint8Array, criterion: PoseDeformationCriterion): Promise<{ findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> }> {
  const expected = { states: criterion.states };
  const findings: CriterionFinding[] = [];
  const stateMeasured: Record<string, unknown> = {};

  try {
    const gltf = await new GLTFLoader().parseAsync(geometryOnly(glbBytes), '');
    const puppet = createPuppet(gltf);
    const clipDurations = new Map(gltf.animations.map(c => [c.name, c.duration]));
    const sampler = puppet.createPoseSampler();
    try {
      sampler.sample({ clip: null, time: 0 });
      const allMeshes = allSceneMeshes(sampler.root);
      const restSnapshot = allMeshes.map(mesh => {
        const positions = collectWorldVertices(mesh);
        const indices = triangleIndicesOfMesh(mesh);
        const normals = computeTriangleNormals(positions, indices);
        return { mesh, positions, indices, normals };
      });
      const restByMesh = new Map(restSnapshot.map(s => [s.mesh, s]));

      for (const state of criterion.states) {
        let valid = true;
        if (state.clip !== undefined && !puppet.clips.includes(state.clip)) {
          findings.push({
            code: 'CLIP_NOT_FOUND',
            target: `${state.name}:${state.clip}`,
            actual: puppet.clips,
            expected: state.clip,
            message: `State "${state.name}" clip "${state.clip}" not found in GLB`,
          });
          valid = false;
        }
        for (const boneName of Object.keys(state.poses ?? {})) {
          if (!puppet.bones.includes(boneName)) {
            findings.push({
              code: 'BONE_NOT_FOUND',
              target: `${state.name}:${boneName}`,
              actual: puppet.bones,
              expected: boneName,
              message: `State "${state.name}" bone "${boneName}" not found in GLB`,
            });
            valid = false;
          }
        }
        const morphList: Array<{ part: string; target: string; weight: number }> = [];
        for (const [partName, targets] of Object.entries(state.morphs ?? {})) {
          if (!puppet.parts.includes(partName) && !puppet.morphGroups.includes(partName)) {
            findings.push({
              code: 'PART_NOT_FOUND',
              target: `${state.name}:${partName}`,
              message: `State "${state.name}" morph part "${partName}" not found in GLB`,
            });
            valid = false;
            continue;
          }
          const available = puppet.morphTargets(partName);
          for (const [targetName, weight] of Object.entries(targets)) {
            if (!available.includes(targetName)) {
              findings.push({
                code: 'MORPH_NOT_FOUND',
                target: `${state.name}:${partName}.${targetName}`,
                actual: available,
                expected: targetName,
                message: `State "${state.name}" morph target "${targetName}" not found on "${partName}"`,
              });
              valid = false;
            } else {
              morphList.push({ part: partName, target: targetName, weight });
            }
          }
        }
        if (state.minVertexDisplacement) {
          const pName = state.minVertexDisplacement.part;
          if (!puppet.parts.includes(pName) && !puppet.morphGroups.includes(pName)) {
            findings.push({
              code: 'PART_NOT_FOUND',
              target: `${state.name}:${pName}`,
              message: `State "${state.name}" minVertexDisplacement part "${pName}" not found in GLB`,
            });
            valid = false;
          }
        }

        if (!valid) continue;

        const dur = state.clip !== undefined ? (clipDurations.get(state.clip) ?? 0) : 0;
        const phase = state.phase ?? 0;
        const time = state.clip !== undefined
          ? (dur > 0 && phase >= 1 ? Math.max(0, dur - 1e-7) : dur * phase)
          : 0;

        sampler.sample({
          clip: state.clip ?? null,
          time,
          poses: state.poses,
          morphs: morphList,
        });

        const stateStats: Record<string, unknown> = {};

        if (state.minVertexDisplacement) {
          const targetMeshes = meshesForPart(sampler.root, state.minVertexDisplacement.part);
          let maxDisp = 0;
          for (const mesh of targetMeshes) {
            const rest = restByMesh.get(mesh);
            if (!rest) continue;
            const posed = collectWorldVertices(mesh);
            for (let i = 0; i < posed.length; i += 3) {
              const d = Math.hypot(
                posed[i] - rest.positions[i],
                posed[i + 1] - rest.positions[i + 1],
                posed[i + 2] - rest.positions[i + 2],
              );
              if (d > maxDisp) maxDisp = d;
            }
          }
          stateStats.maxDisplacement = maxDisp;
          if (maxDisp < state.minVertexDisplacement.minMeters) {
            findings.push({
              code: 'INSUFFICIENT_DEFORMATION',
              target: `${state.name}:${state.minVertexDisplacement.part}`,
              actual: maxDisp,
              expected: state.minVertexDisplacement.minMeters,
              message: `State "${state.name}" part "${state.minVertexDisplacement.part}" max vertex displacement ${maxDisp.toFixed(5)} m is below minMeters ${state.minVertexDisplacement.minMeters}`,
            });
          }
        }

        if (state.maxBounds) {
          const box = new Box3();
          const pt = new Vector3();
          for (const mesh of allMeshes) {
            if (!mesh.visible) continue;
            const posed = collectWorldVertices(mesh);
            for (let i = 0; i < posed.length; i += 3) {
              pt.set(posed[i], posed[i + 1], posed[i + 2]);
              box.expandByPoint(pt);
            }
          }
          const actualMin: Vec3 = [box.min.x, box.min.y, box.min.z];
          const actualMax: Vec3 = [box.max.x, box.max.y, box.max.z];
          stateStats.bounds = { min: actualMin, max: actualMax };
          const outOfBounds =
            actualMin[0] < state.maxBounds.min[0] || actualMin[1] < state.maxBounds.min[1] || actualMin[2] < state.maxBounds.min[2]
            || actualMax[0] > state.maxBounds.max[0] || actualMax[1] > state.maxBounds.max[1] || actualMax[2] > state.maxBounds.max[2];
          if (outOfBounds) {
            findings.push({
              code: 'POSE_BOUNDS_EXCEEDED',
              target: state.name,
              actual: { min: actualMin, max: actualMax },
              expected: state.maxBounds,
              message: `State "${state.name}" posed bounds exceed maxBounds`,
            });
          }
        }

        if (state.forbidInvertedTriangles) {
          let inverted = 0;
          let collapsed = 0;
          const affectedParts = new Set<string>();
          for (const snap of restSnapshot) {
            const posed = collectWorldVertices(snap.mesh);
            const posedNormals = computeTriangleNormals(posed, snap.indices);
            const triCount = Math.floor(snap.indices.length / 3);
            for (let t = 0; t < triCount; t++) {
              const nrx = snap.normals[t * 3];
              const nry = snap.normals[t * 3 + 1];
              const nrz = snap.normals[t * 3 + 2];
              const lenRest = Math.hypot(nrx, nry, nrz);
              if (lenRest <= 1e-12) continue;

              const npx = posedNormals[t * 3];
              const npy = posedNormals[t * 3 + 1];
              const npz = posedNormals[t * 3 + 2];
              const lenPosed = Math.hypot(npx, npy, npz);

              if (lenRest > 1e-9 && lenPosed <= 1e-12) {
                collapsed++;
                affectedParts.add(snap.mesh.name || 'unnamed');
              } else if (lenPosed > 1e-12) {
                const dot = (nrx * npx + nry * npy + nrz * npz) / (lenRest * lenPosed);
                if (dot < 0) {
                  inverted++;
                  affectedParts.add(snap.mesh.name || 'unnamed');
                }
              }
            }
          }
          stateStats.invertedTriangles = inverted;
          stateStats.collapsedTriangles = collapsed;
          if (inverted > 0 || collapsed > 0) {
            findings.push({
              code: 'INVERTED_TRIANGLES',
              target: `${state.name}:${[...affectedParts].join(', ')}`,
              actual: { inverted, collapsed },
              expected: { inverted: 0, collapsed: 0 },
              message: `State "${state.name}" produced ${inverted} inverted and ${collapsed} collapsed triangle(s) on ${[...affectedParts].join(', ')}`,
            });
          }
        }

        stateMeasured[state.name] = stateStats;
      }
    } finally {
      sampler.dispose();
    }
    return { findings, measured: { states: stateMeasured }, expected };
  } catch (error) {
    findings.push({
      code: errorCodeOf(error, 'POSE_DEFORMATION_ERROR'),
      message: errorMessageOf(error),
    });
    return { findings, measured: { states: stateMeasured }, expected };
  }
}

export async function evaluateMesh(
  glbBytes: Uint8Array,
  criteriaOrLoaded: CriteriaDefinition | LoadedCriteria,
  options: EvaluateOptions = {},
): Promise<EvaluationReport> {
  const criteria = isLoadedCriteria(criteriaOrLoaded)
    ? (criteriaOrLoaded.criteria as CriteriaDefinition)
    : parseCriteria(criteriaOrLoaded);
  const criteriaSha256 = isLoadedCriteria(criteriaOrLoaded)
    ? criteriaOrLoaded.canonicalSha256
    : canonicalCriteriaHash(criteria);

  // Upfront GLB validation: malformed non-GLB inputs fail immediately.
  const doc = readGLB(glbBytes);
  const meshSha256 = sha256Hex(glbBytes);
  const glbBase64 = Buffer.from(glbBytes).toString('base64');

  const renders: Record<string, { path?: string; width: number; height: number; sha256: string }> = {};
  const browserSessionRef: { promise: Promise<BrowserSession> | null } = { promise: null };
  const getSession = (): Promise<BrowserSession> => {
    if (!browserSessionRef.promise) browserSessionRef.promise = createBrowserSession(options.timeoutMs);
    return browserSessionRef.promise;
  };

  const results: CriterionResult[] = [];
  try {
    for (const criterion of criteria.criteria) {
      const start = performance.now();
      let outcome: { findings: CriterionFinding[]; measured: Record<string, unknown>; expected: Record<string, unknown> };
      try {
        switch (criterion.type) {
          case 'gltf-valid':
            outcome = await evalGltfValid(glbBytes, criterion);
            break;
          case 'geometry-budget':
            outcome = evalGeometryBudget(glbBytes, doc, criterion);
            break;
          case 'bounds-pivot':
            outcome = evalBoundsPivot(glbBytes, criterion);
            break;
          case 'part-connectivity':
            outcome = evalPartConnectivity(doc, criterion);
            break;
          case 'silhouette-continuity':
            outcome = evalSilhouetteContinuity(glbBytes, criterion);
            break;
          case 'required-nodes':
            outcome = evalRequiredNodes(doc, criterion);
            break;
          case 'enclosure-clearance':
            outcome = await evalEnclosureClearance(glbBytes, criterion);
            break;
          case 'ground-contact':
            outcome = await evalGroundContact(glbBytes, doc, criterion);
            break;
          case 'proportions':
            outcome = evalProportions(doc, criterion);
            break;
          case 'material-style':
            outcome = evalMaterialStyle(glbBytes, doc, criterion, options.project);
            break;
          case 'render-framing':
            outcome = await evalRenderFraming(await getSession(), glbBase64, criterion, options.renderDir, renders);
            break;
          case 'render-part-visibility':
            outcome = await evalRenderPartVisibility(await getSession(), glbBase64, criterion, options.renderDir, renders);
            break;
          case 'visual-rubric':
            outcome = await evalVisualRubric(glbBytes, glbBase64, meshSha256, doc, criterion, options, getSession, renders);
            break;
          case 'clip-quality':
            outcome = await evalClipQuality(glbBytes, criterion);
            break;
          case 'garment-penetration':
            outcome = await evalGarmentPenetration(glbBytes, criterion);
            break;
          case 'face-contract':
            outcome = await evalFaceContract(glbBytes, criterion);
            break;
          case 'pose-deformation':
            outcome = await evalPoseDeformation(glbBytes, criterion);
            break;
        }
      } catch (error) {
        outcome = {
          findings: [{
            code: errorCodeOf(error, 'CRITERION_EVALUATION_ERROR'),
            target: criterion.id,
            message: errorMessageOf(error),
          }],
          measured: {},
          expected: {},
        };
      }

      const durationMs = Math.round(performance.now() - start);
      const ok = outcome.findings.length === 0;
      const hint = outcome.findings.find(f => f.hint)?.hint;

      results.push({
        id: criterion.id,
        name: criterion.name,
        category: criterion.category,
        type: criterion.type,
        severity: criterion.severity,
        status: ok ? 'pass' : 'fail',
        ok,
        durationMs,
        measured: outcome.measured,
        expected: outcome.expected,
        findings: outcome.findings,
        ...(hint ? { remediationHint: hint } : {}),
      });
    }
  } finally {
    if (browserSessionRef.promise) {
      const session = await browserSessionRef.promise.catch(() => null);
      if (session) {
        await session.browser.close().catch(() => {});
        await rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const byCategory: Record<CriterionCategory, { total: number; passed: number; failed: number }> = {
    technical: { total: 0, passed: 0, failed: 0 },
    visual: { total: 0, passed: 0, failed: 0 },
    deformation: { total: 0, passed: 0, failed: 0 },
  };
  let passed = 0;
  let failed = 0;
  let requiredFailed = 0;
  let advisoryFailed = 0;

  for (const r of results) {
    byCategory[r.category].total++;
    if (r.ok) {
      passed++;
      byCategory[r.category].passed++;
    } else {
      failed++;
      byCategory[r.category].failed++;
      if (r.severity === 'required') requiredFailed++;
      else advisoryFailed++;
    }
  }

  return {
    format: EVALUATION_FORMAT,
    ok: requiredFailed === 0,
    criteriaId: criteria.id,
    criteriaName: criteria.name,
    criteriaSha256,
    meshSha256,
    evaluatedAt: new Date().toISOString(),
    summary: {
      total: results.length,
      passed,
      failed,
      requiredFailed,
      advisoryFailed,
      byCategory,
    },
    results,
    failingIds: results.filter(r => !r.ok).map(r => r.id),
    ...(Object.keys(renders).length > 0 ? { renders } : {}),
  };
}

export async function evaluateProject(
  project: Project,
  criteria: CriteriaDefinition | LoadedCriteria,
  options: EvaluateOptions = {},
): Promise<{ glb: Uint8Array; report: EvaluationReport }> {
  const glb = await exportGLB(project);
  const report = await evaluateMesh(glb, criteria, {
    ...options,
    project: options.project ?? project,
  });
  return { glb, report };
}
