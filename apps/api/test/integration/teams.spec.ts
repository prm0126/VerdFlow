import { Pool } from 'pg';
import { many, one } from '../../src/database/db';
import { RulesService } from '../../src/rules/rules.service';
import { resetDatabase, seed, TEST_URL, type Fixture } from './helpers';

const pool = new Pool({ connectionString: TEST_URL, max: 10 });
const rules = new RulesService(pool);
let fx: Fixture;

type TeamRow = { code: string; specialty: string | null; members: string[] };
const team = async (code: string) => ((await fx.masters.list('teams')) as TeamRow[]).find((t) => t.code === code)!;

beforeEach(async () => {
  await resetDatabase(pool);
  fx = await seed(pool);
  for (const sp of [{ code: 'MSK', name: 'Musculoskeletal' }, { code: 'NEURO', name: 'Neuroradiology' }]) await fx.masters.save('specialties', sp, fx.adminId);
  // R1 and R2 report MSK; R3 does not.
  for (const [code, specialties] of [['R1', ['MSK']], ['R2', ['MSK', 'NEURO']], ['R3', ['NEURO']]] as const) {
    await pool.query('UPDATE radiologists SET specialties = $2 WHERE code = $1', [code, specialties]);
  }
});

afterAll(async () => {
  await pool.end();
});

describe('teams with a specialty', () => {
  it('creates a team with a specialty and members who have it', async () => {
    await fx.masters.save('teams', { code: 'MSK', name: 'Musculoskeletal', specialty: 'MSK', members: ['R1', 'R2'] }, fx.adminId);
    expect(await team('MSK')).toMatchObject({ specialty: 'MSK', members: ['R1', 'R2'] });

    // A radiologist without the specialty is refused, and nothing changes.
    await expect(fx.masters.save('teams', { code: 'MSK', name: 'Musculoskeletal', members: ['R1', 'R3'] }, fx.adminId)).rejects.toThrow(
      'Only radiologists with the MSK specialty',
    );
    expect((await team('MSK')).members).toEqual(['R1', 'R2']);

    // Removing a member ends their membership; leaving members out keeps them; the specialty is kept.
    await fx.masters.save('teams', { code: 'MSK', name: 'Musculoskeletal', members: ['R2'] }, fx.adminId);
    await fx.masters.save('teams', { code: 'MSK', name: 'MSK team' }, fx.adminId);
    expect(await team('MSK')).toMatchObject({ specialty: 'MSK', members: ['R2'] });
    const radiologists = (await fx.masters.list('radiologists')) as { code: string; teams: string[] }[];
    expect(radiologists.find((r) => r.code === 'R1')!.teams).not.toContain('MSK');
  });

  it('takes radiologist and team specialties only from the specialties master', async () => {
    const base = { fullName: 'Dr Four', externalId: 'EXT-R4', modalities: ['CT'], hospitals: ['CITYH'] };
    await expect(fx.masters.save('radiologists', { ...base, code: 'R4', specialties: ['CARDIAC'] }, fx.adminId)).rejects.toThrow('Unknown specialties: CARDIAC');
    await expect(fx.masters.save('teams', { code: 'CARD', name: 'Cardiac', specialty: 'CARDIAC' }, fx.adminId)).rejects.toThrow('Unknown specialties');

    await fx.masters.save('specialties', { code: 'CARDIAC', name: 'Cardiac' }, fx.adminId);
    await fx.masters.save('teams', { code: 'CARD', name: 'Cardiac', specialty: 'CARDIAC' }, fx.adminId);
    // Joining a team from the radiologist form also needs the team's specialty.
    await expect(fx.masters.save('radiologists', { ...base, code: 'R4', specialties: ['MSK'], teams: ['CARD'] }, fx.adminId)).rejects.toThrow(
      'Some teams need a specialty',
    );
    await fx.masters.save('radiologists', { ...base, code: 'R4', specialties: ['MSK', 'CARDIAC'], teams: ['CARD'] }, fx.adminId);
    const specialties = (await fx.masters.list('specialties')) as { code: string; radiologists: number }[];
    expect(specialties.map((x) => [x.code, x.radiologists])).toEqual([
      ['CARDIAC', 1],
      ['MSK', 3],
      ['NEURO', 2],
    ]);
  });

  it('shows the rules for a team and links one at a chosen priority, through approval', async () => {
    await fx.masters.save('teams', { code: 'MSK', name: 'Musculoskeletal', specialty: 'MSK', members: ['R1', 'R2'] }, fx.adminId);
    // Published rules with an MSK exclusion, as a rule author would have added.
    const def = (await one<{ definition: Record<string, unknown> }>(pool, `SELECT definition FROM rule_sets WHERE status = 'published'`))!.definition;
    const withMsk = {
      ...def,
      exclusions: [
        ...(def.exclusions as unknown[]),
        {
          id: 'ct-msk',
          name: 'CT only for MSK radiologists',
          when: { all: [{ fact: 'study.modality', op: 'eq', value: 'CT' }, { not: { fact: 'radiologist.specialties', op: 'contains', value: 'MSK' } }] },
          reasonCode: 'RULE_CT_NEEDS_MSK',
        },
      ],
    };
    const d = await rules.createDraft(withMsk, 'msk', fx.adminId);
    await rules.submit(d.id, fx.adminId);
    await rules.decide(d.id, true, 'ok', fx.approverId);

    const view = await rules.forTeam('MSK');
    expect(view.exclusions.map((x) => x.id)).toEqual(['ct-msk']);
    expect(view.routing.map((r) => [r.id, r.linked])).toEqual([
      ['neuro', false],
      ['general', false],
    ]);

    // Priority 10 belongs to "neuro": a clash is explained, not saved.
    await expect(rules.linkToTeam('MSK', [{ ruleId: 'general', priority: 10 }], false, fx.adminId)).rejects.toMatchObject({
      issues: [expect.stringContaining('share priority 10')],
    });

    const draft = await rules.linkToTeam('MSK', [{ ruleId: 'general', priority: 50 }], true, fx.adminId);
    expect(draft.status).toBe('submitted');
    expect(draft.definition.routing.find((r) => r.id === 'general')).toMatchObject({ teamCode: 'MSK', priority: 50 });
    // Nothing changes until someone else approves it.
    expect((await rules.forTeam('MSK')).routing.find((r) => r.id === 'general')!.linked).toBe(false);
    expect((await rules.forTeam('MSK')).waiting.map((w) => w.status)).toEqual(['submitted']);

    await rules.decide(draft.id, true, 'ok', fx.approverId);
    expect((await rules.forTeam('MSK')).routing.find((r) => r.id === 'general')).toMatchObject({ linked: true, priority: 50 });
    const audits = await many(pool, `SELECT 1 FROM audit_events WHERE action = 'rules.draft_created'`);
    expect(audits.length).toBeGreaterThanOrEqual(3);
  });
});
