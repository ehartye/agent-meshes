/** @lane merge */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CRITERIA_FORMAT,
  CriteriaValidationError,
  assertCriteriaUnchanged,
  canonicalCriteriaHash,
  canonicalCriteriaJson,
  deepFreeze,
  loadCriteriaFile,
  parseCriteria,
  type CriteriaDefinition,
  type CriterionDefinition,
  type CriterionSeverity,
} from '../src/criteria.ts';
import {
  EVALUATION_FORMAT,
  evaluateMesh,
  evaluateProject,
  parseInspectionFile,
  type VisualJudgeContext,
} from '../src/evaluate.ts';
import { applyOperation, createProject } from '../src/core/model.ts';
import type { Project, Vec2 } from '../src/core/types.ts';
import { exportGLB } from '../src/export.ts';
import { readGLB } from '../src/gltf-read.ts';
import { wagClip, wagGLB, wagProject } from './helpers/clip-glb.ts';
import { helmetGLB } from './helpers/enclosure-glb.ts';
import { encodeHead, passingHead } from './helpers/face-glb.ts';
import { walkerGLB } from './helpers/gait-glb.ts';
import { dressedGLB } from './helpers/garment-glb.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'mesh-criteria-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type CriterionInput = CriterionDefinition extends infer T
  ? T extends CriterionDefinition
    ? Omit<T, 'severity'> & { severity?: CriterionSeverity }
    : never
  : never;

function makeCriteria(criteria: CriterionInput[], overrides: Partial<CriteriaDefinition> = {}): CriteriaDefinition {
  return {
    format: CRITERIA_FORMAT,
    id: 'test-criteria',
    name: 'Test Acceptance Criteria',
    criteria: criteria.map(c => ({ severity: 'required', ...c }) as CriterionDefinition),
    ...overrides,
  };
}

function patchGlbJson(
  glbBytes: Uint8Array,
  mutate: (json: Record<string, unknown>) => void,
): Uint8Array {
  const { json, bin } = readGLB(glbBytes);
  const cloned = JSON.parse(JSON.stringify(json)) as Record<string, unknown>;
  mutate(cloned);
  const jsonText = Buffer.from(JSON.stringify(cloned), 'utf8');
  const jsonPad = (4 - (jsonText.length % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonText, Buffer.alloc(jsonPad, 0x20)]);
  const binBuf = bin ? Buffer.from(bin) : null;
  const binPad = binBuf ? (4 - (binBuf.length % 4)) % 4 : 0;
  const binPadded = binBuf ? Buffer.concat([binBuf, Buffer.alloc(binPad, 0)]) : null;

  const totalLength = 12 + 8 + jsonPadded.length + (binPadded ? 8 + binPadded.length : 0);
  const out = Buffer.alloc(totalLength);
  out.write('glTF', 0, 'ascii');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLength, 8);
  out.writeUInt32LE(jsonPadded.length, 12);
  out.write('JSON', 16, 'ascii');
  jsonPadded.copy(out, 20);
  if (binPadded) {
    const at = 20 + jsonPadded.length;
    out.writeUInt32LE(binPadded.length, at);
    out.write('BIN\0', at + 4, 'ascii');
    binPadded.copy(out, at + 8);
  }
  return new Uint8Array(out);
}

/** Symmetric, grounded (yMin=0, height=1.0), rigged robot fixture with named materials and looping wag clip. */
function passingRiggedProject(): Project {
  let project = createProject('passing-rigged-bot');
  project = applyOperation(project, { op: 'bone.add', bone: { name: 'root' } });
  project = applyOperation(project, { op: 'bone.add', bone: { name: 'tail', parent: 'root', position: [0, 0.5, 0] } });

  const addBound = (
    name: string,
    size: [number, number, number],
    position: [number, number, number],
    color: string,
    material: { name: string; metalness: number; roughness: number },
    bone: string,
  ) => {
    project = applyOperation(project, {
      op: 'add',
      part: { name, geometry: { type: 'box', size }, position, color, material },
    });
    project = applyOperation(project, { op: 'bind', name, binding: { type: 'rigid', bone } });
  };

  addBound('torso', [0.4, 0.6, 0.3], [0, 0.3, 0], '#3366cc', { name: 'armor', metalness: 0.2, roughness: 0.5 }, 'root');
  addBound('head', [0.2, 0.25, 0.2], [0, 0.725, 0], '#dddddd', { name: 'visor', metalness: 0.1, roughness: 0.4 }, 'root');
  addBound('arm_left', [0.15, 0.4, 0.15], [0.275, 0.4, 0], '#cc4433', { name: 'trim', metalness: 0.0, roughness: 0.7 }, 'root');
  addBound('arm_right', [0.15, 0.4, 0.15], [-0.275, 0.4, 0], '#cc4433', { name: 'trim', metalness: 0.0, roughness: 0.7 }, 'root');
  addBound('crest', [0.1, 0.15, 0.1], [0, 0.925, 0], '#ffaa00', { name: 'crest_gold', metalness: 0.8, roughness: 0.2 }, 'tail');

  return { ...project, clips: [wagClip('wag')] };
}

/** Static, connected, outward-lathe pedestal grounded at y=0. */
function passingStaticLatheProject(inward = false): Project {
  const outwardProfile: Vec2[] = [[0, -0.5], [0.4, -0.5], [0.4, -0.3], [0.25, 0.2], [0.2, 0.5], [0, 0.5]];
  const profile = inward ? [...outwardProfile].reverse() : outwardProfile;
  let project = createProject('static-pedestal');
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'pedestal',
      geometry: { type: 'lathe', size: [1, 1, 1], segments: 20, profile },
      position: [0, 0.5, 0],
      color: '#5588aa',
      material: { name: 'ceramic', metalness: 0.1, roughness: 0.4 },
    },
  });
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'cap',
      geometry: { type: 'box', size: [0.3, 0.2, 0.3] },
      position: [0, 1.05, 0],
      color: '#aa8855',
      material: { name: 'brass', metalness: 0.7, roughness: 0.3 },
    },
  });
  return project;
}

