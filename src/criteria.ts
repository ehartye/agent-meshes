import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { pivotSchema, type Pivot } from './glb-limits.ts';
import { viewNames, type ViewName, type ViewSpec } from './web/views.ts';

export const CRITERIA_FORMAT = 'agent-meshes/criteria/1' as const;

export type CriterionCategory = 'technical' | 'visual' | 'deformation';
export type CriterionSeverity = 'required' | 'advisory';
export type TargetKind = 'static' | 'rigged' | 'face' | 'garment';

export interface CriteriaValidationIssue {
  path: string;
  message: string;
  hint?: string;
}

export class CriteriaValidationError extends Error {
  readonly code = 'CRITERIA_VALIDATION_ERROR' as const;
  readonly issues: CriteriaValidationIssue[];

  constructor(message: string, issues: CriteriaValidationIssue[]) {
    super(message);
    this.name = 'CriteriaValidationError';
    this.issues = issues;
  }
}

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

export interface GltfValidCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'gltf-valid';
  maxWarnings?: number;
  target?: 'uefn';
  renderVertexBudget?: number;
  forbidBudgetWarnings?: boolean;
}

export interface GeometryBudgetCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'geometry-budget';
  maxTriangles?: number;
  maxMaterials?: number;
  maxMeshes?: number;
  maxClips?: number;
  maxTracks?: number;
  maxKeys?: number;
}

export interface BoundsPivotCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'bounds-pivot';
  expectPivot?: Pivot;
  expectHeight?: number;
  expectSize?: [number, number, number];
  tolerance?: number;
}

export interface PartConnectivityCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'part-connectivity';
  maxGap?: number;
  allowDetached?: string[];
  allowAnimatedSkip?: boolean;
}

export interface SilhouetteContinuityCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'silhouette-continuity';
  axis?: 'x' | 'y' | 'z';
  bins?: number;
  center?: [number, number];
  allow?: [number, number][];
  tolerance?: number;
}

export interface RequiredNodeSpec {
  name: string;
  kind?: 'mesh' | 'group' | 'bone' | 'any';
  position?: [number, number, number];
  tolerance?: number;
}

export interface RequiredNodesCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'required-nodes';
  nodes: RequiredNodeSpec[];
}

export interface EnclosureClearanceCriterion {
  id: string;
  name: string;
  category: 'technical';
  severity: CriterionSeverity;
  type: 'enclosure-clearance';
  requireDeclared?: boolean;
}

export interface GroundContactCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'ground-contact';
  floorY?: number;
  tolerance?: number;
  clip?: string;
  sampleTime?: number;
}

export interface PartRatioSpec {
  partA: string;
  partB: string;
  axis?: 'x' | 'y' | 'z' | 'max';
  min?: number;
  max?: number;
}

export interface ProportionsCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'proportions';
  widthToHeight?: [number, number];
  depthToHeight?: [number, number];
  symmetryX?: {
    tolerance?: number;
    ignoreParts?: string[];
  };
  partRatios?: PartRatioSpec[];
}

export interface PartMaterialRule {
  part: string;
  color?: string;
  colorTolerance?: number;
  metalnessRange?: [number, number];
  roughnessRange?: [number, number];
  opacityRange?: [number, number];
  doubleSided?: boolean;
}

export interface MaterialStyleCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'material-style';
  requireNamedMaterials?: boolean;
  forbidInwardLathes?: boolean;
  forbidVertexColorOnly?: boolean;
  partRules?: PartMaterialRule[];
}

export interface RenderFramingCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'render-framing';
  views?: ViewName[];
  minCoverage?: number;
  maxCoverage?: number;
  requireFullyInFrame?: boolean;
  width?: number;
  height?: number;
}

export interface RenderPartVisibilityCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'render-part-visibility';
  view: ViewName | ViewSpec;
  clip?: string;
  phase?: number;
  morphs?: Record<string, number>;
  parts: Record<string, { minPixels?: number; maxPixels?: number }>;
  width?: number;
  height?: number;
}

