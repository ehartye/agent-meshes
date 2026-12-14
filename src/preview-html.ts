import { build } from 'vite';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { EvaluationReport } from './evaluate.ts';
import type { ImproveReport } from './improve.ts';
import type { ViewName } from './web/views.ts';

const bundles = new Map<string, Promise<string>>();
/** Bundle one browser entry as a minified IIFE that assigns its exports to window[name]. Cached per process. */
function bundleWeb(entry: string, name: string): Promise<string> {
  let bundle = bundles.get(entry);
  if (!bundle) {
    bundle = (async () => {
      const result = await build({ configFile: false, logLevel: 'error', build: { write: false, lib: { entry: fileURLToPath(new URL(entry, import.meta.url)), formats: ['iife'], name }, minify: true } });
      const output = Array.isArray(result) ? result[0] : result;
      if (!('output' in output)) throw new Error(`Bundle ${entry} did not produce output`);
      const chunk = output.output.find(item => item.type === 'chunk');
      if (!chunk || chunk.type !== 'chunk') throw new Error(`Bundle ${entry} missing`);
      return chunk.code;
    })();
    bundles.set(entry, bundle);
  }
  return bundle;
}

/** The standalone viewer runtime: one script that defines window.MeshViewer with mount(). */
export async function viewerScript(): Promise<string> {
  return `/*! agent-meshes viewer | window.MeshViewer.mount(container, { glb }) */\n${await bundleWeb('./web/viewer.ts', 'MeshViewer')}`;
}

/** Optional, renderer-free mobile physics. Rapier's WASM is embedded for offline use. */
export async function mobilePhysicsScript(): Promise<string> {
  const license = await readFile(new URL('../LICENSE', import.meta.resolve('@dimforge/rapier3d-compat')), 'utf8');
  return `/*! agent-meshes mobile physics | Rapier 0.20.0 | window.MobilePhysics.createHangingMobile(spec) */\n/*! @dimforge/rapier3d-compat license:\n${license.replaceAll('*/', '* /')}\n*/\n${await bundleWeb('./web/mobile-physics.ts', 'MobilePhysics')}`;
}

