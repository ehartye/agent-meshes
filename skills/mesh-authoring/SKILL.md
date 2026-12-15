---
name: mesh-authoring
description: Author 3D models with agent-meshes as named parts through JSON operations in a durable workspace, covering primitives, lathe and prism shapes, organic shells, bone-anchored placement and the creature recipes that supply a body and its parts. Animation clips, walk cycles and gaits belong to mesh-rigging.
when_to_use: Use when asked to make, model, or edit a 3D object, character, creature, prop, sculpture or machine as a GLB, to load a biped, equine, vulpine, insectoid, arachnid or strandbeest recipe, or when an agent-meshes operation fails validation.
---

# Mesh authoring

When the authoring route is not yet settled, or the asset/import contract fails, use
[mesh-tool-selection](../mesh-tool-selection/SKILL.md) to choose the route (this workspace, a Blender
script, Unreal or code-CAD) and to read the project's asset pipeline. Reuse an approved route for routine edits.

When authoring inside Blender, use the
[Blender Python API reference](../../scripts/blender_lib/references/blender-api.md).
Starting a background script uses the separate
[Blender CLI reference](../../scripts/blender_lib/references/blender-cli.md).

For skinned characters, clothing or hair, read the
[construction checklist](../../scripts/blender_lib/references/character-construction.md)
before authoring. Preserve approved proportions and define ownership before binding.
Read [character craft](../../scripts/blender_lib/references/character-craft.md) for
form, anatomy, topology and early deformation decisions. Use the
[neutral mannequin library](../../scripts/blender_lib/references/mannequin-library.md)
when finding a human/alien reference or choosing a rig/motion donor. Before asset
handoff, consult [consumer patterns](../../scripts/blender_lib/references/consumer-patterns.md)
for names, frames, material roles and controls that the destination must retain.

For additional animal body plans and the imported rigging tools, use the
[organized rig library](../../scripts/blender_lib/references/rig-library.md).

Load `mesh-setup` and pass its check before the first command in a session. Every command below
runs through the managed launcher, written here as `mesh`:

```text
node "<plugin-root>/scripts/run-managed.js" --workspace <dir> <command> ...
```

Resolve `<plugin-root>` from this loaded skill (two parents up). Read
[CLI setup](references/cli-setup.md) for checked shell helpers. Stop after a failed command; the
CLI exits nonzero and prints `{"ok":false,"error":{...}}` with a `code` and details on stderr.

## Workspace

`--workspace <dir>` keeps the project on disk with undo history and a revision counter; no server
runs. Use one workspace per model, inside the project you are working in (for example
`.agent-meshes/<name>`), and keep it out of version control. `--expect-revision <n>` refuses a
mutation when someone else changed the workspace first, with `REVISION_CONFLICT` (it carries the `expected` and `actual`
revisions: `inspect` again, replan, retry). `mesh new <name>` on an existing workspace
replaces the project and starts an empty undo and redo history (from 0.15.0; before that the old
project stayed one `undo` away), but the revision keeps counting up: it is the `--expect-revision`
token, so resetting it would let a stale expectation match a changed workspace. `<name>` also names
the exported GLB's root node, so name the workspace project after the asset.

```text
mesh --workspace .agent-meshes/hull-dart new hull-dart --quiet   # {"name":"hull-dart","revision":1,"undo":0,...}
mesh --workspace .agent-meshes/hull-dart batch hull-dart.json --quiet
```

```text
mesh --workspace .agent-meshes/fox recipe vulpine --gaits walk,trot
mesh --workspace .agent-meshes/fox inspect                 # parts, bones, clips summary
mesh --workspace .agent-meshes/fox inspect part:head       # or bone:<name>, clip:<name>
mesh --workspace .agent-meshes/fox batch edits.json --dry-run
mesh --workspace .agent-meshes/fox batch edits.json
mesh --workspace .agent-meshes/fox undo
mesh --workspace .agent-meshes/fox save fox.mesh.json
mesh --workspace .agent-meshes/fox export fox.glb
```