export interface VisualRubricCriterion {
  id: string;
  name: string;
  category: 'visual';
  severity: CriterionSeverity;
  type: 'visual-rubric';
  rubric: string;
  views?: ViewName[];
  referencePath?: string;
}

export interface ClipQualityCriterion {
  id: string;
  name: string;
  category: 'deformation';
  severity: CriterionSeverity;
  type: 'clip-quality';
  clip?: string;
  feet?: string[];
  speed?: number;
  floor?: number;
  minSupport?: number;
  loopRotationDeg?: number;
  loopPositionM?: number;
  spikeRatio?: number;
  penetrationM?: number;
  slideFraction?: number;
  requireAllEvaluated?: boolean;
}

export interface GarmentPenetrationCriterion {
  id: string;
  name: string;
  category: 'deformation';
  severity: CriterionSeverity;
  type: 'garment-penetration';
  clips?: string[];
  samples?: number;
  tolerance?: number;
  garments?: string;
  ignore?: string;
  crossingDepth?: number;
  crossingVertices?: number;
  allowEmpty?: boolean;
}

export interface FaceContractCriterion {
  id: string;
  name: string;
  category: 'deformation';
  severity: CriterionSeverity;
  type: 'face-contract';
  contract?: 'arkit-face/1';
  lidGrid?: boolean;
}

export interface PoseDeformationState {
  name: string;
  clip?: string;
  phase?: number;
  poses?: Record<string, {
    rotation?: [number, number, number];
    position?: [number, number, number];
    scale?: [number, number, number];
  }>;
  morphs?: Record<string, Record<string, number>>;
  minVertexDisplacement?: { part: string; minMeters: number };
  maxBounds?: { min: [number, number, number]; max: [number, number, number] };
  forbidInvertedTriangles?: boolean;
}

export interface PoseDeformationCriterion {
  id: string;
  name: string;
  category: 'deformation';
  severity: CriterionSeverity;
  type: 'pose-deformation';
  states: PoseDeformationState[];
}

export type CriterionDefinition =
  | GltfValidCriterion
  | GeometryBudgetCriterion
  | BoundsPivotCriterion
  | PartConnectivityCriterion
  | SilhouetteContinuityCriterion
  | RequiredNodesCriterion
  | EnclosureClearanceCriterion
  | GroundContactCriterion
  | ProportionsCriterion
  | MaterialStyleCriterion
  | RenderFramingCriterion
  | RenderPartVisibilityCriterion
  | VisualRubricCriterion
  | ClipQualityCriterion
  | GarmentPenetrationCriterion
  | FaceContractCriterion
  | PoseDeformationCriterion;

export interface CriteriaTarget {
  name?: string;
  kind?: TargetKind;
}

export interface CriteriaDefinition {
  format: typeof CRITERIA_FORMAT;
  id: string;
  name: string;
  description?: string;
  target?: CriteriaTarget;
  criteria: CriterionDefinition[];
}

export interface LoadedCriteria {
  criteria: DeepReadonly<CriteriaDefinition>;
  rawSha256: string;
  canonicalSha256: string;
  filePath?: string;
}

