import { EMPTY_RULE_SET, ruleSetDefinitionSchema, type Condition, type RuleSetDefinition } from '@vf/shared';
import type { Pool } from 'pg';
import { audit } from '../audit/audit';
import { sha256 } from '../common/crypto';
import { many, one, withTransaction } from '../database/db';

export class RuleError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly issues: string[] = [],
  ) {
    super(message);
  }
}

export interface RuleSetRow {
  id: string;
  version: number;
  status: string;
  definition: RuleSetDefinition;
  checksum: string;
  note: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  submitted_at: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  decision_note: string | null;
  published_at: string | null;
}

const SELECT = `SELECT rs.id, rs.version, rs.status, rs.definition, rs.checksum, rs.note, rs.created_by, cu.full_name AS created_by_name,
                       rs.created_at, rs.submitted_at, du.full_name AS decided_by_name, rs.decided_at, rs.decision_note, rs.published_at
                  FROM rule_sets rs LEFT JOIN users cu ON cu.id = rs.created_by LEFT JOIN users du ON du.id = rs.decided_by`;

/**
 * Rule sets move draft → submitted → published (or rejected). The approver must be a different person
 * from the author. Publishing retires the previous version; decisions keep the version they used.
 */
export class RulesService {
  constructor(private readonly pool: Pool) {}

  list(): Promise<RuleSetRow[]> {
    return many<RuleSetRow>(this.pool, `${SELECT} ORDER BY rs.version DESC LIMIT 100`);
  }

  get(id: string): Promise<RuleSetRow | null> {
    return one<RuleSetRow>(this.pool, `${SELECT} WHERE rs.id = $1`, [id]);
  }

  async validate(input: unknown): Promise<RuleSetDefinition> {
    const parsed = ruleSetDefinitionSchema.safeParse(input);
    if (!parsed.success) {
      throw new RuleError(
        'The rule set is not valid',
        400,
        parsed.error.issues.map((i) => `${i.path.join('.') || 'rule set'}: ${i.message}`),
      );
    }
    const teamCodes = [...new Set(parsed.data.routing.flatMap((r) => [r.teamCode, ...(r.extraTeamCodes ?? [])]))];
    if (teamCodes.length) {
      const known = new Set(
        (await many<{ code: string }>(this.pool, 'SELECT code FROM teams WHERE code = ANY($1) AND active', [teamCodes])).map((t) => t.code),
      );
      const missing = teamCodes.filter((c) => !known.has(c));
      if (missing.length) throw new RuleError('The rule set is not valid', 400, missing.map((c) => `Team ${c} does not exist or is inactive`));
    }
    const radiologistCodes = [...new Set(parsed.data.routing.flatMap((r) => r.radiologistCodes ?? []))];
    if (radiologistCodes.length) {
      const known = new Set(
        (await many<{ code: string }>(this.pool, 'SELECT code FROM radiologists WHERE code = ANY($1)', [radiologistCodes])).map((r) => r.code),
      );
      const missing = radiologistCodes.filter((c) => !known.has(c));
      if (missing.length) throw new RuleError('The rule set is not valid', 400, missing.map((c) => `Radiologist ${c} does not exist`));
    }
    return parsed.data;
  }

  async createDraft(input: unknown, note: string | undefined, userId: string): Promise<RuleSetRow> {
    const def = await this.validate(input);
    const id = await withTransaction(this.pool, async (client) => {
      await client.query('LOCK TABLE rule_sets IN SHARE ROW EXCLUSIVE MODE');
      const next = ((await one<{ v: number }>(client, 'SELECT coalesce(max(version), 0) AS v FROM rule_sets'))?.v ?? 0) + 1;
      const row = await one<{ id: string }>(
        client,
        `INSERT INTO rule_sets (version, status, definition, checksum, note, created_by)
         VALUES ($1, 'draft', $2, $3, $4, $5) RETURNING id`,
        [next, JSON.stringify(def), sha256(JSON.stringify(def)), note?.slice(0, 500) ?? null, userId],
      );
      await audit(client, { actorType: 'user', actorId: userId, action: 'rules.draft_created', entityType: 'rule_set', entityId: row!.id, detail: { version: next } });
      return row!.id;
    });
    return (await this.get(id))!;
  }

