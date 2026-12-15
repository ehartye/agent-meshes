import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import { chromium, type Browser } from 'playwright';
import { browserLaunchOptions } from './browser.ts';
import type { CriteriaDefinition, LoadedCriteria } from './criteria.ts';
import { evaluateMesh, type EvaluateOptions, type EvaluationReport } from './evaluate.ts';
import { boundsOf } from './glb-limits.ts';
import { readGLB } from './gltf-read.ts';
import type { ImproveReport } from './improve.ts';
import { crc32, decodePng, PNG_SIGNATURE } from './png.ts';
import {
  acceptanceHTML,
  viewerScript,
  type AcceptanceHtmlRenderEntry,
} from './preview-html.ts';
import { viewNames, type ViewName } from './web/views.ts';

export const PRESENTATION_FORMAT = 'agent-meshes/acceptance-presentation/1' as const;

export interface PresentationRenderArtifact {
  view: ViewName;
  label: string;
  path: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
}

export interface PresentationOptions {
  glbBytes?: Uint8Array;
  glbPath?: string;
  evaluation?: EvaluationReport;
  criteria?: CriteriaDefinition | LoadedCriteria;
  evaluateOptions?: EvaluateOptions;
  improvement?: ImproveReport;
  outDir: string;
  assetName?: string;
  views?: ViewName[];
  size?: number;
}

export interface PresentationManifest {
  format: typeof PRESENTATION_FORMAT;
  assetName: string;
  meshSha256: string;
  criteriaId: string;
  criteriaSha256: string;
  ok: boolean;
  evaluationPath: 'evaluation.json';
  improvementPath?: 'improvement.json';
  viewerPath: 'index.html';
  renders: PresentationRenderArtifact[];
}

export interface PresentationResult {
  outDir: string;
  manifestPath: string;
  htmlPath: string;
  evaluationPath: string;
  improvementPath?: string;
  manifest: PresentationManifest;
}

const DEFAULT_VIEWS: ViewName[] = ['front', 'side', 'back', 'top', 'perspective'];
const DEFAULT_SIZE = 640;

const VIEW_LABELS: Record<ViewName, string> = {
  front: 'Front',
  back: 'Back',
  left: 'Left',
  right: 'Right',
  side: 'Side',
  top: 'Top',
  bottom: 'Bottom',
  perspective: 'Perspective',
};

function cliArgumentError(message: string): Error {
  return Object.assign(new Error(message), { code: 'CLI_ARGUMENT_ERROR' });
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeDataUrlPng(dataUrl: string, view: string): Uint8Array {
  if (!dataUrl.startsWith('data:image/png;base64,')) {
    throw new Error(`Expected PNG data URL for view "${view}"`);
  }
  return new Uint8Array(Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64'));
}

function assertNonUniformPixels(rgbaOrRgb: Uint8Array, channels: number, view: string): void {
  if (rgbaOrRgb.length < channels * 2) {
    throw new Error(`Rendered PNG for view "${view}" has insufficient pixel data`);
  }
  const r0 = rgbaOrRgb[0];
  const g0 = rgbaOrRgb[1];
  const b0 = rgbaOrRgb[2];
  const a0 = channels === 4 ? rgbaOrRgb[3] : 255;
  for (let i = channels; i < rgbaOrRgb.length; i += channels) {
    if (
      rgbaOrRgb[i] !== r0
      || rgbaOrRgb[i + 1] !== g0
      || rgbaOrRgb[i + 2] !== b0
      || (channels === 4 && rgbaOrRgb[i + 3] !== a0)
    ) {
      return;
    }
  }
  throw new Error(`Rendered PNG for view "${view}" is a uniform blank image`);
}

function decodeRgbPngFallback(pngBytes: Uint8Array, view: string): { width: number; height: number; pixels: Uint8Array; channels: 3 } {
  const buf = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let sawHeader = false;
  let sawEnd = false;
  const idat: Buffer[] = [];
  while (pos < buf.length && !sawEnd) {
    if (pos + 12 > buf.length) throw new Error(`PNG for view "${view}" is truncated`);
    const length = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + length > buf.length) throw new Error(`PNG for view "${view}" is truncated in ${type}`);
    const body = buf.subarray(pos + 8, pos + 8 + length);
    if (crc32(buf.subarray(pos + 4, pos + 8 + length)) !== buf.readUInt32BE(pos + 8 + length)) {
      throw new Error(`PNG for view "${view}" failed CRC in ${type}`);
    }
    if (type === 'IHDR') {
      if (sawHeader || length !== 13) throw new Error(`PNG for view "${view}" has malformed IHDR`);
      sawHeader = true;
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 2 || body[10] !== 0 || body[11] !== 0 || body[12] !== 0) {
        throw new Error(`PNG for view "${view}" uses unsupported format (bitDepth=${body[8]}, colorType=${body[9]})`);
      }
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      sawEnd = true;
    }
    pos += 12 + length;
  }
  if (!sawHeader || !sawEnd || idat.length === 0) {
    throw new Error(`PNG for view "${view}" is missing required chunks`);
  }
  const channels = 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== (stride + 1) * height) {
    throw new Error(`PNG for view "${view}" has unexpected inflated length`);
  }
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const row = y * stride;
    const above = row - stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? pixels[row + i - channels]! : 0;
      const b = y > 0 ? pixels[above + i]! : 0;
      const c = y > 0 && i >= channels ? pixels[above + i - channels]! : 0;
      let val = raw[y * (stride + 1) + 1 + i]!;
      if (filter === 1) val += a;
      else if (filter === 2) val += b;
      else if (filter === 3) val += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        val += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      } else if (filter !== 0) {
        throw new Error(`PNG for view "${view}" uses unknown filter ${filter}`);
      }
      pixels[row + i] = val & 255;
    }
  }
  return { width, height, pixels, channels };
}