describe('criteria parsing, hashing, and immutability', () => {
  it('validates a full criteria definition spanning technical, visual, and deformation categories', () => {
    const raw = {
      format: CRITERIA_FORMAT,
      id: 'hero_character-v1',
      name: 'Hero Character Acceptance',
      description: 'Covers all three categories',
      target: { name: 'Hero', kind: 'rigged' as const },
      criteria: [
        { id: 'tech-gltf', name: 'Valid GLB', category: 'technical', type: 'gltf-valid', maxWarnings: 0 },
        { id: 'tech-budget', name: 'Triangle Budget', category: 'technical', type: 'geometry-budget', maxTriangles: 5000, maxMaterials: 8 },
        { id: 'tech-bounds', name: 'Pivot and Height', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0 },
        { id: 'tech-conn', name: 'Connectivity', category: 'technical', type: 'part-connectivity', maxGap: 0.01, allowAnimatedSkip: true },
        { id: 'tech-sil', name: 'Silhouette', category: 'technical', type: 'silhouette-continuity', axis: 'y', bins: 32 },
        { id: 'tech-nodes', name: 'Nodes', category: 'technical', type: 'required-nodes', nodes: [{ name: 'torso', kind: 'mesh' }] },
        { id: 'tech-enc', name: 'Enclosure', category: 'technical', type: 'enclosure-clearance', requireDeclared: false },
        { id: 'vis-ground', name: 'Grounded', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.01 },
        { id: 'vis-prop', name: 'Proportions', category: 'visual', type: 'proportions', widthToHeight: [0.4, 0.9], symmetryX: { tolerance: 0.01 } },
        { id: 'vis-mat', name: 'Materials', category: 'visual', type: 'material-style', requireNamedMaterials: true, forbidInwardLathes: true },
        { id: 'vis-frame', name: 'Framing', category: 'visual', type: 'render-framing', views: ['front', 'perspective'] },
        { id: 'vis-part', name: 'Visibility', category: 'visual', type: 'render-part-visibility', view: 'front', parts: { torso: { minPixels: 10 } } },
        { id: 'vis-rubric', name: 'Artistic Rubric', category: 'visual', severity: 'advisory', type: 'visual-rubric', rubric: 'Clean silhouette and color separation' },
        { id: 'def-clip', name: 'Clip Quality', category: 'deformation', type: 'clip-quality', clip: 'wag' },
        { id: 'def-garment', name: 'Garments', category: 'deformation', type: 'garment-penetration', garments: '^layer-', allowEmpty: true },
        { id: 'def-face', name: 'Face', category: 'deformation', type: 'face-contract', contract: 'arkit-face/1' },
        {
          id: 'def-pose',
          name: 'Pose Deformation',
          category: 'deformation',
          type: 'pose-deformation',
          states: [{ name: 'peak', clip: 'wag', phase: 0.25, minVertexDisplacement: { part: 'crest', minMeters: 0.02 }, forbidInvertedTriangles: true }],
        },
      ],
    };

    const parsed = parseCriteria(raw);
    expect(parsed.format).toBe(CRITERIA_FORMAT);
    expect(parsed.criteria).toHaveLength(17);
    expect(parsed.criteria[0].severity).toBe('required');
    expect(parsed.criteria[12].severity).toBe('advisory');

    const reordered = {
      criteria: parsed.criteria.map(c => Object.fromEntries(Object.entries(c).reverse())),
      name: parsed.name,
      id: parsed.id,
      format: parsed.format,
      target: { kind: 'rigged' as const, name: 'Hero' },
      description: parsed.description,
    };
    const parsedReordered = parseCriteria(reordered);
    expect(canonicalCriteriaJson(parsedReordered)).toBe(canonicalCriteriaJson(parsed));
    expect(canonicalCriteriaHash(parsedReordered)).toBe(canonicalCriteriaHash(parsed));

    const frozen = deepFreeze(parsed);
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.criteria)).toBe(true);
    expect(Object.isFrozen(frozen.criteria[0])).toBe(true);
    expect(() => {
      (frozen.criteria as unknown as CriterionDefinition[]).push(frozen.criteria[0] as unknown as CriterionDefinition);
    }).toThrow(TypeError);
  });

  it.each([
    {
      label: 'missing format',
      input: { id: 'ok-id', name: 'Bad', criteria: [{ id: 'c1', name: 'C1', category: 'technical', type: 'gltf-valid' }] },
      expectedPath: 'format',
    },
    {
      label: 'empty criteria array',
      input: { format: CRITERIA_FORMAT, id: 'ok-id', name: 'Empty', criteria: [] },
      expectedPath: 'criteria',
    },
    {
      label: 'duplicate criterion id',
      input: makeCriteria([
        { id: 'dup-id', name: 'One', category: 'technical', type: 'gltf-valid' },
        { id: 'dup-id', name: 'Two', category: 'visual', type: 'ground-contact' },
      ]),
      expectedPath: 'criteria[1].id',
      expectedMessage: /Duplicate criterion id/,
    },
    {
      label: 'category/type mismatch',
      input: makeCriteria([
        { id: 'mismatch', name: 'Wrong Cat', category: 'visual', type: 'geometry-budget', maxTriangles: 100 } as never,
      ]),
      expectedPath: 'criteria[0].category',
      expectedMessage: /expected category "technical"/,
    },
    {
      label: 'invalid regex in garment-penetration',
      input: makeCriteria([
        { id: 'bad-re', name: 'Bad Regex', category: 'deformation', type: 'garment-penetration', garments: '[unclosed' },
      ]),
      expectedPath: 'criteria[0].garments',
      expectedMessage: /Invalid regular expression/,
    },
    {
      label: 'unknown top-level key (.strict)',
      input: { ...makeCriteria([{ id: 'c1', name: 'C1', category: 'technical', type: 'gltf-valid' }]), extraKey: true },
      expectedPath: '$',
    },
    {
      label: 'unknown criterion key (.strict)',
      input: makeCriteria([{ id: 'c1', name: 'C1', category: 'technical', type: 'gltf-valid', unknownField: 1 } as never]),
      expectedPath: 'criteria[0]',
    },
    {
      label: 'geometry-budget without any limit',
      input: makeCriteria([{ id: 'no-limit', name: 'No Limit', category: 'technical', type: 'geometry-budget' }]),
      expectedPath: 'criteria[0]',
    },
    {
      label: 'bounds-pivot without any expectation',
      input: makeCriteria([{ id: 'no-bounds', name: 'No Bounds', category: 'technical', type: 'bounds-pivot' }]),
      expectedPath: 'criteria[0]',
    },
    {
      label: 'proportions without any constraint',
      input: makeCriteria([{ id: 'no-prop', name: 'No Prop', category: 'visual', type: 'proportions' }]),
      expectedPath: 'criteria[0]',
    },
    {
      label: 'material-style without any constraint',
      input: makeCriteria([{ id: 'no-mat', name: 'No Mat', category: 'visual', type: 'material-style' }]),
      expectedPath: 'criteria[0]',
    },
    {
      label: 'non-positive maxTriangles',
      input: makeCriteria([{ id: 'zero-tris', name: 'Zero Tris', category: 'technical', type: 'geometry-budget', maxTriangles: 0 }]),
      expectedPath: 'criteria[0].maxTriangles',
    },
    {
      label: 'non-positive expectHeight',
      input: makeCriteria([{ id: 'neg-height', name: 'Neg Height', category: 'technical', type: 'bounds-pivot', expectHeight: -1 }]),
      expectedPath: 'criteria[0].expectHeight',
    },
    {
      label: 'renderVertexBudget without target uefn',
      input: makeCriteria([{ id: 'bad-budget', name: 'Bad Budget', category: 'technical', type: 'gltf-valid', renderVertexBudget: 1000 }]),
      expectedPath: 'criteria[0].renderVertexBudget',
    },
    {
      label: 'empty pose-deformation states',
      input: makeCriteria([{ id: 'empty-states', name: 'Empty States', category: 'deformation', type: 'pose-deformation', states: [] }]),
      expectedPath: 'criteria[0].states',
    },
  ])('rejects $label with CriteriaValidationError and actionable path', ({ input, expectedPath, expectedMessage }) => {
    let caught: unknown;
    try {
      parseCriteria(input);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CriteriaValidationError);
    const err = caught as CriteriaValidationError;
    expect(err.code).toBe('CRITERIA_VALIDATION_ERROR');
    expect(err.issues.length).toBeGreaterThan(0);
    expect(err.issues.some(i => i.path === expectedPath || i.path.startsWith(expectedPath))).toBe(true);
    if (expectedMessage) {
      expect(err.issues.some(i => expectedMessage.test(i.message))).toBe(true);
    }
  });

  it('loads criteria from disk, rejects invalid JSON/schema, and detects in-memory or on-disk tampering', async () => {
    const dir = await makeTempDir();
    const validPath = join(dir, 'criteria.json');
    const badJsonPath = join(dir, 'bad-json.json');
    const badSchemaPath = join(dir, 'bad-schema.json');

    const doc = makeCriteria([
      { id: 'c1', name: 'Valid GLB', category: 'technical', type: 'gltf-valid' },
      { id: 'c2', name: 'Grounded', category: 'visual', type: 'ground-contact', floorY: 0 },
    ]);
    const rawText = JSON.stringify(doc, null, 2);
    await writeFile(validPath, rawText, 'utf8');
    await writeFile(badJsonPath, '{ not valid json', 'utf8');
    await writeFile(badSchemaPath, JSON.stringify({ format: CRITERIA_FORMAT, id: 'x', name: 'X', criteria: [] }), 'utf8');

    const loaded = await loadCriteriaFile(validPath);
    expect(loaded.filePath).toBe(validPath);
    expect(loaded.rawSha256).toBe(createHash('sha256').update(rawText, 'utf8').digest('hex'));
    expect(loaded.canonicalSha256).toBe(canonicalCriteriaHash(parseCriteria(doc)));
    expect(Object.isFrozen(loaded.criteria)).toBe(true);
    await expect(assertCriteriaUnchanged(loaded)).resolves.toBeUndefined();

    // Invalid JSON file
    await expect(loadCriteriaFile(badJsonPath)).rejects.toMatchObject({ code: 'INVALID_JSON', filePath: badJsonPath });
    // Invalid schema file
    await expect(loadCriteriaFile(badSchemaPath)).rejects.toBeInstanceOf(CriteriaValidationError);

    // On-disk tampering (even changing content/hash)
    await writeFile(validPath, JSON.stringify({ ...doc, name: 'Tampered Name' }, null, 2), 'utf8');
    await expect(assertCriteriaUnchanged(loaded)).rejects.toMatchObject({ code: 'CRITERIA_MUTATED' });

    // Restore file and test in-memory tampering on a mutable clone wrapper
    await writeFile(validPath, rawText, 'utf8');
    const tamperedMemory = {
      ...loaded,
      criteria: { ...structuredClone(doc), name: 'Mutated In Memory' },
    };
    await expect(assertCriteriaUnchanged(tamperedMemory as never)).rejects.toMatchObject({ code: 'CRITERIA_MUTATED' });
  });
});

