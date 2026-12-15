# Structured Acceptance Criteria & Improvement Workflow

Use the structured acceptance workflow when a review or delivery has explicit technical, visual, or deformation requirements (`agent-meshes/criteria/1`) and needs deterministic evaluation, iterative repair, and an interactive presentation bundle for owner sign-off.

Full schema and CLI reference: [acceptance workflow guide](../../../docs/acceptance-workflow.md).

## 1. Define criteria (`agent-meshes/criteria/1`)

Author a strict JSON criteria file covering `technical`, `visual`, and `deformation` checks. Never weaken or edit criteria mid-loop to force a pass.

- **Top-level fields**: `format` (`"agent-meshes/criteria/1"`), `id` (`^[a-z0-9][a-z0-9_-]*$`, 1–80 chars), `name`, optional `description` and `target` (`{ name?, kind?: "static" | "rigged" | "face" | "garment" }`), and non-empty `criteria[]` with unique `id`s.
- **Per-criterion fields**: `id`, `name`, `category` (`"technical" | "visual" | "deformation"`), `severity` (`"required"` default or `"advisory"`), `type`, plus type-specific thresholds.

### Criterion types by category

| Category | Types | Key purpose |
| --- | --- | --- |
| `technical` | `gltf-valid`, `geometry-budget`, `bounds-pivot`, `part-connectivity`, `silhouette-continuity`, `required-nodes`, `enclosure-clearance` | glTF validity/UEFN budget, triangle/material/clip limits, pivot/height/size, `DETACHED_PART` gaps, silhouette notches, required scene nodes, `extras.encloses` clearance |
| `visual` | `ground-contact`, `proportions`, `material-style`, `render-framing`, `render-part-visibility`, `visual-rubric` | Floor alignment, width/depth ratios & X-symmetry, named/color/roughness/metalness/inward-lathe rules, Chromium ID-render framing & part pixel visibility, rubric-based visual inspection |
| `deformation` | `clip-quality`, `garment-penetration`, `face-contract`, `pose-deformation` | Loop seams/velocity spikes/foot planting, garment interpenetrations, `arkit-face/1` contract, posed displacement/bounds/inverted-triangle checks |

### Organic cohesion default

For organic creatures and characters, include these baseline checks in `criteria.json` so unshelled primitive assemblies and floating attachments fail automatically:

- **`required-nodes`:** Require the continuous `skin` shell node alongside crisp exterior features (e.g. eyes, ears, hooves/paws, mane/tail).
- **`geometry-budget`:** Cap `maxMeshes` tightly (e.g. `<= 25`) so a raw 50+ primitive blockout cannot slip through.
- **`visual-rubric`:** Explicitly require a continuous fused silhouette (no exposed sphere/capsule joints), seated eyes/ears/nostrils/feet with zero floating gaps, and believable surface breakup (directional fur/coat texture + silhouette tufts rather than flat clay or lumpy vertex noise).

## 2. Evaluate (`mesh evaluate`)

Run via the managed launcher (`mesh`, see [mesh-setup](../../mesh-setup/SKILL.md)):

```text
mesh evaluate model.glb --criteria criteria.json
mesh evaluate model.glb --criteria criteria.json --project model.mesh.json --inspection inspection.json --render-dir eval-renders
```

- Every criterion returns a strictly binary `status: "pass" | "fail"` with `measured`, `expected`, and actionable `findings` on failure; there are zero silent omissions.
- `material-style` with `forbidInwardLathes: true` requires `--project <file>` (fails with `PROJECT_REQUIRED_FOR_LINT` otherwise).
- `visual-rubric` requires `--inspection <file>` mapping each `visual-rubric` criterion `id` to `{ "status": "pass" | "fail", "findings"?: [...], "notes"?: "..." }` (wrapped under `{ "inspections": { ... } }` or as a top-level map). Missing entries fail explicitly with `VISUAL_INSPECTION_REQUIRED`.
- Exits `1` when any `required` criterion fails (`--warn-only` exits `0`).

## 3. Iteratively improve (`mesh improve`)

```text
# Built-in auto-repair on a project JSON or durable workspace
mesh improve --project model.mesh.json --criteria criteria.json --out artifacts/improve-run --present
mesh --workspace .agent-meshes/asset --expect-revision 2 improve --criteria criteria.json --out artifacts/improve-run

# External agent/script improver
mesh improve model.glb --criteria criteria.json --out artifacts/improve-run --strategy command --improver-cmd "node repair.mjs"
```

- Supply **exactly one** input source: positional `<file>` GLB, `--project <file>`, or global `--workspace <dir>`. `--url` is rejected.
- **`--strategy auto`** requires a `Project` or `Workspace` input and repairs `bounds-pivot` + `ground-contact` (root scale before translation), `part-connectivity`, `material-style` (inward lathes, `partRules`, `requireNamedMaterials`), `geometry-budget` (`maxMaterials`, `maxTriangles` on unbound round parts), and `clip-quality` (`loop-discontinuity`).
- **`--strategy command`** invokes `--improver-cmd` each iteration with `AGENT_MESHES_CRITERIA_JSON`, `AGENT_MESHES_EVALUATION_JSON`, `AGENT_MESHES_MODEL_GLB`, `AGENT_MESHES_PROJECT_JSON`, `AGENT_MESHES_ITERATION`, and `AGENT_MESHES_WORK_DIR`, reading one `ImproveStepResult` JSON object from stdout (`operations`, `project`, `glb`, or `abort`).
- **Criteria immutability**: Both raw bytes and canonical SHA-256 of the criteria file are checked before and after each step; tampering halts with `stopReason: "criteria-mutated"` (`CRITERIA_MUTATED`).
- **Stopping conditions**: `all-passed`, `stalled` (no progress for `--stall-limit` consecutive iterations, or a zero-op step), `max-iterations`, `unrecoverable`, or `criteria-mutated`.

## 4. Present for user acceptance (`mesh present`)

```text
mesh present final-model.glb --evaluation final-evaluation.json --improvement improve-report.json --out artifacts/presentation
mesh present model.glb --criteria criteria.json --out artifacts/presentation --views front,side,back,top,perspective --size 640
```

- Supply **exactly one** of `--criteria` or `--evaluation` (`--project` and `--inspection` only apply with `--criteria`).
- Requires at least 2 distinct views in `--views` (`front, back, left, right, side, top, bottom, perspective`) and `--size` in `128..2048`.
- Writes `index.html` (offline Three.js interactive viewport + per-criterion pass/fail breakdown + multi-view gallery + optional improvement timeline), `presentation.json`, `evaluation.json`, optional `improvement.json`, and `views/<view>.png`.
- Technical pass results and rendered views support review; open `index.html` and inspect the 3D model and every angle before recording owner acceptance.