/** A self-contained preview page: the viewer runtime plus a small control shell and the inlined GLB. */
export async function previewHTML(name: string, glb: Uint8Array): Promise<string> {
  const data = JSON.stringify({ name, glb: Buffer.from(glb).toString('base64') }).replaceAll('<', '\\u003c');
  const escape = (code: string) => code.replaceAll('</script', '<\\/script');
  const [viewer, shell] = await Promise.all([viewerScript(), bundleWeb('./web/preview.ts', 'MeshPreviewShell')]);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Meshes preview</title><style>*{box-sizing:border-box}body{margin:0;background:#dce7eb;color:#213844;font:14px 'Segoe UI',sans-serif;overflow:hidden}canvas{display:block}#stage{position:fixed;inset:0}header{position:absolute;top:25px;left:30px;right:300px;pointer-events:none}header span{font-size:10px;letter-spacing:2px;color:#146b80}h1{font-size:28px;font-weight:500;margin:8px 0;overflow-wrap:anywhere}footer{position:absolute;bottom:25px;left:30px;right:30px;display:flex;gap:12px;align-items:center;background:#f3f6f7e8;padding:15px;border-radius:8px;box-shadow:0 3px 20px #21384412}button,select{background:white;border:1px solid #bfd0d8;border-radius:4px;color:#213844;padding:8px;font:inherit}input{flex:1;min-width:50px;accent-color:#146b80}#status{font-size:11px;color:#50707e;line-height:1.5}#morphs{position:absolute;top:80px;right:30px;bottom:110px;width:240px;overflow:auto;background:#f3f6f7e8;padding:10px;border-radius:8px;box-shadow:0 3px 20px #21384412;font-size:11px}#gaze{margin:0 0 12px;border:1px solid #bfd0d8;border-radius:4px;padding:8px}#morphs label{display:flex;flex-direction:column;margin:4px 0}#morphs .presets{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px}#morphs button{padding:4px 6px;font-size:11px}[hidden]{display:none!important}@media(max-width:700px){header{top:18px;left:20px;right:20px}h1{font-size:24px}footer{left:10px;right:10px;bottom:10px;gap:5px;padding:8px;font-size:11px;display:grid;grid-template-columns:auto minmax(0,1fr) auto}#clip{min-width:0}#scrub{grid-column:1/-1;grid-row:2;width:100%}#morphs{top:auto;bottom:110px;left:10px;right:10px;width:auto;max-height:35vh}}</style><div id="stage"></div><header><span>AGENT MESHES / EXPORTED MODEL</span><h1 id="title"></h1><div id="status">Loading...</div></header><footer><button id="play">Pause</button><select id="clip" aria-label="Clip"></select><input id="scrub" aria-label="Time" type="range" min="0" max="1" step="0.001" value="0"><button id="download">Download GLB</button></footer><aside id="morphs" aria-label="Morphs" hidden></aside><script id="asset" type="application/json">${data}</script><script>${escape(viewer)}</script><script>${escape(shell)}</script></html>`;
}

export interface AcceptanceHtmlRenderEntry {
  view: ViewName;
  label: string;
  path: string;
  dataUrl: string;
  width: number;
  height: number;
}

export interface AcceptanceHtmlPayload {
  assetName: string;
  glb: string;
  evaluation: EvaluationReport;
  improvement?: ImproveReport;
  renders: AcceptanceHtmlRenderEntry[];
}

/** A self-contained interactive 3D acceptance presentation page: viewer runtime, criteria panel, improvement timeline, and multi-view renders. */
export async function acceptanceHTML(payload: AcceptanceHtmlPayload): Promise<string> {
  const data = JSON.stringify(payload)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  const escape = (code: string) => code.replaceAll('</script', '<\\/script');
  const [viewer, shell] = await Promise.all([viewerScript(), bundleWeb('./web/acceptance.ts', 'MeshAcceptanceShell')]);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Meshes acceptance</title><style>
*{box-sizing:border-box}
body{margin:0;background:#eef3f5;color:#1b313c;font:14px/1.45 'Segoe UI',system-ui,sans-serif}
canvas{display:block}
[hidden]{display:none!important}
.layout{display:grid;grid-template-columns:minmax(360px,1.15fr) minmax(360px,1fr);min-height:100vh}
.viewport-pane{position:sticky;top:0;height:100vh;display:flex;flex-direction:column;background:#dce7eb;border-right:1px solid #c5d5dc}
.stage-header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;padding:16px 20px 10px;background:#f3f6f7e8;border-bottom:1px solid #d3e0e5;z-index:2}
.eyebrow{font-size:10px;letter-spacing:1.8px;text-transform:uppercase;color:#146b80;font-weight:600}
h1{font-size:22px;font-weight:600;margin:4px 0;overflow-wrap:anywhere}
h2{font-size:16px;font-weight:600;margin:0}
#status{font-size:12px;color:#50707e}
.stage-wrap{position:relative;flex:1;min-height:360px}
#stage{position:absolute;inset:0}
#morphs{position:absolute;top:12px;right:12px;bottom:12px;width:230px;overflow:auto;background:#f3f6f7eb;padding:10px;border-radius:8px;box-shadow:0 3px 16px #21384418;font-size:11px;z-index:2}
#gaze{margin:0 0 10px;border:1px solid #bfd0d8;border-radius:4px;padding:8px}
#morphs label{display:flex;flex-direction:column;margin:4px 0}
#morphs .presets{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:8px}
#morphs button{padding:4px 6px;font-size:11px}
.controls-bar{display:flex;flex-direction:column;gap:8px;padding:10px 16px 14px;background:#f3f6f7f2;border-top:1px solid #d3e0e5;z-index:2}
.angle-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.playback-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
button,select{background:#fff;border:1px solid #bfd0d8;border-radius:6px;color:#1b313c;padding:6px 10px;font:inherit;cursor:pointer}
button:hover{border-color:#146b80}
.angle-btn.is-active{background:#146b80;color:#fff;border-color:#146b80}
input[type=range]{flex:1;min-width:80px;accent-color:#146b80}
.inspector-pane{padding:20px;display:flex;flex-direction:column;gap:20px;overflow:auto}
.panel{background:#fff;border:1px solid #d3e0e5;border-radius:10px;padding:16px;box-shadow:0 2px 10px #2138440a}
.panel-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:12px}
.panel-subtitle{font-size:12px;color:#50707e;margin-top:2px}
.badge{display:inline-flex;align-items:center;justify-content:center;padding:3px 9px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.6px}
.badge-lg{padding:5px 12px;font-size:12px}
.badge-pass{background:#dcfce7;color:#166534;border:1px solid #86efac}
.badge-fail{background:#fee2e2;color:#991b1b;border:1px solid #fca5a5}
.summary-stats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.stat-chip{background:#f3f6f7;border:1px solid #d8e4e9;border-radius:6px;padding:5px 10px;font-size:12px;font-weight:500}
.category-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin-bottom:14px}
.category-card{background:#f8fafb;border:1px solid #dce6ea;border-radius:8px;padding:8px 10px}
.category-name{font-size:11px;text-transform:uppercase;letter-spacing:.8px;color:#50707e;font-weight:600}
.category-count{font-size:14px;font-weight:600;margin-top:2px}
.category-failed{font-size:11px;color:#627f8c}
.criteria-list{display:flex;flex-direction:column;gap:10px}
.criterion-card{border:1px solid #dce6ea;border-left-width:4px;border-radius:8px;padding:10px 12px;background:#fcfdfe}
.criterion-card.is-pass{border-left-color:#16a34a}
.criterion-card.is-fail{border-left-color:#dc2626;background:#fffafa}
.criterion-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px}
.criterion-title{font-weight:600;font-size:14px}
.criterion-meta{font-size:11px;color:#5b7785;margin-top:2px}
.findings-list{margin:8px 0 0;padding-left:18px;display:flex;flex-direction:column;gap:6px}
.finding-item{font-size:12px}
.finding-code{background:#eef3f5;padding:1px 5px;border-radius:4px;font-family:Consolas,'Courier New',monospace;font-size:11px}
.finding-target{color:#50707e;font-size:11px}
.finding-msg{margin-top:2px}
.finding-values,.finding-hint{font-size:11px;color:#4a6674;margin-top:2px}
.criterion-details{margin-top:8px;font-size:12px}
.criterion-details summary{cursor:pointer;color:#146b80;font-weight:500}
.compare-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:6px}
.kv-label{font-size:11px;font-weight:600;color:#50707e;margin-bottom:3px}
.kv-json{margin:0;padding:8px;background:#f3f6f7;border-radius:6px;font:11px/1.35 Consolas,'Courier New',monospace;overflow:auto;max-height:180px}
.timeline-list{display:flex;flex-direction:column;gap:8px}
.timeline-card{border:1px solid #dce6ea;border-radius:8px;padding:10px;background:#f8fafb}
.timeline-head{display:flex;justify-content:space-between;gap:8px;font-size:13px}
.timeline-meta,.timeline-delta{font-size:11px;color:#50707e;margin-top:4px}
.timeline-summary{font-size:12px;margin-top:4px}
.error-banner{background:#fee2e2;color:#991b1b;border:1px solid #fca5a5;border-radius:6px;padding:8px 10px;font-size:12px;margin-bottom:10px}
.empty-note{font-size:12px;color:#50707e}
.gallery-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:10px}
.render-card{margin:0;border:1px solid #dce6ea;border-radius:8px;overflow:hidden;background:#f8fafb}
.render-card img{display:block;width:100%;height:auto;background:#dce7eb}
.render-card figcaption{padding:7px 9px;display:flex;flex-direction:column;gap:2px;font-size:11px;color:#50707e}
.render-card figcaption strong{color:#1b313c;font-size:12px}
@media(max-width:960px){
  .layout{grid-template-columns:1fr}
  .viewport-pane{position:relative;height:68vh;min-height:460px;border-right:none;border-bottom:1px solid #c5d5dc}
  .compare-grid,.category-grid{grid-template-columns:1fr}
}
</style>
<div class="layout">
  <section class="viewport-pane" aria-label="Interactive 3D Viewport">
    <div class="stage-header">
      <div>
        <div class="eyebrow">AGENT MESHES / USER ACCEPTANCE</div>
        <h1 id="title"></h1>
        <div id="status">Loading...</div>
      </div>
      <span id="verdict-badge" class="badge badge-lg"></span>
    </div>
    <div class="stage-wrap">
      <div id="stage"></div>
      <aside id="morphs" aria-label="Morphs" hidden></aside>
    </div>
    <div class="controls-bar">
      <div id="camera-angles" class="angle-bar" role="group" aria-label="Camera angles"></div>
      <div class="playback-bar">
        <button id="play" type="button">Pause</button>
        <select id="clip" aria-label="Clip"></select>
        <input id="scrub" aria-label="Time" type="range" min="0" max="1" step="0.001" value="0">
        <button id="download" type="button">Download GLB</button>
      </div>
    </div>
  </section>
  <main class="inspector-pane">
    <section id="criteria-panel" class="panel" aria-label="Acceptance criteria"></section>
    <section id="improvement-panel" class="panel" aria-label="Improvement iterations" hidden></section>
    <section id="renders-gallery" class="panel" aria-label="Multi-view renders"></section>
  </main>
</div>
<script id="acceptance-data" type="application/json">${data}</script>
<script>${escape(viewer)}</script>
<script>${escape(shell)}</script>
</html>`;
}