describe('evaluateMesh and evaluateProject', () => {
  it('rejects malformed non-GLB input upfront before running criteria', async () => {
    const criteria = makeCriteria([{ id: 'c1', name: 'Valid', category: 'technical', type: 'gltf-valid' }]);
    await expect(evaluateMesh(new Uint8Array([1, 2, 3, 4, 5]), criteria)).rejects.toThrow(/glTF|GLB|magic|short/i);
  });

  it('evaluates a passing rigged fixture across technical, visual (including browser renders & visualJudge), and deformation criteria with 1:1 results', async () => {
    const dir = await makeTempDir('mesh-eval-pass-');
    const renderDir = join(dir, 'renders');
    const project = passingRiggedProject();

    const judgeCalls: VisualJudgeContext[] = [];
    const criteria = makeCriteria([
      { id: 't-gltf', name: 'GLB valid', category: 'technical', type: 'gltf-valid', maxWarnings: 0 },
      { id: 't-budget', name: 'Budget', category: 'technical', type: 'geometry-budget', maxTriangles: 500, maxMaterials: 10, maxMeshes: 10, maxClips: 1, maxTracks: 2, maxKeys: 21 },
      { id: 't-bounds', name: 'Bounds', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0, expectSize: [0.7, 1.0, 0.3], tolerance: 0.005 },
      { id: 't-conn', name: 'Animated skip allowed', category: 'technical', type: 'part-connectivity', allowAnimatedSkip: true },
      { id: 't-nodes', name: 'Required nodes', category: 'technical', type: 'required-nodes', nodes: [{ name: 'torso', kind: 'mesh' }, { name: 'tail', kind: 'bone' }] },
      { id: 'v-ground', name: 'Grounded', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.01 },
      {
        id: 'v-prop',
        name: 'Proportions',
        category: 'visual',
        type: 'proportions',
        widthToHeight: [0.65, 0.75],
        depthToHeight: [0.25, 0.35],
        symmetryX: { tolerance: 0.005 },
        partRatios: [{ partA: 'torso', partB: 'head', axis: 'y', min: 2.0, max: 2.8 }],
      },
      {
        id: 'v-mat',
        name: 'Materials',
        category: 'visual',
        type: 'material-style',
        requireNamedMaterials: true,
        forbidInwardLathes: true,
        forbidVertexColorOnly: true,
        partRules: [{ part: 'torso', color: '#3366cc', colorTolerance: 0.03, metalnessRange: [0.1, 0.3], roughnessRange: [0.4, 0.6] }],
      },
      { id: 'v-frame', name: 'Framing', category: 'visual', type: 'render-framing', views: ['front', 'perspective'], minCoverage: 0.03, maxCoverage: 0.9, requireFullyInFrame: true, width: 160, height: 160 },
      { id: 'v-vis', name: 'Part visibility', category: 'visual', type: 'render-part-visibility', view: 'front', parts: { torso: { minPixels: 50 }, head: { minPixels: 20 } }, width: 160, height: 160 },
      { id: 'v-judge', name: 'Visual judge', category: 'visual', type: 'visual-rubric', rubric: 'Verify clean silhouette', views: ['front', 'perspective'] },
      { id: 'v-insp', name: 'Manual inspection', category: 'visual', type: 'visual-rubric', rubric: 'Verify manual inspection pass' },
      { id: 'd-clip', name: 'Clip quality', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: false },
      {
        id: 'd-pose',
        name: 'Pose deformation',
        category: 'deformation',
        type: 'pose-deformation',
        states: [{ name: 'wag-peak', clip: 'wag', phase: 0.25, minVertexDisplacement: { part: 'crest', minMeters: 0.05 }, forbidInvertedTriangles: true }],
      },
    ]);

    const { glb, report } = await evaluateProject(project, criteria, {
      renderDir,
      inspections: { 'v-insp': { status: 'pass', notes: 'Looks clean' } },
      visualJudge: async (ctx) => {
        judgeCalls.push(ctx);
        return { status: 'pass', notes: 'Approved by judge' };
      },
    });

    expect(glb.byteLength).toBeGreaterThan(100);
    expect(report.format).toBe(EVALUATION_FORMAT);
    expect(report.results.filter(r => !r.ok)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.failingIds).toEqual([]);
    expect(report.results.map(r => r.id)).toEqual(criteria.criteria.map(c => c.id));
    expect(report.results.every(r => r.status === 'pass' && r.ok && r.findings.length === 0)).toBe(true);
    expect(report.summary).toEqual({
      total: 14,
      passed: 14,
      failed: 0,
      requiredFailed: 0,
      advisoryFailed: 0,
      byCategory: {
        technical: { total: 5, passed: 5, failed: 0 },
        visual: { total: 7, passed: 7, failed: 0 },
        deformation: { total: 2, passed: 2, failed: 0 },
      },
    });

    expect(judgeCalls).toHaveLength(1);
    expect(judgeCalls[0].renders.map(r => r.view)).toEqual(['front', 'perspective']);
    for (const render of judgeCalls[0].renders) {
      expect(render.png.byteLength).toBeGreaterThan(50);
    }
    expect(report.renders).toBeDefined();
    expect(Object.keys(report.renders!)).toEqual(expect.arrayContaining(['v-frame_front', 'v-frame_perspective', 'v-vis', 'v-judge_front', 'v-judge_perspective']));
    for (const entry of Object.values(report.renders!)) {
      expect(entry.path).toBeDefined();
      const info = await stat(entry.path!);
      expect(info.size).toBeGreaterThan(50);
    }
  }, 120_000);

  it('passes static connectivity, garment-penetration, enclosure-clearance, and face-contract fixtures, and keeps report ok when only advisory fails', async () => {
    const staticGlb = await exportGLB(passingStaticLatheProject(false));
    const staticCriteria = makeCriteria([
      { id: 'conn-static', name: 'Static connected', category: 'technical', type: 'part-connectivity', maxGap: 0.01, allowAnimatedSkip: false },
      { id: 'sil-ok', name: 'Silhouette', category: 'technical', type: 'silhouette-continuity', axis: 'y', bins: 32 },
      { id: 'advisory-miss', name: 'Advisory missing node', category: 'technical', severity: 'advisory', type: 'required-nodes', nodes: [{ name: 'optional_socket' }] },
    ]);
    const staticReport = await evaluateMesh(staticGlb, staticCriteria);
    expect(staticReport.ok).toBe(true);
    expect(staticReport.summary.advisoryFailed).toBe(1);
    expect(staticReport.summary.requiredFailed).toBe(0);
    expect(staticReport.failingIds).toEqual(['advisory-miss']);
    expect(staticReport.results.find(r => r.id === 'conn-static')?.status).toBe('pass');

    const garmentReport = await evaluateMesh(
      await dressedGLB({ flex: 4 }),
      makeCriteria([{ id: 'garment-ok', name: 'Garments clear', category: 'deformation', type: 'garment-penetration', samples: 6 }]),
    );
    expect(garmentReport.ok).toBe(true);

    const enclosureReport = await evaluateMesh(
      await helmetGLB(),
      makeCriteria([{ id: 'enc-ok', name: 'Helmet clearance', category: 'technical', type: 'enclosure-clearance', requireDeclared: true }]),
    );
    expect(enclosureReport.ok).toBe(true);

    const faceReport = await evaluateMesh(
      encodeHead(passingHead()),
      makeCriteria([{ id: 'face-ok', name: 'Face contract', category: 'deformation', type: 'face-contract', contract: 'arkit-face/1' }]),
    );
    expect(faceReport.ok).toBe(true);

    const walkSpeed = 0.6 / (0.55 * 1.2);
    const walkReport = await evaluateMesh(
      await walkerGLB(),
      makeCriteria([
        {
          id: 'walk-clip-ok',
          name: 'Full gait clip quality',
          category: 'deformation',
          type: 'clip-quality',
          clip: 'walk',
          feet: ['foot_l', 'foot_r'],
          speed: walkSpeed,
          requireAllEvaluated: true,
        },
      ]),
    );
    expect(walkReport.ok).toBe(true);
  }, 60_000);

  describe('intentional failing fixtures in technical category', () => {
    it('fails geometry-budget, bounds-pivot, required-nodes, and enclosure-clearance', async () => {
      let project = createProject('tech-fail');
      project = applyOperation(project, {
        op: 'add',
        part: { name: 'box_a', geometry: { type: 'box', size: [0.5, 2.0, 0.5] }, position: [0, 0, 0], color: '#888888' },
      });
      const glb = await exportGLB(project);

      const criteria = makeCriteria([
        { id: 'budget', name: 'Budget', category: 'technical', type: 'geometry-budget', maxTriangles: 4 },
        { id: 'pivot', name: 'Pivot & height', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0, expectSize: [1.0, 1.0, 1.0], tolerance: 0.001 },
        { id: 'nodes', name: 'Missing node', category: 'technical', type: 'required-nodes', nodes: [{ name: 'missing_socket', kind: 'mesh' }, { name: 'box_a', kind: 'bone' }] },
        { id: 'enclosure', name: 'Missing enclosure', category: 'technical', type: 'enclosure-clearance', requireDeclared: true },
      ]);

      const report = await evaluateMesh(glb, criteria);
      expect(report.ok).toBe(false);
      expect(report.summary.failed).toBe(4);
      expect(report.failingIds).toEqual(['budget', 'pivot', 'nodes', 'enclosure']);

      expect(report.results[0].findings[0].code).toBe('GEOMETRY_BUDGET_EXCEEDED');
      expect(report.results[1].findings.map(f => f.code)).toEqual(['PIVOT_MISMATCH', 'HEIGHT_MISMATCH', 'BOUNDS_SIZE_MISMATCH']);
      expect(report.results[2].findings.map(f => f.code)).toEqual(['NODE_NOT_FOUND', 'NODE_KIND_MISMATCH']);
      expect(report.results[3].findings[0].code).toBe('NO_ENCLOSURES_DECLARED');
    });

    it('fails part-connectivity on detached parts, unallowed animated skips, and unreadable Draco geometry', async () => {
      // 1. Detached static parts
      let detachedProject = createProject('detached');
      detachedProject = applyOperation(detachedProject, { op: 'add', part: { name: 'left', geometry: { type: 'box', size: [0.2, 0.2, 0.2] }, position: [-0.5, 0.1, 0] } });
      detachedProject = applyOperation(detachedProject, { op: 'add', part: { name: 'right', geometry: { type: 'box', size: [0.2, 0.2, 0.2] }, position: [0.5, 0.1, 0] } });
      const detachedGlb = await exportGLB(detachedProject);
      const detachedReport = await evaluateMesh(
        detachedGlb,
        makeCriteria([{ id: 'conn', name: 'Connected', category: 'technical', type: 'part-connectivity', maxGap: 0.01 }]),
      );
      expect(detachedReport.ok).toBe(false);
      expect(detachedReport.results[0].findings[0].code).toBe('DETACHED_PART');

      // 2. Animated GLB with allowAnimatedSkip: false (default) fails explicitly instead of skipping
      const animGlb = await wagGLB();
      const animConnReport = await evaluateMesh(
        animGlb,
        makeCriteria([{ id: 'conn-anim', name: 'Connectivity strict', category: 'technical', type: 'part-connectivity' }]),
      );
      expect(animConnReport.ok).toBe(false);
      expect(animConnReport.results[0].findings[0].code).toBe('CONNECTIVITY_NOT_EVALUATED');

      // 3. Unreadable Draco geometry fails even when allowAnimatedSkip: true
      const dracoGlb = patchGlbJson(detachedGlb, (json) => {
        const meshes = json.meshes as Array<{ primitives: Array<{ extensions?: Record<string, unknown> }> }>;
        meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } };
      });
      const dracoReport = await evaluateMesh(
        dracoGlb,
        makeCriteria([{ id: 'conn-draco', name: 'Draco unreadable', category: 'technical', type: 'part-connectivity', allowAnimatedSkip: true }]),
      );
      expect(dracoReport.ok).toBe(false);
      expect(dracoReport.results[0].findings[0].code).toBe('CONNECTIVITY_NOT_EVALUATED');
    });

    it('fails gltf-valid on a structurally invalid GLB container', async () => {
      const baseGlb = await exportGLB(passingStaticLatheProject(false));
      const invalidGlb = patchGlbJson(baseGlb, (json) => {
        const nodes = json.nodes as Array<Record<string, unknown>>;
        nodes.push({ name: 'dangling', mesh: 999 });
      });
      const report = await evaluateMesh(
        invalidGlb,
        makeCriteria([{ id: 'gltf', name: 'glTF Valid', category: 'technical', type: 'gltf-valid' }]),
      );
      expect(report.ok).toBe(false);
      expect(report.results[0].status).toBe('fail');
      expect(report.results[0].findings.length).toBeGreaterThan(0);
    });
  });

  describe('intentional failing fixtures in visual category', () => {
    it('fails ground-contact, proportions, and material-style (including inward lathes with/without project)', async () => {
      // Floating, asymmetric, wrong-color/roughness project with inward lathe
      let badProject = passingStaticLatheProject(true);
      badProject = applyOperation(badProject, {
        op: 'update',
        name: 'cap',
        changes: { position: [0.35, 1.5, 0], color: '#ff0000', material: { name: 'red_metal', metalness: 0.9, roughness: 0.9 } },
      });
      badProject = applyOperation(badProject, {
        op: 'update',
        name: 'pedestal',
        changes: { position: [0, 0.8, 0] },
      });
      const badGlb = await exportGLB(badProject);

      // Unnamed material GLB variant
      const unnamedGlb = patchGlbJson(badGlb, (json) => {
        const mats = json.materials as Array<{ name?: string }>;
        for (const m of mats) delete m.name;
      });

      const criteriaWithLathe = makeCriteria([
        { id: 'ground', name: 'Ground', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.01 },
        { id: 'prop', name: 'Proportions', category: 'visual', type: 'proportions', widthToHeight: [0.05, 0.1], symmetryX: { tolerance: 0.005 }, partRatios: [{ partA: 'cap', partB: 'pedestal', axis: 'y', min: 1.5 }] },
        {
          id: 'mat',
          name: 'Material',
          category: 'visual',
          type: 'material-style',
          forbidInwardLathes: true,
          partRules: [
            { part: 'cap', color: '#0000ff', roughnessRange: [0.1, 0.3], metalnessRange: [0.0, 0.2] },
            { part: 'missing_part', color: '#ffffff' },
          ],
        },
        { id: 'rubric-missing', name: 'No Judge', category: 'visual', type: 'visual-rubric', rubric: 'Must have judge or inspection' },
      ]);

      // 1. With project: triggers LATHE_PROFILE_INWARD
      const withProj = await evaluateMesh(badGlb, criteriaWithLathe, { project: badProject });
      expect(withProj.ok).toBe(false);
      expect(withProj.failingIds).toEqual(['ground', 'prop', 'mat', 'rubric-missing']);
      expect(withProj.results[0].findings[0].code).toBe('GROUND_CONTACT_MISMATCH');
      expect(withProj.results[1].findings.map(f => f.code)).toEqual(expect.arrayContaining(['PROPORTION_OUT_OF_RANGE', 'SYMMETRY_MISMATCH', 'PART_RATIO_OUT_OF_RANGE']));
      expect(withProj.results[2].findings.map(f => f.code)).toEqual(expect.arrayContaining([
        'LATHE_PROFILE_INWARD',
        'PART_NOT_FOUND',
        'MATERIAL_COLOR_MISMATCH',
        'MATERIAL_PROPERTY_MISMATCH',
      ]));
      expect(withProj.results[3].findings[0].code).toBe('VISUAL_INSPECTION_REQUIRED');

      // 2. Without project: forbidInwardLathes fails explicitly with PROJECT_REQUIRED_FOR_LINT; unnamed materials fail UNNAMED_MATERIAL
      const noProjReport = await evaluateMesh(
        unnamedGlb,
        makeCriteria([
          { id: 'mat-noproj', name: 'Mat no project', category: 'visual', type: 'material-style', requireNamedMaterials: true, forbidInwardLathes: true },
        ]),
      );
      expect(noProjReport.ok).toBe(false);
      expect(noProjReport.results[0].findings.map(f => f.code)).toEqual(expect.arrayContaining(['UNNAMED_MATERIAL', 'PROJECT_REQUIRED_FOR_LINT']));
    });

    it('fails render-framing, render-part-visibility (occluded + missing part/clip), and visual-rubric failure verdicts', async () => {
      let project = createProject('render-fail');
      // Large opaque outer shell completely enclosing a tiny core
      project = applyOperation(project, {
        op: 'add',
        part: { name: 'outer_shell', geometry: { type: 'box', size: [1.0, 1.0, 1.0] }, position: [0, 0.5, 0], color: '#445566' },
      });
      project = applyOperation(project, {
        op: 'add',
        part: { name: 'hidden_core', geometry: { type: 'box', size: [0.1, 0.1, 0.1] }, position: [0, 0.5, 0], color: '#ff0000' },
      });
      const glb = await exportGLB(project);

      const criteria = makeCriteria([
        { id: 'frame-too-high', name: 'Coverage cap', category: 'visual', type: 'render-framing', views: ['front'], minCoverage: 0, maxCoverage: 0.01, width: 160, height: 160 },
        { id: 'vis-occluded', name: 'Occluded part', category: 'visual', type: 'render-part-visibility', view: 'front', parts: { hidden_core: { minPixels: 10 } }, width: 160, height: 160 },
        { id: 'vis-missing', name: 'Missing part & clip', category: 'visual', type: 'render-part-visibility', view: 'front', clip: 'nonexistent_clip', parts: { nonexistent_part: { minPixels: 1 } }, width: 160, height: 160 },
        { id: 'rubric-insp-fail', name: 'Inspection fail', category: 'visual', type: 'visual-rubric', rubric: 'Check seams' },
        { id: 'rubric-judge-fail', name: 'Judge fail', category: 'visual', type: 'visual-rubric', rubric: 'Check silhouette', views: ['front'] },
      ]);

      const report = await evaluateMesh(glb, criteria, {
        inspections: parseInspectionFile({
          inspections: {
            'rubric-insp-fail': { status: 'fail', notes: 'Seam gap visible in front view' },
          },
        }),
        visualJudge: async () => ({
          status: 'fail',
          findings: [{ code: 'SILHOUETTE_BLOCKY', message: 'Cube silhouette is too blocky' }],
        }),
      });

      expect(report.ok).toBe(false);
      expect(report.failingIds).toEqual(['frame-too-high', 'vis-occluded', 'vis-missing', 'rubric-insp-fail', 'rubric-judge-fail']);
      expect(report.results[0].findings[0].code).toBe('FRAMING_COVERAGE_TOO_HIGH');
      expect(report.results[1].findings[0].code).toBe('PART_VISIBILITY_TOO_LOW');
      expect(report.results[2].findings.map(f => f.code)).toEqual(['PART_NOT_FOUND', 'CLIP_NOT_FOUND']);
      expect(report.results[3].findings[0].code).toBe('VISUAL_INSPECTION_FAILED');
      expect(report.results[4].findings[0].code).toBe('SILHOUETTE_BLOCKY');
    }, 120_000);

    it('rejects malformed inspection JSON in parseInspectionFile', () => {
      expect(() => parseInspectionFile({ bad: { status: 'maybe' } })).toThrow(/Invalid inspection file/);
      expect(() => parseInspectionFile({ inspections: { c1: { status: 'pass', extra: 1 } } })).toThrow(/Invalid inspection file/);
    });
  });

  describe('intentional failing fixtures in deformation category', () => {
    it('fails clip-quality on loop discontinuity, velocity spike, missing clip, and not-evaluated foot checks', async () => {
      const seamGlb = await wagGLB({ seamDegrees: 25 });
      const spikeGlb = await wagGLB({ spike: { index: 10, degrees: 75 } });

      const seamReport = await evaluateMesh(
        seamGlb,
        makeCriteria([
          { id: 'loop', name: 'Loop seam', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: false },
          { id: 'missing-clip', name: 'Missing clip', category: 'deformation', type: 'clip-quality', clip: 'walk' },
        ]),
      );
      expect(seamReport.ok).toBe(false);
      expect(seamReport.failingIds).toEqual(['loop', 'missing-clip']);
      expect(seamReport.results[0].findings[0].code).toBe('CLIP_CHECK_FAILED');
      expect(seamReport.results[0].findings[0].target).toContain('loop-discontinuity');
      expect(seamReport.results[1].findings.length).toBeGreaterThan(0);

      const notEvaluatedReport = await evaluateMesh(
        await wagGLB(),
        makeCriteria([
          { id: 'missing-foot', name: 'Unevaluated foot', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: true },
        ]),
      );
      expect(notEvaluatedReport.ok).toBe(false);
      expect(notEvaluatedReport.results[0].findings[0].code).toBe('CLIP_CHECK_NOT_EVALUATED');

      const spikeReport = await evaluateMesh(
        spikeGlb,
        makeCriteria([{ id: 'spike', name: 'Velocity spike', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: false }]),
      );
      expect(spikeReport.ok).toBe(false);
      expect(spikeReport.results[0].findings[0].code).toBe('CLIP_CHECK_FAILED');
      expect(spikeReport.results[0].findings[0].target).toContain('velocity-spike');
    });

    it('fails garment-penetration on intrusion and NO_GARMENT_PARTS when allowEmpty is false', async () => {
      const intrusionReport = await evaluateMesh(
        await dressedGLB(),
        makeCriteria([{ id: 'garment-hit', name: 'Garment collision', category: 'deformation', type: 'garment-penetration', samples: 6 }]),
      );
      expect(intrusionReport.ok).toBe(false);
      expect(intrusionReport.results[0].findings[0].code).toBe('GARMENT_PENETRATION');

      const noGarmentsReport = await evaluateMesh(
        await wagGLB(),
        makeCriteria([{ id: 'no-garments', name: 'Require garments', category: 'deformation', type: 'garment-penetration', allowEmpty: false }]),
      );
      expect(noGarmentsReport.ok).toBe(false);
      expect(noGarmentsReport.results[0].findings.map(f => f.code)).toContain('NO_GARMENT_PARTS');
    });

    it('fails pose-deformation on insufficient displacement, missing bone/clip/part, and inverted triangles', async () => {
      const glb = await exportGLB(wagProject());

      const report = await evaluateMesh(
        glb,
        makeCriteria([
          {
            id: 'low-disp',
            name: 'Too little displacement',
            category: 'deformation',
            type: 'pose-deformation',
            states: [{ name: 'rest-check', poses: { tail: { rotation: [0, 0, 1] } }, minVertexDisplacement: { part: 'tailtip', minMeters: 0.5 } }],
          },
          {
            id: 'missing-targets',
            name: 'Missing clip/bone/part',
            category: 'deformation',
            type: 'pose-deformation',
            states: [{ name: 'bad-refs', clip: 'no_clip', poses: { no_bone: { rotation: [0, 0, 10] } }, minVertexDisplacement: { part: 'no_part', minMeters: 0.01 } }],
          },
          {
            id: 'inverted-tris',
            name: 'Inverted triangles',
            category: 'deformation',
            type: 'pose-deformation',
            states: [{ name: 'flip', poses: { tail: { rotation: [0, 0, 180] } }, forbidInvertedTriangles: true }],
          },
        ]),
      );

      expect(report.ok).toBe(false);
      expect(report.failingIds).toEqual(['low-disp', 'missing-targets', 'inverted-tris']);
      expect(report.results[0].findings[0].code).toBe('INSUFFICIENT_DEFORMATION');
      expect(report.results[1].findings.map(f => f.code)).toEqual(['CLIP_NOT_FOUND', 'BONE_NOT_FOUND', 'PART_NOT_FOUND']);
      expect(report.results[2].findings[0].code).toBe('INVERTED_TRIANGLES');
    });
  });

  it('produces zero-byte test file cleanliness check (sanity: temp files written via mkdtemp only)', async () => {
    const dir = await makeTempDir('mesh-file-load-');
    const path = join(dir, 'c.json');
    const c = makeCriteria([{ id: 'ok', name: 'OK', category: 'technical', type: 'gltf-valid' }]);
    await writeFile(path, JSON.stringify(c), 'utf8');
    const loaded = await loadCriteriaFile(path);
    const report = await evaluateMesh(await wagGLB(), loaded);
    expect(report.criteriaSha256).toBe(loaded.canonicalSha256);
    const diskBytes = await readFile(path, 'utf8');
    expect(diskBytes).toContain('test-criteria');
  });

  it('handles case-insensitive X-symmetry naming without false-matching words like leftovers', async () => {
    const buildSymProject = (rightArmX: number): Project => {
      let p = createProject('sym-naming');
      const add = (name: string, x: number) => {
        p = applyOperation(p, { op: 'add', part: { name, geometry: { type: 'box', size: [0.2, 0.2, 0.2] }, position: [x, 0.5, 0] } });
      };
      add('LeftArm', 0.35);
      add('RightArm', rightArmX);
      add('LEFT_leg', 0.15);
      add('RIGHT_leg', -0.15);
      add('podLEFT', 0.55);
      add('podRIGHT', -0.55);
      add('leftovers', 0);
      return p;
    };

    const symCriteria = makeCriteria([
      { id: 'v-sym', name: 'Symmetry X', category: 'visual', type: 'proportions', symmetryX: { tolerance: 0.005 } },
    ]);

    const passReport = await evaluateMesh(await exportGLB(buildSymProject(-0.35)), symCriteria);
    expect(passReport.ok).toBe(true);
    expect(passReport.results[0].findings).toEqual([]);

    const failReport = await evaluateMesh(await exportGLB(buildSymProject(-0.48)), symCriteria);
    expect(failReport.ok).toBe(false);
    expect(failReport.results[0].findings.some(f => f.code === 'SYMMETRY_MISMATCH' && f.target === 'LeftArm / RightArm')).toBe(true);
  });

  it('evaluates pose-deformation and posed ground-contact cleanly on a GLB with embedded textures', async () => {
    const baseGlb = await exportGLB(passingRiggedProject());
    const texturedGlb = patchGlbJson(baseGlb, (json) => {
      json.images = [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }];
      json.samplers = [{}];
      json.textures = [{ sampler: 0, source: 0 }];
      const mats = (json.materials ?? []) as Array<{ pbrMetallicRoughness?: Record<string, unknown> }>;
      if (mats[0]?.pbrMetallicRoughness) {
        mats[0].pbrMetallicRoughness.baseColorTexture = { index: 0 };
      }
    });

    const criteria = makeCriteria([
      { id: 'v-ground-posed', name: 'Posed ground contact', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.01, clip: 'wag', sampleTime: 0 },
      {
        id: 'd-pose-tex',
        name: 'Pose deformation with embedded textures',
        category: 'deformation',
        type: 'pose-deformation',
        states: [{ name: 'peak', clip: 'wag', phase: 0.25, minVertexDisplacement: { part: 'crest', minMeters: 0.05 }, forbidInvertedTriangles: true }],
      },
    ]);

    const report = await evaluateMesh(texturedGlb, criteria);
    expect(report.results.filter(r => !r.ok)).toEqual([]);
    expect(report.ok).toBe(true);
  });
});
