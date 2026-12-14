/** @lane merge */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CRITERIA_FORMAT,
  loadCriteriaFile,
  type CriteriaDefinition,
  type CriterionDefinition,
  type CriterionSeverity,
} from '../src/criteria.ts';
import { applyOperation, createProject } from '../src/core/model.ts';
import type { Project, Vec2 } from '../src/core/types.ts';
import { exportGLB } from '../src/export.ts';
import {
  IMPROVE_FORMAT,
  runImprovementLoop,
  type ImproveReport,
} from '../src/improve.ts';
import { Workspace } from '../src/workspace.ts';
import { wagClip, wagProject } from './helpers/clip-glb.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'mesh-improve-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type CriterionInput = CriterionDefinition extends infer T
  ? T extends CriterionDefinition
    ? Omit<T, 'severity'> & { severity?: CriterionSeverity }
    : never
  : never;

function makeCriteria(criteria: CriterionInput[], id = 'improve-criteria'): CriteriaDefinition {
  return {
    format: CRITERIA_FORMAT,
    id,
    name: 'Improvement Acceptance Criteria',
    criteria: criteria.map(c => ({ severity: 'required', ...c }) as CriterionDefinition),
  };
}

/**
 * Failing project with multiple defects across technical & visual categories:
 * - Inward lathe profile with hard corners (LATHE_PROFILE_INWARD)
 * - High segment count (segments: 48 -> exceeds maxTriangles: 260; requires >1 iteration to converge)
 * - Off-center and floating (bounds-pivot & ground-contact fail)
 * - Detached cap part (DETACHED_PART)
 * - Unnamed materials, wrong color/roughness, and >1 distinct material
 */
function multiDefectProject(): Project {
  const outward: Vec2[] = [[0, -0.5], [0.4, -0.5], [0.4, -0.2], [0.25, 0.2], [0.2, 0.5], [0, 0.5]];
  const inward = [...outward].reverse();
  let project = createProject('defect-pedestal');
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'pedestal',
      geometry: { type: 'lathe', size: [1, 1, 1], segments: 48, profile: inward, corners: [1, 2] },
      position: [0.4, 1.5, 0.3],
      color: '#ff2222',
      material: { metalness: 0.2, roughness: 0.9 },
    },
  });
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'cap',
      geometry: { type: 'box', size: [0.3, 0.2, 0.3] },
      position: [0.4, 2.5, 0.3],
      color: '#22ff22',
      material: { metalness: 0.8, roughness: 0.9 },
    },
  });
  return project;
}

function cleanBoxProject(): Project {
  return applyOperation(createProject('clean-box'), {
    op: 'add',
    part: {
      name: 'body',
      geometry: { type: 'box', size: [0.5, 1.0, 0.5] },
      position: [0, 0.5, 0],
      color: '#336699',
      material: { name: 'body_mat', metalness: 0.1, roughness: 0.5 },
    },
  });
}

