import { Command, CommanderError, InvalidArgumentError } from 'commander';
import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Project } from './core/types.ts';
import { capabilities, capabilitiesFor, inspectProject, techniqueGuidance } from './agent-contract.ts';
import { errorDetails } from './errors.ts';
import { CLIP_REPORT_DEFAULTS, CLIP_REPORT_MIN_SLIDE_MPS } from './clip-report.ts';

const clipReportSummary = 'Report on every animation clip of a GLB, on any rig: loop discontinuity and joint velocity spikes, each failure naming clip, bone, time and check; foot penetration, stance sliding and support count run only for --foot bones and report not-evaluated otherwise; exits 1 when an evaluated check fails';

/** The clip-report detection thresholds, written from the constants the checks use, so the help cannot drift from the code. */
const clipReportThresholds = () => {
  const d = CLIP_REPORT_DEFAULTS;
  return `Detection thresholds: loop discontinuity fails a bone whose last pose differs from its first by more than ${d.loopRotationDeg} deg rotation, ${d.loopPositionM * 1000} mm position or ${d.loopScale} scale. `
    + `A velocity spike is a segment speed above ${d.spikeRatio}x that joint's own median and above ${d.spikeMinDegPerSec} deg/s (rotation) or ${d.spikeMinMetersPerSec} m/s (position). `
    + `With --foot, penetration is a sole more than ${d.penetrationM * 1000} mm below the floor (y = 0), a sole is planted within ${d.contactM * 1000} mm of the floor, and a planted sole must move within ${Math.round(d.slideFraction * 100)}% of --speed (at least ${CLIP_REPORT_MIN_SLIDE_MPS} m/s). `
    + `--min-support defaults to ${d.minSupport}. No option changes the other values.`;
};