const CANONICAL_CATEGORIES: Record<CriterionDefinition['type'], CriterionCategory> = {
  'gltf-valid': 'technical',
  'geometry-budget': 'technical',
  'bounds-pivot': 'technical',
  'part-connectivity': 'technical',
  'silhouette-continuity': 'technical',
  'required-nodes': 'technical',
  'enclosure-clearance': 'technical',
  'ground-contact': 'visual',
  'proportions': 'visual',
  'material-style': 'visual',
  'render-framing': 'visual',
  'render-part-visibility': 'visual',
  'visual-rubric': 'visual',
  'clip-quality': 'deformation',
  'garment-penetration': 'deformation',
  'face-contract': 'deformation',
  'pose-deformation': 'deformation',
};

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const criterionIdSchema = z.string().regex(ID_PATTERN, 'Criterion id must start with [a-z0-9] and contain only [a-z0-9_-]');
const categorySchema = z.enum(['technical', 'visual', 'deformation']);
const severitySchema = z.enum(['required', 'advisory']).default('required');
const positiveIntSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const nonNegativeIntSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const finiteNumberSchema = z.number().finite();
const positiveFiniteSchema = z.number().positive().finite();
const nonNegativeFiniteSchema = z.number().min(0).finite();
const vec3Schema = z.tuple([finiteNumberSchema, finiteNumberSchema, finiteNumberSchema]);
const positiveVec3Schema = z.tuple([positiveFiniteSchema, positiveFiniteSchema, positiveFiniteSchema]);
const unitRangeSchema = z.tuple([
  z.number().min(0).max(1).finite(),
  z.number().min(0).max(1).finite(),
]).refine(([min, max]) => min <= max, 'Range minimum must be <= maximum');
const viewNameSchema = z.enum(viewNames as [ViewName, ...ViewName[]]);

const commonFields = {
  id: criterionIdSchema,
  name: z.string().trim().min(1, 'Criterion name must be non-empty'),
  category: categorySchema,
  severity: severitySchema,
};

const gltfValidSchema = z.object({
  ...commonFields,
  type: z.literal('gltf-valid'),
  maxWarnings: nonNegativeIntSchema.optional(),
  target: z.literal('uefn').optional(),
  renderVertexBudget: positiveIntSchema.optional(),
  forbidBudgetWarnings: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.renderVertexBudget !== undefined && val.target === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['renderVertexBudget'],
      message: 'renderVertexBudget requires target: "uefn"',
    });
  }
});

const geometryBudgetSchema = z.object({
  ...commonFields,
  type: z.literal('geometry-budget'),
  maxTriangles: positiveIntSchema.optional(),
  maxMaterials: positiveIntSchema.optional(),
  maxMeshes: positiveIntSchema.optional(),
  maxClips: positiveIntSchema.optional(),
  maxTracks: positiveIntSchema.optional(),
  maxKeys: positiveIntSchema.optional(),
}).strict().refine(
  val => val.maxTriangles !== undefined
    || val.maxMaterials !== undefined
    || val.maxMeshes !== undefined
    || val.maxClips !== undefined
    || val.maxTracks !== undefined
    || val.maxKeys !== undefined,
  { message: 'geometry-budget requires at least one limit field (maxTriangles, maxMaterials, maxMeshes, maxClips, maxTracks, or maxKeys)' },
);

const boundsPivotSchema = z.object({
  ...commonFields,
  type: z.literal('bounds-pivot'),
  expectPivot: pivotSchema.optional(),
  expectHeight: positiveFiniteSchema.optional(),
  expectSize: positiveVec3Schema.optional(),
  tolerance: nonNegativeFiniteSchema.optional(),
}).strict().refine(
  val => val.expectPivot !== undefined || val.expectHeight !== undefined || val.expectSize !== undefined,
  { message: 'bounds-pivot requires at least one of expectPivot, expectHeight, or expectSize' },
);

const partConnectivitySchema = z.object({
  ...commonFields,
  type: z.literal('part-connectivity'),
  maxGap: nonNegativeFiniteSchema.optional(),
  allowDetached: z.array(z.string().min(1)).optional(),
  allowAnimatedSkip: z.boolean().optional(),
}).strict();

const silhouetteContinuitySchema = z.object({
  ...commonFields,
  type: z.literal('silhouette-continuity'),
  axis: z.enum(['x', 'y', 'z']).optional(),
  bins: z.number().int().min(2).max(2000).optional(),
  center: z.tuple([finiteNumberSchema, finiteNumberSchema]).optional(),
  allow: z.array(z.tuple([finiteNumberSchema, finiteNumberSchema])).optional(),
  tolerance: nonNegativeFiniteSchema.optional(),
}).strict();

