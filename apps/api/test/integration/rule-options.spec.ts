import type { RuleSetDefinition } from '@vf/shared';
import { Pool } from 'pg';
import { one } from '../../src/database/db';
import { IntakeService } from '../../src/intake/intake.service';
import { Processor } from '../../src/processing/processor';
import { RotaService } from '../../src/rota/rota.service';
import { RulesService } from '../../src/rules/rules.service';
import { VettingService } from '../../src/vetting/vetting.service';
import { order, resetDatabase, seed, TEST_URL, testConfig, type Fixture } from './helpers';

const config = testConfig();
const pool = new Pool({ connectionString: TEST_URL, max: 10 });
let fx: Fixture;

async function route(o: NonNullable<Parameters<typeof order>[0]>) {
  await new IntakeService(pool).receive(fx.inboundKey, order(o));
  const p = new Processor(pool, config);
  while (await p.processNext());
  const r = await one<{ code: string | null; facts: Record<string, unknown>; candidates: { code: string; reasons: string[] }[] }>(
    pool,
    `SELECT r.code, e.facts, e.candidates FROM studies s
       JOIN LATERAL (SELECT facts, candidates, selected_radiologist_id FROM evaluations WHERE study_id = s.id ORDER BY created_at DESC LIMIT 1) e ON true
       LEFT JOIN radiologists r ON r.id = e.selected_radiologist_id
      WHERE s.accession = $1`,
    [o.accession],
  );
  return r!;
}

async function publish(change: (d: RuleSetDefinition) => RuleSetDefinition) {
  const rules = new RulesService(pool);
  const current = (await rules.list()).find((r) => r.status === 'published')!;
  const draft = await rules.createDraft(change(current.definition), 'test', fx.adminId);
  await rules.submit(draft.id, fx.adminId);
  await rules.decide(draft.id, true, undefined, fx.approverId);
}

beforeEach(async () => {
  await resetDatabase(pool);
  fx = await seed(pool);
  await fx.masters.save('body-parts', { code: 'HEAD', name: 'Head' }, fx.adminId);
  await fx.masters.save('body-parts', { code: 'CHEST', name: 'Chest' }, fx.adminId);
  await fx.masters.save('services', { code: 'CTHEAD', name: 'CT head', modalityCode: 'CT', bodyPartCode: 'HEAD' }, fx.adminId);
  await fx.masters.save('teams', { code: 'SOLO', name: 'Nobody yet' }, fx.adminId);
});

afterAll(async () => {
  await pool.end();
});

describe('rule options', () => {
  it('records visit type and body part as facts, and excludes on radiologist body parts', async () => {
    const base = { externalId: 'X', modalities: ['CT', 'XR'], hospitals: ['CITYH'], teams: ['NEURO', 'GENERAL'], capacityUnits: 10 };
    await fx.masters.save('radiologists', { ...base, code: 'R1', fullName: 'Dr One', grade: 'CONSULTANT', bodyParts: ['CHEST'] }, fx.adminId);
    await fx.masters.save('radiologists', { ...base, code: 'R2', fullName: 'Dr Two', grade: 'CONSULTANT', bodyParts: ['HEAD'] }, fx.adminId);
    await expect(fx.masters.save('radiologists', { ...base, code: 'R3', fullName: 'Dr Three', bodyParts: ['KNEE'] }, fx.adminId)).rejects.toThrow('Unknown body parts: KNEE');
    await publish((d) => ({
      ...d,
      exclusions: [
        ...d.exclusions,
        {
          id: 'head-readers',
          name: 'Head studies need a head reader',
          when: { all: [{ fact: 'study.bodyPart', op: 'eq', value: 'HEAD' }, { not: { fact: 'radiologist.bodyParts', op: 'contains', value: 'HEAD' } }] },
          reasonCode: 'NEEDS_HEAD_READER',
        },
      ],
    }));
    const r = await route({ accession: 'A1', service: 'CTHEAD', visitClass: 'E' });
    expect(r.facts).toMatchObject({ 'study.visitType': 'EMERGENCY', 'study.bodyPart': 'HEAD' });
    expect(r.code).toBe('R2');
    expect(r.candidates.find((c) => c.code === 'R1')!.reasons).toContain('RULE_NEEDS_HEAD_READER');
  });

  it('routes to several teams and to named radiologists, at the rule priority', async () => {
    await publish((d) => ({
      ...d,
      routing: [
        // Inpatients go to the empty SOLO team plus Dr Three by name.
        { id: 'inpatients', name: 'Inpatients', priority: 5, when: { fact: 'study.visitType', op: 'in', value: ['INPATIENT'] }, teamCode: 'SOLO', extraTeamCodes: [], radiologistCodes: ['R3'], reasonCode: 'INPATIENT' },
        ...d.routing,
      ],
    }));
    const inpatient = await route({ accession: 'I1', modality: 'XR', visitClass: 'I' });
    expect(inpatient.code).toBe('R3');
    expect(inpatient.candidates.map((c) => c.code)).toEqual(['R3']);
    // Outpatients fall through to the lower-priority general rule.
    expect((await route({ accession: 'O1', modality: 'XR', visitClass: 'O' })).candidates.map((c) => c.code)).toEqual(['R1', 'R2', 'R3']);

    await expect(
      new RulesService(pool).validate({
        routing: [{ id: 'xx', name: 'X', priority: 1, when: { fact: 'study.modality', op: 'exists' }, teamCode: 'SOLO', extraTeamCodes: ['NOPE'], radiologistCodes: ['R9'], reasonCode: 'XX' }],
        exclusions: [],
        continuity: { enabled: true },
      }),
    ).rejects.toMatchObject({ issues: ['Team NOPE does not exist or is inactive'] });
  });
});

