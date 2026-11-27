import { z } from 'zod';

/**
 * Typed, bounded rule model. Users build condition trees from approved facts and operators only:
 * no expressions, code, SQL or regular expressions. Evaluation uses three-valued logic so a missing
 * fact is "unknown", never silently a match for eligibility.
 */

export const STUDY_FACTS = [
  'study.hospitalCode',
  'study.modality',
  'study.serviceCode',
  'study.priority',
  'study.location',
  'study.room',
  /** INPATIENT, OUTPATIENT or EMERGENCY, from PV1-2 (patient class). */
  'study.visitType',
  /** The body part of the test, from the services master. */
  'study.bodyPart',
] as const;

export const RADIOLOGIST_FACTS = ['radiologist.code', 'radiologist.grade', 'radiologist.specialties', 'radiologist.bodyParts'] as const;

export const PRIORITIES = ['STAT', 'URGENT', 'ROUTINE'] as const;
export const VISIT_TYPES = ['INPATIENT', 'OUTPATIENT', 'EMERGENCY'] as const;
export const GRADES = ['CONSULTANT', 'REGISTRAR'] as const;

export type StudyFact = (typeof STUDY_FACTS)[number];
export type RadiologistFact = (typeof RADIOLOGIST_FACTS)[number];
export type Fact = StudyFact | RadiologistFact;

export const OPERATORS = ['eq', 'neq', 'in', 'not_in', 'contains', 'exists', 'missing'] as const;
export type Operator = (typeof OPERATORS)[number];

export const MAX_CONDITION_DEPTH = 5;
export const MAX_CONDITION_NODES = 100;

export type Condition =
  | { fact: Fact; op: Operator; value?: string | string[] }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };

const value = z.string().max(200);

const leaf = (facts: readonly [string, ...string[]]) =>
  z
    .object({
      fact: z.enum(facts),
      op: z.enum(OPERATORS),
      value: z.union([value, z.array(value).max(500)]).optional(),
    })
    .strict()
    .superRefine((c, ctx) => {
      if (c.op === 'exists' || c.op === 'missing') {
        if (c.value !== undefined) ctx.addIssue({ code: 'custom', message: `${c.op} takes no value` });
      } else if (c.op === 'in' || c.op === 'not_in') {
        if (!Array.isArray(c.value) || c.value.length === 0) ctx.addIssue({ code: 'custom', message: `${c.op} needs a list of values` });
      } else if (typeof c.value !== 'string') {
        ctx.addIssue({ code: 'custom', message: `${c.op} needs a single value` });
      }
    });

function conditionSchema(facts: readonly [string, ...string[]]): z.ZodType<Condition> {
  const node: z.ZodType<Condition> = z.lazy(() =>
    z.union([
      leaf(facts),
      z.object({ all: z.array(node).min(1).max(50) }).strict(),
      z.object({ any: z.array(node).min(1).max(50) }).strict(),
      z.object({ not: node }).strict(),
    ]),
  ) as z.ZodType<Condition>;
  return node.superRefine((c, ctx) => {
    const { depth, nodes } = measure(c);
    if (depth > MAX_CONDITION_DEPTH) ctx.addIssue({ code: 'custom', message: `Conditions may be nested at most ${MAX_CONDITION_DEPTH} deep` });
    if (nodes > MAX_CONDITION_NODES) ctx.addIssue({ code: 'custom', message: `A rule may have at most ${MAX_CONDITION_NODES} conditions` });
  });
}

function measure(c: Condition): { depth: number; nodes: number } {
  const kids = 'all' in c ? c.all : 'any' in c ? c.any : 'not' in c ? [c.not] : [];
  let depth = 0;
  let nodes = 1;
  for (const k of kids) {
    const m = measure(k);
    depth = Math.max(depth, m.depth);
    nodes += m.nodes;
  }
  return { depth: depth + 1, nodes };
}

const code = z.string().regex(/^[A-Z0-9_]{2,40}$/, 'Use capitals, digits and underscores');

/**
 * Smart allocation: how one routing rule chooses between radiologists who passed every check, in
 * order. The checks themselves (shift, break, presence, capacity, privileges, exclusions) always apply.
 */
export const ALLOCATION_STEPS = {
  same_patient: 'Same patient goes to the same radiologist',
  named_first: 'Radiologists named in this rule first',
  main_team_first: 'Main team before the other teams',
  earliest_clock_in: 'Whoever clocked in first this shift',
  least_loaded: 'Least loaded (lowest share of capacity in use)',
  quickest_turnaround: 'Quickest expected report (their queue and their usual time for this test)',
  fair_share_today: 'Fair share: fewest work units given to them today',
  specialty_match: "Has the main team's specialty",
  body_part_match: 'Reports this body part',
} as const;
export type AllocationStep = keyof typeof ALLOCATION_STEPS;
export const ALWAYS_CHECKED = [
  'On a reporting shift now',
  'Not on a break, leave or training',
  'Signed in and active at the workstation (recent heartbeat), status Ready',
  'Has capacity for the study',
  'May report this modality and this hospital',
  'Not excluded by an exclusion rule',
] as const;