const requiredNodesSchema = z.object({
  ...commonFields,
  type: z.literal('required-nodes'),
  nodes: z.array(z.object({
    name: z.string().min(1),
    kind: z.enum(['mesh', 'group', 'bone', 'any']).optional(),
    position: vec3Schema.optional(),
    tolerance: nonNegativeFiniteSchema.optional(),
  }).strict()).min(1, 'required-nodes requires at least one node specification'),
}).strict();

const enclosureClearanceSchema = z.object({
  ...commonFields,
  type: z.literal('enclosure-clearance'),
  requireDeclared: z.boolean().optional(),
}).strict();

const groundContactSchema = z.object({
  ...commonFields,
  type: z.literal('ground-contact'),
  floorY: finiteNumberSchema.optional(),
  tolerance: nonNegativeFiniteSchema.optional(),
  clip: z.string().min(1).optional(),
  sampleTime: nonNegativeFiniteSchema.optional(),
}).strict();

const positiveRangeSchema = z.tuple([positiveFiniteSchema, positiveFiniteSchema])
  .refine(([min, max]) => min <= max, 'Range minimum must be <= maximum');

const proportionsSchema = z.object({
  ...commonFields,
  type: z.literal('proportions'),
  widthToHeight: positiveRangeSchema.optional(),
  depthToHeight: positiveRangeSchema.optional(),
  symmetryX: z.object({
    tolerance: nonNegativeFiniteSchema.optional(),
    ignoreParts: z.array(z.string().min(1)).optional(),
  }).strict().optional(),
  partRatios: z.array(z.object({
    partA: z.string().min(1),
    partB: z.string().min(1),
    axis: z.enum(['x', 'y', 'z', 'max']).optional(),
    min: positiveFiniteSchema.optional(),
    max: positiveFiniteSchema.optional(),
  }).strict().refine(
    val => val.min !== undefined || val.max !== undefined,
    { message: 'partRatios entry requires min or max' },
  ).refine(
    val => val.min === undefined || val.max === undefined || val.min <= val.max,
    { message: 'partRatios min must be <= max' },
  )).min(1).optional(),
}).strict().refine(
  val => val.widthToHeight !== undefined
    || val.depthToHeight !== undefined
    || val.symmetryX !== undefined
    || (val.partRatios !== undefined && val.partRatios.length > 0),
  { message: 'proportions requires at least one of widthToHeight, depthToHeight, symmetryX, or partRatios' },
);

const materialStyleSchema = z.object({
  ...commonFields,
  type: z.literal('material-style'),
  requireNamedMaterials: z.boolean().optional(),
  forbidInwardLathes: z.boolean().optional(),
  forbidVertexColorOnly: z.boolean().optional(),
  partRules: z.array(z.object({
    part: z.string().min(1),
    color: z.string().regex(HEX_COLOR_PATTERN, 'color must be #rrggbb').optional(),
    colorTolerance: z.number().min(0).max(1.732).finite().optional(),
    metalnessRange: unitRangeSchema.optional(),
    roughnessRange: unitRangeSchema.optional(),
    opacityRange: unitRangeSchema.optional(),
    doubleSided: z.boolean().optional(),
  }).strict().refine(
    val => val.color !== undefined
      || val.metalnessRange !== undefined
      || val.roughnessRange !== undefined
      || val.opacityRange !== undefined
      || val.doubleSided !== undefined,
    { message: 'partRules entry requires at least one material constraint' },
  )).min(1).optional(),
}).strict().refine(
  val => val.requireNamedMaterials !== undefined
    || val.forbidInwardLathes !== undefined
    || val.forbidVertexColorOnly !== undefined
    || (val.partRules !== undefined && val.partRules.length > 0),
  { message: 'material-style requires at least one constraint field' },
);

