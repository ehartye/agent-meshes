/** @lane merge */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { browserLaunchOptions } from '../src/browser.ts';
import {
  CRITERIA_FORMAT,
  type CriteriaDefinition,
  type CriterionDefinition,
  type CriterionSeverity,
} from '../src/criteria.ts';
import { applyOperation, createProject } from '../src/core/model.ts';
import type { Project } from '../src/core/types.ts';
import { exportGLB } from '../src/export.ts';
import { runImprovementLoop } from '../src/improve.ts';
import { decodePng, PNG_SIGNATURE } from '../src/png.ts';
import {
  PRESENTATION_FORMAT,
  generatePresentation,
  type PresentationManifest,
} from '../src/presentation.ts';
import { wagClip } from './helpers/clip-glb.ts';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'mesh-present-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type CriterionInput = CriterionDefinition extends infer T
  ? T extends CriterionDefinition
    ? Omit<T, 'severity'> & { severity?: CriterionSeverity }
    : never
  : never;

function makeCriteria(criteria: CriterionInput[]): CriteriaDefinition {
  return {
    format: CRITERIA_FORMAT,
    id: 'present-criteria',
    name: 'Presentation Acceptance Criteria',
    criteria: criteria.map(c => ({ severity: 'required', ...c }) as CriterionDefinition),
  };
}

/** Asymmetric rigged character initially floating above ground so improvement loop runs 1 iteration before presentation. */
function asymmetricBotProject(yOffset = 0.4): Project {
  let project = createProject('asymmetric-bot');
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'torso',
      geometry: { type: 'box', size: [0.5, 0.7, 0.35] },
      position: [0, 0.35 + yOffset, 0],
      color: '#2c6fbb',
      material: { name: 'hull', metalness: 0.25, roughness: 0.45 },
    },
  });
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'head',
      geometry: { type: 'box', size: [0.28, 0.26, 0.28] },
      position: [0, 0.83 + yOffset, 0.05],
      color: '#e5eef5',
      material: { name: 'visor', metalness: 0.1, roughness: 0.35 },
    },
  });
  project = applyOperation(project, {
    op: 'add',
    part: {
      name: 'backpack',
      geometry: { type: 'box', size: [0.3, 0.4, 0.18] },
      position: [0, 0.42 + yOffset, -0.24],
      color: '#d97706',
      material: { name: 'pack', metalness: 0.4, roughness: 0.4 },
    },
  });
  return project;
}

function assertNonBlankPng(pngBytes: Uint8Array, expectedSize: number, label: string): void {
  expect(pngBytes.byteLength, label).toBeGreaterThan(PNG_SIGNATURE.length);
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    expect(pngBytes[i], `${label} signature[${i}]`).toBe(PNG_SIGNATURE[i]);
  }
  const decoded = decodePng(pngBytes);
  expect(decoded.width, label).toBe(expectedSize);
  expect(decoded.height, label).toBe(expectedSize);
  const { rgba } = decoded;
  const r0 = rgba[0], g0 = rgba[1], b0 = rgba[2], a0 = rgba[3];
  let differs = false;
  for (let i = 4; i < rgba.length; i += 4) {
    if (rgba[i] !== r0 || rgba[i + 1] !== g0 || rgba[i + 2] !== b0 || rgba[i + 3] !== a0) {
      differs = true;
      break;
    }
  }
  expect(differs, `${label} must not be a uniform blank image`).toBe(true);
}

