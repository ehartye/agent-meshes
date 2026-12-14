// Control shell for the acceptance presentation page (index.html).
// The viewer runtime (window.MeshViewer) is loaded first.
import type { mount as mountViewer, Viewer } from './viewer.ts';
import type { ViewName } from './views.ts';
import { morphControls } from './preview-morphs.ts';
import { previewGaze } from './preview-gaze.ts';
import type { AcceptanceHtmlPayload } from '../preview-html.ts';
import type { CriterionResult, EvaluationReport } from '../evaluate.ts';
import type { ImproveReport } from '../improve.ts';

declare const MeshViewer: { mount: typeof mountViewer; version: string };

const CAMERA_ANGLES: ReadonlyArray<{ view: ViewName; label: string }> = [
  { view: 'perspective', label: 'Perspective' },
  { view: 'front', label: 'Front' },
  { view: 'side', label: 'Side' },
  { view: 'back', label: 'Back' },
  { view: 'top', label: 'Top' },
  { view: 'bottom', label: 'Bottom' },
];

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: { className?: string; id?: string; text?: string } = {},
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs.className) node.className = attrs.className;
  if (attrs.id) node.id = attrs.id;
  if (attrs.text !== undefined) node.textContent = attrs.text;
  if (children.length) node.append(...children);
  return node;
}

