/** @lane merge @subject src/cli.ts */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { CRITERIA_FORMAT, type CriteriaDefinition, type CriterionDefinition, type CriterionSeverity } from '../src/criteria.ts';
import { applyOperation, createProject } from '../src/core/model.ts';
import type { Project, Vec2 } from '../src/core/types.ts';
import { exportGLB } from '../src/export.ts';
import { Workspace } from '../src/workspace.ts';

const run = promisify(execFile);
const cliEntry = resolve('scripts/agent-meshes.mjs');
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'mesh-acc-cli-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cli(args: string[], timeout = 60_000) {
  return run(process.execPath, [cliEntry, ...args], { timeout, windowsHide: true });
}

async function expectCliFailure(args: string[], timeout = 30_000): Promise<{ code?: number; stdout: string; stderr: string }> {
  try {
    await cli(args, timeout);
    throw new Error(`Expected CLI to fail for args: ${args.join(' ')}`);
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: err.code,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

type CriterionInput = CriterionDefinition extends infer T
  ? T extends CriterionDefinition
    ? Omit<T, 'severity'> & { severity?: CriterionSeverity }
    : never
  : never;

function makeCriteria(criteria: CriterionInput[], id = 'cli-criteria'): CriteriaDefinition {
  return {
    format: CRITERIA_FORMAT,
    id,
    name: 'CLI Acceptance Criteria',
    criteria: criteria.map(c => ({ severity: 'required', ...c }) as CriterionDefinition),
  };
}

function passingBoxProject(): Project {
  return applyOperation(createProject('passing-box'), {
    op: 'add',
    part: {
      name: 'body',
      geometry: { type: 'box', size: [0.6, 1.0, 0.4] },
      position: [0, 0.5, 0],
      color: '#336699',
      material: { name: 'body_mat', metalness: 0.1, roughness: 0.5 },
    },
  });
}

function failingDefectProject(): Project {
  const inward: Vec2[] = [[0, 0.5], [0.25, 0.2], [0.4, -0.3], [0.4, -0.5], [0, -0.5]];
  let project = createProject('defect-cli');
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'pedestal',
      geometry: { type: 'lathe', size: [1, 1, 1], segments: 48, profile: inward },
      position: [0.3, 1.4, 0],
      color: '#cc3333',
      material: { metalness: 0.2, roughness: 0.8 },
    },
  });
  return project;
}