const renderFramingSchema = z.object({
  ...commonFields,
  type: z.literal('render-framing'),
  views: z.array(viewNameSchema).min(1).optional(),
  minCoverage: z.number().min(0).max(1).finite().optional(),
  maxCoverage: z.number().min(0).max(1).finite().optional(),
  requireFullyInFrame: z.boolean().optional(),
  width: z.number().int().min(64).max(2048).optional(),
  height: z.number().int().min(64).max(2048).optional(),
}).strict().refine(
  val => (val.minCoverage ?? 0.02) <= (val.maxCoverage ?? 0.95),
  { message: 'minCoverage must be <= maxCoverage' },
);

const renderPartVisibilitySchema = z.object({
  ...commonFields,
  type: z.literal('render-part-visibility'),
  view: z.union([
    viewNameSchema,
    z.object({ position: vec3Schema, target: vec3Schema.optional() }).strict(),
  ]),
  clip: z.string().min(1).optional(),
  phase: z.number().min(0).max(1).finite().optional(),
  morphs: z.record(z.string().min(1), finiteNumberSchema).optional(),
  parts: z.record(
    z.string().min(1),
    z.object({
      minPixels: nonNegativeIntSchema.optional(),
      maxPixels: nonNegativeIntSchema.optional(),
    }).strict().refine(
      val => val.minPixels !== undefined || val.maxPixels !== undefined,
      { message: 'Each parts entry requires minPixels or maxPixels' },
    ).refine(
      val => val.minPixels === undefined || val.maxPixels === undefined || val.minPixels <= val.maxPixels,
      { message: 'minPixels must be <= maxPixels' },
    ),
  ).refine(parts => Object.keys(parts).length > 0, { message: 'parts must be non-empty' }),
  width: z.number().int().min(64).max(2048).optional(),
  height: z.number().int().min(64).max(2048).optional(),
}).strict();

const visualRubricSchema = z.object({
  ...commonFields,
  type: z.literal('visual-rubric'),
  rubric: z.string().trim().min(1, 'rubric must be non-empty'),
  views: z.array(viewNameSchema).min(1).optional(),
  referencePath: z.string().trim().min(1).optional(),
}).strict();

const clipQualitySchema = z.object({
  ...commonFields,
  type: z.literal('clip-quality'),
  clip: z.string().min(1).optional(),
  feet: z.array(z.string().min(1)).optional(),
  speed: nonNegativeFiniteSchema.optional(),
  floor: finiteNumberSchema.optional(),
  minSupport: nonNegativeIntSchema.optional(),
  loopRotationDeg: nonNegativeFiniteSchema.optional(),
  loopPositionM: nonNegativeFiniteSchema.optional(),
  spikeRatio: positiveFiniteSchema.optional(),
  penetrationM: nonNegativeFiniteSchema.optional(),
  slideFraction: nonNegativeFiniteSchema.optional(),
  requireAllEvaluated: z.boolean().optional(),
}).strict();

