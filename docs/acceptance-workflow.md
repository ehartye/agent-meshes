# Mesh Acceptance, Improvement & Presentation Workflow

`agent-meshes` provides a three-stage acceptance workflow for defining fixed evaluation criteria, iteratively improving a mesh against those criteria, and generating a self-contained user acceptance presentation bundle:

1. **`evaluate`** — Validate an exported GLB (and optional source `Project` / inspection verdicts) against a structured `agent-meshes/criteria/1` definition.
2. **`improve`** — Run an evaluate → improve → re-evaluate loop against an immutable criteria file using built-in repairs (`--strategy auto`) or an external agent command (`--strategy command`).
3. **`present`** — Render multi-view PNG angles and generate an offline interactive 3D acceptance bundle (`index.html`, `presentation.json`, `evaluation.json`, `views/*.png`).

---

## 1. Authoring Acceptance Criteria (`agent-meshes/criteria/1`)

A criteria file is strict JSON (`format: "agent-meshes/criteria/1"`) containing metadata and an ordered `criteria` array of one or more checks across three categories: `technical`, `visual`, and `deformation`.

```json
{
  "format": "agent-meshes/criteria/1",
  "id": "stylized-prop-acceptance",
  "name": "Stylized Prop Acceptance",
  "description": "Technical budgets, ground contact, framing, and style checks.",
  "target": {
    "name": "lantern",
    "kind": "static"
  },
  "criteria": [
    {
      "id": "valid-gltf",
      "name": "Valid glTF 2.0",
      "category": "technical",
      "severity": "required",
      "type": "gltf-valid",
      "maxWarnings": 0
    },
    {
      "id": "budget",
      "name": "Triangle & Material Budget",
      "category": "technical",
      "severity": "required",
      "type": "geometry-budget",
      "maxTriangles": 2500,
      "maxMaterials": 2
    },
    {
      "id": "pivot-height",
      "name": "Bottom-Center Pivot & Height",
      "category": "technical",
      "severity": "required",
      "type": "bounds-pivot",
      "expectPivot": "bottom-center",
      "expectHeight": 0.6,
      "tolerance": 0.002
    },
    {
      "id": "connected-parts",
      "name": "Connected Mesh Parts",
      "category": "technical",
      "severity": "required",
      "type": "part-connectivity",
      "maxGap": 0.01
    },
    {
      "id": "grounded",
      "name": "Grounded on Floor",
      "category": "visual",
      "severity": "required",
      "type": "ground-contact",
      "floorY": 0,
      "tolerance": 0.01
    },
    {
      "id": "framing",
      "name": "Render Framing",
      "category": "visual",
      "severity": "required",
      "type": "render-framing",
      "views": ["front", "side", "perspective"],
      "minCoverage": 0.05,
      "maxCoverage": 0.9,
      "requireFullyInFrame": true
    }
  ]
}
```

### Top-Level Fields

| Field | Required | Rules |
| --- | --- | --- |
| `format` | Yes | Must be `"agent-meshes/criteria/1"` |
| `id` | Yes | 1–80 chars matching `^[a-z0-9][a-z0-9_-]*$` |
| `name` | Yes | Non-empty trimmed string |
| `description` | No | Optional summary |
| `target` | No | `{ name?: string, kind?: "static" \| "rigged" \| "face" \| "garment" }` |
| `criteria` | Yes | Non-empty array; every `id` must be unique and follow `^[a-z0-9][a-z0-9_-]*$` |

Every criterion entry shares `id`, `name`, `category`, `severity` (`"required"` default or `"advisory"`), and `type`. Each `type` belongs to one canonical `category`; mismatches are rejected with `CRITERIA_VALIDATION_ERROR`.

### Criterion Types

#### Technical (`category: "technical"`)

- **`gltf-valid`**: Runs Khronos `gltf-validator` and optional UEFN geometry budget audit.
  - Options: `maxWarnings?` (int >= 0), `target?: "uefn"`, `renderVertexBudget?` (positive int, requires `target: "uefn"`), `forbidBudgetWarnings?` (boolean).