describe('smart allocation in a rule', () => {
  it('chooses in the order the rule sets: named radiologists first, then first clock-in', async () => {
    // R3 is the busiest, but this rule names R3 first.
    await pool.query(`UPDATE radiologist_state SET active_units = 6 WHERE radiologist_id = (SELECT id FROM radiologists WHERE code = 'R3')`);
    await pool.query(`UPDATE radiologist_state SET clocked_in_at = now() - interval '5 minutes'`);
    await pool.query(`UPDATE radiologist_state SET clocked_in_at = now() - interval '30 minutes' WHERE radiologist_id = (SELECT id FROM radiologists WHERE code = 'R2')`);
    const rule = (steps: string[]) => ({
      id: 'xr',
      name: 'X-ray',
      priority: 1,
      when: { fact: 'study.modality' as const, op: 'eq' as const, value: 'XR' },
      teamCode: 'GENERAL',
      extraTeamCodes: [],
      radiologistCodes: ['R3'],
      reasonCode: 'XR',
      allocation: { steps: steps as never },
    });
    await publish((d) => ({ ...d, routing: [rule(['named_first', 'least_loaded']), ...d.routing] }));
    expect((await route({ accession: 'S1', modality: 'XR' })).code).toBe('R3');
    await publish((d) => ({ ...d, routing: [rule(['earliest_clock_in']), ...d.routing.filter((r) => r.id !== 'xr')] }));
    expect((await route({ accession: 'S2', modality: 'XR' })).code).toBe('R2');
    await expect(new RulesService(pool).validate({ routing: [rule(['least_loaded', 'least_loaded'])], exclusions: [], continuity: { enabled: true } })).rejects.toMatchObject({
      issues: [expect.stringContaining('Each step can be used once')],
    });
  });
});