function validateRegexField(pattern: string | undefined, field: string, ctx: z.RefinementCtx): void {
  if (pattern === undefined) return;
  try {
    new RegExp(pattern);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      path: [field],
      message: `Invalid regular expression for ${field}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

const garmentPenetrationSchema = z.object({
  ...commonFields,
  type: z.literal('garment-penetration'),
  clips: z.array(z.string().min(1)).optional(),
  samples: z.number().int().min(1).max(240).optional(),
  tolerance: nonNegativeFiniteSchema.optional(),
  garments: z.string().min(1).optional(),
  ignore: z.string().min(1).optional(),
  crossingDepth: nonNegativeFiniteSchema.optional(),
  crossingVertices: positiveIntSchema.optional(),
  allowEmpty: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  validateRegexField(val.garments, 'garments', ctx);
  validateRegexField(val.ignore, 'ignore', ctx);
});

const faceContractSchema = z.object({
  ...commonFields,
  type: z.literal('face-contract'),
  contract: z.literal('arkit-face/1').optional(),
  lidGrid: z.boolean().optional(),
}).strict();

const poseDeformationStateSchema = z.object({
  name: z.string().trim().min(1),
  clip: z.string().min(1).optional(),
  phase: z.number().min(0).max(1).finite().optional(),
  poses: z.record(
    z.string().min(1),
    z.object({
      rotation: vec3Schema.optional(),
      position: vec3Schema.optional(),
      scale: positiveVec3Schema.optional(),
    }).strict(),
  ).optional(),
  morphs: z.record(
    z.string().min(1),
    z.record(z.string().min(1), finiteNumberSchema),
  ).optional(),
  minVertexDisplacement: z.object({
    part: z.string().min(1),
    minMeters: positiveFiniteSchema,
  }).strict().optional(),
  maxBounds: z.object({
    min: vec3Schema,
    max: vec3Schema,
  }).strict().refine(
    val => val.min[0] <= val.max[0] && val.min[1] <= val.max[1] && val.min[2] <= val.max[2],
    { message: 'maxBounds min must be <= max on every axis' },
  ).optional(),
  forbidInvertedTriangles: z.boolean().optional(),
}).strict();

const poseDeformationSchema = z.object({
  ...commonFields,
  type: z.literal('pose-deformation'),
  states: z.array(poseDeformationStateSchema).min(1, 'pose-deformation requires at least one state'),
}).strict();

const rawCriterionSchema = z.discriminatedUnion('type', [
  gltfValidSchema,
  geometryBudgetSchema,
  boundsPivotSchema,
  partConnectivitySchema,
  silhouetteContinuitySchema,
  requiredNodesSchema,
  enclosureClearanceSchema,
  groundContactSchema,
  proportionsSchema,
  materialStyleSchema,
  renderFramingSchema,
  renderPartVisibilitySchema,
  visualRubricSchema,
  clipQualitySchema,
  garmentPenetrationSchema,
  faceContractSchema,
  poseDeformationSchema,
]);

export const criterionSchema = rawCriterionSchema.superRefine((entry, ctx) => {
  const expected = CANONICAL_CATEGORIES[entry.type];
  if (entry.category !== expected) {
    ctx.addIssue({
      code: 'custom',
      path: ['category'],
      message: `Criterion "${entry.id}" has category "${entry.category}" for type "${entry.type}", expected category "${expected}"`,
    });
  }
});

export const criteriaSchema = z.object({
  format: z.literal(CRITERIA_FORMAT),
  id: z.string().regex(ID_PATTERN, 'Criteria id must start with [a-z0-9] and contain only [a-z0-9_-]').min(1).max(80),
  name: z.string().trim().min(1, 'Criteria name must be non-empty'),
  description: z.string().optional(),
  target: z.object({
    name: z.string().trim().min(1).optional(),
    kind: z.enum(['static', 'rigged', 'face', 'garment']).optional(),
  }).strict().optional(),
  criteria: z.array(criterionSchema).min(1, 'criteria must contain at least one criterion'),
}).strict().superRefine((doc, ctx) => {
  const seen = new Map<string, number>();
  doc.criteria.forEach((criterion, index) => {
    const firstIndex = seen.get(criterion.id);
    if (firstIndex !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['criteria', index, 'id'],
        message: `Duplicate criterion id "${criterion.id}" (already defined at criteria[${firstIndex}])`,
      });
    } else {
      seen.set(criterion.id, index);
    }
  });
});

function formatPath(segments: readonly PropertyKey[]): string {
  let path = '';
  for (const seg of segments) {
    if (typeof seg === 'number') path += `[${seg}]`;
    else {
      const key = String(seg);
      path += path ? `.${key}` : key;
    }
  }
  return path || '$';
}

function hintForIssue(issue: z.core.$ZodIssue): string | undefined {
  if (issue.code === 'unrecognized_keys' && 'keys' in issue && Array.isArray(issue.keys)) {
    return `Remove unrecognized key(s): ${issue.keys.join(', ')}`;
  }
  if (issue.message.includes('expected category "')) {
    const match = /expected category "([^"]+)"/.exec(issue.message);
    if (match) return `Set category to "${match[1]}"`;
  }
  if (issue.message.startsWith('Duplicate criterion id')) {
    return 'Give each criterion a unique id';
  }
  return undefined;
}

export function parseCriteria(input: unknown): CriteriaDefinition {
  const result = criteriaSchema.safeParse(input);
  if (!result.success) {
    const issues: CriteriaValidationIssue[] = result.error.issues.map(issue => {
      const hint = hintForIssue(issue);
      return {
        path: formatPath(issue.path),
        message: issue.message,
        ...(hint ? { hint } : {}),
      };
    });
    const preview = issues.slice(0, 3).map(i => `${i.path}: ${i.message}`).join('; ');
    throw new CriteriaValidationError(
      `Invalid criteria definition (${issues.length} issue${issues.length === 1 ? '' : 's'}): ${preview}`,
      issues,
    );
  }
  return result.data as CriteriaDefinition;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) sorted[key] = sortKeysDeep(prop);
    }
    return sorted;
  }
  return value;
}

export function canonicalCriteriaJson(criteria: CriteriaDefinition): string {
  return JSON.stringify(sortKeysDeep(criteria));
}

export function canonicalCriteriaHash(criteria: CriteriaDefinition): string {
  return createHash('sha256').update(canonicalCriteriaJson(criteria), 'utf8').digest('hex');
}

export function deepFreeze<T>(value: T): DeepReadonly<T> {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    if (Array.isArray(value)) {
      for (const item of value) deepFreeze(item);
    } else {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        deepFreeze((value as Record<string, unknown>)[key]);
      }
    }
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}

export async function loadCriteriaFile(filePath: string): Promise<LoadedCriteria> {
  const rawBytes = await readFile(filePath);
  const rawSha256 = createHash('sha256').update(rawBytes).digest('hex');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBytes.toString('utf8'));
  } catch (error) {
    throw Object.assign(
      new SyntaxError(`Invalid JSON in criteria file "${filePath}": ${error instanceof Error ? error.message : String(error)}`),
      { code: 'INVALID_JSON', filePath },
    );
  }
  let criteria: CriteriaDefinition;
  try {
    criteria = parseCriteria(parsedJson);
  } catch (error) {
    if (error instanceof CriteriaValidationError) {
      throw new CriteriaValidationError(`Criteria file "${filePath}" failed validation: ${error.message}`, error.issues);
    }
    throw error;
  }
  const canonicalSha256 = canonicalCriteriaHash(criteria);
  return {
    criteria: deepFreeze(criteria),
    rawSha256,
    canonicalSha256,
    filePath,
  };
}

export async function assertCriteriaUnchanged(loaded: LoadedCriteria): Promise<void> {
  const currentCanonical = canonicalCriteriaHash(loaded.criteria as CriteriaDefinition);
  if (currentCanonical !== loaded.canonicalSha256) {
    throw Object.assign(
      new Error(`Criteria "${loaded.criteria.id}" was mutated in memory (expected hash ${loaded.canonicalSha256}, got ${currentCanonical})`),
      { code: 'CRITERIA_MUTATED' },
    );
  }
  if (loaded.filePath !== undefined) {
    let rawBytes: Buffer;
    try {
      rawBytes = await readFile(loaded.filePath);
    } catch (error) {
      throw Object.assign(
        new Error(`Criteria file "${loaded.filePath}" could not be re-read to verify immutability: ${error instanceof Error ? error.message : String(error)}`),
        { code: 'CRITERIA_MUTATED' },
      );
    }
    const currentRaw = createHash('sha256').update(rawBytes).digest('hex');
    if (currentRaw !== loaded.rawSha256) {
      throw Object.assign(
        new Error(`Criteria file "${loaded.filePath}" was modified during execution (expected sha256 ${loaded.rawSha256}, got ${currentRaw})`),
        { code: 'CRITERIA_MUTATED' },
      );
    }
  }
}