const allocationSchema = z
  .object({
    steps: z
      .array(z.enum(Object.keys(ALLOCATION_STEPS) as [AllocationStep, ...AllocationStep[]]))
      .min(1)
      .max(Object.keys(ALLOCATION_STEPS).length)
      .refine((s) => new Set(s).size === s.length, 'Each step can be used once'),
  })
  .strict();

/** The order used when a rule has no smart allocation of its own: the rule set's general settings. */
export function allocationSteps(def: Pick<RuleSetDefinition, 'continuity' | 'ranking'>, rule?: { allocation?: { steps: AllocationStep[] } }): AllocationStep[] {
  if (rule?.allocation) return rule.allocation.steps;
  return [...(def.continuity.enabled ? (['same_patient'] as const) : []), ...(def.ranking.prefer === 'earliest_clock_in' ? (['earliest_clock_in'] as const) : []), 'least_loaded'];
}

export const routingRuleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().min(1).max(120),
    priority: z.number().int().min(1).max(10_000),
    when: conditionSchema(STUDY_FACTS),
    /** The main team: used for same-patient-and-specialty continuity and shown on the study. */
    teamCode: code,
    /** More teams whose members may also take the work. */
    extraTeamCodes: z.array(code).max(20).optional(),
    /** Individual radiologists who may also take the work, whatever their team. */
    radiologistCodes: z.array(z.string().regex(/^[A-Z0-9_-]{1,30}$/)).max(200).optional(),
    reasonCode: code,
    /** Leave out to use the rule set's general same-patient and ranking settings. */
    allocation: allocationSchema.optional(),
  })
  .strict();

export const exclusionRuleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().min(1).max(120),
    when: conditionSchema([...STUDY_FACTS, ...RADIOLOGIST_FACTS]),
    reasonCode: code,
  })
  .strict();

/**
 * Turnaround intervals between workflow events. Only events VerdFlow actually receives are offered:
 * received → ready (after vetting) → delivered (destination ACK) → accepted (radiologist) →
 * preliminary → final.
 */
export const TAT_INTERVALS = {
  received_to_ready: { from: 'received', to: 'ready', label: 'Received to ready (vetting wait)' },
  ready_to_delivered: { from: 'ready', to: 'delivered', label: 'Ready to delivered' },
  ready_to_accepted: { from: 'ready', to: 'accepted', label: 'Ready to accepted by a radiologist' },
  accepted_to_preliminary: { from: 'accepted', to: 'preliminary', label: 'Accepted to preliminary report' },
  accepted_to_final: { from: 'accepted', to: 'final', label: 'Accepted to final report' },
  preliminary_to_final: { from: 'preliminary', to: 'final', label: 'Preliminary to final report' },
  ready_to_final: { from: 'ready', to: 'final', label: 'Ready to final report' },
} as const;
export type TatIntervalCode = keyof typeof TAT_INTERVALS;
export const TAT_EVENTS = ['received', 'ready', 'delivered', 'accepted', 'preliminary', 'final'] as const;
export type TatEvent = (typeof TAT_EVENTS)[number];

const tatSchema = z
  .object({
    warnAtPercent: z.number().int().min(10).max(99).default(75),
    profiles: z
      .array(
        z
          .object({
            priority: z.enum(['STAT', 'URGENT', 'ROUTINE']),
            intervals: z
              .array(
                z
                  .object({
                    code: z.enum(Object.keys(TAT_INTERVALS) as [TatIntervalCode, ...TatIntervalCode[]]),
                    minutes: z.number().int().min(1).max(60 * 24 * 30),
                  })
                  .strict(),
              )
              .max(20),
          })
          .strict(),
      )
      .max(3),
  })
  .strict()
  .superRefine((t, ctx) => {
    const seen = new Set<string>();
    for (const p of t.profiles) {
      if (seen.has(p.priority)) ctx.addIssue({ code: 'custom', message: `There are two turnaround profiles for ${p.priority}` });
      seen.add(p.priority);
      const codes = new Set<string>();
      for (const i of p.intervals) {
        if (codes.has(i.code)) ctx.addIssue({ code: 'custom', message: `${p.priority} has ${i.code} twice` });
        codes.add(i.code);
      }
    }
  });

const peerReviewSchema = z
  .object({
    enabled: z.boolean(),
    /** Share of final reports sampled, in whole percent. The sample is stable: retries never change it. */
    percent: z.number().int().min(0).max(100),
    dailyCapPerReviewer: z.number().int().min(1).max(200),
  })
  .strict();