  async updateDraft(id: string, input: unknown, note: string | undefined, userId: string): Promise<RuleSetRow> {
    const def = await this.validate(input);
    await withTransaction(this.pool, async (client) => {
      const row = await one<{ status: string; created_by: string }>(client, 'SELECT status, created_by FROM rule_sets WHERE id = $1 FOR UPDATE', [id]);
      if (!row) throw new RuleError('Rule set not found', 404);
      if (row.status !== 'draft') throw new RuleError('Only a draft can be edited. Create a new draft instead.', 409);
      await client.query(`UPDATE rule_sets SET definition = $2, checksum = $3, note = $4 WHERE id = $1`, [
        id,
        JSON.stringify(def),
        sha256(JSON.stringify(def)),
        note?.slice(0, 500) ?? null,
      ]);
      await audit(client, { actorType: 'user', actorId: userId, action: 'rules.draft_updated', entityType: 'rule_set', entityId: id });
    });
    return (await this.get(id))!;
  }

  /**
   * The rules that matter to one team, from the published rule set: routing rules that send work to it
   * or to another team with the same specialty, every other routing rule (so one can be moved here),
   * and the exclusions that test for the team's specialty. Also any drafts waiting that change its rules.
   */
  async forTeam(teamCode: string) {
    const team = await one<{ code: string; name: string; specialty: string | null }>(this.pool, 'SELECT code, name, specialty FROM teams WHERE code = $1', [teamCode]);
    if (!team) throw new RuleError('Team not found', 404);
    const published = await one<{ version: number; definition: RuleSetDefinition }>(this.pool, `SELECT version, definition FROM rule_sets WHERE status = 'published'`);
    const def = published?.definition ?? EMPTY_RULE_SET;
    const specialtyOf = new Map(
      (await many<{ code: string; specialty: string | null }>(this.pool, 'SELECT code, specialty FROM teams')).map((t) => [t.code, t.specialty]),
    );
    const routing = [...def.routing]
      .sort((a, b) => a.priority - b.priority)
      .map((r) => ({
        id: r.id,
        name: r.name,
        priority: r.priority,
        teamCode: r.teamCode,
        teamSpecialty: specialtyOf.get(r.teamCode) ?? null,
        extraTeamCodes: r.extraTeamCodes ?? [],
        radiologistCodes: r.radiologistCodes ?? [],
        linked: r.teamCode === team.code || (r.extraTeamCodes ?? []).includes(team.code),
        related: r.teamCode !== team.code && !(r.extraTeamCodes ?? []).includes(team.code) && !!team.specialty && specialtyOf.get(r.teamCode) === team.specialty,
      }));
    const exclusions = team.specialty
      ? def.exclusions.filter((x) => mentionsSpecialty(x.when, team.specialty!)).map((x) => ({ id: x.id, name: x.name, reasonCode: x.reasonCode }))
      : [];
    const waiting = await many<{ id: string; version: number; status: string; note: string | null }>(
      this.pool,
      `SELECT id, version, status, note FROM rule_sets
        WHERE status IN ('draft', 'submitted') AND definition -> 'routing' @> $1::jsonb ORDER BY version DESC`,
      [JSON.stringify([{ teamCode: team.code }])],
    );
    return { team, publishedVersion: published?.version ?? null, routing, exclusions, waiting };
  }