`capabilities` prints the versioned JSON schema, defaults and one example per operation (about 40 KB
on one line). Read one contract instead of the whole dump with `capabilities lathe`,
`capabilities prism` or `capabilities shell.set`; it prints that geometry's or operation's
conventions, schema and examples; a name that is neither an operation nor a geometry fails with `UNKNOWN_CAPABILITY`
and lists the valid ones. Coordinates are meters, +Y up, rotations are unit quaternions
`[x,y,z,w]` or, easier, `rotationEuler: [x,y,z]` degrees (three.js XYZ order: world z first, then y,
then x; positive angles are right-handed, so +x rotation takes +y toward +z). Give one, not both.

## Organic vs. hard-surface defaults

Choose construction by subject upfront—do not wait until a finished model looks segmented:

- **Organic subjects (creatures, animals, characters, foliage):** Never ship exposed chains of spheres, capsules, or cylinders. Build axial masses (torso, neck, limbs, tail, ears, hooves) with continuous `lathe` profiles and fuse the primary body into one `shell.set` `skin` surface by default. Keep crisp features (eyes, nostrils, hooves, claws, teeth) and silhouette-breaking secondary masses (ears, mane, forelock, fur tufts, tail plume) outside the shell, seated cleanly into the body.
- **Fur and coats:** Use procedural `pattern: { type: 'fur' }` (two-scale directional color/roughness/normal maps) paired with layered silhouette tufts (`lathe`/`prism`). Do not use 3D vertex-noise displacement for fur—it reads as lumpy clay or tree bark.
- **Hard-surface props and tight mobile budgets (< 3,500 tris):** Use `lathe` (with `corners`), `prism`, and named shared materials rather than a voxel shell. See [mesh-believable](../mesh-believable/SKILL.md) for trade-offs.

## Operations

Write operations to a JSON file as an array and apply them with `batch` (atomic, one undo step).
`--dry-run` validates every intermediate state and reports the zero-based `operationIndex` that
fails, without changing anything. Always dry-run a batch you have not applied before.

| Operation | Purpose |
| --- | --- |
| `add` | A named part: `box`, `sphere`, `cylinder`, `cone`, `capsule`, `lathe` (`[radius,height]` profile), `prism` (`[x,y]` outline) or `group`; `size` scales the unit shape in meters, `segments` is the facet count around round shapes (a box ignores it) |
| `update`, `remove` | Edit or delete a part; `update` never renames; unbind before changing geometry |
| `shell.set`, `shell.remove` | Blend listed parts into one smooth surface (see mesh-believable) |
| `bone.*`, `bind`, `unbind`, `pose*`, `clip.*`, `assembly.copy` | Rigging and animation (see mesh-rigging) |

Parts nest with `parent`; a child's transform is relative to its parent part. `anchor: <bone>`
makes `position` and `rotation` relative to that bone's rest frame instead, which is how a hoof
or a hand is placed at the end of a limb without computing world coordinates. Names start with a
letter and contain letters, numbers, underscores, hyphens or dots, and are unique across parts and
bones. See [operations](references/operations.md) for a worked example of every operation.

## Turned and extruded shapes

Static props (a chess set, a tower, a column) need only `add` operations in a `build.json`
`operations` file; no workspace is required. The conventions that used to be found by experiment:

- **Unit lathe profile** (default): radius 0 to 0.5 and height -0.5 to 0.5, world radius
  `r * size[0]` (not `size[0] / 2`), height `h * size[1]`, centred on the part origin so the
  bottom is at `-size[1] / 2`. A zero-radius first or last point closes the cap.
- **Profile direction**: points run bottom to top along the outside. For a hollow piece (a bell, a
  cup, a nozzle) run down the inner wall and back up the outer wall. A profile run the other way
  is accepted but renders inside out (dark, or only the outline hull shows), so `batch --dry-run`,
  `batch`, `op`, `inspect` and `build` report it under `warnings` as `LATHE_PROFILE_INWARD` with the
  part name and the fix: reverse the profile array (corner index `i` becomes `n - 1 - i`). The
  warning is 0.15.0 and later; on an older release, check the direction yourself.