export const ruleSetDefinitionSchema = z
  .object({
    routing: z.array(routingRuleSchema).max(500),
    exclusions: z.array(exclusionRuleSchema).max(500),
    continuity: z
      .object({
        enabled: z.boolean(),
        /**
         * What "the same patient" means for preferring the same radiologist:
         * - encounter: same encounter number (or within the continuity window when there is none);
         * - team: same patient and same specialty, meaning the team the study is routed to, within the window.
         */
        matchOn: z.enum(['encounter', 'team']).default('encounter'),
      })
      .strict(),
    /** How to choose between eligible radiologists, after same-patient continuity. */
    ranking: z
      .object({ prefer: z.enum(['least_loaded', 'earliest_clock_in']).default('least_loaded') })
      .strict()
      .default({ prefer: 'least_loaded' }),
    tat: tatSchema.default({ warnAtPercent: 75, profiles: [] }),
    peerReview: peerReviewSchema.default({ enabled: false, percent: 0, dailyCapPerReviewer: 5 }),
  })
  .strict()
  .superRefine((d, ctx) => {
    const ids = new Set<string>();
    for (const r of [...d.routing, ...d.exclusions]) {
      if (ids.has(r.id)) ctx.addIssue({ code: 'custom', message: `Rule id ${r.id} is used more than once` });
      ids.add(r.id);
    }
    // Unique priorities make routing deterministic: two rules can never tie at runtime.
    const priorities = new Map<number, string>();
    for (const r of d.routing) {
      const other = priorities.get(r.priority);
      if (other) ctx.addIssue({ code: 'custom', message: `Routing rules ${other} and ${r.id} share priority ${r.priority}` });
      priorities.set(r.priority, r.id);
    }
  });

export type RoutingRule = z.infer<typeof routingRuleSchema>;
export type ExclusionRule = z.infer<typeof exclusionRuleSchema>;
export type RuleSetDefinition = z.infer<typeof ruleSetDefinitionSchema>;

export type FactValue = string | string[] | undefined | null;
export type Facts = Partial<Record<Fact, FactValue>>;

/** true, false, or null for unknown. */
export type Tri = boolean | null;

export function evaluateCondition(c: Condition, facts: Facts): Tri {
  if ('all' in c) {
    let unknown = false;
    for (const k of c.all) {
      const r = evaluateCondition(k, facts);
      if (r === false) return false;
      if (r === null) unknown = true;
    }
    return unknown ? null : true;
  }
  if ('any' in c) {
    let unknown = false;
    for (const k of c.any) {
      const r = evaluateCondition(k, facts);
      if (r === true) return true;
      if (r === null) unknown = true;
    }
    return unknown ? null : false;
  }
  if ('not' in c) {
    const r = evaluateCondition(c.not, facts);
    return r === null ? null : !r;
  }
  const v = facts[c.fact];
  const absent = v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
  if (c.op === 'exists') return !absent;
  if (c.op === 'missing') return absent;
  if (absent) return null;
  const list = Array.isArray(v) ? v : [v as string];
  switch (c.op) {
    case 'eq':
      return list.includes(c.value as string);
    case 'neq':
      return !list.includes(c.value as string);
    case 'in':
      return list.some((x) => (c.value as string[]).includes(x));
    case 'not_in':
      return !list.some((x) => (c.value as string[]).includes(x));
    case 'contains':
      return list.includes(c.value as string);
  }
}

export interface RoutingResult {
  teamCode: string | null;
  extraTeamCodes: string[];
  radiologistCodes: string[];
  allocation?: { steps: AllocationStep[] };
  ruleId: string | null;
  reasonCode: string;
  /** Rules that could not be decided because a fact was missing. */
  unknownRuleIds: string[];
}

/** Routing picks the matching rule with the lowest priority number. Unknown is never a match. */
export function evaluateRouting(def: RuleSetDefinition, facts: Facts): RoutingResult {
  const unknownRuleIds: string[] = [];
  for (const r of [...def.routing].sort((a, b) => a.priority - b.priority)) {
    const m = evaluateCondition(r.when, facts);
    if (m === true) {
      return {
        teamCode: r.teamCode,
        extraTeamCodes: r.extraTeamCodes ?? [],
        radiologistCodes: r.radiologistCodes ?? [],
        allocation: r.allocation,
        ruleId: r.id,
        reasonCode: r.reasonCode,
        unknownRuleIds,
      };
    }
    if (m === null) unknownRuleIds.push(r.id);
  }
  return { teamCode: null, extraTeamCodes: [], radiologistCodes: [], ruleId: null, reasonCode: 'NO_ROUTE', unknownRuleIds };
}

export interface Exclusion {
  ruleId: string;
  reasonCode: string;
}

/** Exclusion rules remove a candidate when they match, and also when they cannot be decided. */
export function evaluateExclusions(def: RuleSetDefinition, facts: Facts): Exclusion[] {
  const out: Exclusion[] = [];
  for (const r of def.exclusions) {
    const m = evaluateCondition(r.when, facts);
    if (m === true) out.push({ ruleId: r.id, reasonCode: r.reasonCode });
    else if (m === null) out.push({ ruleId: r.id, reasonCode: `UNKNOWN_FACT_${r.reasonCode}`.slice(0, 60) });
  }
  return out;
}

export const EMPTY_RULE_SET: RuleSetDefinition = {
  routing: [],
  exclusions: [],
  continuity: { enabled: true, matchOn: 'encounter' },
  ranking: { prefer: 'least_loaded' },
  tat: { warnAtPercent: 75, profiles: [] },
  peerReview: { enabled: false, percent: 0, dailyCapPerReviewer: 5 },
};