function verifyRenderedPng(pngBytes: Uint8Array, expectedSize: number, view: string): { width: number; height: number } {
  if (pngBytes.byteLength < PNG_SIGNATURE.length) {
    throw new Error(`Rendered PNG for view "${view}" is empty or truncated`);
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (pngBytes[i] !== PNG_SIGNATURE[i]) {
      throw new Error(`Rendered output for view "${view}" does not have a valid PNG signature`);
    }
  }
  try {
    const decoded = decodePng(pngBytes);
    if (decoded.width !== expectedSize || decoded.height !== expectedSize) {
      throw new Error(`Rendered PNG for view "${view}" has dimensions ${decoded.width}x${decoded.height}, expected ${expectedSize}x${expectedSize}`);
    }
    assertNonUniformPixels(decoded.rgba, 4, view);
    return { width: decoded.width, height: decoded.height };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: string }).code === 'PNG_UNSUPPORTED') {
      const rgb = decodeRgbPngFallback(pngBytes, view);
      if (rgb.width !== expectedSize || rgb.height !== expectedSize) {
        throw new Error(`Rendered PNG for view "${view}" has dimensions ${rgb.width}x${rgb.height}, expected ${expectedSize}x${expectedSize}`);
      }
      assertNonUniformPixels(rgb.pixels, 3, view);
      return { width: rgb.width, height: rgb.height };
    }
    throw error;
  }
}

function validateViews(rawViews: ViewName[] | undefined): ViewName[] {
  const views = rawViews ?? DEFAULT_VIEWS;
  if (!Array.isArray(views)) {
    throw cliArgumentError('views must be an array of view names');
  }
  const seen = new Set<ViewName>();
  for (const view of views) {
    if (!(viewNames as readonly string[]).includes(view)) {
      throw cliArgumentError(`Unknown view "${String(view)}"; choose from ${viewNames.join(', ')}`);
    }
    if (seen.has(view)) {
      throw cliArgumentError(`Duplicate view "${view}"; each view must be distinct`);
    }
    seen.add(view);
  }
  if (seen.size < 2) {
    throw cliArgumentError(`At least 2 distinct views are required (got ${seen.size}); choose from ${viewNames.join(', ')}`);
  }
  return [...views];
}

function validateSize(rawSize: number | undefined): number {
  const size = rawSize ?? DEFAULT_SIZE;
  if (!Number.isInteger(size) || size < 128 || size > 2048) {
    throw cliArgumentError(`size must be an integer from 128 to 2048 (got ${String(rawSize)})`);
  }
  return size;
}

