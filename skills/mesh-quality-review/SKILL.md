---
name: mesh-quality-review
description: Review a finished 3D model for reference fidelity, anatomy, construction and deformation, or define structured acceptance criteria (agent-meshes/criteria/1), run iterative mesh evaluation and repair loops (evaluate, improve), and bundle multi-view renders with an interactive 3D sign-off page (present). Use after building, to compare renders against a reference or brief, for a 360-degree or head-to-toe quality check, clothing intersections, pre-delivery art review, or repeatable mesh acceptance gates and sign-off packets. Fixing form while modeling is mesh-believable; build.json budgets and engine import checks are mesh-build.
when_to_use: Use when asked to review a finished model ("go over this model before I hand it off"), compare renders to a reference, find garment or clothing intersections across clips (check-garments), define structured mesh acceptance or eval criteria (criteria.json), evaluate a GLB with pass/fail findings (mesh evaluate), iteratively improve or auto-repair a mesh against fixed criteria until it passes (mesh improve), or present an evaluated mesh with multi-view renders and an interactive 3D viewer for owner acceptance (mesh present).
---

# Inspect the whole model against its intent

A valid GLB and a folder of renders are not an art review. Open and inspect the images.
Record anything you did not see as unreviewed, including details hidden behind another part.
Use [character craft](../../scripts/blender_lib/references/character-craft.md) to
separate form, topology, pivot and weight causes. The
[mannequin library](../../scripts/blender_lib/references/mannequin-library.md)
supplies anatomy/motion comparators, not automatic fidelity criteria. At a renderer
or engine boundary, use [consumer patterns](../../scripts/blender_lib/references/consumer-patterns.md)
to keep source, export, imported state and actual runtime acceptance distinct.

## Establish what faithful means

Read the brief and view the actual reference images. Record the intended silhouette,
proportions, anatomy or assembly, clothing layers, materials and signature details.
Explicit owner approvals override older references: preserve accepted stylization rather
than redesigning an approved face or body. An unseen reference angle permits an inference,
not a claim of exact fidelity.

For each region ask: **Does this look faithful to the intended source material, reference
or target idea? What visible evidence supports that judgment?**

## Capture coverage before judging

Inspect the final exported model as well as the source when diagnosing a discrepancy.
Capture a full orbit in 45-degree steps, including both profiles and the back, at rest and
in a representative pose. Add elevated and underside views for hidden construction.
Use separate close-ups of both hands and feet: palms, finger separation, glove openings,
fastenings and soles cannot be judged from a whole-body thumbnail.

For a repeatable GLB capture use [the capture helper](references/capture.md). Other renderers
are fine if they provide equivalent coverage. Keep evidence outside the build's owned output.
If another surface blocks a close-up, change the angle or isolate the part diagnostically,
then inspect it assembled too. A capture filled by the torso is not a hand inspection.

## Review head to toe

Adapt this inventory to the actual anatomy or assembly of nonhuman creatures and props.

| Region | Inspect against intent |
| --- | --- |
| Whole model | Silhouette, proportions, balance, identity, organic cohesion (no exposed sphere/capsule primitive joints on creatures), and readability at delivery scale |
| Head and hair | Facial features, eyes/lids, mouth, hairline coverage and hair attachments |
| Neck and shoulders | Anatomical insertion, continuous collar edges, lapels, rear openings and fabric thickness |
| Torso and layers | Body, waist and pelvis; jacket/bib/strap order, hems, closures, pockets, belt; crossings, floating pieces and body showing through |
| Arms and hands | Joint bend location and clearance, palm, opposing thumb, separate plausible fingers, knuckles, nails and glove openings; both sides |
| Hips and legs | Crotch volume, cuffs, inner-leg clearance and bend shape |
| Feet and footwear | Heel/toe contact, boot opening and tongue, eyelets, believable lace routing and fastening; floating or cutting laces and soles |
| Materials and detail | Color hierarchy, roughness, texture scale, seams, edges, intended asymmetry, and coat/fur readability (directional hair grain + silhouette breakup, not lumpy vertex noise or flat clay) |

For animation, inspect each clip at its start/end, key phases and extremes from front,
both sides and rear where overlap matters. Compare suspect frames with the matching skeleton
pose: distinguish a bad pose, misplaced pivot, weight error, geometry defect and garment
construction. Inspect the local details during movement too; a good rest pose proves little.
Check facial extremes and relevant combinations. Normal materials establish fidelity;
clay, wire and skeleton views diagnose problems but do not replace that inspection.

## Measured evidence

Quote a measured check next to the images; it narrows a defect, it does not replace looking. Run these through
the managed launcher (`mesh`, see [mesh-setup](../mesh-setup/SKILL.md)).

- `mesh check-garments model.glb` samples every clip and reports one part pushing into another (garment against body,
  garment against garment, a garment folding through itself) and garments that already cross at rest. Options: `--clips <list>`
  (default all), `--samples <count>` (16 phases per clip), `--tolerance <m>` (0.002), `--garments <regex>` (default `layer-*`, gloves,
  boots, outsoles), `--ignore <regex>`, `--crossing-depth <m>` (0.004), `--crossing-vertices <count>` (8) and `--json`. It exits 1 with
  one `FAIL` line per part pair. A `--clips` name the GLB lacks raises `GARMENT_CLIP`.
- `mesh clip-report model.glb` names the clip, bone, time and check of a loop seam or a velocity spike, and with `--foot <bone>` (and
  `--speed <mps>`) a sunk or sliding foot; `--json` for a machine-readable report, text otherwise. `CLIP_NOT_FOUND` and `NO_CLIPS`
  mean the clip is absent. The rest of the clip tooling (`gait` options, `--max-clips`, `--max-tracks`, `--max-keys`) is in
  [clip checks](../mesh-rigging/references/clip-checks.md).
- `node scripts/compare-rigs.mjs comparison.json review.html` plays a reference rig and the character (or up to four revisions) side
  by side, by clip phase, with a skeleton overlay: compare skeletons to find retargeting errors, then surfaces to find weight errors.
- `scripts/review-model.mjs` (the capture helper above) lives in the setup runtime root, the `runtimeRoot` that `mesh-setup`
  reports under `~/.agent-meshes/releases/`; run it from there. `compare-rigs.mjs` is in the same folder.
- For structured technical, visual and deformation acceptance (`agent-meshes/criteria/1`), use
  `mesh evaluate model.glb --criteria criteria.json`, iterate with `mesh improve --project model.mesh.json --criteria criteria.json --out <dir> --present`
  (treating the criteria file as fixed), and bundle multi-view renders plus an offline interactive 3D review page with
  `mesh present model.glb --criteria criteria.json --out <dir>`. See [structured acceptance criteria](references/acceptance-criteria.md).

## Record, repair and recheck

For every finding record the region, observed defect, reference expectation, severity,
view/clip/time, evidence path and proposed cause. Separate observations from hypotheses.
Prioritize broken anatomy, intersections, detached parts and identity errors before polish. For a
static model, `verify` names detached parts with their gap (`DETACHED_PART`); quote it as evidence.

Within the authorized scope, fix the authoring source or the underlying tool, rebuild and
recheck the same angles/phases plus adjacent regions for regressions. Preserve before/after
evidence and the model hash. Do not change camera, lighting or clip coverage to hide a defect.

Finish with a coverage ledger: inspected regions and motion, repaired findings, remaining
defects, unknowns and review links. File durable findings in the project's own notes or records.
Keep technical validation, visual inspection and owner approval distinct. Do not expand
into unrelated redesigns, or count captured-but-uninspected images as reviewed.