- **Real units**: `"profileUnits":"metres"` takes `[radius, height]` in meters with height up from
  the part origin (start at 0 and the part stands on its origin) and ignores `size`. Prefer it for
  anything measured; it needs no normalise-and-offset helper.
- **Hard edges**: `"corners":[2,3]` splits normals at those profile points, so a ledge, collar or
  step is crisp while the surface between corners stays smooth around the circumference. It adds
  one vertex ring per corner and no triangles. Do not fake a corner with two points 0.4 mm apart.
- **Sectors**: `"angleRange":[45,90]` revolves one capped sector (a merlon, a wedge, an annular
  segment when the profile has an inner radius). With the same `segments` and `startAngle` as a
  full lathe it shares that lathe's vertex angles and sits exactly flush when its range ends are on
  the grid; pick `segments` divisible by the sector fraction (48 for eighths).
- **Horizontal prisms**: `"axis":"y"` with `"outlineUnits":"metres"` extrudes an `[x,z]` outline
  upward from the origin to `size[1]`; no quaternion math. `"bevel":0.004` chamfers the caps. The
  default prism outline is size-normalised (-0.5 to 0.5), which is what the "outline points must be
  within -0.5 to 0.5" error means.
- Shells cannot include parts that use these options.

When an operation fails the message names the zero-based operation index, the part, the field path,
the value and a hint; fix that one operation rather than guessing. A `warnings` array in a result
(each with `code`, `part`, `message` and `hint`) does not stop anything, but it names a part that
will render wrong: fix it before exporting.

## Recipes

A request for a talking head (a face with lids, gaze, a jaw and expressions) starts from the reference heads in
`recipes/heads/`: Pip (organic, one continuous skin), Bolt (rigid mechanical parts) and Mossjaw (a wide creature with a
puppet jaw). Each is one Blender source built only from the shared face helpers, with a build config beside it. They
are Blender scripts you copy from the source checkout and build through the managed launcher, not CLI commands
([recipes and Blender helpers](references/recipes.md)). No recipe ships a full humanoid body: for a body and walk or
run clips use the `biped` kind below, or a mannequin as a rig and motion donor
([mannequin library](../../scripts/blender_lib/references/mannequin-library.md)).