- **`geometry-budget`**: Checks scene instance triangles, materials, meshes, clips, tracks, and keys (at least one limit required).
  - Options: `maxTriangles?`, `maxMaterials?`, `maxMeshes?`, `maxClips?`, `maxTracks?`, `maxKeys?` (positive ints).
- **`bounds-pivot`**: Verifies world-space bounds pivot, height, or XYZ size (at least one required).
  - Options: `expectPivot?: "bottom-center" | "center"`, `expectHeight?` (> 0), `expectSize?: [x, y, z]`, `tolerance?` (>= 0, default `0.001`).
- **`part-connectivity`**: Checks world-triangle surface gaps across static mesh parts.
  - Options: `maxGap?` (>= 0, default `0.01`), `allowDetached?: string[]`, `allowAnimatedSkip?` (boolean, default `false` — skinned/animated models fail explicitly with `CONNECTIVITY_NOT_EVALUATED` unless `true`).
- **`silhouette-continuity`**: Runs radial silhouette notch detection along an axis.
  - Options: `axis?: "x" | "y" | "z"` (default `"y"`), `bins?` (2..2000, default `100`), `center?: [a, b]`, `allow?: [y0, y1][]`, `tolerance?` (>= 0, default `0.001`).
- **`required-nodes`**: Verifies named scene nodes exist with expected kind and optional world position.
  - Options: `nodes` (non-empty array of `{ name, kind?: "mesh" | "group" | "bone" | "any", position?: [x, y, z], tolerance? }`).
- **`enclosure-clearance`**: Checks `extras.encloses` clearance across rest pose, clips, and morphs.
  - Options: `requireDeclared?` (default `true` — fails with `NO_ENCLOSURES_DECLARED` if absent).

#### Visual (`category: "visual"`)

- **`ground-contact`**: Checks lowest world Y (`yMin`) against `floorY` (rest pose or optional `clip` / `sampleTime`).
  - Options: `floorY?` (default `0`), `tolerance?` (>= 0, default `0.01`), `clip?`, `sampleTime?`.
- **`proportions`**: Checks aspect ratios (`widthToHeight`, `depthToHeight`), X-axis mirror symmetry (`symmetryX`), and part size ratios (`partRatios`). At least one field is required.
  - Options: `widthToHeight?: [min, max]`, `depthToHeight?: [min, max]`, `symmetryX?: { tolerance?, ignoreParts? }`, `partRatios?: Array<{ partA, partB, axis?: "x" | "y" | "z" | "max", min?, max? }>`.
- **`material-style`**: Checks named materials, inward lathe profiles (requires `--project`, failing with `PROJECT_REQUIRED_FOR_LINT` if omitted), vertex-color-only meshes, and per-part material rules. At least one constraint is required.
  - Options: `requireNamedMaterials?`, `forbidInwardLathes?`, `forbidVertexColorOnly?`, `partRules?: Array<{ part, color?: "#rrggbb", colorTolerance?, metalnessRange?: [min, max], roughnessRange?: [min, max], opacityRange?: [min, max], doubleSided?: boolean }>`.
- **`render-framing`**: Renders ID buffers in headless Chromium and verifies foreground pixel coverage and edge clearance.
  - Options: `views?: ViewName[]` (default `["front", "side", "perspective"]`), `minCoverage?` (default `0.02`), `maxCoverage?` (default `0.95`), `requireFullyInFrame?` (default `true`), `width?` (64..2048, default `320`), `height?` (64..2048, default `320`).
- **`render-part-visibility`**: Renders a single view (with optional `clip`, `phase`, `morphs`) using ID colors and checks per-part pixel counts. Missing parts, clips, or morphs fail explicitly (`PART_NOT_FOUND`, `CLIP_NOT_FOUND`, `MORPH_NOT_FOUND`).
  - Options: `view` (`ViewName` or `{ position, target? }`), `clip?`, `phase?` (0..1), `morphs?`, `parts` (`Record<string, { minPixels?, maxPixels? }>`), `width?`, `height?`.