  /**
   * Starts a new draft from the published rule set in which the chosen routing rules send work to this
   * team at the given priorities. It still needs submitting and approving by someone else.
   */
  async linkToTeam(teamCode: string, links: { ruleId: string; priority: number }[], submit: boolean, userId: string): Promise<RuleSetRow> {
    if (!Array.isArray(links) || !links.length) throw new RuleError('Choose at least one rule');
    const team = await one<{ code: string }>(this.pool, 'SELECT code FROM teams WHERE code = $1 AND active', [teamCode]);
    if (!team) throw new RuleError('Team not found or inactive', 404);
    const published = await one<{ definition: RuleSetDefinition }>(this.pool, `SELECT definition FROM rule_sets WHERE status = 'published'`);
    const def: RuleSetDefinition = structuredClone(published?.definition ?? EMPTY_RULE_SET);
    const issues: string[] = [];
    for (const l of links) {
      const rule = def.routing.find((r) => r.id === l?.ruleId);
      if (!rule) issues.push(`There is no routing rule ${String(l?.ruleId)}`);
      else if (!Number.isInteger(l.priority) || l.priority < 1 || l.priority > 10_000) issues.push(`${rule.name}: priority must be a whole number from 1 to 10000`);
      else Object.assign(rule, { teamCode: team.code, priority: l.priority });
    }
    if (issues.length) throw new RuleError('Please check the rules you chose', 400, issues);
    const names = links.map((l) => def.routing.find((r) => r.id === l.ruleId)!.name);
    const draft = await this.createDraft(def, `Team ${team.code}: ${names.join(', ')}`, userId);
    return submit ? this.submit(draft.id, userId) : draft;
  }

  async submit(id: string, userId: string): Promise<RuleSetRow> {
    await withTransaction(this.pool, async (client) => {
      const row = await one<{ status: string; definition: unknown }>(client, 'SELECT status, definition FROM rule_sets WHERE id = $1 FOR UPDATE', [id]);
      if (!row) throw new RuleError('Rule set not found', 404);
      if (row.status !== 'draft') throw new RuleError('Only a draft can be submitted', 409);
      await this.validate(row.definition);
      await client.query(`UPDATE rule_sets SET status = 'submitted', submitted_at = now() WHERE id = $1`, [id]);
      await audit(client, { actorType: 'user', actorId: userId, action: 'rules.submitted', entityType: 'rule_set', entityId: id });
    });
    return (await this.get(id))!;
  }

  async decide(id: string, approve: boolean, note: string | undefined, userId: string): Promise<RuleSetRow> {
    await withTransaction(this.pool, async (client) => {
      const row = await one<{ status: string; created_by: string | null; definition: unknown; version: number }>(
        client,
        'SELECT status, created_by, definition, version FROM rule_sets WHERE id = $1 FOR UPDATE',
        [id],
      );
      if (!row) throw new RuleError('Rule set not found', 404);
      if (row.status !== 'submitted') throw new RuleError('Only a submitted rule set can be approved or rejected', 409);
      if (row.created_by === userId) throw new RuleError('You cannot approve or reject a rule set you wrote', 403);
      if (!approve) {
        await client.query(`UPDATE rule_sets SET status = 'rejected', decided_by = $2, decided_at = now(), decision_note = $3 WHERE id = $1`, [
          id,
          userId,
          note?.slice(0, 500) ?? null,
        ]);
        await audit(client, { actorType: 'user', actorId: userId, action: 'rules.rejected', entityType: 'rule_set', entityId: id, detail: { note } });
        return;
      }
      await this.validate(row.definition);
      const retired = await one<{ id: string; version: number }>(
        client,
        `UPDATE rule_sets SET status = 'retired', retired_at = now() WHERE status = 'published' RETURNING id, version`,
      );
      await client.query(
        `UPDATE rule_sets SET status = 'published', decided_by = $2, decided_at = now(), decision_note = $3, published_at = now() WHERE id = $1`,
        [id, userId, note?.slice(0, 500) ?? null],
      );
      await audit(client, {
        actorType: 'user',
        actorId: userId,
        action: 'rules.published',
        entityType: 'rule_set',
        entityId: id,
        detail: { version: row.version, retiredVersion: retired?.version ?? null, note },
      });
    });
    return (await this.get(id))!;
  }
}

function mentionsSpecialty(c: Condition, specialty: string): boolean {
  if ('all' in c) return c.all.some((k) => mentionsSpecialty(k, specialty));
  if ('any' in c) return c.any.some((k) => mentionsSpecialty(k, specialty));
  if ('not' in c) return mentionsSpecialty(c.not, specialty);
  if (c.fact !== 'radiologist.specialties') return false;
  if (c.op === 'exists' || c.op === 'missing') return false;
  return Array.isArray(c.value) ? c.value.includes(specialty) : c.value === specialty;
}