`recipe <kind>` replaces the workspace project with a rigged, animated creature to edit further.
Pick the kind by body plan: a person, robot or figure is `biped`; a horse, deer, donkey, cow or
any hoofed animal is `equine`; a fox, dog, cat, wolf or any pawed animal is `vulpine`; a beetle,
ant or six-legged bug is `insectoid`; a spider is `arachnid`; a walking machine is `strandbeest`.
Resize and recolor parts afterward to turn the fox into a cat or the horse into a deer. Options: `--gaits walk,trot,gallop`
(quadrupeds; `walk,run` for the biped, with `--speed 0.99` or `--speed '{"walk":0.99,"run":3.5}'` to plant the stance foot at the speed your game moves the character), `--gait-params '{"walk":{"stride":0.4}}'`
(biped, equine, vulpine, insectoid and arachnid; `stride`, `lift`, `bob` in metres, `stance` as a cycle fraction and `duration` in seconds per cycle, 0.3 to 4, per clip, keyed `tripod` or a `--leg-phases` key for the insectoid and `scuttle` for the arachnid; the biped refuses `duration` and takes `--speed`; the strandbeest refuses it; see [rigging](../mesh-rigging/SKILL.md#locomotion-that-reads-right) for the ranges and reach limits), `--shell` (quadrupeds: one continuous smooth skin with sculpted hooves/paws; default on `equine` and `vulpine`, pass `{ shell: false }` only when an explicit raw primitive blockout is needed), `--leg-phases <json>`
(insectoid; one clip per named set of six touchdown phases), `--pairs`, `--spacing`, `--patterns <json>`
(strandbeest; Jansen's real linkage: `--pairs` counts crank positions, at most 5, and each position
carries four legs, `leg_L_1f_*` front-facing and `leg_L_1b_*` back-facing on each side, so the feet
straddle the crankshaft). Recipes are deterministic project data, so a variation is
the recipe plus a batch of edits, kept as files so it can be rebuilt. To deliver a recipe-based
model, `save <name>.mesh.json` from the workspace and point `build.json` at it with
`"project":"<name>.mesh.json"` (see mesh-build). The command also stores the options on the project as
`recipe: {kind, options}`, which `clip.regenerate` uses to rebuild one clip; an earlier plugin version cannot open
a saved file that holds `recipe`, and deleting that key makes it readable.

The `recipes/` files (the three `heads/`,
`botanical_kit.mjs`, `set-stats.mjs`, `set-sheet.mjs`) are listed with one line each in
[recipes and Blender helpers](references/recipes.md), which also links the hanging cloth flap helper
(`agent_meshes_cloth_flap`).

For a **face**, choose the required motion and consumer contract before the construction.
A static or rigid face may fit the workspace parts model. Custom blendshapes or an existing
sculpt generally need an authoring route that preserves their topology and morphs; use
[mesh-tool-selection](../mesh-tool-selection/SKILL.md). Read the face section of
[mesh-rigging](../mesh-rigging/SKILL.md) for composable Blender helpers and transferable
failure diagnosis. Select `arkit-face/1` only when the consumer needs that supported profile;
a face with a few custom expressions does not automatically need it.
In Blender sources, `material(name, '#e8a27c', emission='#ffaa00')` takes sRGB hex colors straight
from a concept sheet (or linear tuples) and can glow (lens glass, a bulb). **Glass** is
`material(name, '#eaf6ff', roughness=.04, opacity=.16, ior=1.5)` (alphaMode BLEND, double-sided by
default; `transmission=1` for KHR_materials_transmission); in the operation model it is
`material: {opacity, transmission, ior, doubleSided}` ([operations](references/operations.md)). A glow is
`material: {emissive, emissiveStrength}` in the operation model and `emission=` in Blender sources.
A glass helmet follows the pattern: a bubble fitted to the head it holds, clear glass over a living face, an
opaque shell and rims, and the glass declaring what it encloses (see mesh-build).

`new`, `recipe`, `op`, `batch`, `open`, `undo`, `redo`, `save` and `state` print the whole project by
default (a recipe is a few hundred kilobytes of JSON on one line). Add `--quiet` to any of them to
print one short line instead: `{"name","revision","undo","redo","counts",...}` plus `warnings` when
there are any (with `--url`, no undo or redo). Use it in scripts and builds; leave it off when you
want the project JSON. `--quiet` is 0.15.0 and later; on an older release, redirect the output to a
file. `inspect` without a selector is also one long line: counts first, then every
part, bone and clip; read the counts, and use a selector such as `inspect clip:walk` for one item.

## Static props and sets: use build.json only

A deliverable static prop, or a set of them (chess pieces, a furniture kit, props in colour variants), needs no
workspace, no `batch` and no undo history. Skip everything above `Operations` that mentions `--workspace`:

1. Write the operations in code, one function per piece, and emit `ops.json` plus a `build.json` per output.
2. `mesh build <dir>/build.json --no-preview` (about a second per piece) writes `dist/model.glb` and
   `verification.json`. Add `--preview` only for a final look. A build replaces its whole output folder, so
   `--no-preview` deletes the PNGs and `preview.html` an earlier build left there; if it did, the result carries the
   warning `BUILD_PREVIEWS_REMOVED` naming them (no warning does not prove none were removed). Details in
   [mesh-build](../mesh-build/SKILL.md).
3. Check the whole set at once with `recipes/set-stats.mjs` and `recipes/set-sheet.mjs` (see
   [mesh-build](../mesh-build/SKILL.md)); never judge a set from per-model auto-framed renders.

Parametrised variants come from one JS function, not from `build.json`, which has no variables or templating.
Generate the operations per variant and write one config for each:

```js
// pieces.mjs: the single source of truth. pieceOps(type, colour) returns agent-meshes operations.
const colours = { white: { color: '#e9ddc2', roughness: 0.55 }, black: { color: '#2a1d16', roughness: 0.45 } };
// A lathe from a profile in real metres [[radius, y], ...] with y from 0. The unit-profile convention is hidden here:
// radius = r * size[0] (NOT size[0] / 2), the part origin is the lathe centre, so its bottom is at -size[1] / 2.
function lathe(name, prof, mat, segments = 32) {
  const D = 2 * Math.max(...prof.map(p => p[0])), ymin = Math.min(...prof.map(p => p[1])), H = Math.max(...prof.map(p => p[1])) - ymin;
  return { op: 'add', part: { name, geometry: { type: 'lathe', size: [D, H, D], profile: prof.map(([r, y]) => [r / D, (y - ymin) / H - 0.5]), segments },
                              position: [0, ymin + H / 2, 0], ...mat } };
}
export const pieceOps = (type, colour) => pieces[type]({ color: colours[colour].color, material: { metalness: 0, roughness: colours[colour].roughness } });

// build.mjs: for each type x colour write work/<colour>_<type>/{ops.json,build.json}, then run the build.
fs.writeFileSync(join(dir, 'ops.json'), JSON.stringify(pieceOps(type, colour)));
fs.writeFileSync(join(dir, 'build.json'), JSON.stringify({ version: 1, name: `${colour}_${type}`, operations: 'ops.json', output: 'dist' }));
execFileSync('node', [runManaged, 'build', join(dir, 'build.json'), '--no-preview']);
```

Keep a shared piece (a base moulding, a collar) as a function returning profile points, so every piece composes the
same shape. Confirm which piece is the outlier with a side-by-side lineup before refactoring all of them.

**Materials (0.14.0 and later).** Give a part `material.name`; parts with the same name, colour and finish share one exported
glTF material, so a rook is no longer 7 materials. For a flat-colour prop:
- Name the material on every part (`"material": {"name": "PieceWhite", ...}`) and the GLB carries one named material.
- Add `"merge": "byMaterial"` to the build config to fuse the static parts into one mesh with one primitive per material
  (named parts are lost in the GLB; a model with bound parts or clips is refused with `MERGE_NOT_STATIC`).
- A `shell.set` surface bakes tint and ambient occlusion into `COLOR_0`/`COLOR_1`, which multiplies the base colour (ivory
  comes out tan). Set `vertexColors: false` on the shell, or leave the shell out of flat-colour props. That option needs
  every member to share one colour and no `pattern`, else the operation fails with `SHELL_VERTEX_COLORS`.
- Check the result with `verify model.glb --max-materials 1` or `set-stats.mjs --max-materials 1 --require-named-materials`.

Before 0.14.0 none of these fields exist (every part exported its own unnamed material), so check `capabilities` and
`package.json` before relying on them; on an older release, post-process the GLB (keep `materials[0]`, name it, point every
primitive at 0, delete `COLOR_0`/`COLOR_1`) or use the Blender route in [mesh-build](../mesh-build/references/blender-static-props.md).

## Generating variants at runtime

A game can build hulls with no shipped GLB: write a template (a Project plus a `params` table, numbers as `{"$param":...}` or `{"$expr":...}`), then `instantiate` and `seedParams` it and verify with `checkSockets` from `src/runtime.ts`. See README "Runtime use in games".

## Working method

1. Sketch the model as a short list of named parts with rough sizes and positions in meters,
   grounded at y = 0. For organic subjects, plan the fused `skin` shell members and crisp exterior
   features upfront (see **Organic vs. hard-surface defaults** and [mesh-believable](../mesh-believable/SKILL.md)).
2. Write the batch, dry-run it, apply it, then `inspect` to confirm names and counts.
3. Export and verify (`export`, `verify`) or run an isolated build for renders; read
   [mesh-build](../mesh-build/SKILL.md). Look at the renders before calling the model done:
   the validator proves structure, not looks. Use [mesh-believable](../mesh-believable/SKILL.md)
   whenever silhouettes read as segmented primitives, floating pieces, or lumpy surfaces.
4. Keep the batch files and any `build.json` in the project so the model is reproducible.