- **`visual-rubric`**: Evaluates subjective/artistic visual quality against a `rubric` string (and optional `views`, `referencePath`).
  - Evaluated strictly via `--inspection <file>` (or programmatic `visualJudge` callback). If neither is supplied for a `visual-rubric` criterion, evaluation **fails** with `VISUAL_INSPECTION_REQUIRED` rather than silently passing or omitting it.

#### Deformation (`category: "deformation"`)

- **`clip-quality`**: Wraps `clipReport` checks (`loop-discontinuity`, `velocity-spike`, and with `feet`/`speed`: `foot-penetration`, `stance-sliding`, `support-count`).
  - Options: `clip?`, `feet?`, `speed?`, `floor?`, `minSupport?`, `loopRotationDeg?`, `loopPositionM?`, `spikeRatio?`, `penetrationM?`, `slideFraction?`, `requireAllEvaluated?` (default `true` — converts any `not-evaluated` check into a failure).
- **`garment-penetration`**: Wraps `checkGarments` across clips and rest pose.
  - Options: `clips?`, `samples?` (1..240), `tolerance?`, `garments?` (regex string), `ignore?` (regex string), `crossingDepth?`, `crossingVertices?`, `allowEmpty?` (default `false` — fails on `NO_GARMENT_PARTS`, `NO_CLOSED_GARMENTS`, or `NO_CLIPS` when `false`).
- **`face-contract`**: Runs `verifyFaceContract` (`arkit-face/1`, optional `lidGrid: true`).
- **`pose-deformation`**: Poses the rig (`clip`/`phase`, `poses`, `morphs`) and checks vertex displacement (`minVertexDisplacement`), posed bounds (`maxBounds`), and triangle inversion/collapse (`forbidInvertedTriangles`).

### Evaluation Semantics

- Every criterion produces a strictly binary `status: "pass" | "fail"` (`ok: boolean`), `measured`, `expected`, and `findings` (non-empty whenever `status === "fail"`).
- `report.ok` is `true` if and only if `summary.requiredFailed === 0`. Advisory failures are still recorded in `results`, `failingIds`, and `summary.advisoryFailed`.

---

## 2. Evaluating a Mesh (`evaluate`)

```powershell
node scripts/agent-meshes.mjs evaluate model.glb --criteria criteria.json
node scripts/agent-meshes.mjs evaluate model.glb --criteria criteria.json --project model.mesh.json --inspection inspection.json --render-dir artifacts/eval-renders
node scripts/agent-meshes.mjs evaluate model.glb --criteria criteria.json --warn-only --json
```

Options:
- `--criteria <file>` (required): Criteria JSON (`agent-meshes/criteria/1`).
- `--project <file>`: Optional project JSON enabling source-level checks (such as `forbidInwardLathes` in `material-style`).
- `--inspection <file>`: Optional JSON map of `visual-rubric` inspection verdicts.
- `--render-dir <directory>`: Save diagnostic PNGs captured during `render-framing`, `render-part-visibility`, or `visual-rubric` checks.
- `--warn-only`: Exit `0` even when required criteria fail.
- `--json`: Print compact single-line JSON instead of pretty-printed JSON.

### Inspection File Format (`--inspection <file>`)

Supply either a `{ "inspections": { "<criterionId>": ... } }` wrapper or a direct `{ "<criterionId>": ... }` map:

```json
{
  "inspections": {
    "art-direction": {
      "status": "pass",
      "notes": "Proportions, silhouette, and finish match the brief across front, side, and back views."
    },
    "hand-detail": {
      "status": "fail",
      "notes": "Thumb intersects palm mesh in side view.",
      "findings": [
        {
          "code": "VISUAL_DEFECT",
          "target": "hand_L",
          "message": "Thumb intersects palm mesh in side view",
          "hint": "Rotate thumb root outward by 12 degrees"
        }
      ]
    }
  }
}
```