describe('runImprovementLoop', () => {
  it('transitions a multi-defect mesh across technical and visual criteria to all-passed via builtinAutoImprover without mutating criteria', async () => {
    const dir = await makeTempDir();
    const criteriaPath = join(dir, 'criteria.json');
    const outDir = join(dir, 'out');

    const criteriaDoc = makeCriteria([
      { id: 't-gltf', name: 'Valid GLB', category: 'technical', type: 'gltf-valid', maxWarnings: 0 },
      { id: 't-budget', name: 'Triangle & material budget', category: 'technical', type: 'geometry-budget', maxTriangles: 260, maxMaterials: 1 },
      { id: 't-bounds', name: 'Bottom-center pivot and 1m height', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0, tolerance: 0.02 },
      { id: 't-conn', name: 'Connected parts', category: 'technical', type: 'part-connectivity', maxGap: 0.01 },
      { id: 'v-ground', name: 'Ground contact', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.02 },
      {
        id: 'v-mat',
        name: 'Material style',
        category: 'visual',
        type: 'material-style',
        requireNamedMaterials: true,
        forbidInwardLathes: true,
        partRules: [
          { part: 'pedestal', color: '#336699', roughnessRange: [0.3, 0.5], metalnessRange: [0.0, 0.3] },
          { part: 'cap', color: '#336699', roughnessRange: [0.3, 0.5], metalnessRange: [0.0, 0.3] },
        ],
      },
    ]);
    const rawCriteria = JSON.stringify(criteriaDoc, null, 2);
    await writeFile(criteriaPath, rawCriteria, 'utf8');
    const loaded = await loadCriteriaFile(criteriaPath);

    const report = await runImprovementLoop({
      criteria: loaded,
      project: multiDefectProject(),
      outDir,
      maxIterations: 6,
      stallLimit: 2,
    });

    expect(report.format).toBe(IMPROVE_FORMAT);
    expect(report.ok).toBe(true);
    expect(report.stopReason).toBe('all-passed');
    expect(report.criteriaId).toBe(loaded.criteria.id);
    expect(report.criteriaSha256).toBe(loaded.canonicalSha256);
    expect(report.initialEvaluation.ok).toBe(false);
    expect(report.initialEvaluation.failingIds).toEqual(
      expect.arrayContaining(['t-budget', 't-bounds', 't-conn', 'v-ground', 'v-mat']),
    );
    expect(report.finalEvaluation.ok).toBe(true);
    expect(report.finalEvaluation.failingIds).toEqual([]);
    expect(report.iterations.length).toBeGreaterThanOrEqual(2);

    for (const iter of report.iterations) {
      expect(iter.operationsApplied).toBeGreaterThan(0);
      expect(iter.beforeSha256).not.toBe(iter.afterSha256);
      expect(iter.delta.regressed).toEqual([]);
    }
    const allResolved = report.iterations.flatMap(i => i.delta.resolved);
    expect(allResolved).toEqual(expect.arrayContaining(['t-budget', 't-bounds', 't-conn', 'v-ground', 'v-mat']));

    // Verify artifacts on disk
    for (const rel of [
      'iter-00/model.glb',
      'iter-00/evaluation.json',
      'iter-01/model.glb',
      'iter-01/evaluation.json',
      'final-model.glb',
      'final-project.mesh.json',
      'final-evaluation.json',
      'improve-report.json',
    ]) {
      const info = await stat(join(outDir, rel));
      expect(info.size, rel).toBeGreaterThan(0);
    }

    const diskReport = JSON.parse(await readFile(join(outDir, 'improve-report.json'), 'utf8')) as ImproveReport;
    expect(diskReport.ok).toBe(true);
    expect(diskReport.stopReason).toBe('all-passed');

    // Criteria file on disk is completely untouched
    const afterCriteriaRaw = await readFile(criteriaPath, 'utf8');
    expect(afterCriteriaRaw).toBe(rawCriteria);
    expect(createHash('sha256').update(afterCriteriaRaw, 'utf8').digest('hex')).toBe(loaded.rawSha256);
  });

  it('repairs clip-quality loop-discontinuity via builtinAutoImprover', async () => {
    const dir = await makeTempDir('mesh-improve-clip-');
    const outDir = join(dir, 'out');
    const project = wagProject([wagClip('wag', { seamDegrees: 22, seamMetres: 0.04 })]);
    const criteria = makeCriteria([
      { id: 'd-clip', name: 'Loop clip quality', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: false },
    ]);

    const report = await runImprovementLoop({
      criteria,
      project,
      outDir,
      maxIterations: 3,
    });

    expect(report.ok).toBe(true);
    expect(report.stopReason).toBe('all-passed');
    expect(report.iterations).toHaveLength(1);
    expect(report.iterations[0].delta.resolved).toEqual(['d-clip']);
  });

  it('returns immediately with empty iterations when initial mesh already passes', async () => {
    const dir = await makeTempDir('mesh-improve-already-');
    const outDir = join(dir, 'out');
    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 1m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0 },
    ]);

    const report = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir,
    });

    expect(report.ok).toBe(true);
    expect(report.stopReason).toBe('all-passed');
    expect(report.iterations).toEqual([]);
    expect((await stat(join(outDir, 'final-model.glb'))).size).toBeGreaterThan(0);
    expect((await stat(join(outDir, 'iter-00/evaluation.json'))).size).toBeGreaterThan(0);
  });

  it('stops cleanly on max-iterations with accurate failure report when limit is reached before convergence', async () => {
    const dir = await makeTempDir('mesh-improve-maxiter-');
    const outDir = join(dir, 'out');
    const criteria = makeCriteria([
      { id: 't-budget', name: 'Tight triangles', category: 'technical', type: 'geometry-budget', maxTriangles: 260 },
    ]);

    // multiDefectProject starts at segments: 48; maxIterations: 1 only reduces to 33 (> 260 tris)
    const report = await runImprovementLoop({
      criteria,
      project: multiDefectProject(),
      outDir,
      maxIterations: 1,
      stallLimit: 2,
    });

    expect(report.ok).toBe(false);
    expect(report.stopReason).toBe('max-iterations');
    expect(report.iterations).toHaveLength(1);
    expect(report.finalEvaluation.ok).toBe(false);
    expect(report.finalEvaluation.failingIds).toEqual(['t-budget']);
  });

  it('stops cleanly with stalled when improver makes no progress', async () => {
    const dir = await makeTempDir('mesh-improve-stall-');
    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectHeight: 2.0 },
    ]);

    // Case 1: immediate stall on zero operations & unchanged mesh SHA
    const zeroOpReport = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir: join(dir, 'zero-op'),
      maxIterations: 5,
      stallLimit: 2,
      improver: async () => ({
        kind: 'operations',
        summary: 'No-op step',
        targetedCriteria: ['t-bounds'],
        operations: [],
      }),
    });
    expect(zeroOpReport.ok).toBe(false);
    expect(zeroOpReport.stopReason).toBe('stalled');
    expect(zeroOpReport.iterations).toHaveLength(1);

    // Case 2: mesh changes (different color) without reducing height error across stallLimit=2
    const noProgressReport = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir: join(dir, 'no-progress'),
      maxIterations: 5,
      stallLimit: 2,
      improver: async ({ iteration }) => ({
        kind: 'operations',
        summary: `Color tweak ${iteration}`,
        targetedCriteria: ['t-bounds'],
        operations: [{ op: 'update', name: 'body', changes: { color: iteration === 1 ? '#aa3333' : '#33aa33' } }],
      }),
    });
    expect(noProgressReport.ok).toBe(false);
    expect(noProgressReport.stopReason).toBe('stalled');
    expect(noProgressReport.iterations).toHaveLength(2);
    expect(noProgressReport.finalEvaluation.failingIds).toEqual(['t-bounds']);
  });

  it('stops with unrecoverable on improver abort, invalid operations, and raw GLB with auto strategy', async () => {
    const dir = await makeTempDir('mesh-improve-unrec-');
    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectHeight: 2.0 },
    ]);

    // 1. Explicit abort
    const abortReport = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir: join(dir, 'abort'),
      improver: async () => ({
        kind: 'abort',
        reason: 'BLOCKED_ON_ASSET: missing reference rig',
        targetedCriteria: ['t-bounds'],
      }),
    });
    expect(abortReport.ok).toBe(false);
    expect(abortReport.stopReason).toBe('unrecoverable');
    expect(abortReport.error?.code).toBe('BLOCKED_ON_ASSET');

    // 2. Invalid operation
    const badOpReport = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir: join(dir, 'bad-op'),
      improver: async () => ({
        kind: 'operations',
        summary: 'Remove non-existent part',
        targetedCriteria: ['t-bounds'],
        operations: [{ op: 'remove', name: 'missing_part' }],
      }),
    });
    expect(badOpReport.ok).toBe(false);
    expect(badOpReport.stopReason).toBe('unrecoverable');
    expect(badOpReport.error).toBeDefined();

    // 3. Raw GLB with strategy: 'auto'
    const glbBytes = await exportGLB(cleanBoxProject());
    const rawAutoReport = await runImprovementLoop({
      criteria,
      glbBytes,
      strategy: 'auto',
      outDir: join(dir, 'raw-auto'),
    });
    expect(rawAutoReport.ok).toBe(false);
    expect(rawAutoReport.stopReason).toBe('unrecoverable');
    expect(rawAutoReport.error?.code).toBe('AUTO_REPAIR_REQUIRES_PROJECT');
  });

  it('aborts with criteria-mutated when the criteria file on disk is tampered mid-loop', async () => {
    const dir = await makeTempDir('mesh-improve-tamper-');
    const criteriaPath = join(dir, 'criteria.json');
    const criteriaDoc = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectHeight: 2.0 },
    ]);
    await writeFile(criteriaPath, JSON.stringify(criteriaDoc, null, 2), 'utf8');
    const loaded = await loadCriteriaFile(criteriaPath);

    const report = await runImprovementLoop({
      criteria: loaded,
      project: cleanBoxProject(),
      outDir: join(dir, 'out'),
      improver: async () => {
        // Simulate an agent trying to weaken the criteria file from 2m to 1m
        const weakened = makeCriteria([
          { id: 't-bounds', name: 'Height 1m', category: 'technical', type: 'bounds-pivot', expectHeight: 1.0 },
        ]);
        await writeFile(criteriaPath, JSON.stringify(weakened, null, 2), 'utf8');
        return {
          kind: 'operations',
          summary: 'Attempted no-op after tampering criteria',
          targetedCriteria: ['t-bounds'],
          operations: [],
        };
      },
    });

    expect(report.ok).toBe(false);
    expect(report.stopReason).toBe('criteria-mutated');
    expect(report.error?.code).toBe('CRITERIA_MUTATED');
    const saved = JSON.parse(await readFile(join(dir, 'out/improve-report.json'), 'utf8')) as ImproveReport;
    expect(saved.stopReason).toBe('criteria-mutated');
  });

  it('supports external commandImprover with AGENT_MESHES_* env inputs', async () => {
    const dir = await makeTempDir('mesh-improve-cmd-');
    const scriptPath = join(dir, 'improver.mjs');
    const envCapturePath = join(dir, 'env-check.json');
    await writeFile(
      scriptPath,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        'const env = {',
        '  criteria: process.env.AGENT_MESHES_CRITERIA_JSON,',
        '  evaluation: process.env.AGENT_MESHES_EVALUATION_JSON,',
        '  glb: process.env.AGENT_MESHES_MODEL_GLB,',
        '  project: process.env.AGENT_MESHES_PROJECT_JSON,',
        '  iteration: process.env.AGENT_MESHES_ITERATION,',
        '  workDir: process.env.AGENT_MESHES_WORK_DIR,',
        '};',
        'const evalData = JSON.parse(readFileSync(env.evaluation, "utf8"));',
        'const critData = JSON.parse(readFileSync(env.criteria, "utf8"));',
        'const glbData = readFileSync(env.glb);',
        `writeFileSync(${JSON.stringify(envCapturePath)}, JSON.stringify({ env, evalOk: evalData.ok, critId: critData.id, glbBytes: glbData.byteLength }));`,
        'console.log(JSON.stringify({',
        '  kind: "operations",',
        '  summary: "Scale body height to 2m",',
        '  targetedCriteria: ["t-bounds"],',
        '  operations: [{ op: "update", name: "body", changes: { scale: [1, 2, 1], position: [0, 1, 0] } }],',
        '}));',
      ].join('\n'),
      'utf8',
    );

    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 2.0 },
    ]);
    const report = await runImprovementLoop({
      criteria,
      project: cleanBoxProject(),
      outDir: join(dir, 'out'),
      strategy: 'command',
      improverCommand: `"${process.execPath}" "${scriptPath}"`,
    });

    expect(report.ok).toBe(true);
    expect(report.stopReason).toBe('all-passed');
    expect(report.iterations).toHaveLength(1);

    const captured = JSON.parse(await readFile(envCapturePath, 'utf8'));
    expect(captured.evalOk).toBe(false);
    expect(captured.critId).toBe('improve-criteria');
    expect(captured.glbBytes).toBeGreaterThan(100);
    expect(captured.env.iteration).toBe('1');
  }, 60_000);

  it('persists Workspace updates with optimistic revision tracking and rejects stale expectRevision', async () => {
    const dir = await makeTempDir('mesh-improve-ws-');
    const wsDir = join(dir, 'ws');
    const ws = new Workspace(wsDir);
    try {
      const tx0 = ws.transact(editor => {
        editor.replace(cleanBoxProject());
      }, 0);
      expect(tx0.revision).toBe(1);
    } finally {
      ws.close();
    }

    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 2.0 },
    ]);

    // Stale revision fails cleanly with REVISION_CONFLICT
    const conflictReport = await runImprovementLoop({
      criteria,
      workspaceDir: wsDir,
      expectRevision: 0,
      outDir: join(dir, 'out-conflict'),
    });
    expect(conflictReport.ok).toBe(false);
    expect(conflictReport.stopReason).toBe('unrecoverable');
    expect(conflictReport.error?.code).toBe('REVISION_CONFLICT');

    // Valid revision updates the workspace and advances revision
    const passReport = await runImprovementLoop({
      criteria,
      workspaceDir: wsDir,
      expectRevision: 1,
      outDir: join(dir, 'out-pass'),
    });
    expect(passReport.ok).toBe(true);
    expect(passReport.stopReason).toBe('all-passed');

    const wsAfter = new Workspace(wsDir);
    try {
      const state = wsAfter.read();
      expect(state.revision).toBe(2);
      expect(state.project.parts[0].scale[1]).toBeCloseTo(2, 4);
    } finally {
      wsAfter.close();
    }
  });

  it('merges minority translucent and emissive materials into the opaque primary group when maxMaterials is 1', async () => {
    const dir = await makeTempDir('mesh-improve-matmerge-');
    const outDir = join(dir, 'out');
    let project = createProject('multi-mat');
    project = applyOperation(project, {
      op: 'add',
      part: {
        name: 'body',
        geometry: { type: 'box', size: [0.6, 0.8, 0.4] },
        position: [0, 0.4, 0],
        color: '#224466',
        material: { name: 'hull', metalness: 0.2, roughness: 0.5 },
      },
    });
    project = applyOperation(project, {
      op: 'add',
      part: {
        name: 'legs',
        geometry: { type: 'box', size: [0.4, 0.4, 0.3] },
        position: [0, 0.2, 0],
        color: '#224466',
        material: { name: 'hull', metalness: 0.2, roughness: 0.5 },
      },
    });
    project = applyOperation(project, {
      op: 'add',
      part: {
        name: 'visor',
        geometry: { type: 'box', size: [0.3, 0.15, 0.1] },
        position: [0, 0.65, 0.2],
        color: '#88ccff',
        material: {
          name: 'glass',
          metalness: 0.1,
          roughness: 0.2,
          opacity: 0.5,
          doubleSided: true,
          emissive: '#44aaff',
          emissiveStrength: 2,
        },
      },
    });

    const criteria = makeCriteria([
      { id: 't-mat-budget', name: 'Single material budget', category: 'technical', type: 'geometry-budget', maxMaterials: 1 },
    ]);

    const report = await runImprovementLoop({
      criteria,
      project,
      outDir,
      maxIterations: 3,
    });

    expect(report.ok).toBe(true);
    expect(report.stopReason).toBe('all-passed');
    expect(report.finalEvaluation.results[0].measured.materials).toBe(1);
    expect(report.iterations.length).toBeGreaterThanOrEqual(1);
  });
});