export async function generatePresentation(options: PresentationOptions): Promise<PresentationResult> {
  if (!options || typeof options !== 'object') {
    throw cliArgumentError('Presentation options object is required');
  }
  if (typeof options.outDir !== 'string' || options.outDir.trim().length === 0) {
    throw cliArgumentError('outDir must be a non-empty directory path');
  }
  const hasGlbBytes = options.glbBytes !== undefined;
  const hasGlbPath = options.glbPath !== undefined;
  if (hasGlbBytes === hasGlbPath) {
    throw cliArgumentError('Provide exactly one of glbBytes or glbPath');
  }
  if (hasGlbPath && (typeof options.glbPath !== 'string' || options.glbPath.trim().length === 0)) {
    throw cliArgumentError('glbPath must be a non-empty file path');
  }
  const hasEvaluation = options.evaluation !== undefined;
  const hasCriteria = options.criteria !== undefined;
  if (hasEvaluation === hasCriteria) {
    throw cliArgumentError('Provide exactly one of evaluation or criteria');
  }

  const views = validateViews(options.views);
  const size = validateSize(options.size);
  const outDir = resolve(options.outDir);

  const glbBytes = hasGlbBytes
    ? new Uint8Array(options.glbBytes!)
    : new Uint8Array(await readFile(resolve(options.glbPath!)));
  const doc = readGLB(glbBytes);
  const meshSha256 = sha256Hex(glbBytes);
  const bounds = boundsOf(doc);
  const useFloor = !views.includes('bottom') && bounds.yMin >= -0.012;

  const evaluation = hasEvaluation
    ? options.evaluation!
    : await evaluateMesh(glbBytes, options.criteria!, options.evaluateOptions);

  const glbBase64 = Buffer.from(glbBytes).toString('base64');

  const tempDir = await mkdtemp(join(tmpdir(), 'agent-meshes-present-'));
  let browser: Browser | undefined;
  let captured: Array<{ view: ViewName; dataUrl: string }>;
  try {
    const script = await viewerScript();
    await writeFile(join(tempDir, 'viewer.js'), script, 'utf8');
    await writeFile(
      join(tempDir, 'viewer.html'),
      '<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;overflow:hidden}#stage{width:100vw;height:100vh}</style><div id="stage"></div><script src="viewer.js"></script>',
      'utf8',
    );
    browser = await chromium.launch({ headless: true, ...browserLaunchOptions() });
    const page = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1, offline: true });
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    await page.goto(pathToFileURL(join(tempDir, 'viewer.html')).href, { waitUntil: 'domcontentloaded' });

    captured = await page.evaluate(async ({ glb, viewsToCapture, floor }) => {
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
        background: '#dce7eb',
        floor,
        quality: 'high',
      });
      try {
        const list: Array<{ view: ViewName; dataUrl: string }> = [];
        for (const viewName of viewsToCapture) {
          viewer.view(viewName);
          list.push({ view: viewName, dataUrl: viewer.screenshot() });
        }
        return list;
      } finally {
        viewer.dispose();
      }
    }, { glb: glbBase64, viewsToCapture: views, floor: useFloor });

    if (pageErrors.length > 0 || consoleErrors.length > 0) {
      throw new Error(`Presentation capture browser errors: ${[...pageErrors, ...consoleErrors].join('; ')}`);
    }
  } finally {
    await browser?.close().catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  const viewsDir = join(outDir, 'views');
  await mkdir(viewsDir, { recursive: true });

  const renderArtifacts: PresentationRenderArtifact[] = [];
  const htmlRenders: AcceptanceHtmlRenderEntry[] = [];

  for (const item of captured) {
    const pngBytes = decodeDataUrlPng(item.dataUrl, item.view);
    const { width, height } = verifyRenderedPng(pngBytes, size, item.view);
    const relPath = `views/${item.view}.png`;
    await writeFile(join(outDir, relPath), pngBytes);
    const label = VIEW_LABELS[item.view];
    renderArtifacts.push({
      view: item.view,
      label,
      path: relPath,
      width,
      height,
      bytes: pngBytes.byteLength,
      sha256: sha256Hex(pngBytes),
    });
    htmlRenders.push({
      view: item.view,
      label,
      path: relPath,
      dataUrl: item.dataUrl,
      width,
      height,
    });
  }

  const assetName = options.assetName?.trim()
    || (options.glbPath ? basename(options.glbPath, extname(options.glbPath)) : '')
    || evaluation.criteriaName
    || 'model';

  const evaluationPath = join(outDir, 'evaluation.json');
  await writeFile(evaluationPath, `${JSON.stringify(evaluation, null, 2)}\n`, 'utf8');

  let improvementPath: string | undefined;
  if (options.improvement !== undefined) {
    improvementPath = join(outDir, 'improvement.json');
    await writeFile(improvementPath, `${JSON.stringify(options.improvement, null, 2)}\n`, 'utf8');
  }

  const manifest: PresentationManifest = {
    format: PRESENTATION_FORMAT,
    assetName,
    meshSha256,
    criteriaId: evaluation.criteriaId,
    criteriaSha256: evaluation.criteriaSha256,
    ok: evaluation.ok,
    evaluationPath: 'evaluation.json',
    ...(options.improvement !== undefined ? { improvementPath: 'improvement.json' as const } : {}),
    viewerPath: 'index.html',
    renders: renderArtifacts,
  };

  const manifestPath = join(outDir, 'presentation.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const html = await acceptanceHTML({
    assetName,
    glb: glbBase64,
    evaluation,
    ...(options.improvement !== undefined ? { improvement: options.improvement } : {}),
    renders: htmlRenders,
  });
  const htmlPath = join(outDir, 'index.html');
  await writeFile(htmlPath, html, 'utf8');

  return {
    outDir,
    manifestPath,
    htmlPath,
    evaluationPath,
    ...(improvementPath ? { improvementPath } : {}),
    manifest,
  };
}