export async function main(args = process.argv): Promise<void> {
  const program = new Command();
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const print = (value: unknown) => { process.stdout.write(`${JSON.stringify(value)}\n`); };
  program.exitOverride().configureOutput({ writeErr: () => {} });
  program.name('agent-meshes').description('Named-part 3D authoring').version(version)
    .option('--url <url>', 'Running authoring server URL', 'http://127.0.0.1:3388')
    .option('--workspace <directory>', 'Durable local workspace; no running server required')
    .option('--expect-revision <revision>', 'Require this workspace revision before mutation', value => {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new InvalidArgumentError('Revision must be a nonnegative safe integer');
      return Number(value);
    })
    .option('--quiet', 'For commands that print the project (new, recipe, op, batch, open, undo, redo, save, state): print only name, revision, undo/redo depth, counts and any warnings');
  program.addHelpText('afterAll', () => {
    const guidance = techniqueGuidance();
    return '\nReference guidance:\n' + guidance.references.map(reference =>
      `  ${reference.topic}: ${fileURLToPath(new URL(reference.path, guidance.baseUrl))}`
    ).join('\n') + '\nUse character guides for skinned bodies; consumer contracts also apply to props.\n';
  });
  program.hook('preAction', () => {
    if (program.opts().workspace !== undefined && program.getOptionValueSource('url') === 'cli') {
      throw Object.assign(new Error('--workspace and --url cannot be used together'), { code: 'CLI_ARGUMENT_ERROR' });
    }
  });
  let serverRevision: number | undefined;
  const requestRaw = async (path: string, body?: unknown) => {
    const base = String(program.opts().url).replace(/\/$/, '');
    const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) }).catch((cause: unknown) => {
      throw Object.assign(new Error(`No agent-meshes workbench is running at ${base}. Pass --workspace <directory> to use a durable workspace, or start a workbench with serve.`, { cause }), { code: 'WORKBENCH_UNREACHABLE' });
    });
    const identity = await health.json() as { service?: string; version?: string };
    if (!health.ok || identity.service !== 'agent-meshes' || identity.version !== '0.1.0') {
      throw Object.assign(new Error('Endpoint is not an agent-meshes server with protocol version 0.1.0'), { code: 'SERVICE_MISMATCH' });
    }
    const response = await fetch(`${base}/api/${path}`, {
      ...(body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', ...(program.opts().expectRevision === undefined ? {} : { 'x-agent-meshes-revision': String(program.opts().expectRevision) }) }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) {
      const value = await response.json() as { error?: string; details?: Record<string, unknown> };
      throw Object.assign(new Error(value.error ?? `Server returned ${response.status}`), value.details ?? {});
    }
    const header = response.headers.get('x-agent-meshes-revision');
    serverRevision = header === null ? undefined : Number(header);
    return response;
  };
  const requestValue = async (path: string, body?: unknown): Promise<unknown> => {
    if (program.opts().workspace !== undefined) {
      const { workspaceCommand } = await import('./workspace-command.ts');
      return workspaceCommand(program.opts().workspace, path, body, program.opts().expectRevision);
    }
    return (await requestRaw(path, body)).json();
  };
  /** --quiet: a one-line summary in place of a project that can be hundreds of kilobytes (a recipe). */
  const summary = (value: unknown) => {
    const record = value as { project?: Project; revision?: number; undo?: number; redo?: number; warnings?: unknown[] } & Partial<Project>;
    const project = record.project ?? (Array.isArray(record.parts) && typeof record.name === 'string' ? record as Project : undefined);
    if (!project) return value;
    const { counts, warnings } = inspectProject(project);
    const revision = record.project ? record.revision : serverRevision;
    return { name: project.name, ...(revision === undefined ? {} : { revision }), ...(record.project ? { undo: record.undo, redo: record.redo } : {}), counts, ...(warnings ? { warnings } : {}) };
  };
  const request = async (path: string, body?: unknown) => { const value = await requestValue(path, body); print(program.opts().quiet ? summary(value) : value); };
  const currentProject = async () => {
    const value = await requestValue('project');
    return (program.opts().workspace === undefined ? value : (value as { project: Project }).project) as Project;
  };
  program.command('capabilities [name]').description('Print operation schemas, examples, constraints and technique reference locations; name one operation or geometry (lathe, prism, add, shell.set) for just its contract')
    .action((name?: string) => print(name === undefined ? capabilities() : capabilitiesFor(name)));
  program.command('inspect [selector]').description('Summarize the project or inspect a named part, bone or clip; lists authoring warnings (LATHE_PROFILE_INWARD) under warnings').action(async selector => {
    if (program.opts().workspace !== undefined) await request('inspect', { selection: selector });
    else await request(`inspect${selector ? `?select=${encodeURIComponent(selector)}` : ''}`);
  });
  program.command('serve').description('Start the loopback authoring server')
    .option('--port <port>', 'Listening port', '3388').option('--project <file>', 'Project to open')
    .option('--public-origin <origin>', 'Exact browser origin of a trusted reverse proxy')
    .action(async options => {
      const { createServer } = await import('./server.ts');
      const port = Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Port must be an integer from 0 to 65535');
      const server = await createServer({ port, projectPath: options.project, publicOrigin: options.publicOrigin, workspacePath: program.opts().workspace });
      process.stdout.write(`${JSON.stringify({ service: 'agent-meshes', url: server.url })}\n`);
      const shutdown = async () => { await server.close(); process.exitCode = 0; };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  const animations = program.command('animations').description('The Mixamo animation library page: import downloads, preview, tag, copy move sets and sync');
  animations.command('serve').description('Start or reuse the one animations page server of this machine on 127.0.0.1 and print {"service":"animations","url"}; stays in the foreground when it starts one')
    .option('--open', 'Open the page in the default browser')
    .option('--port <port>', 'Listening port (0 picks a free one)', '3390')
    .option('--library <directory>', 'The animation library folder (default: AGENT_MESHES_MIXAMO_DIR)')
    .option('--downloads <directory>', 'The folder the Import tab lists (default: the Downloads folder)')
    .action(async options => {
      const port = Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw Object.assign(new Error('Port must be an integer from 0 to 65535'), { code: 'CLI_ARGUMENT_ERROR' });
      const { serveAnimations } = await import('./animation-server.ts');
      const served = await serveAnimations({ port, ...(options.library ? { library: resolve(options.library) } : {}), ...(options.downloads ? { downloads: resolve(options.downloads) } : {}) });
      print({ service: 'animations', url: served.url });
      if (options.open) openBrowser(served.url);
      if (served.reused) return;
      const shutdown = async () => { await served.close(); process.exitCode = 0; };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });
  animations.command('import <paths...>').description('Import FBX files, zip archives or folders into the animation library and print {"results"}: imported, duplicate or rejected, with an id or a reason')
    .option('--tags <list>', 'Comma-separated tags added to the suggested ones')
    .option('--library <directory>', 'The animation library folder (default: AGENT_MESHES_MIXAMO_DIR)')
    .action(async (paths: string[], options) => {
      const { importAssets } = await import('../scripts/mixamo-library.mjs');
      const tags = options.tags ? String(options.tags).split(',').map(tag => tag.trim()).filter(Boolean) : [];
      const { results } = await importAssets(paths.map(path => resolve(path)), { ...(options.library ? { directory: resolve(options.library) } : {}), tags });
      print({ results });
    });
  program.command('new <name>').description('Replace the project with an empty one named <name> (the exported root node takes this name); in a workspace, undo and redo history start empty and the revision keeps counting up').action(name => request('new', { name }));
  program.command('recipe <kind>').description('Load biped, equine, vulpine, insectoid, arachnid or strandbeest (quadruped aliases vulpine)')
    .option('--gaits <list>', 'Comma-separated clips: walk, trot, gallop for equine or vulpine (default walk,trot); walk, run for biped (default walk)')
    .option('--speed <value>', 'Biped: travel speed in m/s the stance foot is planted at, for every clip (0.99) or per clip as JSON ({"walk":0.99,"run":3.5})')
    .option('--gait-params <json>', 'Biped, equine, vulpine, insectoid or arachnid (not strandbeest): JSON object of clip name to any of stride, lift, stance, bob, duration replacing the table value for that clip, e.g. {"walk":{"stride":0.4,"lift":0.2}}; the clip is walk or run for the biped, walk, trot or gallop for the quadrupeds, tripod (or a --leg-phases key) for the insectoid and scuttle for the arachnid; stride, lift and bob are metres, stance is a fraction of the cycle (more than 0, less than 1; below 0.6 on a gallop; the insectoid tripod needs 0.5 or more to keep three feet down), duration is seconds per cycle (0.3 to 4; every kind but the biped, which takes --speed)')
    .option('--shell', 'Equine or vulpine: blend every part into one smooth skin with lathe hooves')
    .option('--leg-phases <json>', 'Insectoid: JSON object of clip name to six touchdown phases (0 to 1) in leg order L1 L2 L3 R1 R2 R3')
    .option('--pairs <count>', 'Strandbeest: crank positions on the crankshaft, four legs each (default 3, at most 5)')
    .option('--spacing <meters>', 'Strandbeest: distance between crank positions (default 0.42)')
    .option('--patterns <json>', 'Strandbeest: JSON object of clip name to one crank offset (0 to 1) per crank position').action(async (kind, options) => {
    const { createRecipe } = await import('./recipes/regenerate.ts');
    await request('project', createRecipe(kind, { ...(options.gaits ? { gaits: String(options.gaits).split(',').map((g: string) => g.trim()) } : {}), ...(options.gaitParams ? { gaitParams: JSON.parse(String(options.gaitParams)) } : {}), ...(options.shell ? { shell: true } : {}), ...(options.speed ? { speed: /^\s*[{]/.test(String(options.speed)) ? JSON.parse(String(options.speed)) : Number(options.speed) } : {}), ...(options.legPhases ? { legPhases: JSON.parse(String(options.legPhases)) } : {}), ...(options.pairs ? { pairs: Number(options.pairs) } : {}), ...(options.spacing ? { spacing: Number(options.spacing) } : {}), ...(options.patterns ? { patterns: JSON.parse(String(options.patterns)) } : {}) }));
  });
  program.command('state').action(() => request('project'));
  program.command('op <json>').action(json => request('op', JSON.parse(json)));
  program.command('batch <file>').description('Apply a JSON array of operations atomically (one undo step); the result carries any authoring warnings, such as LATHE_PROFILE_INWARD for an inside-out lathe').option('--dry-run', 'Validate and report changes without saving or adding undo history').action(async (file, options) => {
    const value = JSON.parse(await readFile(file, 'utf8'));
    return request(options.dryRun ? 'plan' : 'batch', { operations: Array.isArray(value) ? value : value?.operations });
  });
  program.command('save <file>').action(file => request('save', { path: resolve(file) }));
  program.command('open <file>').action(file => request('open', { path: resolve(file) }));
  program.command('undo').action(() => request('undo', {}));
  program.command('redo').action(() => request('redo', {}));
  program.command('export <file>').description('Export the current project as animated GLB')
    .option('--merge <mode>', 'byMaterial: fuse a static model into one mesh with one primitive per material (part names are lost; refused for skinned or animated models)')
    .action(async (file, options) => {
    if (options.merge !== undefined && options.merge !== 'byMaterial') throw Object.assign(new Error('--merge must be byMaterial'), { code: 'CLI_ARGUMENT_ERROR' });
    const bytes = program.opts().workspace === undefined
      ? new Uint8Array(await (await requestRaw('export', options.merge ? { merge: options.merge } : {})).arrayBuffer())
      : await (await import('./export.ts')).exportGLB(await currentProject(), { merge: options.merge });
    const output = resolve(file); await mkdir(dirname(output), { recursive: true }); await writeFile(output, bytes);
    process.stdout.write(`${JSON.stringify({ output, bytes: bytes.length })}\n`);
  });
  program.command('verify <file>').description('Validate an exported GLB without a server and warn about mesh parts of a static model that touch nothing (DETACHED_PART); --contract arkit-face/1 also checks the face-rig contract')
    .option('--contract <name>', 'Also check a rig contract (arkit-face/1)')
    .option('--lid-grid', 'With --contract arkit-face/1: judge lid-penetration in all 324 poses of the blink x squint x wide grid (and the lid-follow unions) instead of the contract poses; slower')
    .option('--target <name>', 'Also report exported geometry for a target (uefn); budget excesses are warnings')
    .option('--render-vertex-budget <count>', 'Per-mesh warning budget for --target uefn (default 30000)')
    .option('--max-triangles <count>', 'Fail when the drawn scene (every node instance) has more triangles')
    .option('--max-materials <count>', 'Fail when the drawn meshes reference more distinct materials')
    .option('--max-clips <count>', 'Fail when the GLB holds more animation clips')
    .option('--max-tracks <count>', 'Fail when a clip has more tracks (animation channels); names the clip')
    .option('--max-keys <count>', 'Fail when a track has more keys; names the clip and track')
    .option('--expect-pivot <name>', 'Fail unless the world bounds put this at the origin: bottom-center (base centre) or center')
    .option('--expect-height <meters>', 'Fail unless the world-space height (y extent) is this many metres')
    .option('--tolerance <meters>', 'Slack for --expect-pivot and --expect-height (default 0.001)')
    .option('--max-gap <meters>', 'Fail when a mesh part of a static model is farther than this from every other part (DETACHED_PART); without it the lint still runs at 0.01 m and only warns')
    .option('--allow-detached <names>', 'Comma-separated part names allowed to float (never reported as DETACHED_PART)')
    .option('--warn-only', 'Report limit violations in the JSON but exit 0')
    .action(async (file, options) => {
    const { limitsSchema, checkLimits } = await import('./glb-limits.ts');
    const number = (value: string | undefined, label: string, integer = false) => {
      if (value === undefined) return undefined;
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n))) throw Object.assign(new Error(`${label} must be a positive ${integer ? 'integer' : 'number'}`), { code: 'CLI_ARGUMENT_ERROR' });
      return n;
    };
    if (options.expectPivot !== undefined && !['bottom-center', 'bottom-centre', 'center', 'centre'].includes(options.expectPivot)) throw Object.assign(new Error('--expect-pivot must be bottom-center or center'), { code: 'CLI_ARGUMENT_ERROR' });
    const tolerance = options.tolerance === undefined ? undefined : Number(options.tolerance);
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) throw Object.assign(new Error('--tolerance must be a non-negative number'), { code: 'CLI_ARGUMENT_ERROR' });
    const maxGap = options.maxGap === undefined ? undefined : Number(options.maxGap);
    if (maxGap !== undefined && (!Number.isFinite(maxGap) || maxGap < 0)) throw Object.assign(new Error('--max-gap must be a non-negative number of metres'), { code: 'CLI_ARGUMENT_ERROR' });
    const allowDetached = options.allowDetached === undefined ? undefined : String(options.allowDetached).split(',').map(name => name.trim()).filter(Boolean);
    const limitOptions = limitsSchema.parse({ maxTriangles: number(options.maxTriangles, '--max-triangles', true), maxMaterials: number(options.maxMaterials, '--max-materials', true),
      maxClips: number(options.maxClips, '--max-clips', true), maxTracks: number(options.maxTracks, '--max-tracks', true), maxKeys: number(options.maxKeys, '--max-keys', true),
      expectPivot: options.expectPivot, expectHeight: number(options.expectHeight, '--expect-height'), tolerance, warnOnly: options.warnOnly ? true : undefined, maxGap, allowDetached });
    const hasLimits = Object.entries(limitOptions).some(([key, value]) => value !== undefined && !['warnOnly', 'tolerance', 'allowDetached'].includes(key));
    const reportLimits = (bytes: Uint8Array) => {
      if (!hasLimits) return undefined;
      const limits = checkLimits(bytes, limitOptions);
      if (!limits.ok) {
        process.stderr.write(`${limits.failures.map(line => `${limits.warnOnly ? 'WARN' : 'FAIL'} ${line}`).join('\n')}\n`);
        if (!limits.warnOnly) process.exitCode = 1;
      }
      return limits;
    };
    if (options.target !== undefined && options.target !== 'uefn') throw Object.assign(new Error('--target must be uefn'), { code: 'CLI_ARGUMENT_ERROR' });
    if (options.renderVertexBudget !== undefined && options.target === undefined) throw Object.assign(new Error('--render-vertex-budget requires --target uefn'), { code: 'CLI_ARGUMENT_ERROR' });
    const budget = options.renderVertexBudget === undefined ? undefined : Number(options.renderVertexBudget);
    if (budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0)) throw Object.assign(new Error('--render-vertex-budget must be a positive safe integer'), { code: 'CLI_ARGUMENT_ERROR' });
    const geometryOptions = options.target === 'uefn' ? { target: 'uefn' as const, renderVertexBudget: budget } : undefined;
    if (options.lidGrid && options.contract === undefined) throw Object.assign(new Error('--lid-grid needs --contract arkit-face/1'), { code: 'CLI_ARGUMENT_ERROR' });
    if (options.contract !== undefined) {
      const { contractExpectations } = await import('./arkit-face.ts');
      contractExpectations(String(options.contract));
      const { verifyFaceContract } = await import('./face-contract.ts');
      const bytes = await readFile(file);
      const report = await verifyFaceContract(bytes, { lidGrid: !!options.lidGrid });
      const { auditGeometryBudget } = await import('./geometry-budget.ts');
      const limits = reportLimits(bytes);
      process.stdout.write(`${JSON.stringify({ ...report, ...(geometryOptions ? { geometryBudget: auditGeometryBudget(bytes, geometryOptions) } : {}), ...(limits ? { limits } : {}) }, null, 2)}\n`);
      if (!report.ok) {
        const failed = report.checks.filter(check => !check.ok).length;
        process.stderr.write(`${report.contract}: ${failed} check${failed === 1 ? '' : 's'} failed\n${report.failures.map(line => `FAIL ${line}`).join('\n')}\n`);
        process.exitCode = 1;
      }
      return;
    }
    const { verifyGLB } = await import('./export.ts');
    const { verifyEnclosures } = await import('./enclosure.ts');
    const bytes = await readFile(file);
    const result = await verifyGLB(bytes, geometryOptions), enclosures = await verifyEnclosures(bytes);
    const limits = result.ok ? reportLimits(bytes) : undefined;
    // Every static model is also checked for parts that touch nothing (DETACHED_PART): a warning, or a failure under --max-gap.
    const { checkDetached } = await import('./verify-detached.ts');
    const detached = result.ok ? limits?.detached ?? checkDetached(bytes, { tolerance: maxGap, allow: allowDetached }) : undefined;
    // A file whose nodes declare extras.encloses (a helmet round a head) is also checked at every clip phase and morph.
    process.stdout.write(`${JSON.stringify({ ...(enclosures.enclosures.length ? { ...result, ok: result.ok && enclosures.ok, enclosures } : result), ...(detached ? { detached } : {}), ...(limits ? { limits } : {}) })}\n`);
    if (detached && !detached.ok && maxGap === undefined) process.stderr.write(`${detached.findings.map(finding => `WARN ${finding.message}`).join('\n')}\n`);
    if (!enclosures.ok) process.stderr.write(`${enclosures.failures.map(line => `FAIL ${line}`).join('\n')}\n`);
    if (!result.ok || !enclosures.ok) process.exitCode = 1;
  });
  program.command('silhouette <file>').description('Radius against height of a GLB (largest distance from the axis per height bin, node matrices applied); --lint reports notches')
    .option('--axis <axis>', 'Height axis: x, y or z', 'y')
    .option('--bins <count>', 'Height bins', '100')
    .option('--center <a,b>', 'Where the axis passes, in the other two coordinates (default 0,0)')
    .option('--lint', 'Report every local radius minimum followed by a larger radius; exits 1 when any is found')
    .option('--allow <y0:y1>', 'Height zone where a notch is intended; repeatable', (value: string, list: string[]) => [...list, value], [] as string[])
    .option('--lint-tolerance <meters>', 'Smallest radius change that counts (default 0.001)')
    .option('--json', 'Print one compact JSON line').action(async (file, options) => {
    const { silhouette, lintSilhouette } = await import('./silhouette.ts');
    if (!['x', 'y', 'z'].includes(options.axis)) throw Object.assign(new Error('--axis must be x, y or z'), { code: 'CLI_ARGUMENT_ERROR' });
    const bins = Number(options.bins);
    if (!Number.isInteger(bins) || bins < 1) throw Object.assign(new Error('--bins must be a positive integer'), { code: 'CLI_ARGUMENT_ERROR' });
    const center = options.center === undefined ? undefined : String(options.center).split(',').map(Number);
    if (center && (center.length !== 2 || center.some(v => !Number.isFinite(v)))) throw Object.assign(new Error('--center must be a,b'), { code: 'CLI_ARGUMENT_ERROR' });
    const allow = (options.allow as string[]).flatMap(zone => zone.split(',')).map(zone => {
      const [a, b, ...rest] = zone.split(':').map(Number);
      if (rest.length || !Number.isFinite(a) || !Number.isFinite(b)) throw Object.assign(new Error('--allow must be y0:y1'), { code: 'CLI_ARGUMENT_ERROR' });
      return [a, b] as [number, number];
    });
    const tolerance = options.lintTolerance === undefined ? undefined : Number(options.lintTolerance);
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0)) throw Object.assign(new Error('--lint-tolerance must be a non-negative number'), { code: 'CLI_ARGUMENT_ERROR' });
    const profile = silhouette(await readFile(file), { axis: options.axis, bins, ...(center ? { center: center as [number, number] } : {}) });
    const findings = options.lint ? lintSilhouette(profile, { allow, tolerance }) : undefined;
    const report = findings ? { ...profile, findings } : profile;
    process.stdout.write(`${options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2)}\n`);
    if (findings?.length) { process.stderr.write(`${findings.map(f => `FAIL ${f.message}`).join('\n')}\n`); process.exitCode = 1; }
  });
  program.command('stats <file>').description('Fingerprint a GLB: triangles, materials, world bounds, base centre and a silhouette profile hash').action(async file => {
    const { glbStats } = await import('./glb-stats.ts');
    print(glbStats(await readFile(file)));
  });
  program.command('diff <a> <b>').description('Compare two GLBs by triangles, materials, bounds and silhouette hash; exits 1 when they differ, to verify a revert')
    .option('--bytes', 'Also require identical file bytes').action(async (a, b, options) => {
    const { glbStats, diffStats } = await import('./glb-stats.ts');
    const left = glbStats(await readFile(a)), right = glbStats(await readFile(b));
    const differences = diffStats(left, right, { bytes: Boolean(options.bytes) });
    print({ same: differences.length === 0, differences, a: left, b: right });
    if (differences.length) { process.stderr.write(`${differences.map(d => `DIFF ${d.field}: ${JSON.stringify(d.a)} -> ${JSON.stringify(d.b)}`).join('\n')}\n`); process.exitCode = 1; }
  });
  program.command('verify-unreal [file]').description('Import a GLB or built-in axis calibration into a scratch Unreal project and report what Unreal created; import only, no runtime render')
    .option('--contract <name>', 'Require a rig contract\'s names verbatim, for example arkit-face/1')
    .option('--expect-morphs <list>', 'Comma-separated morph target names that must survive verbatim')
    .option('--expect-bones <list>', 'Comma-separated bone names that must exist')
    .option('--expect-bounds-cm <x,y,z>', 'Require one static mesh to have this full XYZ size in Unreal centimetres')
    .option('--bounds-tolerance-cm <cm>', 'Allowed size error per axis', '0.1')
    .option('--static-mesh <name>', 'Exact static mesh asset path or basename for expectations')
    .option('--expect-nanite <on|off>', 'Require the static mesh Nanite enabled setting')
    .option('--expect-full-precision-uvs <on|off>', 'Require the full-precision UV build setting at every static LOD')
    .option('--expect-collision <mode>', 'Require stored BodySetup flag: default|simple-and-complex|simple-as-complex|complex-as-simple')
    .option('--expect-double-sided <on|off>', 'Require BodySetup double-sided triangle scene-query setting (not material two-sidedness)')
    .option('--import-options <file>', 'Strict JSON Interchange and post-import settings for this scratch import')
    .option('--axis-calibration', 'Import built-in asymmetric signed-axis markers instead of a supplied file')
    .option('--timeout <seconds>', 'Stop Unreal after this long (first runs compile shaders)', '1800')
    .option('--log <file>', 'Write the Unreal log here instead of the cache Logs directory')
    .option('--json', 'Print only one compact JSON line: no progress or pretty-printing').action(async (file, options) => {
    const unreal = await import('./unreal.ts');
    const { contractExpectations } = await import('./arkit-face.ts');
    const argumentError = (message: string): never => { throw Object.assign(new Error(message), { code: 'CLI_ARGUMENT_ERROR' }); };
    if (!file && !options.axisCalibration) argumentError('Supply a GLB file or --axis-calibration');
    if (options.axisCalibration && (file || options.contract || options.expectMorphs || options.expectBones || options.expectBoundsCm || options.staticMesh || options.expectNanite || options.expectFullPrecisionUvs || options.expectCollision || options.expectDoubleSided)) argumentError('--axis-calibration runs its own built-in contract; omit the file and other expectation flags');
    const toleranceCm = Number(options.boundsToleranceCm);
    if (!Number.isFinite(toleranceCm) || toleranceCm < 0) argumentError('--bounds-tolerance-cm must be a non-negative number');
    if (!options.expectBoundsCm && toleranceCm !== 0.1) argumentError('A custom --bounds-tolerance-cm requires --expect-bounds-cm; axis calibration uses a fixed 0.1 cm tolerance');
    const onOff = (value: string | undefined, flag: string) => {
      if (value === undefined) return undefined;
      if (!['on','off'].includes(value)) argumentError(`${flag} must be on or off`);
      return value === 'on';
    };
    const staticNanite = onOff(options.expectNanite, '--expect-nanite');
    const staticFullPrecisionUVs = onOff(options.expectFullPrecisionUvs, '--expect-full-precision-uvs');
    const staticDoubleSided = onOff(options.expectDoubleSided, '--expect-double-sided');
    const staticCollision = options.expectCollision === undefined ? undefined : unreal.parseUnrealCollision(String(options.expectCollision));
    const base = options.contract ? contractExpectations(String(options.contract)) : { morphs: [], bones: [], parents: {} };
    const timeout = Number(options.timeout);
    if (!Number.isFinite(timeout) || timeout <= 0) throw Object.assign(new Error('--timeout must be a positive number of seconds'), { code: 'CLI_ARGUMENT_ERROR' });
    const morphs = [...new Set([...base.morphs, ...(options.expectMorphs ? unreal.parseNameList(String(options.expectMorphs)) : [])])];
    const bones = [...new Set([...base.bones, ...(options.expectBones ? unreal.parseNameList(String(options.expectBones)) : [])])];
    const expectations = {
      morphs, bones, parents: base.parents, requireSkeletalMesh: Boolean(options.contract) || morphs.length > 0 || bones.length > 0, singleSkeletalMesh: Boolean(options.contract),
      ...(options.contract ? { contract: String(options.contract) } : {}), timeoutMs: timeout * 1000,
      ...(options.log ? { logFile: resolve(options.log) } : {}), quiet: Boolean(options.json),
      ...(options.expectBoundsCm ? { staticBounds: { size: unreal.parseUnrealBounds(String(options.expectBoundsCm)), toleranceCm } } : {}),
      ...(options.staticMesh ? { staticMesh: String(options.staticMesh) } : {}),
      ...(staticNanite !== undefined ? { staticNanite } : {}),
      ...(staticFullPrecisionUVs !== undefined ? { staticFullPrecisionUVs } : {}),
      ...(staticCollision !== undefined ? { staticCollision } : {}),
      ...(staticDoubleSided !== undefined ? { staticDoubleSided } : {}),
      ...(options.importOptions ? { importOptionsFile: resolve(options.importOptions) } : {}),
    };
    const report = options.axisCalibration ? await unreal.verifyUnrealAxisCalibration(expectations) : await unreal.verifyUnreal(resolve(file), expectations);
    process.stdout.write(`${options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) process.exitCode = 1;
  });
  program.command('gait <file>').description('Sample a biped clip of a skinned GLB into per-phase body curves and locomotion metrics, optionally scored against reference curves')
    .requiredOption('--clip <name>', 'Clip to analyze')
    .option('--samples <count>', 'Curve samples per cycle', '64')
    .option('--height <meters>', 'Body height for scaled metrics (default: declared gait extras, else skinned mesh bounds)')
    .option('--travel-speed <mps>', 'Speed the in-place loop travels at (default: declared gait extras, else planted-foot median)')
    .option('--forward <x,y,z>', 'Travel direction (default: detected from planted feet)')
    .option('--reference <file>', 'Reference curves JSON to score against; repeatable', (value: string, list: string[]) => [...list, value], [] as string[])
    .option('--compare <file>', 'Reference curves JSON scored for information only; --gait does not require them; repeatable', (value: string, list: string[]) => [...list, value], [] as string[])
    .option('--out <file>', 'Write the curves JSON here and print only a summary')
    .option('--gait <kind>', 'Check the report against natural walk or jog ranges; exits 1 on a failed check')
    .option('--curve-score <kind>', 'Reference scores the --gait check uses: raw or symmetric', 'raw')
    .option('--commit <sha>', 'Provenance: source commit').option('--license <id>', 'Provenance: source license').option('--source-url <url>', 'Provenance: source URL')
    .action(async (file, options) => {
    const { analyzeGait, evaluateGait, loadGait } = await import('./gait-analysis.ts');
    if (options.gait !== undefined && !['walk', 'jog'].includes(options.gait)) throw Object.assign(new Error('--gait must be walk or jog'), { code: 'CLI_ARGUMENT_ERROR' });
    if (!['raw', 'symmetric'].includes(options.curveScore)) throw Object.assign(new Error('--curve-score must be raw or symmetric'), { code: 'CLI_ARGUMENT_ERROR' });
    const { createHash } = await import('node:crypto');
    const { basename } = await import('node:path');
    const number = (value: string | undefined, label: string) => {
      if (value === undefined) return undefined;
      const n = Number(value); if (!Number.isFinite(n) || n <= 0) throw Object.assign(new Error(`${label} must be a positive number`), { code: 'CLI_ARGUMENT_ERROR' });
      return n;
    };
    const forward = options.forward ? String(options.forward).split(',').map(Number) : undefined;
    if (forward && (forward.length !== 3 || forward.some(v => !Number.isFinite(v)))) throw Object.assign(new Error('--forward must be x,y,z'), { code: 'CLI_ARGUMENT_ERROR' });
    const referencePaths = [...options.reference as string[], ...options.compare as string[]];
    const references = await Promise.all(referencePaths.map(async path => JSON.parse(await readFile(path, 'utf8'))));
    const bytes = await readFile(file);
    const report = analyzeGait(await loadGait(bytes), {
      clip: String(options.clip), samples: Math.round(number(options.samples, '--samples')!),
      height: number(options.height, '--height'), travelSpeed: number(options.travelSpeed, '--travel-speed'),
      ...(forward ? { forward: forward as [number, number, number] } : {}),
      references, referenceLabels: referencePaths.map(path => basename(path)),
      referenceRequired: referencePaths.map((_, i) => i < (options.reference as string[]).length),
    });
    report.source = { file: basename(file), sha256: createHash('sha256').update(bytes).digest('hex'),
      ...(options.commit ? { commit: String(options.commit) } : {}), ...(options.license ? { license: String(options.license) } : {}), ...(options.sourceUrl ? { url: String(options.sourceUrl) } : {}) };
    const evaluation = options.gait ? evaluateGait(report, options.gait, { curveScore: options.curveScore }) : undefined;
    if (options.out) {
      const output = resolve(options.out); await mkdir(dirname(output), { recursive: true });
      await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
      print({ output, clip: report.clip, metrics: report.metrics, ...(report.comparisons ? { comparisons: report.comparisons } : {}), ...(evaluation ? { evaluation } : {}) });
    } else print({ ...report, ...(evaluation ? { evaluation } : {}) });
    if (evaluation && !evaluation.ok) process.exitCode = 1;
  });
  program.command('clip-report <file>').summary(clipReportSummary).description(`${clipReportSummary}

${clipReportThresholds()}`)
    .option('--clip <name>', 'Report only this clip (default: every clip)')
    .option('--foot <bone>', 'A bone that touches the ground; repeatable. Enables foot penetration, stance sliding (with --speed) and support count (two or more feet)', (value: string, list: string[]) => [...list, value], [] as string[])
    .option('--speed <mps>', 'Travel speed the in-place clip is played at; enables stance sliding for the --foot bones')
    .option('--min-support <count>', 'Fewest planted feet at any sample for the support count (default 1; use 0 for a run or hop)')
    .option('--json', 'Print the machine-readable report as one JSON document instead of text').action(async (file, options) => {
    const { clipReport, formatClipReport } = await import('./clip-report.ts');
    const speed = options.speed === undefined ? undefined : Number(options.speed);
    if (speed !== undefined && (!Number.isFinite(speed) || speed < 0)) throw Object.assign(new Error('--speed must be a non-negative number of metres per second'), { code: 'CLI_ARGUMENT_ERROR' });
    const minSupport = options.minSupport === undefined ? undefined : Number(options.minSupport);
    if (minSupport !== undefined && (!Number.isSafeInteger(minSupport) || minSupport < 0)) throw Object.assign(new Error('--min-support must be a non-negative integer'), { code: 'CLI_ARGUMENT_ERROR' });
    const report = await clipReport(await readFile(file), { clip: options.clip, feet: options.foot as string[], speed, minSupport });
    process.stdout.write(`${options.json ? JSON.stringify(report, null, 2) : formatClipReport(report)}\n`);
    if (!report.ok) process.exitCode = 1;
  });
  program.command('check-garments <file>').description('Sample every clip of a skinned GLB and report garment-vs-body, garment-vs-garment and self-fold penetration per part and phase, and garments that already cross at rest')
    .option('--clips <list>', 'Comma-separated clips to sample (default: all)')
    .option('--samples <count>', 'Phases per clip, evenly spaced from 0', '16')
    .option('--tolerance <meters>', 'Depth past which an intrusion counts', '0.002')
    .option('--garments <regex>', 'Part names that are garments (default: layer-*, gloves, boots, outsoles)')
    .option('--ignore <regex>', 'Part names to leave out of the check')
    .option('--crossing-depth <meters>', 'Rest crossing: depth a buried vertex must pass', '0.004')
    .option('--crossing-vertices <count>', 'Rest crossing: buried vertices each garment must hide of the other', '8')
    .option('--json', 'Print only one compact JSON line').action(async (file, options) => {
    const { checkGarments, garmentSummary } = await import('./garment-check.ts');
    const report = await checkGarments(await readFile(file), {
      samples: Number(options.samples), tolerance: Number(options.tolerance),
      crossingDepth: Number(options.crossingDepth), crossingVertices: Number(options.crossingVertices),
      ...(options.clips ? { clips: String(options.clips).split(',').map((c: string) => c.trim()) } : {}),
      ...(options.garments ? { garments: new RegExp(String(options.garments)) } : {}),
      ...(options.ignore ? { ignore: new RegExp(String(options.ignore)) } : {}),
    });
    process.stdout.write(`${options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2)}\n`);
    if (!report.ok) {
      process.stderr.write(`${report.pairs.length} part pair${report.pairs.length === 1 ? '' : 's'} interpenetrate\n${garmentSummary(report).map(line => `FAIL ${line}`).join('\n')}\n`);
      process.exitCode = 1;
    }
  });
  program.command('refine <input> <output>').description('Optional Blender stage: subdivide, smooth and displace a GLB, keeping bones and clips')
    .option('--subdivide <levels>', 'Subdivision surface levels', '1')
    .option('--noise <strength>', 'Displacement strength from a clouds texture, in meters', '0')
    .option('--noise-scale <size>', 'Clouds texture scale', '0.12')
    .option('--only <names>', 'Comma-separated mesh names to refine; others pass through').action(async (input, output, options) => {
    const { refineGLB } = await import('./refine.ts');
    const result = await refineGLB(input, output, { subdivide: Number(options.subdivide), noise: Number(options.noise), noiseScale: Number(options.noiseScale), only: options.only ? String(options.only).split(',') : undefined });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  });
  program.command('preview [input]').description('Workbench previews of a Blender-authored source (build.json or .py) from fixed cameras, in one Blender run: no GLB, no browser')
    .option('--out <directory>', 'Output folder (default: preview/ beside the source, or <folder>-preview/ beside a build output folder)')
    .option('--views <list>', `Comma-separated views or aliases: ${['head', 'body', 'front', 'q34', 'side', 'below', 'above', 'close', 'eyes', 'mouth', 'mouth-q34', 'back', 'body-front', 'body-q34', 'body-side', 'body-back'].join(', ')}`, 'front,q34,side')
    .option('--shading <list>', 'Comma-separated: matcap, wire, cavity, zebra, color (materials), vertex (active RGB attribute), or all', 'matcap')
    .option('--shape <weights>', 'Shape-key weights for every pose, e.g. eyeBlinkLeft=1,jawOpen=.5')
    .option('--pose <spec>', 'A named pose name:key=w,key=w (repeatable); each pose renders every view', (value: string, previous: string[] = []) => [...previous, value])
    .option('--size <pixels>', 'Square image size', '512')
    .option('--sheet', 'Also compose a contact sheet (one row per pose)')
    .option('--posed', 'Keep armatures in their animated pose instead of the rest pose')
    .option('--clip <name>', 'Render this animation clip posed at evenly spaced phases (one row per phase)')
    .option('--phases <count>', 'Phases per clip with --clip (default 8)')
    .option('--hide <patterns>', 'Comma-separated mesh name patterns to leave out (e.g. hair*)')
    .option('--target <pattern>', 'Frame head views on this mesh (default: the mesh with face shape keys)')
    .option('--worker', 'Start a persistent headless Blender that serves previews (no input needed)')
    .option('--stop-worker', 'Stop the persistent preview worker')
    .option('--no-worker-use', 'Render in a fresh Blender even when a worker is running')
    .option('--queue <directory>', 'Worker queue folder (default: agent-meshes-preview-worker in the temp folder)').action(async (input, options) => {
    const preview = await import('./preview.ts');
    if (options.worker) { print(await preview.startPreviewWorker(options.queue)); return; }
    if (options.stopWorker) { print(await preview.stopPreviewWorker(options.queue)); return; }
    if (!input) throw Object.assign(new Error('preview needs a build.json or .py source'), { code: 'CLI_ARGUMENT_ERROR' });
    const settings = preview.parsePreviewOptions({ views: options.views, shading: options.shading, shape: options.shape, pose: options.pose, size: options.size, sheet: options.sheet, rest: !options.posed, hide: options.hide, target: options.target, clip: options.clip, phases: options.phases });
    print(await preview.runPreview(input, settings, { outDir: options.out, queue: options.queue, useWorker: options.workerUse }));
  });
  program.command('viewer <file>').description('Write the standalone viewer runtime: one script defining window.MeshViewer.mount()').action(async file => {
    const { viewerScript } = await import('./preview-html.ts');
    const code = await viewerScript(); const output = resolve(file);
    await mkdir(dirname(output), { recursive: true }); await writeFile(output, code);
    process.stdout.write(`${JSON.stringify({ output, bytes: Buffer.byteLength(code) })}\n`);
  });
  program.command('mobile-physics <file>').description('Write optional offline hanging-mobile physics: window.MobilePhysics, without a renderer').action(async file => {
    const { mobilePhysicsScript } = await import('./preview-html.ts');
    const code = await mobilePhysicsScript(); const output = resolve(file);
    await mkdir(dirname(output), { recursive: true }); await writeFile(output, code);
    process.stdout.write(`${JSON.stringify({ output, bytes: Buffer.byteLength(code) })}\n`);
  });
  program.command('view <directory>').description('Render fixed views and animation contact sheets')
    .option('--views <list>', 'Comma-separated views: front, side, top, perspective', 'front,side,perspective')
    .option('--project <file>', 'Render a saved project file (a *.mesh.json, as save writes) with no workbench or workspace needed; --workspace and --url are ignored')
    .action(async (directory, options) => {
      // A project file is loaded (and validated) before anything is written, so a bad file creates no output directory.
      const project = options.project !== undefined ? await (await import('./storage.ts')).loadProject(options.project) : await currentProject().catch((error: unknown) => {
        if ((error as { code?: string }).code !== 'WORKBENCH_UNREACHABLE') throw error;
        throw Object.assign(new Error('view renders the workspace project and needs --workspace <directory> or a running workbench. To look at a GLB file, run mesh preview <model.glb>.', { cause: error }), { code: 'WORKBENCH_UNREACHABLE' });
      });
      const { captureProject } = await import('./capture.ts'); const output = resolve(directory);
      const files = await captureProject(project, output, String(options.views).split(',').map(v => v.trim()).filter(Boolean));
      process.stdout.write(`${JSON.stringify({ output, files })}\n`);
    });
  program.command('bake <glb>').description(`Bake one clip of a rigged GLB into a sprite sheet for a 2D engine: sheet.png, an Aseprite-format atlas.json with one frame tag per direction (dir-0 to dir-N), and manifest.json. Rows are directions (direction k looks from azimuth k * 360 / directions degrees, 0 from +Z) and columns are clip phases. The orthographic camera is fitted once to the rest pose (or, with --pixels-per-metre, set to a scale), each cell is rendered at 8 times its size with no antialiasing and reduced by the centre pixel of each 8 by 8 block, and alpha is snapped to 0 or 255. Errors: CLIP_NOT_FOUND, NO_CLIPS, BAKE_CLIP_EMPTY, BAKE_CELL_CLIPPED (a cell touches its border; nothing is written), BAKE_ANCHOR_OUTSIDE (the --anchor pivot falls outside the cell) and CLI_ARGUMENT_ERROR. Optional passes, all off by default, so a bake with none of them is the plain bake: --look replaces the room lighting, then after the border check --palette snaps every opaque pixel to a palette and --outline adds a one-pixel outer outline; --anchor feet writes the model's ground point as the atlas pivot slice and --anchor origin the model origin. --elevation sets the camera height above the horizon (default 15 degrees); --oblique draws an oblique view from level instead, --azimuth turns direction 0 and --yaws lists the azimuth of every row in place of the even ring. To bake many models in one browser, see bake-batch. --pixels-per-metre sets the scale of the sprite instead of fitting it, so a cast baked with the same value and --cell shares one scale. --contact-sheet also writes contact.png, a review image of the finished sheet. Every one of these is checked before Chromium starts and a --pixels-per-metre outside 1 to 1024, an --elevation outside 0 to 89, an --azimuth that is not a finite number, a --yaws list that is not 1 to 32 different angles or is combined with --directions or --azimuth, an --oblique that is not <angle>,<ratio> in range or is combined with --elevation, a bad value, a --contact-sheet image over 134217728 pixels, an unreadable palette file, --bands without --look banded, --outline auto without --palette, an --outline colour that is not in the palette or an --anchor other than feet or origin raises CLI_ARGUMENT_ERROR and writes nothing. Needs Chromium; no Blender.`)
    .requiredOption('--clip <name>', 'The animation clip to bake')
    .option('--directions <count>', 'Camera directions around the model, an integer from 1 to 32 (default: 8); not valid with --yaws')
    .option('--phases <count>', 'Evenly spaced clip phases per direction, an integer from 1 to 64 (the end of the clip is not rendered)', '8')
    .option('--cell <pixels>', 'Cell edge in pixels, an integer from 8 to 512 (a cell is rendered at 8 times its edge, so 512 is a 4096 pixel render and the largest cells take several times longer)', '48')
    .option('--out <directory>', 'Output folder, created if missing; the files the bake writes are overwritten (default: <glb name>-sprites beside the GLB)')
    .option('--palette <file>', 'Snap every opaque pixel of the sheet to the nearest colour (in OKLab) of a palette file: a .gpl GIMP palette, or any other extension as a hex list with one #rrggbb per line (blank lines ignored, lines starting with ; are comments); 1 to 256 colours, duplicates dropped keeping the first')
    .option('--outline <colour>', 'Add a one-pixel outer outline: #rrggbb, or auto for the darkest colour of the palette (auto needs --palette). With --palette the colour must be one of its colours')
    .option('--look <name>', 'How the model is lit: lit (default, the room lighting), unlit (flat colour, texture and vertex colour with no light, environment or tone mapping) or banded (one key light fixed to the camera, up and to the left, in hard steps)')
    .option('--bands <count>', 'Light steps of --look banded, an integer from 2 to 8 (default: 3); valid only with --look banded')
    .option('--pixels-per-metre <n>', 'Set the sprite scale: pixels per metre across the frame, a number from 1 to 1024 (default: none, the camera is fitted to each model with 1.25 padding). The frame spans cell / (2 * n) metres each side of the centre with no padding, so models baked with the same value and --cell share one scale; a metre of height is drawn about 0.966 as tall (cos 15 degrees, or the cosine of --elevation). Raising --cell with a set scale enlarges the frame in metres. A model that no longer fits fails BAKE_CELL_CLIPPED, and the message then says: Lower --pixels-per-metre or raise --cell to widen the frame. A value outside the range is refused with CLI_ARGUMENT_ERROR before Chromium starts')
    .option('--elevation <degrees>', 'Camera height above the horizon, a number of degrees from 0 to 89 (default: 15). The fit, every cell and the --anchor feet pivot use it, and manifest.json records it as camera.elevationDeg. A metre of height is drawn cos(elevation) as tall and a metre of ground depth sin(elevation) as tall, so 30 matches a 2:1 isometric floor and 15 a side-on view. A value outside the range is refused with CLI_ARGUMENT_ERROR before Chromium starts')
    .option('--azimuth <degrees>', 'Where direction 0 looks from, any finite number of degrees measured from +Z toward +X (default: 0). The angle is wrapped into 0 to 360, so 432 is 72 and -90 is 270; the other directions follow it evenly, so --directions 1 --azimuth 270 bakes the single view from -X. manifest.json records the wrapped angle as camera.azimuthDeg when the option is given')
    .option('--yaws <list>', 'Bake a chosen list of directions instead of an even ring: a comma-separated list of 1 to 32 azimuths in degrees from +Z toward +X, for example 0,270,315. Row k of the sheet and tag dir-k is the k-th angle. Any finite angle is taken and wrapped into 0 to 360, and no two may be the same after wrapping. The camera is still fitted once over every listed direction. manifest.json records the wrapped list as camera.yawsDeg and directions as its length. Not valid with --directions or --azimuth (CLI_ARGUMENT_ERROR)')
    .option('--oblique <angle,ratio>', 'Draw an oblique (cavalier or cabinet) view instead of raising the camera: the camera is level, the plane facing it is drawn square on with verticals vertical, and a metre of depth behind the centre is drawn <ratio> metres long at <angle> degrees on screen (0 right, 90 up), so 45,0.5 is a cabinet view and 45,1 a cavalier one. The angle is 0 to 360 and the ratio 0.01 to 2. The shear is in the projection, so the lighting of --look is not distorted. The fit, every cell and the pivot of --anchor use it, and manifest.json records camera.projection oblique with camera.obliqueAngleDeg and camera.obliqueRatio. Not valid with --elevation (CLI_ARGUMENT_ERROR)')
    .option('--contact-sheet', 'Also write contact.png next to sheet.png, atlas.json and manifest.json (default: off; it takes no value): the finished sheet (after --palette and --outline) with every cell scaled 4 times by nearest neighbour, one row per direction and one column per phase, and a 4-pixel opaque mid-grey gutter (128, 128, 128, 255) between neighbouring cells and none around the grid. Cell pixels are copied unchanged, so a transparent pixel stays transparent and your viewer background shows through the cell. There are no labels. It is a review image, not for the engine: it is not recorded in manifest.json or atlas.json, sheet.png, atlas.json and manifest.json are the same bytes with and without it, and a contact.png left by an earlier bake is never removed. Its size is phases * (4 * cell) + (phases - 1) * 4 wide and directions * (4 * cell) + (directions - 1) * 4 tall, at most 134217728 pixels (16384 by 8192); a larger one is refused with CLI_ARGUMENT_ERROR before Chromium starts, so lower --cell, --phases or --directions')
    .option('--viewer', 'Also write viewer.html next to sheet.png, atlas.json and manifest.json (default: off; it takes no value; after contact.png when --contact-sheet is also set): one self-contained page that plays the baked loop from the sheet, one facing or all of them, at 1, 2, 4 or 8 times, with speed, backdrop, pause and single-step controls, the frame strip, the pivot overlay when the atlas has one and a strip of the loop seam. The page needs sheet.png beside it (keep the two together) and works when opened from a file. It is a review page, not for the engine: it is not recorded in manifest.json or atlas.json; sheet.png, atlas.json and manifest.json are the same bytes with and without it, and a viewer.html left by an earlier bake is never removed')
    .option('--anchor <name>', 'Write the pivot slice of the atlas: feet, the ground point under the centre of the rest bounds, the same cell pixel in every cell; or origin, the model origin (0, 0, 0), which gets one slice key per direction when the directions disagree (manifest.json then lists them as anchor.byDirection). Engines that read slices (Unity, Godot) use it, Phaser ignores it').action(async (glb, options) => {
    const { bakeSprites } = await import('./sprite-bake.ts');
    print(await bakeSprites(glb, { clip: options.clip, directions: options.directions, phases: options.phases, cell: options.cell, out: options.out, palette: options.palette, outline: options.outline, look: options.look, bands: options.bands, anchor: options.anchor, pixelsPerMetre: options.pixelsPerMetre, elevation: options.elevation, azimuth: options.azimuth, yaws: options.yaws, oblique: options.oblique, contactSheet: options.contactSheet, viewer: options.viewer }));
  });
  program.command('bake-batch <list>').description(`Bake a list of models in one process and one browser, so a large set pays for Chromium once: each entry writes exactly the files bake writes for the same model and options, as soon as it finishes. <list> is a JSON file: { "version": 1, "defaults": { "cell": 96, "look": "banded" }, "bakes": [ { "glb": "car.glb", "clip": "idle", "out": "sprites/car" }, { "glb": "hero.glb", "clip": "walk", "out": "sprites/hero-walk", "yaws": [0, 90, 180, 270] } ] }. An entry takes glb, clip, out and every option of bake under these names: directions, phases, cell, palette, outline, look, bands, anchor, pixelsPerMetre, elevation, azimuth, yaws, oblique, contactSheet, viewer. defaults fills in what an entry leaves out and an entry sets an option to null to drop a default. glb, out and palette are paths from the folder of the list file; out defaults to <glb name>-sprites beside the GLB, and two entries may not share a folder. The list and every entry's options are checked before Chromium starts (BAKE_LIST_INVALID, CLI_ARGUMENT_ERROR; nothing is baked). Then the entries run in order: one that fails (a missing GLB, CLIP_NOT_FOUND, BAKE_CELL_CLIPPED and the other bake errors) is recorded and the rest still run, and the command exits 1. An entry is skipped when its folder already holds the same bake: a manifest.json written in this format for a model with the same SHA-256 and the same options, and a sheet.png and atlas.json with the hashes it records. So a run that was stopped is resumed by running the same command again, and a run with nothing to do does not start Chromium. One JSON line per finished entry goes to stderr ({ "bake": 3, "of": 73, "status": "baked", ... }) and the summary to stdout: ok, total, baked, skipped, failed, ms and one record per entry with its status (baked, skipped or failed), output folder, hashes and time. Needs Chromium; no Blender.`)
    .option('--force', 'Bake every entry, whether or not its output folder already holds the same bake')
    .action(async (list, options) => {
      const { bakeBatch } = await import('./sprite-bake-batch.ts');
      const result = await bakeBatch(list, { force: options.force === true, onEntry: (entry, done, total) => { process.stderr.write(`${JSON.stringify({ bake: done, of: total, status: entry.status, glb: entry.glb, clip: entry.clip, output: entry.output, ms: entry.ms, ...(entry.error ? { error: entry.error } : {}) })}\n`); } });
      print(result); if (!result.ok) process.exitCode = 1;
    });
  program.command('assemble <manifest> <directory>').description('Assemble local LDraw parts into a verified GLB and physical robot.json').action(async (manifest, directory) => {
    const { buildAssembly } = await import('./physical/assembly.ts');
    print(await buildAssembly(manifest, directory));
  });
  const buildOptionsFor = async (options: { preview?: boolean; previewPage?: boolean; ifChanged?: boolean; force?: boolean; cacheDir?: string }) => {
    const preview = options.preview !== false, previewPage = options.previewPage !== false;
    const decorate = (await import('./capture.ts')).decoratorFor({ preview, previewPage });
    const decorateAsset = preview && previewPage ? async (asset: { name: string }, stage: string): Promise<string[]> => {
      const { previewHTML } = await import('./preview-html.ts');
      await writeFile(resolve(stage, 'preview.html'), await previewHTML(asset.name, await readFile(resolve(stage, 'model.glb'))));
      return ['preview.html'];
    } : undefined;
    const renderAsset = preview ? async (_asset: { name: string }, stage: string) => (await import('./preview.ts')).renderBuiltAsset(stage) : undefined;
    return { decorate, renderAsset, decorateAsset, ifChanged: options.ifChanged, force: options.force, ...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}) };
  };
  program.command('build <config>').description('Build an isolated, verified project or Blender-authored asset')
    .option('--if-changed', 'Reuse native Blender output when declared inputs and tracked tools match (declare every dependency)')
    .option('--force', 'Regenerate native Blender output and refresh its incremental cache')
    .option('--cache-dir <directory>', 'Store native incremental Blender cache files outside the build output directory (default: AGENT_MESHES_CACHE_DIR, or inside the output directory when unset)')
    .option('--preview', 'Render views and write the standalone preview page (the default; --no-preview turns it off)')
    .option('--no-preview', 'Skip renders and the standalone preview page; removes earlier previews from the output folder (a .png, any case, or preview.html), and the build warns BUILD_PREVIEWS_REMOVED naming them when it does')
    .option('--preview-page', 'Write the standalone preview.html (the default)')
    .option('--no-preview-page', 'Keep the PNG renders and contact sheets but skip the standalone preview.html, which removes an earlier preview.html (warns BUILD_PREVIEWS_REMOVED)').action(async (config, options) => {
    const { buildAsset } = await import('./build.ts');
    print(await buildAsset(config, await buildOptionsFor(options)));
  });
  program.command('build-batch <configs...>').description('Build an explicit list sequentially, sharing native tool hashes for this invocation')
    .option('--if-changed', 'Reuse unchanged native Blender output with current verification')
    .option('--force', 'Regenerate native Blender output for every attempted asset')
    .option('--cache-dir <directory>', 'Store native incremental Blender cache files outside each build output directory (default: AGENT_MESHES_CACHE_DIR, or inside the output directory when unset)')
    .option('--preview', 'Render views and write standalone preview pages (the default; --no-preview turns it off)')
    .option('--no-preview', 'Skip renders and standalone preview pages; removes earlier previews from each output folder and warns BUILD_PREVIEWS_REMOVED naming them when it does')
    .option('--preview-page', 'Write standalone previews (the default)')
    .option('--no-preview-page', 'Keep PNG renders but skip standalone previews, which removes an earlier preview.html (warns BUILD_PREVIEWS_REMOVED)')
    .action(async (configs, options) => {
      const { buildAssets } = await import('./build-batch.ts');
      const result = await buildAssets(configs, await buildOptionsFor(options));
      print(result); if (!result.ok) process.exitCode = 1;
    });
  const cliArgumentError = (message: string): never => {
    throw Object.assign(new Error(message), { code: 'CLI_ARGUMENT_ERROR' });
  };
  const parsePositiveIntOption = (raw: string, flag: string): number => {
    const trimmed = String(raw).trim();
    const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (!Number.isSafeInteger(n) || n < 1) {
      cliArgumentError(`${flag} must be a positive integer (got ${String(raw)})`);
    }
    return n;
  };
  const parseViewsOption = async (raw: string) => {
    const { viewNames } = await import('./web/views.ts');
    type ViewName = (typeof viewNames)[number];
    const parts = String(raw).split(',').map(v => v.trim()).filter(Boolean);
    const seen = new Set<ViewName>();
    for (const part of parts) {
      if (!(viewNames as readonly string[]).includes(part)) {
        cliArgumentError(`Unknown view "${part}" in --views; choose from ${viewNames.join(', ')}`);
      }
      const view = part as ViewName;
      if (seen.has(view)) {
        cliArgumentError(`Duplicate view "${view}" in --views; each view must be distinct`);
      }
      seen.add(view);
    }
    if (seen.size < 2) {
      cliArgumentError(`--views requires at least 2 distinct views from ${viewNames.join(', ')}`);
    }
    return [...seen];
  };
  const readInspectionFile = async (filePath: string) => {
    const { parseInspectionFile } = await import('./evaluate.ts');
    const raw = JSON.parse(await readFile(resolve(filePath), 'utf8')) as unknown;
    return parseInspectionFile(raw);
  };
  program.command('evaluate <file>').description('Evaluate an exported GLB against a structured acceptance criteria file (agent-meshes/criteria/1)')
    .requiredOption('--criteria <file>', 'Criteria JSON file (agent-meshes/criteria/1)')
    .option('--project <file>', 'Optional project JSON for source-level checks (e.g., inward lathes)')
    .option('--inspection <file>', 'Optional JSON map of visual-rubric inspection verdicts')
    .option('--render-dir <directory>', 'Write diagnostic render artifacts from render criteria here')
    .option('--warn-only', 'Exit 0 even when required criteria fail')
    .option('--json', 'Print compact JSON')
    .action(async (file, options) => {
      const { loadCriteriaFile } = await import('./criteria.ts');
      const { evaluateMesh } = await import('./evaluate.ts');
      const loadedCriteria = await loadCriteriaFile(resolve(options.criteria));
      const glbBytes = new Uint8Array(await readFile(resolve(file)));
      const project = options.project !== undefined ? await (await import('./storage.ts')).loadProject(options.project) : undefined;
      const inspections = options.inspection !== undefined ? await readInspectionFile(options.inspection) : undefined;
      const report = await evaluateMesh(glbBytes, loadedCriteria, {
        ...(project ? { project } : {}),
        ...(inspections ? { inspections } : {}),
        ...(options.renderDir !== undefined ? { renderDir: resolve(options.renderDir) } : {}),
      });
      process.stdout.write(`${options.json ? JSON.stringify(report) : JSON.stringify(report, null, 2)}\n`);
      if (!report.ok && !options.warnOnly) process.exitCode = 1;
    });
  program.command('improve [file]').description('Iteratively improve a mesh against an immutable acceptance criteria file')
    .requiredOption('--criteria <file>', 'Criteria JSON file (treated as immutable)')
    .requiredOption('--out <directory>', 'Output directory for iteration snapshots, final model and report')
    .option('--project <file>', 'Input project JSON (or use global --workspace <dir> or positional <file> GLB)')
    .option('--max-iterations <count>', 'Maximum improvement iterations', '5')
    .option('--stall-limit <count>', 'Consecutive non-improving iterations before stopping', '2')
    .option('--strategy <mode>', 'auto or command', 'auto')
    .option('--improver-cmd <command>', 'External agent/repair command when --strategy command')
    .option('--inspection <file>', 'Optional JSON map of visual-rubric inspection verdicts')
    .option('--present', 'Also generate user acceptance presentation in <out>/presentation')
    .option('--views <list>', 'Comma-separated presentation views', 'front,side,back,top,perspective')
    .option('--warn-only', 'Exit 0 even if final evaluation fails')
    .action(async (file, options, command) => {
      if (program.getOptionValueSource('url') === 'cli') {
        cliArgumentError('--url is not supported by improve; supply a GLB <file>, --project, or --workspace');
      }
      const hasFile = file !== undefined;
      const hasProject = options.project !== undefined;
      const hasWorkspace = program.opts().workspace !== undefined;
      if ((hasFile ? 1 : 0) + (hasProject ? 1 : 0) + (hasWorkspace ? 1 : 0) !== 1) {
        cliArgumentError('improve requires exactly one input source: positional <file> GLB, --project <file>, or global --workspace <directory>');
      }
      if (!String(options.out).trim()) cliArgumentError('--out must be a non-empty directory path');
      const strategyRaw = String(options.strategy);
      const strategy: 'auto' | 'command' = strategyRaw === 'auto' || strategyRaw === 'command'
        ? strategyRaw
        : cliArgumentError('--strategy must be auto or command');
      const hasImproverCmd = options.improverCmd !== undefined && String(options.improverCmd).trim().length > 0;
      if (strategy === 'command' && !hasImproverCmd) {
        cliArgumentError('--improver-cmd is required when --strategy is command');
      }
      if (strategy !== 'command' && options.improverCmd !== undefined) {
        cliArgumentError('--improver-cmd can only be used with --strategy command');
      }
      const maxIterations = parsePositiveIntOption(String(options.maxIterations), '--max-iterations');
      const stallLimit = parsePositiveIntOption(String(options.stallLimit), '--stall-limit');
      const presentationViews = (options.present || command.getOptionValueSource('views') === 'cli')
        ? await parseViewsOption(String(options.views))
        : undefined;

      const { loadCriteriaFile } = await import('./criteria.ts');
      const { runImprovementLoop } = await import('./improve.ts');
      const loadedCriteria = await loadCriteriaFile(resolve(options.criteria));
      const inspections = options.inspection !== undefined ? await readInspectionFile(options.inspection) : undefined;
      const project = hasProject ? await (await import('./storage.ts')).loadProject(options.project) : undefined;
      const glbBytes = hasFile ? new Uint8Array(await readFile(resolve(file))) : undefined;
      const workspaceDir = hasWorkspace ? resolve(program.opts().workspace) : undefined;
      const expectRevision = program.opts().expectRevision as number | undefined;

      const report = await runImprovementLoop({
        criteria: loadedCriteria,
        outDir: resolve(options.out),
        ...(project ? { project } : {}),
        ...(workspaceDir ? { workspaceDir } : {}),
        ...(expectRevision !== undefined ? { expectRevision } : {}),
        ...(glbBytes ? { glbBytes } : {}),
        strategy,
        ...(hasImproverCmd ? { improverCommand: String(options.improverCmd) } : {}),
        maxIterations,
        stallLimit,
        ...(inspections ? { evaluateOptions: { inspections } } : {}),
      });
      if (options.present) {
        const { generatePresentation } = await import('./presentation.ts');
        const presentation = await generatePresentation({
          glbPath: report.finalMeshPath,
          evaluation: report.finalEvaluation,
          improvement: report,
          outDir: resolve(options.out, 'presentation'),
          views: presentationViews,
        });
        process.stdout.write(`${JSON.stringify({ ...report, presentation }, null, 2)}\n`);
      } else {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      }
      if (!report.ok && !options.warnOnly) process.exitCode = 1;
    });
  program.command('present <file>').description('Generate a user acceptance presentation bundle with multi-view renders and interactive 3D index.html')
    .requiredOption('--out <directory>', 'Output directory for presentation bundle')
    .option('--criteria <file>', 'Criteria JSON file to evaluate <file> against')
    .option('--evaluation <file>', 'Pre-computed EvaluationReport JSON file')
    .option('--improvement <file>', 'Optional ImproveReport JSON file')
    .option('--views <list>', 'Comma-separated views', 'front,side,back,top,perspective')
    .option('--size <pixels>', 'Square render size in pixels', '640')
    .option('--project <file>', 'Optional project JSON when evaluating with --criteria')
    .option('--inspection <file>', 'Optional visual-rubric verdicts when evaluating with --criteria')
    .action(async (file, options) => {
      const hasCriteria = options.criteria !== undefined;
      const hasEvaluation = options.evaluation !== undefined;
      if (hasCriteria === hasEvaluation) {
        cliArgumentError('present requires exactly one of --criteria or --evaluation');
      }
      if (hasEvaluation && (options.project !== undefined || options.inspection !== undefined)) {
        cliArgumentError('--project and --inspection cannot be used with --evaluation');
      }
      if (!String(options.out).trim()) cliArgumentError('--out must be a non-empty directory path');
      const views = await parseViewsOption(String(options.views));
      const sizeRaw = String(options.size).trim();
      const size = /^\d+$/.test(sizeRaw) ? Number(sizeRaw) : Number.NaN;
      if (!Number.isSafeInteger(size) || size < 128 || size > 2048) {
        cliArgumentError(`--size must be an integer from 128 to 2048 (got ${String(options.size)})`);
      }
      const { generatePresentation } = await import('./presentation.ts');
      let criteria;
      let project: Project | undefined;
      let inspections;
      let evaluation;
      if (hasCriteria) {
        const { loadCriteriaFile } = await import('./criteria.ts');
        criteria = await loadCriteriaFile(resolve(options.criteria));
        if (options.project !== undefined) project = await (await import('./storage.ts')).loadProject(options.project);
        if (options.inspection !== undefined) inspections = await readInspectionFile(options.inspection);
      } else {
        const rawEval = JSON.parse(await readFile(resolve(options.evaluation), 'utf8')) as Record<string, unknown>;
        if (!rawEval || typeof rawEval !== 'object' || rawEval.format !== 'agent-meshes/evaluation/1' || !Array.isArray(rawEval.results)) {
          throw Object.assign(new Error('--evaluation file must be a valid agent-meshes/evaluation/1 report'), { code: 'VALIDATION_ERROR' });
        }
        evaluation = rawEval as unknown as import('./evaluate.ts').EvaluationReport;
      }
      let improvement;
      if (options.improvement !== undefined) {
        const rawImp = JSON.parse(await readFile(resolve(options.improvement), 'utf8')) as Record<string, unknown>;
        if (!rawImp || typeof rawImp !== 'object' || rawImp.format !== 'agent-meshes/improve/1' || !Array.isArray(rawImp.iterations)) {
          throw Object.assign(new Error('--improvement file must be a valid agent-meshes/improve/1 report'), { code: 'VALIDATION_ERROR' });
        }
        improvement = rawImp as unknown as import('./improve.ts').ImproveReport;
      }
      const result = await generatePresentation({
        glbPath: resolve(file),
        outDir: resolve(options.out),
        views,
        size,
        ...(criteria ? { criteria, evaluateOptions: { ...(project ? { project } : {}), ...(inspections ? { inspections } : {}) } } : { evaluation }),
        ...(improvement ? { improvement } : {}),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    });
  try {
    await program.parseAsync(args);
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return;
    process.stderr.write(`${JSON.stringify({ ok: false, error: errorDetails(error) })}\n`);
    process.exitCode = 1;
  }
}

/** Open a URL in the default browser without waiting for it. */
function openBrowser(url: string): void {
  const [command, args, verbatim] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url], true]
    : process.platform === 'darwin' ? ['open', [url], false] : ['xdg-open', [url], false];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim });
  child.on('error', () => process.stderr.write(`${JSON.stringify({ warning: `Could not open a browser; open ${url}` })}\n`));
  child.unref();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