describe('CLI acceptance workflow: evaluate, improve, present', () => {
  it('evaluate supports passing/failing exit codes, --warn-only, --project, --inspection, --render-dir, --json, and invalid inspection errors', async () => {
    const dir = await makeTempDir('mesh-cli-eval-');
    const passProjectPath = join(dir, 'pass-project.json');
    const passGlbPath = join(dir, 'pass.glb');
    const failGlbPath = join(dir, 'fail.glb');
    const criteriaPath = join(dir, 'criteria.json');
    const inspectionPath = join(dir, 'inspection.json');
    const badInspectionPath = join(dir, 'bad-inspection.json');
    const renderDir = join(dir, 'renders');

    const passProj = passingBoxProject();
    const failProj = applyOperation(createProject('fail-box'), {
      op: 'add',
      part: { name: 'body', geometry: { type: 'box', size: [0.6, 2.0, 0.4] }, position: [0, 1.5, 0] },
    });
    await writeFile(passProjectPath, JSON.stringify(passProj), 'utf8');
    await writeFile(passGlbPath, await exportGLB(passProj));
    await writeFile(failGlbPath, await exportGLB(failProj));

    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Pivot and height', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0, tolerance: 0.01 },
      { id: 'v-mat', name: 'Source & material check', category: 'visual', type: 'material-style', requireNamedMaterials: true, forbidInwardLathes: true },
      { id: 'v-frame', name: 'Render framing', category: 'visual', type: 'render-framing', views: ['front'], width: 128, height: 128 },
      { id: 'v-rubric', name: 'Manual visual rubric', category: 'visual', type: 'visual-rubric', rubric: 'Clean box silhouette' },
    ]);
    await writeFile(criteriaPath, JSON.stringify(criteria, null, 2), 'utf8');
    await writeFile(inspectionPath, JSON.stringify({ inspections: { 'v-rubric': { status: 'pass', notes: 'Approved' } } }), 'utf8');
    await writeFile(badInspectionPath, JSON.stringify({ 'v-rubric': { status: 'unknown' } }), 'utf8');

    // Passing evaluation with --project, --inspection, --render-dir, --json
    const passRes = await cli([
      'evaluate',
      passGlbPath,
      '--criteria', criteriaPath,
      '--project', passProjectPath,
      '--inspection', inspectionPath,
      '--render-dir', renderDir,
      '--json',
    ], 120_000);
    expect(passRes.stdout.trim().split(/\r?\n/)).toHaveLength(1);
    const passReport = JSON.parse(passRes.stdout);
    expect(passReport.ok).toBe(true);
    expect(passReport.summary.passed).toBe(4);
    expect((await stat(join(renderDir, 'v-frame_front.png'))).size).toBeGreaterThan(50);

    // Failing evaluation exits 1
    const failRes = await expectCliFailure([
      'evaluate',
      failGlbPath,
      '--criteria', criteriaPath,
      '--inspection', inspectionPath,
    ], 120_000);
    expect(failRes.code).toBe(1);
    const failReport = JSON.parse(failRes.stdout);
    expect(failReport.ok).toBe(false);
    expect(failReport.failingIds).toEqual(expect.arrayContaining(['t-bounds', 'v-mat']));

    // --warn-only exits 0 even when failing
    const warnRes = await cli([
      'evaluate',
      failGlbPath,
      '--criteria', criteriaPath,
      '--inspection', inspectionPath,
      '--warn-only',
    ], 120_000);
    expect(JSON.parse(warnRes.stdout).ok).toBe(false);

    // Invalid inspection JSON exits 1 with VALIDATION_ERROR
    const badInspRes = await expectCliFailure([
      'evaluate',
      passGlbPath,
      '--criteria', criteriaPath,
      '--inspection', badInspectionPath,
    ]);
    expect(badInspRes.code).toBe(1);
    expect(JSON.parse(badInspRes.stderr).error.code).toBe('VALIDATION_ERROR');
  }, 180_000);

  it('improve transitions a failing project to passing with --present while leaving criteria unchanged, and supports --warn-only on max-iterations', async () => {
    const dir = await makeTempDir('mesh-cli-improve-');
    const projectPath = join(dir, 'defect.json');
    const criteriaPath = join(dir, 'criteria.json');
    const outPass = join(dir, 'out-pass');
    const outMaxIter = join(dir, 'out-maxiter');

    await writeFile(projectPath, JSON.stringify(failingDefectProject()), 'utf8');
    const criteria = makeCriteria([
      { id: 't-budget', name: 'Triangle budget', category: 'technical', type: 'geometry-budget', maxTriangles: 250 },
      { id: 't-bounds', name: 'Bottom-center 1m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0, tolerance: 0.02 },
      { id: 'v-ground', name: 'Grounded', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.02 },
      { id: 'v-mat', name: 'Material', category: 'visual', type: 'material-style', requireNamedMaterials: true, forbidInwardLathes: true },
    ]);
    const criteriaText = JSON.stringify(criteria, null, 2);
    await writeFile(criteriaPath, criteriaText, 'utf8');
    const criteriaShaBefore = createHash('sha256').update(criteriaText, 'utf8').digest('hex');

    // Converges with --present
    const passOut = await cli([
      'improve',
      '--project', projectPath,
      '--criteria', criteriaPath,
      '--out', outPass,
      '--max-iterations', '6',
      '--present',
      '--views', 'front,side,perspective',
    ], 180_000);
    const parsedPass = JSON.parse(passOut.stdout);
    expect(parsedPass.ok).toBe(true);
    expect(parsedPass.stopReason).toBe('all-passed');
    expect(parsedPass.presentation.manifest.renders.map((r: { view: string }) => r.view)).toEqual(['front', 'side', 'perspective']);

    for (const rel of [
      'final-model.glb',
      'final-project.mesh.json',
      'improve-report.json',
      'presentation/index.html',
      'presentation/presentation.json',
      'presentation/views/front.png',
      'presentation/views/side.png',
      'presentation/views/perspective.png',
    ]) {
      expect((await stat(join(outPass, rel))).size, rel).toBeGreaterThan(0);
    }

    const criteriaAfter = await readFile(criteriaPath, 'utf8');
    expect(createHash('sha256').update(criteriaAfter, 'utf8').digest('hex')).toBe(criteriaShaBefore);

    // max-iterations: 1 fails with exit 1, and exits 0 with --warn-only
    const failMax = await expectCliFailure([
      'improve',
      '--project', projectPath,
      '--criteria', criteriaPath,
      '--out', outMaxIter,
      '--max-iterations', '1',
    ], 60_000);
    expect(failMax.code).toBe(1);
    expect(JSON.parse(failMax.stdout).stopReason).toBe('max-iterations');

    const warnMax = await cli([
      'improve',
      '--project', projectPath,
      '--criteria', criteriaPath,
      '--out', join(dir, 'out-warn'),
      '--max-iterations', '1',
      '--warn-only',
    ], 60_000);
    expect(JSON.parse(warnMax.stdout)).toMatchObject({ ok: false, stopReason: 'max-iterations' });
  }, 180_000);

  it('improve supports --workspace with --expect-revision and --strategy command', async () => {
    const dir = await makeTempDir('mesh-cli-ws-cmd-');
    const wsDir = join(dir, 'ws');
    const criteriaPath = join(dir, 'criteria.json');
    const projectPath = join(dir, 'project.json');
    const cmdScript = join(dir, 'cmd-improver.mjs');

    const ws = new Workspace(wsDir);
    try {
      ws.transact(editor => {
        editor.replace(passingBoxProject());
      }, 0);
    } finally {
      ws.close();
    }

    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 2m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 2.0, tolerance: 0.01 },
    ]);
    await writeFile(criteriaPath, JSON.stringify(criteria, null, 2), 'utf8');
    await writeFile(projectPath, JSON.stringify(passingBoxProject()), 'utf8');

    // Stale --expect-revision 0 fails
    const staleRes = await expectCliFailure([
      '--workspace', wsDir,
      '--expect-revision', '0',
      'improve',
      '--criteria', criteriaPath,
      '--out', join(dir, 'out-stale'),
    ]);
    expect(staleRes.code).toBe(1);
    expect(JSON.parse(staleRes.stdout)).toMatchObject({
      ok: false,
      stopReason: 'unrecoverable',
      error: { code: 'REVISION_CONFLICT' },
    });

    // Valid --expect-revision 1 succeeds and advances revision to 2
    const wsRes = await cli([
      '--workspace', wsDir,
      '--expect-revision', '1',
      'improve',
      '--criteria', criteriaPath,
      '--out', join(dir, 'out-ws'),
    ]);
    expect(JSON.parse(wsRes.stdout)).toMatchObject({ ok: true, stopReason: 'all-passed' });
    const wsCheck = new Workspace(wsDir);
    try {
      expect(wsCheck.read().revision).toBe(2);
    } finally {
      wsCheck.close();
    }

    // --strategy command --improver-cmd
    await writeFile(
      cmdScript,
      `console.log(JSON.stringify({ kind: "operations", summary: "Scale to 2m", targetedCriteria: ["t-bounds"], operations: [{ op: "update", name: "body", changes: { scale: [1, 2, 1], position: [0, 1, 0] } }] }));`,
      'utf8',
    );
    const cmdRes = await cli([
      'improve',
      '--project', projectPath,
      '--criteria', criteriaPath,
      '--out', join(dir, 'out-cmd'),
      '--strategy', 'command',
      '--improver-cmd', `"${process.execPath}" "${cmdScript}"`,
    ]);
    expect(JSON.parse(cmdRes.stdout)).toMatchObject({ ok: true, stopReason: 'all-passed' });
  }, 120_000);

  it('present generates presentation bundles from --criteria or --evaluation + --improvement', async () => {
    const dir = await makeTempDir('mesh-cli-present-');
    const glbPath = join(dir, 'model.glb');
    const projectPath = join(dir, 'project.json');
    const criteriaPath = join(dir, 'criteria.json');
    const inspectionPath = join(dir, 'inspection.json');
    const evalPath = join(dir, 'evaluation.json');
    const improvePath = join(dir, 'improvement.json');

    const proj = passingBoxProject();
    await writeFile(projectPath, JSON.stringify(proj), 'utf8');
    await writeFile(glbPath, await exportGLB(proj));
    const criteria = makeCriteria([
      { id: 't-bounds', name: 'Height 1m', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 1.0 },
      { id: 'v-rubric', name: 'Rubric', category: 'visual', type: 'visual-rubric', rubric: 'Clean box' },
    ]);
    await writeFile(criteriaPath, JSON.stringify(criteria, null, 2), 'utf8');
    await writeFile(inspectionPath, JSON.stringify({ 'v-rubric': { status: 'pass' } }), 'utf8');

    // 1. present with --criteria --project --inspection
    const outCrit = join(dir, 'present-crit');
    const critRes = await cli([
      'present',
      glbPath,
      '--out', outCrit,
      '--criteria', criteriaPath,
      '--project', projectPath,
      '--inspection', inspectionPath,
      '--views', 'front,perspective',
      '--size', '256',
    ], 180_000);
    const critParsed = JSON.parse(critRes.stdout);
    expect(critParsed.manifest.ok).toBe(true);
    expect(critParsed.manifest.renders.map((r: { view: string }) => r.view)).toEqual(['front', 'perspective']);
    expect((await stat(join(outCrit, 'index.html'))).size).toBeGreaterThan(1000);
    expect((await stat(join(outCrit, 'views/front.png'))).size).toBeGreaterThan(100);
    expect((await stat(join(outCrit, 'views/perspective.png'))).size).toBeGreaterThan(100);

    // 2. present with --evaluation + --improvement
    const evalOut = await cli([
      'evaluate',
      glbPath,
      '--criteria', criteriaPath,
      '--inspection', inspectionPath,
    ]);
    await writeFile(evalPath, evalOut.stdout, 'utf8');
    const impOut = await cli([
      'improve',
      '--project', projectPath,
      '--criteria', criteriaPath,
      '--inspection', inspectionPath,
      '--out', join(dir, 'imp'),
    ]);
    await writeFile(improvePath, impOut.stdout, 'utf8');

    const outEval = join(dir, 'present-eval');
    const evalPresentRes = await cli([
      'present',
      glbPath,
      '--out', outEval,
      '--evaluation', evalPath,
      '--improvement', improvePath,
      '--views', 'front,side',
      '--size', '256',
    ], 180_000);
    const evalParsed = JSON.parse(evalPresentRes.stdout);
    expect(evalParsed.manifest.improvementPath).toBe('improvement.json');
    expect((await stat(join(outEval, 'improvement.json'))).size).toBeGreaterThan(10);
    expect((await stat(join(outEval, 'views/side.png'))).size).toBeGreaterThan(100);
  }, 180_000);

  it.each([
    {
      label: 'improve with missing input source',
      args: ['improve', '--criteria', 'c.json', '--out', 'out'],
    },
    {
      label: 'improve with multiple input sources',
      args: ['improve', 'model.glb', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out'],
    },
    {
      label: 'improve with --url',
      args: ['--url', 'http://127.0.0.1:9999', 'improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out'],
    },
    {
      label: 'improve with invalid --strategy',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--strategy', 'bogus'],
    },
    {
      label: 'improve with --strategy command without --improver-cmd',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--strategy', 'command'],
    },
    {
      label: 'improve with --strategy auto and --improver-cmd',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--strategy', 'auto', '--improver-cmd', 'echo hi'],
    },
    {
      label: 'improve with non-positive --max-iterations',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--max-iterations', '0'],
    },
    {
      label: 'improve with non-positive --stall-limit',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--stall-limit', '0'],
    },
    {
      label: 'improve --present with < 2 --views',
      args: ['improve', '--project', 'p.json', '--criteria', 'c.json', '--out', 'out', '--present', '--views', 'front'],
    },
    {
      label: 'present with neither --criteria nor --evaluation',
      args: ['present', 'model.glb', '--out', 'out'],
    },
    {
      label: 'present with both --criteria and --evaluation',
      args: ['present', 'model.glb', '--out', 'out', '--criteria', 'c.json', '--evaluation', 'e.json'],
    },
    {
      label: 'present with --evaluation and --project',
      args: ['present', 'model.glb', '--out', 'out', '--evaluation', 'e.json', '--project', 'p.json'],
    },
    {
      label: 'present with --evaluation and --inspection',
      args: ['present', 'model.glb', '--out', 'out', '--evaluation', 'e.json', '--inspection', 'i.json'],
    },
    {
      label: 'present with < 2 --views',
      args: ['present', 'model.glb', '--out', 'out', '--criteria', 'c.json', '--views', 'front'],
    },
    {
      label: 'present with out-of-range --size',
      args: ['present', 'model.glb', '--out', 'out', '--criteria', 'c.json', '--size', '64'],
    },
  ])('rejects $label with CLI_ARGUMENT_ERROR', async ({ args }) => {
    const res = await expectCliFailure(args, 20_000);
    expect(res.code).toBe(1);
    const errObj = JSON.parse(res.stderr);
    expect(errObj.ok).toBe(false);
    expect(errObj.error.code).toBe('CLI_ARGUMENT_ERROR');
  }, 60_000);
});