---

## 3. Iterative Improvement Loop (`improve`)

The `improve` command runs `evaluate -> improve -> re-evaluate` iterations while treating the criteria file as strictly immutable.

```powershell
# Built-in auto-repair on a project JSON, generating an acceptance presentation at the end
node scripts/agent-meshes.mjs improve --project model.mesh.json --criteria criteria.json --out artifacts/improve-run --present

# Built-in auto-repair on a durable workspace with optimistic concurrency
node scripts/agent-meshes.mjs --workspace .agent-meshes/prop --expect-revision 3 improve --criteria criteria.json --out artifacts/improve-run

# External agent/script improver on a GLB or project
node scripts/agent-meshes.mjs improve model.glb --criteria criteria.json --out artifacts/improve-run --strategy command --improver-cmd "node my-improver.mjs"
```

### Input Sources & Options

Supply **exactly one** input source:
- Positional `<file>` (GLB file)
- `--project <file>` (Project JSON)
- Global `--workspace <directory>` (SQLite workspace; supports global `--expect-revision <n>`)

Note: `--url` is not supported on `improve`.

Options:
- `--criteria <file>` (required): Immutable criteria JSON.
- `--out <directory>` (required): Output directory for iteration snapshots and final artifacts.
- `--max-iterations <count>`: Maximum improvement iterations (positive integer, default `5`).
- `--stall-limit <count>`: Consecutive non-improving iterations before stopping (positive integer, default `2`).
- `--strategy <mode>`: `auto` (default) or `command`.
- `--improver-cmd <command>`: External repair command (required iff `--strategy command`).
- `--inspection <file>`: Optional inspection verdicts passed to evaluations.
- `--present`: Generate a presentation bundle in `<out>/presentation`.
- `--views <list>`: Comma-separated views for `--present` (at least 2 distinct views; default `front,side,back,top,perspective`).
- `--warn-only`: Exit `0` even if `finalEvaluation.ok` is `false`.

### Repair Strategies

1. **`--strategy auto` (`builtinAutoImprover`)**: Requires a `Project` or `Workspace` input (`--project` or `--workspace`; raw GLBs abort with `AUTO_REPAIR_REQUIRES_PROJECT`). Targets failing criteria via validated `Operation[]` patches:
   - `bounds-pivot` (`expectHeight`, `expectPivot`) and `ground-contact` (`floorY`): composes uniform root scaling before pivot/ground translation.
   - `part-connectivity` (`DETACHED_PART`): shifts unbound detached parts toward their nearest neighbor.
   - `material-style`: reverses inward lathe profiles (`LATHE_PROFILE_INWARD`) and remaps `corners`, applies `partRules` color/material constraints, and names unnamed materials (`requireNamedMaterials`).
   - `geometry-budget`: shares equivalent materials (`maxMaterials`) and reduces round-part `segments` (`maxTriangles`) on unbound parts.
   - `clip-quality` (`loop-discontinuity`): aligns end keyframes (`time = duration`) to start keyframes (`time = 0`).

2. **`--strategy command` (`commandImprover`)**: Spawns `--improver-cmd` in each iteration with:
   - `AGENT_MESHES_CRITERIA_JSON` — path to the iteration's `criteria.json` snapshot
   - `AGENT_MESHES_EVALUATION_JSON` — path to the current `evaluation.json`
   - `AGENT_MESHES_MODEL_GLB` — path to the current `model.glb`
   - `AGENT_MESHES_PROJECT_JSON` — path to `project.mesh.json` (when project-backed)
   - `AGENT_MESHES_ITERATION` — 1-based iteration number
   - `AGENT_MESHES_WORK_DIR` — iteration scratch directory

   The command must print one JSON object on stdout matching `ImproveStepResult`:
   - `{"kind":"operations","summary":"...","targetedCriteria":["..."],"operations":[...]}`
   - `{"kind":"project","summary":"...","targetedCriteria":["..."],"project":{...}}`
   - `{"kind":"glb","summary":"...","targetedCriteria":["..."],"glb":"path/to/updated.glb"}`
   - `{"kind":"abort","reason":"..."}`