describe('smart allocation from history', () => {
  /** Reports `count` studies of a test for a radiologist, each taking `minutes` from acceptance to final. */
  async function history(code: string, service: string, count: number, minutes: number) {
    for (let i = 0; i < count; i++) {
      const acc = `H-${code}-${service}-${i}`;
      await route({ accession: acc, modality: 'CT', service });
      await pool.query(
        `UPDATE studies SET state = 'finalized', reported_by = (SELECT id FROM radiologists WHERE code = $2),
                accepted_at = now() - make_interval(mins => $3), finalized_at = now() WHERE accession = $1`,
        [acc, code, minutes],
      );
      await pool.query(
        `UPDATE assignments SET status = 'completed', radiologist_id = (SELECT id FROM radiologists WHERE code = $2), ended_at = now()
          WHERE study_id = (SELECT id FROM studies WHERE accession = $1)`,
        [acc, code],
      );
    }
    await pool.query('UPDATE radiologist_state SET active_units = 0');
  }
  const smartRule = (steps: string[]) => (d: RuleSetDefinition) => ({
    ...d,
    routing: [
      { id: 'ct', name: 'CT', priority: 1, when: { fact: 'study.modality' as const, op: 'eq' as const, value: 'CT' }, teamCode: 'GENERAL', reasonCode: 'CT', allocation: { steps: steps as never } },
      ...d.routing.filter((r) => r.id !== 'ct'),
    ],
  });

  it('prefers the quickest expected report, from each radiologist own history', async () => {
    await history('R1', 'CTHEAD', 3, 60);
    await history('R2', 'CTHEAD', 3, 10);
    await history('R3', 'CTHEAD', 3, 30);
    await publish(smartRule(['quickest_turnaround']));
    const r = await route({ accession: 'Q1', modality: 'CT', service: 'CTHEAD' });
    expect(r.code).toBe('R2');
    const smart = Object.fromEntries((r.candidates as unknown as { code: string; smart: { estimateMinutes: number; estimateBasis: string } }[]).map((c) => [c.code, c.smart]));
    expect(smart.R2).toMatchObject({ estimateMinutes: 10, estimateBasis: 'own_test' });
    expect(smart.R1.estimateMinutes).toBe(60);

    // A long queue makes the fast reporter slower than the others: 4 units at 5 min/unit + 10 = 30, versus R3 at 30 and R1 at 60.
    await pool.query(`UPDATE radiologist_state SET active_units = 8 WHERE radiologist_id = (SELECT id FROM radiologists WHERE code = 'R2')`);
    const q2 = await route({ accession: 'Q2', modality: 'CT', service: 'CTHEAD' });
    const est = Object.fromEntries((q2.candidates as unknown as { code: string; smart: { estimateMinutes: number } }[]).map((c) => [c.code, c.smart.estimateMinutes]));
    expect(est.R2).toBeGreaterThan(est.R3);
    expect(q2.code).toBe('R3');
  });

  it('falls back to team figures for a radiologist with no history, and shares work fairly over the day', async () => {
    await history('R1', 'CTHEAD', 3, 40);
    await history('R2', 'CTHEAD', 1, 10);
    await publish(smartRule(['quickest_turnaround']));
    const r = await route({ accession: 'F1', modality: 'CT', service: 'CTHEAD' });
    const basis = Object.fromEntries((r.candidates as unknown as { code: string; smart: { estimateBasis: string } }[]).map((c) => [c.code, c.smart.estimateBasis]));
    expect(basis).toEqual({ R1: 'own_test', R2: 'team_test', R3: 'team_test' });

    // R1 and R2 have had work today; R3 has had none.
    await pool.query('UPDATE radiologist_state SET active_units = 0');
    await publish(smartRule(['fair_share_today', 'least_loaded']));
    expect((await route({ accession: 'F2', modality: 'CT', service: 'CTHEAD' })).code).toBe('R3');
  });

  it('prefers the main team specialty and the study body part', async () => {
    await fx.masters.save('specialties', { code: 'NEURO', name: 'Neuro' }, fx.adminId);
    await pool.query(`UPDATE teams SET specialty = 'NEURO' WHERE code = 'NEURO'`);
    await pool.query(`UPDATE radiologists SET specialties = '{NEURO}' WHERE code = 'R3'`);
    await pool.query(`UPDATE radiologists SET body_parts = '{HEAD}' WHERE code = 'R2'`);
    const rule = (steps: string[]) => (d: RuleSetDefinition) => ({
      ...d,
      routing: [
        { id: 'head', name: 'Head', priority: 1, when: { fact: 'study.serviceCode' as const, op: 'eq' as const, value: 'CTHEAD' }, teamCode: 'NEURO', reasonCode: 'HEAD', allocation: { steps: steps as never } },
        ...d.routing.filter((r) => r.id !== 'head'),
      ],
    });
    await publish(rule(['specialty_match', 'least_loaded']));
    expect((await route({ accession: 'M1', modality: 'CT', service: 'CTHEAD' })).code).toBe('R3');
    await publish(rule(['body_part_match', 'least_loaded']));
    expect((await route({ accession: 'M2', modality: 'CT', service: 'CTHEAD' })).code).toBe('R2');
  });
});

describe('shift duties', () => {
  it('gives new studies only to radiologists on a reporting shift, and lists who is on vetting duty', async () => {
    const rota = new RotaService(pool);
    await pool.query('DELETE FROM shifts');
    const ids = await pool.query<{ code: string; id: string }>('SELECT code, id FROM radiologists ORDER BY code');
    const id = (c: string) => ids.rows.find((r) => r.code === c)!.id;
    const startsAt = new Date(Date.now() - 3600_000).toISOString();
    const endsAt = new Date(Date.now() + 8 * 3600_000).toISOString();
    await rota.addShift({ radiologistId: id('R1'), startsAt, endsAt, duties: ['vetting', 'peer_review'] }, fx.adminId);
    await rota.addShift({ radiologistId: id('R2'), startsAt, endsAt, duties: ['reporting', 'vetting'] }, fx.adminId);
    await rota.addShift({ radiologistId: id('R3'), startsAt, endsAt }, fx.adminId);
    await expect(rota.addShift({ radiologistId: id('R3'), startsAt: endsAt, endsAt: new Date(Date.now() + 9 * 3600_000).toISOString(), duties: [] }, fx.adminId)).rejects.toThrow(
      'Choose at least one duty',
    );

    const r = await route({ accession: 'D1', modality: 'XR' });
    expect(r.code).toBe('R2');
    expect(r.candidates.find((c) => c.code === 'R1')!.reasons).toContain('NO_SHIFT');
    expect((await new VettingService(pool, config).onDuty()).map((x) => x.code)).toEqual(['R1', 'R2']);
  });
});