function safeDownloadName(name: string): string {
  const cleaned = name.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'model';
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function renderCriterionCard(result: CriterionResult): HTMLElement {
  const card = el('article', {
    className: `criterion-card ${result.ok ? 'is-pass' : 'is-fail'}`,
  });
  card.dataset.criterionId = result.id;
  card.dataset.status = result.status;

  const badge = el('span', {
    className: `badge ${result.ok ? 'badge-pass' : 'badge-fail'}`,
    text: result.ok ? 'PASS' : 'FAIL',
  });
  const titleWrap = el('div', { className: 'criterion-title-wrap' },
    el('div', { className: 'criterion-title', text: result.name }),
    el('div', {
      className: 'criterion-meta',
      text: `${result.id} · ${result.category} · ${result.type} · ${result.severity} · ${result.durationMs} ms`,
    }),
  );
  const head = el('div', { className: 'criterion-head' }, titleWrap, badge);
  card.append(head);

  if (result.findings.length > 0) {
    const list = el('ul', { className: 'findings-list' });
    for (const f of result.findings) {
      const item = el('li', { className: 'finding-item' });
      const header = el('div', { className: 'finding-head' },
        el('code', { className: 'finding-code', text: f.code }),
        ...(f.target ? [el('span', { className: 'finding-target', text: ` (${f.target})` })] : []),
      );
      item.append(header, el('div', { className: 'finding-msg', text: f.message }));
      if (f.actual !== undefined || f.expected !== undefined) {
        const parts: string[] = [];
        if (f.actual !== undefined) parts.push(`actual: ${JSON.stringify(f.actual)}`);
        if (f.expected !== undefined) parts.push(`expected: ${JSON.stringify(f.expected)}`);
        item.append(el('div', { className: 'finding-values', text: parts.join(' | ') }));
      }
      if (f.hint) {
        item.append(el('div', { className: 'finding-hint', text: `Hint: ${f.hint}` }));
      }
      list.append(item);
    }
    card.append(list);
  }

  if (result.remediationHint && !result.findings.some(f => f.hint === result.remediationHint)) {
    card.append(el('div', { className: 'finding-hint', text: `Remediation: ${result.remediationHint}` }));
  }

  const details = el('details', { className: 'criterion-details' });
  details.append(el('summary', { text: 'Measured vs Expected' }));
  const compare = el('div', { className: 'compare-grid' },
    el('div', {},
      el('div', { className: 'kv-label', text: 'Measured' }),
      el('pre', { className: 'kv-json', text: formatJson(result.measured) }),
    ),
    el('div', {},
      el('div', { className: 'kv-label', text: 'Expected' }),
      el('pre', { className: 'kv-json', text: formatJson(result.expected) }),
    ),
  );
  details.append(compare);
  card.append(details);

  return card;
}

function renderCriteriaPanel(panel: HTMLElement, evaluation: EvaluationReport): void {
  panel.replaceChildren();
  const verdictBadge = el('span', {
    className: `badge badge-lg ${evaluation.ok ? 'badge-pass' : 'badge-fail'}`,
    text: evaluation.ok ? 'ACCEPTED' : 'REJECTED',
  });
  const header = el('div', { className: 'panel-head' },
    el('div', {},
      el('h2', { text: 'Acceptance Evaluation' }),
      el('div', {
        className: 'panel-subtitle',
        text: `${evaluation.criteriaName} (${evaluation.criteriaId})`,
      }),
    ),
    verdictBadge,
  );

  const summary = evaluation.summary;
  const stats = el('div', { className: 'summary-stats' },
    el('div', { className: 'stat-chip', text: `Passed: ${summary.passed}/${summary.total}` }),
    el('div', { className: 'stat-chip', text: `Required failed: ${summary.requiredFailed}` }),
    el('div', { className: 'stat-chip', text: `Advisory failed: ${summary.advisoryFailed}` }),
  );

  const categories = el('div', { className: 'category-grid' });
  for (const cat of ['technical', 'visual', 'deformation'] as const) {
    const c = summary.byCategory[cat];
    categories.append(
      el('div', { className: 'category-card' },
        el('div', { className: 'category-name', text: cat }),
        el('div', { className: 'category-count', text: `${c.passed}/${c.total} passed` }),
        el('div', { className: 'category-failed', text: `${c.failed} failed` }),
      ),
    );
  }

  const list = el('div', { className: 'criteria-list' });
  for (const r of evaluation.results) {
    list.append(renderCriterionCard(r));
  }

  panel.append(header, stats, categories, list);
}

function renderImprovementPanel(panel: HTMLElement, improvement: ImproveReport | undefined): void {
  if (!improvement) {
    panel.hidden = true;
    panel.replaceChildren();
    return;
  }
  panel.hidden = false;
  panel.replaceChildren();

  const header = el('div', { className: 'panel-head' },
    el('div', {},
      el('h2', { text: 'Improvement Loop' }),
      el('div', {
        className: 'panel-subtitle',
        text: `Stop reason: ${improvement.stopReason} · ${improvement.iterations.length}/${improvement.maxIterations} iteration(s)`,
      }),
    ),
    el('span', {
      className: `badge ${improvement.ok ? 'badge-pass' : 'badge-fail'}`,
      text: improvement.ok ? 'CONVERGED' : improvement.stopReason.toUpperCase(),
    }),
  );

  const progression = el('div', { className: 'summary-stats' },
    el('div', {
      className: 'stat-chip',
      text: `Initial: ${improvement.initialEvaluation.summary.passed}/${improvement.initialEvaluation.summary.total} passed`,
    }),
    el('div', {
      className: 'stat-chip',
      text: `Final: ${improvement.finalEvaluation.summary.passed}/${improvement.finalEvaluation.summary.total} passed`,
    }),
  );

  panel.append(header, progression);

  if (improvement.error) {
    panel.append(el('div', {
      className: 'error-banner',
      text: `${improvement.error.code}: ${improvement.error.message}`,
    }));
  }

  const timeline = el('div', { className: 'timeline-list' });
  if (improvement.iterations.length === 0) {
    timeline.append(el('div', {
      className: 'empty-note',
      text: 'No improvement iterations needed; initial mesh satisfied criteria.',
    }));
  } else {
    for (const iter of improvement.iterations) {
      const card = el('div', { className: 'timeline-card' },
        el('div', { className: 'timeline-head' },
          el('strong', { text: `Iteration ${iter.iteration}` }),
          el('span', {
            className: 'timeline-meta',
            text: `${iter.operationsApplied} op(s) · ${iter.beforeSha256.slice(0, 8)} → ${iter.afterSha256.slice(0, 8)}`,
          }),
        ),
        el('div', { className: 'timeline-summary', text: iter.improveSummary }),
        el('div', {
          className: 'timeline-delta',
          text: `Targeted: ${iter.targetedCriteria.join(', ') || 'none'} · Resolved: ${iter.delta.resolved.join(', ') || 'none'} · Regressed: ${iter.delta.regressed.join(', ') || 'none'} · Remaining: ${iter.delta.remaining.join(', ') || 'none'}`,
        }),
      );
      timeline.append(card);
    }
  }
  panel.append(timeline);
}

function renderGallery(gallery: HTMLElement, renders: AcceptanceHtmlPayload['renders']): void {
  gallery.replaceChildren();
  gallery.append(
    el('div', { className: 'panel-head' },
      el('h2', { text: 'Multi-View Renders' }),
      el('span', { className: 'panel-subtitle', text: `${renders.length} angle(s)` }),
    ),
  );
  const grid = el('div', { className: 'gallery-grid' });
  for (const r of renders) {
    const img = el('img');
    img.src = r.dataUrl;
    img.alt = `${r.label} (${r.view})`;
    img.width = r.width;
    img.height = r.height;
    const figure = el('figure', { className: 'render-card' },
      img,
      el('figcaption', {},
        el('strong', { text: r.label }),
        el('span', { text: `${r.path} · ${r.width}×${r.height}` }),
      ),
    );
    figure.dataset.view = r.view;
    grid.append(figure);
  }
  gallery.append(grid);
}

async function start() {
  const dataEl = document.getElementById('acceptance-data');
  if (!dataEl?.textContent) throw new Error('Missing acceptance-data script payload');
  const payload = JSON.parse(dataEl.textContent) as AcceptanceHtmlPayload;

  document.getElementById('title')!.textContent = payload.assetName;
  const headerBadge = document.getElementById('verdict-badge')!;
  headerBadge.textContent = payload.evaluation.ok ? 'ACCEPTED' : 'REJECTED';
  headerBadge.className = `badge badge-lg ${payload.evaluation.ok ? 'badge-pass' : 'badge-fail'}`;

  renderCriteriaPanel(document.getElementById('criteria-panel')!, payload.evaluation);
  renderImprovementPanel(document.getElementById('improvement-panel')!, payload.improvement);
  renderGallery(document.getElementById('renders-gallery')!, payload.renders);

  const stageEl = document.getElementById('stage')!;
  const viewer: Viewer = await MeshViewer.mount(stageEl, {
    glb: payload.glb,
    autoplay: true,
    background: '#dce7eb',
    view: 'perspective',
  });

  const anglesEl = document.getElementById('camera-angles')!;
  const angleButtons = new Map<ViewName, HTMLButtonElement>();
  const setActiveAngle = (active?: ViewName) => {
    for (const [view, btn] of angleButtons) {
      const isMatch = view === active;
      btn.classList.toggle('is-active', isMatch);
      btn.setAttribute('aria-pressed', String(isMatch));
    }
  };
  for (const { view, label } of CAMERA_ANGLES) {
    const btn = el('button', { className: 'angle-btn', text: label });
    btn.type = 'button';
    btn.dataset.view = view;
    btn.onclick = () => {
      viewer.view(view);
      setActiveAngle(view);
    };
    anglesEl.append(btn);
    angleButtons.set(view, btn);
  }
  setActiveAngle('perspective');
  const fitBtn = el('button', { className: 'angle-btn', text: 'Fit' });
  fitBtn.type = 'button';
  fitBtn.id = 'fit-view';
  fitBtn.onclick = () => {
    viewer.frame();
    setActiveAngle(undefined);
  };
  anglesEl.append(fitBtn);

  const select = document.getElementById('clip') as HTMLSelectElement;
  const scrub = document.getElementById('scrub') as HTMLInputElement;
  const playBtn = document.getElementById('play') as HTMLButtonElement;
  for (const clip of viewer.clips) select.add(new Option(clip, clip));
  const syncPlayback = () => {
    playBtn.textContent = viewer.playing ? 'Pause' : 'Play';
    scrub.max = String(viewer.duration || 1);
  };
  select.onchange = () => {
    const playing = viewer.playing;
    viewer.play(select.value);
    if (!playing) viewer.pause();
    syncPlayback();
  };
  playBtn.onclick = () => {
    if (viewer.playing) viewer.pause();
    else viewer.play();
    syncPlayback();
  };
  scrub.oninput = () => {
    viewer.pause();
    viewer.seek(Number(scrub.value));
    syncPlayback();
  };
  viewer.onFrame(() => {
    if (viewer.playing) scrub.value = String(viewer.time);
  });
  syncPlayback();

  if (!viewer.clips.length) {
    for (const id of ['play', 'clip', 'scrub']) {
      (document.getElementById(id) as HTMLElement).hidden = true;
    }
  }

  document.getElementById('download')!.onclick = () => {
    const a = document.createElement('a');
    a.href = `data:model/gltf-binary;base64,${payload.glb}`;
    a.download = `${safeDownloadName(payload.assetName)}.glb`;
    a.click();
  };

  const controls = morphControls(viewer);
  const gaze = previewGaze(viewer);
  const morphPanel = document.getElementById('morphs')!;
  const sliders = new Map<string, HTMLInputElement>();
  const applyMorph = (target: string, weight: number) => {
    if (gaze) gaze.setMorph(target, weight);
    else {
      for (const owner of controls.targets.find(c => c.target === target)?.owners ?? []) {
        viewer.setMorph(owner, target, weight);
      }
    }
  };

  if (gaze) {
    morphPanel.hidden = false;
    const group = morphPanel.appendChild(document.createElement('fieldset'));
    group.id = 'gaze';
    group.appendChild(document.createElement('legend')).textContent = 'Eye gaze';
    const inputs = new Map<'yaw' | 'pitch', HTMLInputElement>();
    for (const [axis, title] of [['yaw', 'Horizontal gaze'], ['pitch', 'Vertical gaze']] as const) {
      const label = group.appendChild(document.createElement('label'));
      label.append(title);
      const slider = label.appendChild(document.createElement('input'));
      Object.assign(slider, {
        type: 'range',
        min: String(-gaze.limits[axis]),
        max: String(gaze.limits[axis]),
        step: '1',
        value: '0',
      });
      slider.dataset.gaze = axis;
      slider.setAttribute('aria-label', title);
      slider.oninput = () => gaze.set(Number(inputs.get('yaw')!.value), Number(inputs.get('pitch')!.value));
      inputs.set(axis, slider);
    }
    const reset = group.appendChild(document.createElement('button'));
    reset.type = 'button';
    reset.textContent = 'Reset gaze';
    reset.id = 'reset-gaze';
    reset.onclick = () => {
      gaze.reset();
      for (const slider of inputs.values()) slider.value = '0';
    };
  }

  if (controls.targets.length > 0) {
    morphPanel.hidden = false;
    if (Object.keys(controls.presets).length > 1) {
      const row = morphPanel.appendChild(document.createElement('div'));
      row.className = 'presets';
      for (const [name, weights] of Object.entries(controls.presets)) {
        const preset = row.appendChild(document.createElement('button'));
        preset.type = 'button';
        preset.textContent = name;
        preset.dataset.preset = name;
        preset.onclick = () => {
          for (const [target, slider] of sliders) {
            const w = weights[target] ?? 0;
            slider.value = String(w);
            applyMorph(target, w);
          }
        };
      }
    }
    for (const { target } of controls.targets) {
      const label = morphPanel.appendChild(document.createElement('label'));
      label.append(target);
      const slider = label.appendChild(document.createElement('input'));
      Object.assign(slider, { type: 'range', min: '0', max: '1', step: '0.01', value: '0' });
      slider.dataset.morph = target;
      slider.setAttribute('aria-label', target);
      slider.oninput = () => applyMorph(target, Number(slider.value));
      sliders.set(target, slider);
    }
  }

  Object.assign(window, {
    meshAcceptance: {
      viewer,
      evaluation: payload.evaluation,
      improvement: payload.improvement,
      ready: true,
    },
  });

  document.getElementById('status')!.textContent = `${viewer.clips.length} clips · ${controls.targets.length} morphs · ${payload.evaluation.summary.passed}/${payload.evaluation.summary.total} criteria passed · Drag to orbit · Scroll to zoom`;
}

void start().catch(error => {
  const message = error instanceof Error ? error.message : String(error);
  const status = document.getElementById('status');
  if (status) status.textContent = `Could not open acceptance presentation: ${message}`;
  console.error(error);
});