### Criteria Immutability & Stopping Conditions

- `loadCriteriaFile` computes both the raw file SHA-256 and canonical JSON SHA-256, and deep-freezes the parsed criteria object.
- Before and after every improver invocation, `assertCriteriaUnchanged` verifies both in-memory canonical hash and on-disk file bytes. Any modification terminates the loop immediately with `stopReason: "criteria-mutated"` and `error.code: "CRITERIA_MUTATED"`.
- Stopping conditions are checked in strict order:
  1. `all-passed` (`finalEvaluation.ok === true`)
  2. `stalled` (consecutive non-improving iterations reach `--stall-limit`, or a pure no-op with unchanged GLB hash and zero operations applied)
  3. `max-iterations` (`iteration >= --max-iterations`)
  4. `unrecoverable` (improver returned `abort`, threw, or produced invalid operations/project/GLB)
  5. `criteria-mutated` (criteria tamper detected)

### Improvement Output Layout

```text
<out>/
  iter-00/
    model.glb
    evaluation.json
  iter-01/
    work/
    model.glb
    evaluation.json
  final-model.glb
  final-project.mesh.json   # when project- or workspace-backed
  final-evaluation.json
  improve-report.json
  presentation/             # when --present is passed
```

---

## 4. User Acceptance Presentation (`present`)

Generate a standalone presentation bundle for user review from any GLB plus either `--criteria` or a pre-computed `--evaluation`:

```powershell
# Evaluate and present in one command
node scripts/agent-meshes.mjs present model.glb --criteria criteria.json --out artifacts/presentation

# Present an existing evaluation + improvement report
node scripts/agent-meshes.mjs present final-model.glb --evaluation final-evaluation.json --improvement improve-report.json --out artifacts/presentation --views front,side,back,top,perspective --size 640
```

Options:
- `--out <directory>` (required): Output directory for the presentation bundle.
- `--criteria <file>` or `--evaluation <file>` (exactly one required).
- `--improvement <file>`: Optional `agent-meshes/improve/1` report to display the iteration timeline.
- `--views <list>`: Comma-separated angles from `front, back, left, right, side, top, bottom, perspective` (at least 2 distinct views; default `front,side,back,top,perspective`).
- `--size <pixels>`: Square PNG render size in pixels (`128..2048`, default `640`).
- `--project <file>`, `--inspection <file>`: Optional inputs when evaluating via `--criteria` (rejected with `--evaluation`).

### Presentation Bundle Artifacts

- `views/<view>.png` — Validated, non-empty PNG renders for every requested angle.
- `evaluation.json` — Structured `agent-meshes/evaluation/1` report.
- `improvement.json` — Included when `--improvement` (or `improve --present`) is provided.
- `presentation.json` — `agent-meshes/acceptance-presentation/1` manifest recording asset name, mesh/criteria SHA-256 hashes, `ok`, and render artifact metadata.
- `index.html` — Self-contained offline interactive acceptance page featuring:
  - Interactive 3D Three.js viewport (`OrbitControls` drag/zoom, camera presets, `Fit`, clip playback/scrubbing when animated, morph sliders when present, and `Download GLB`).
  - Acceptance summary (`ACCEPTED` / `REJECTED` badge, category counts, per-criterion pass/fail cards with `measured` vs `expected` values and actionable `findings`, and optional improvement iteration history).
  - Multi-view renders gallery showing all captured angles.

Open `index.html` directly in a browser (works offline over `file://`) to inspect the 3D model, verify all angles, and decide acceptance.