describe('generatePresentation and interactive 3D acceptance viewer', () => {
  it('validates presentation options upfront with CLI_ARGUMENT_ERROR', async () => {
    const dir = await makeTempDir();
    const glbBytes = await exportGLB(asymmetricBotProject(0));
    const criteria = makeCriteria([{ id: 't-gltf', name: 'Valid GLB', category: 'technical', type: 'gltf-valid' }]);

    await expect(generatePresentation({ glbBytes, criteria, outDir: dir, views: ['front'] })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
    await expect(generatePresentation({ glbBytes, criteria, outDir: dir, views: ['front', 'front'] })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
    await expect(generatePresentation({ glbBytes, criteria, outDir: dir, views: ['front', 'invalid' as never] })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
    await expect(generatePresentation({ glbBytes, criteria, outDir: dir, size: 64 })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
    await expect(generatePresentation({ criteria, outDir: dir })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
    await expect(generatePresentation({ glbBytes, outDir: dir })).rejects.toMatchObject({ code: 'CLI_ARGUMENT_ERROR' });
  });

  it('generates multi-view PNGs, manifest, evaluation/improvement JSON, and an interactive index.html that loads cleanly with zero console or page errors', async () => {
    const dir = await makeTempDir('mesh-present-e2e-');
    const improveDir = join(dir, 'improve');
    const presentDir = join(dir, 'presentation');

    const criteria = makeCriteria([
      { id: 't-gltf', name: 'Valid GLB', category: 'technical', type: 'gltf-valid', maxWarnings: 0 },
      { id: 't-bounds', name: 'Bottom-center pivot', category: 'technical', type: 'bounds-pivot', expectPivot: 'bottom-center', expectHeight: 0.96, tolerance: 0.02 },
      { id: 'v-ground', name: 'Grounded at y=0', category: 'visual', type: 'ground-contact', floorY: 0, tolerance: 0.02 },
      { id: 'v-mat', name: 'Named materials', category: 'visual', type: 'material-style', requireNamedMaterials: true },
      { id: 'd-garment', name: 'Optional garment check', category: 'deformation', severity: 'advisory', type: 'garment-penetration', allowEmpty: true },
    ]);

    const improvement = await runImprovementLoop({
      criteria,
      project: asymmetricBotProject(0.4),
      outDir: improveDir,
      maxIterations: 4,
    });
    expect(improvement.ok).toBe(true);
    expect(improvement.stopReason).toBe('all-passed');
    expect(improvement.iterations.length).toBeGreaterThanOrEqual(1);

    const views = ['front', 'side', 'back', 'top', 'perspective'] as const;
    const size = 256;
    const result = await generatePresentation({
      glbPath: improvement.finalMeshPath,
      evaluation: improvement.finalEvaluation,
      improvement,
      outDir: presentDir,
      assetName: 'Asymmetric Bot',
      views: [...views],
      size,
    });

    expect(result.manifest.format).toBe(PRESENTATION_FORMAT);
    expect(result.manifest.assetName).toBe('Asymmetric Bot');
    expect(result.manifest.ok).toBe(true);
    expect(result.manifest.evaluationPath).toBe('evaluation.json');
    expect(result.manifest.improvementPath).toBe('improvement.json');
    expect(result.manifest.viewerPath).toBe('index.html');
    expect(result.manifest.renders.map(r => r.view)).toEqual([...views]);

    const diskManifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as PresentationManifest;
    expect(diskManifest).toEqual(result.manifest);
    expect(JSON.parse(await readFile(result.evaluationPath, 'utf8')).ok).toBe(true);
    expect(JSON.parse(await readFile(result.improvementPath!, 'utf8')).stopReason).toBe('all-passed');

    const hashes = new Set<string>();
    for (const artifact of result.manifest.renders) {
      expect(artifact.width).toBe(size);
      expect(artifact.height).toBe(size);
      expect(artifact.bytes).toBeGreaterThan(100);
      const pngBytes = new Uint8Array(await readFile(join(presentDir, artifact.path)));
      assertNonBlankPng(pngBytes, size, artifact.path);
      hashes.add(artifact.sha256);
    }
    expect(hashes.size).toBe(views.length);

    // Verify interactive 3D acceptance presentation page in Playwright Chromium (offline)
    const browser = await chromium.launch({ headless: true, ...browserLaunchOptions() });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, offline: true });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));
      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      await page.goto(pathToFileURL(result.htmlPath).href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean((window as unknown as { meshAcceptance?: { ready?: boolean } }).meshAcceptance?.ready));

      const runtimeCheck = await page.evaluate(() => {
        const w = window as unknown as {
          meshAcceptance: {
            ready: boolean;
            viewer: { parts: string[]; screenshot(): string };
            evaluation: { ok: boolean; results: Array<{ id: string }> };
            improvement?: { iterations: unknown[] };
          };
        };
        const canvas = document.querySelector('#stage canvas') as HTMLCanvasElement | null;
        const rect = canvas?.getBoundingClientRect();
        const imgs = [...document.querySelectorAll('#renders-gallery img')] as HTMLImageElement[];
        const cards = [...document.querySelectorAll('#criteria-panel .criterion-card')].map(el => ({
          id: (el as HTMLElement).dataset.criterionId,
          status: (el as HTMLElement).dataset.status,
          badge: el.querySelector('.badge')?.textContent?.trim(),
        }));
        const categoryNames = [...document.querySelectorAll('#criteria-panel .category-name')].map(el => el.textContent?.trim());
        const timelineCards = document.querySelectorAll('#improvement-panel .timeline-card').length;

        return {
          ready: w.meshAcceptance.ready,
          parts: w.meshAcceptance.viewer.parts,
          screenshotPrefix: w.meshAcceptance.viewer.screenshot().slice(0, 30),
          canvasWidth: rect?.width ?? 0,
          canvasHeight: rect?.height ?? 0,
          verdictBadge: document.getElementById('verdict-badge')?.textContent?.trim(),
          imgCount: imgs.length,
          allImgsLoaded: imgs.every(img => img.complete && img.naturalWidth > 0),
          cards,
          categoryNames,
          timelineCards,
          improvementPanelHidden: (document.getElementById('improvement-panel') as HTMLElement).hidden,
        };
      });

      expect(runtimeCheck.ready).toBe(true);
      expect(runtimeCheck.parts).toEqual(expect.arrayContaining(['torso', 'head', 'backpack']));
      expect(runtimeCheck.screenshotPrefix).toMatch(/^data:image\/png;base64,/);
      expect(runtimeCheck.canvasWidth).toBeGreaterThan(100);
      expect(runtimeCheck.canvasHeight).toBeGreaterThan(100);
      expect(runtimeCheck.verdictBadge).toBe('ACCEPTED');
      expect(runtimeCheck.imgCount).toBe(views.length);
      expect(runtimeCheck.allImgsLoaded).toBe(true);
      expect(runtimeCheck.categoryNames).toEqual(['technical', 'visual', 'deformation']);
      expect(runtimeCheck.cards).toEqual(
        criteria.criteria.map(c => ({ id: c.id, status: 'pass', badge: 'PASS' })),
      );
      expect(runtimeCheck.improvementPanelHidden).toBe(false);
      expect(runtimeCheck.timelineCards).toBe(improvement.iterations.length);

      // Exercise interactive camera angle buttons and fit button
      await page.click('button.angle-btn[data-view="front"]');
      expect(await page.getAttribute('button.angle-btn[data-view="front"]', 'aria-pressed')).toBe('true');
      await page.click('button.angle-btn[data-view="side"]');
      expect(await page.getAttribute('button.angle-btn[data-view="side"]', 'aria-pressed')).toBe('true');
      await page.click('#fit-view');
      expect(await page.getAttribute('button.angle-btn[data-view="side"]', 'aria-pressed')).toBe('false');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 180_000);

  it('captures center-pivoted underside views cleanly without floor occlusion and renders REJECTED badge + clips when present', async () => {
    const dir = await makeTempDir('mesh-present-bottom-');
    const outDir = join(dir, 'presentation');
    const glbPath = join(dir, 'centered.glb');

    // Center-pivoted rigged model (yMin = -0.5 < -0.012) with an unlooped clip
    let project = createProject('center-rig');
    project = applyOperation(project, { op: 'bone.add', bone: { name: 'root' } });
    project = applyOperation(project, { op: 'bone.add', bone: { name: 'tail', parent: 'root', position: [0, 0.25, 0] } });
    project = applyOperation(project, {
      op: 'add',
      part: { name: 'core', geometry: { type: 'box', size: [0.6, 1.0, 0.4] }, position: [0, 0, 0], color: '#22aa88', material: { name: 'core_mat', metalness: 0.1, roughness: 0.5 } },
    });
    project = applyOperation(project, { op: 'bind', name: 'core', binding: { type: 'rigid', bone: 'root' } });
    project = applyOperation(project, {
      op: 'add',
      part: { name: 'bottom_pad', geometry: { type: 'box', size: [0.45, 0.1, 0.35] }, position: [0, -0.5, 0], color: '#ff0000', material: { name: 'pad_mat', metalness: 0.0, roughness: 0.6 } },
    });
    project = applyOperation(project, { op: 'bind', name: 'bottom_pad', binding: { type: 'rigid', bone: 'root' } });
    project = applyOperation(project, {
      op: 'add',
      part: { name: 'fin', geometry: { type: 'box', size: [0.1, 0.4, 0.3] }, position: [0.25, 0.25, 0], color: '#ee6622', material: { name: 'fin_mat', metalness: 0.2, roughness: 0.4 } },
    });
    project = applyOperation(project, { op: 'bind', name: 'fin', binding: { type: 'rigid', bone: 'tail' } });
    project = { ...project, clips: [wagClip('wag', { seamDegrees: 15 })] };

    await writeFile(glbPath, await exportGLB(project));

    const criteria = makeCriteria([
      { id: 't-pivot', name: 'Center pivot', category: 'technical', type: 'bounds-pivot', expectPivot: 'center' },
      { id: 'd-clip', name: 'Loop clip', category: 'deformation', type: 'clip-quality', clip: 'wag', requireAllEvaluated: false },
    ]);

    const res = await generatePresentation({
      glbPath,
      criteria,
      outDir,
      views: ['front', 'bottom'],
      size: 256,
    });

    expect(res.manifest.ok).toBe(false);
    expect(res.manifest.renders).toHaveLength(2);
    const frontBytes = new Uint8Array(await readFile(join(outDir, 'views/front.png')));
    const bottomBytes = new Uint8Array(await readFile(join(outDir, 'views/bottom.png')));
    assertNonBlankPng(frontBytes, 256, 'views/front.png');
    assertNonBlankPng(bottomBytes, 256, 'views/bottom.png');
    expect(res.manifest.renders[0].sha256).not.toBe(res.manifest.renders[1].sha256);

    // Verify red underside pad is visibly rendered in bottom view (not occluded by floor)
    const bottomRgba = decodePng(bottomBytes).rgba;
    let redPixels = 0;
    for (let i = 0; i < bottomRgba.length; i += 4) {
      if (bottomRgba[i] > 140 && bottomRgba[i + 1] < 90 && bottomRgba[i + 2] < 90) redPixels++;
    }
    expect(redPixels).toBeGreaterThan(200);

    const browser = await chromium.launch({ headless: true, ...browserLaunchOptions() });
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, offline: true });
      const errors: string[] = [];
      page.on('pageerror', err => errors.push(err.message));
      page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });

      await page.goto(pathToFileURL(res.htmlPath).href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean((window as unknown as { meshAcceptance?: { ready?: boolean } }).meshAcceptance?.ready));

      const ui = await page.evaluate(() => ({
        verdict: document.getElementById('verdict-badge')?.textContent?.trim(),
        playVisible: !(document.getElementById('play') as HTMLElement).hidden,
        clipOptions: [...(document.getElementById('clip') as HTMLSelectElement).options].map(o => o.value),
        failBadgeCount: document.querySelectorAll('#criteria-panel .badge-fail').length,
      }));
      expect(ui.verdict).toBe('REJECTED');
      expect(ui.playVisible).toBe(true);
      expect(ui.clipOptions).toEqual(['wag']);
      expect(ui.failBadgeCount).toBeGreaterThanOrEqual(2); // header REJECTED + failing clip card
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 180_000);

  it('escapes adversarial script-tag and Unicode content safely in acceptanceHTML without XSS or console errors', async () => {
    const dir = await makeTempDir('mesh-present-xss-');
    const outDir = join(dir, 'presentation');
    const glbBytes = await exportGLB(asymmetricBotProject(0));

    const adversarialName = 'Bot </script><img src=x onerror="window.__xss=1"> — テスト 🤖';
    const adversarialMsg = '</script><script>window.__xss=2</script> ★ Unicode check';
    const criteria = makeCriteria([
      { id: 'v-rubric', name: 'Rubric check', category: 'visual', type: 'visual-rubric', rubric: 'Check escaping' },
    ]);

    const res = await generatePresentation({
      glbBytes,
      criteria,
      evaluateOptions: {
        inspections: {
          'v-rubric': {
            status: 'fail',
            findings: [{ code: 'ADVERSARIAL_CHECK', target: '</script>', message: adversarialMsg }],
          },
        },
      },
      outDir,
      assetName: adversarialName,
      views: ['front', 'perspective'],
      size: 128,
    });

    const browser = await chromium.launch({ headless: true, ...browserLaunchOptions() });
    try {
      const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, offline: true });
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', err => pageErrors.push(err.message));
      page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

      await page.goto(pathToFileURL(res.htmlPath).href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean((window as unknown as { meshAcceptance?: { ready?: boolean } }).meshAcceptance?.ready));

      const check = await page.evaluate(() => ({
        xss: (window as unknown as { __xss?: unknown }).__xss,
        title: document.getElementById('title')?.textContent,
        findingMsg: document.querySelector('.finding-msg')?.textContent,
      }));

      expect(check.xss).toBeUndefined();
      expect(check.title).toBe(adversarialName);
      expect(check.findingMsg).toBe(adversarialMsg);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 180_000);
});
