import { useState } from 'react';
import { api, ApiError } from '../api';
import { useCan } from '../App';
import { MultiPick, Pick, type OptionSource } from '../components/pickers';
import { ErrorBox } from '../components/ui';
import { useResource } from '../hooks';

type FieldType = 'text' | 'number' | 'bool' | 'list' | 'select' | 'multi' | 'ref';
interface Field {
  key: string;
  label: string;
  type: FieldType;
  options?: string[];
  /** For multi and ref: the master (or fixed list) the choices come from. */
  source?: OptionSource;
  createOnly?: boolean;
  /** Shown in the table only. */
  readOnly?: boolean;
}

const KINDS: Record<string, { title: string; fields: Field[] }> = {
  hospitals: {
    title: 'Hospitals',
    fields: [
      { key: 'code', label: 'Code (as sent in MSH-4)', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'timezone', label: 'Time zone', type: 'text' },
      { key: 'outboundPartnerCode', label: 'Send assignments to', type: 'ref', source: 'partners' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  rooms: {
    title: 'Rooms',
    fields: [
      { key: 'hospitalCode', label: 'Hospital', type: 'ref', source: 'hospitals', createOnly: true },
      { key: 'code', label: 'Code (as sent in PV1-3, second part)', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'modalities', label: 'Modalities allowed (none ticked means any)', type: 'multi', source: 'modalities' },
      { key: 'status', label: 'Status', type: 'select', options: ['open', 'closed'] },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  employees: {
    title: 'Employees',
    fields: [
      { key: 'code', label: 'Employee code', type: 'text', createOnly: true },
      { key: 'fullName', label: 'Name', type: 'text' },
      { key: 'email', label: 'Work email', type: 'text' },
      { key: 'jobTitle', label: 'Job title', type: 'text' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  radiologists: {
    title: 'Radiologists',
    fields: [
      { key: 'code', label: 'Code', type: 'text', createOnly: true },
      { key: 'fullName', label: 'Name', type: 'text' },
      { key: 'externalId', label: 'ID known to the destination', type: 'text' },
      { key: 'employeeCode', label: 'Employee', type: 'ref', source: 'employees' },
      { key: 'grade', label: 'Grade', type: 'ref', source: 'grades' },
      { key: 'specialties', label: 'Specialties', type: 'multi', source: 'specialties' },
      { key: 'bodyParts', label: 'Body parts they report', type: 'multi', source: 'body-parts' },
      { key: 'modalities', label: 'Modalities they may report', type: 'multi', source: 'modalities' },
      { key: 'hospitals', label: 'Hospitals they may report for', type: 'multi', source: 'hospitals' },
      { key: 'teams', label: 'Teams', type: 'multi', source: 'teams' },
      { key: 'capacityUnits', label: 'Capacity (work units)', type: 'number' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  specialties: {
    title: 'Specialties',
    fields: [
      { key: 'code', label: 'Code', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'radiologists', label: 'Radiologists', type: 'number', readOnly: true },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  'body-parts': {
    title: 'Body parts',
    fields: [
      { key: 'code', label: 'Code', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'tests', label: 'Tests', type: 'number', readOnly: true },
      { key: 'radiologists', label: 'Radiologists', type: 'number', readOnly: true },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  teams: {
    title: 'Teams',
    fields: [
      { key: 'code', label: 'Code', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'specialty', label: 'Specialty', type: 'ref', source: 'specialties' },
      { key: 'members', label: 'Radiologists', type: 'list', readOnly: true },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  modalities: {
    title: 'Modalities',
    fields: [
      { key: 'code', label: 'Code (as sent in OBR-24)', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'workUnits', label: 'Work units per study', type: 'number' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  services: {
    title: 'Tests (services)',
    fields: [
      { key: 'code', label: 'Code (as sent in OBR-4)', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'modalityCode', label: 'Modality', type: 'ref', source: 'modalities' },
      { key: 'bodyPartCode', label: 'Body part', type: 'ref', source: 'body-parts' },
      { key: 'workUnits', label: 'Work units (overrides modality)', type: 'number' },
      { key: 'requiresVetting', label: 'Needs vetting', type: 'bool' },
      { key: 'vettingProtocols', label: 'Vetting protocols', type: 'list' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
  partners: {
    title: 'Integration partners',
    fields: [
      { key: 'code', label: 'Code', type: 'text', createOnly: true },
      { key: 'name', label: 'Name', type: 'text' },
      { key: 'direction', label: 'Direction', type: 'select', options: ['inbound', 'outbound'], createOnly: true },
      { key: 'role', label: 'Sends (inbound)', type: 'select', options: ['source', 'reporting', 'presence'] },
      { key: 'allowedFacilities', label: 'Allowed sending facilities (inbound)', type: 'list' },
      { key: 'endpointUrl', label: 'Endpoint URL (outbound)', type: 'text' },
      { key: 'receivingApplication', label: 'Receiving application (MSH-5)', type: 'text' },
      { key: 'receivingFacility', label: 'Receiving facility (MSH-6)', type: 'text' },
      { key: 'timeoutMs', label: 'Timeout (ms)', type: 'number' },
      { key: 'active', label: 'Active', type: 'bool' },
    ],
  },
};

type Rec = Record<string, unknown>;

function cell(v: unknown) {
  if (Array.isArray(v)) return v.join(', ') || '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  return v === null || v === undefined || v === '' ? '—' : String(v);
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean));

function Form({ kind, initial, onDone }: { kind: string; initial: Rec | null; onDone: (msg?: string) => void }) {
  const spec = KINDS[kind];
  const [rec, setRec] = useState<Rec>(
    initial ?? { active: true, ...(kind === 'partners' ? { direction: 'inbound', role: 'source', timeoutMs: 10000 } : {}), ...(kind === 'rooms' ? { status: 'open' } : {}) },
  );
  const [err, setErr] = useState<{ message: string; issues: string[] } | null>(null);
  const save = async () => {
    setErr(null);
    const body: Rec = {};
    for (const f of spec.fields) {
      if (f.readOnly) continue;
      const v = rec[f.key];
      if (f.type === 'number') body[f.key] = v === '' || v === undefined || v === null ? undefined : Number(v);
      else if (f.type === 'list' || f.type === 'multi') body[f.key] = asList(v);
      else if (f.type === 'bool') body[f.key] = !!v;
      else body[f.key] = v === '' || v === undefined ? null : v;
    }
    if (body.code === null || (body.name === null && body.fullName === null)) return setErr({ message: 'Code and name are required', issues: [] });
    try {
      const r = await api<{ code: string; apiKey?: string }>(`/masters/${kind}`, { method: 'PUT', body });
      onDone(r.apiKey ? `Partner key for ${r.code} (copy it now, it is not shown again): ${r.apiKey}` : `Saved ${r.code}.`);
    } catch (e) {
      setErr({ message: (e as Error).message, issues: e instanceof ApiError ? e.issues : [] });
    }
  };
  const set = (key: string, v: unknown) => setRec((r) => ({ ...r, [key]: v }));
  return (
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>{initial ? `Edit ${String(initial.code)}` : `Add to ${spec.title.toLowerCase()}`}</h3>
      <div className="row">
        {spec.fields
          .filter((f) => !f.readOnly)
          .map((f) => {
            const locked = !!initial && f.createOnly;
            const v = rec[f.key];
            if (f.type === 'bool')
              return (
                <label key={f.key} style={{ flexDirection: 'row', alignItems: 'center', gap: '0.4rem' }}>
                  <input type="checkbox" checked={!!v} onChange={(e) => set(f.key, e.target.checked)} />
                  {f.label}
                </label>
              );
            if (f.type === 'multi')
              return (
                <div key={f.key} className="field-wide">
                  <div className="small muted" style={{ marginBottom: '0.25rem' }}>
                    {f.label}
                  </div>
                  <MultiPick source={f.source!} value={asList(v)} onChange={(x) => set(f.key, x)} disabled={locked} />
                </div>
              );
            if (f.type === 'ref')
              return (
                <label key={f.key}>
                  {f.label}
                  <Pick source={f.source!} value={(v as string) ?? null} onChange={(x) => set(f.key, x)} disabled={locked} />
                </label>
              );
            if (f.type === 'select')
              return (
                <label key={f.key}>
                  {f.label}
                  <select disabled={locked} value={String(v ?? '')} onChange={(e) => set(f.key, e.target.value)}>
                    {f.options!.map((o) => (
                      <option key={o} value={o}>
                        {o || '—'}
                      </option>
                    ))}
                  </select>
                </label>
              );
            return (
              <label key={f.key}>
                {f.label}
                <input
                  disabled={locked}
                  type={f.type === 'number' ? 'number' : 'text'}
                  value={Array.isArray(v) ? v.join(', ') : String(v ?? '')}
                  placeholder={f.type === 'list' ? 'comma separated' : ''}
                  onChange={(e) => set(f.key, e.target.value)}
                />
              </label>
            );
          })}
      </div>
      {err && <ErrorBox error={err.message} issues={err.issues} />}
      <div className="row" style={{ marginTop: '0.8rem' }}>
        <button onClick={save}>Save</button>
        <button className="secondary" onClick={() => onDone()}>
          Cancel
        </button>
      </div>
    </div>
  );
}

interface Radiologist {
  code: string;
  fullName: string;
  grade: string | null;
  specialties: string[];
  teams: string[];
  active: boolean;
}

/**
 * Team builder: name the team, choose its specialty, then tick the radiologists who have that
 * specialty. Saving opens the team's rules so they can be linked with a priority.
 */
function TeamForm({ initial, onDone }: { initial: Rec | null; onDone: (msg?: string, teamCode?: string) => void }) {
  const [code, setCode] = useState(String(initial?.code ?? ''));
  const [name, setName] = useState(String(initial?.name ?? ''));
  const [specialty, setSpecialty] = useState<string | null>((initial?.specialty as string) ?? null);
  const [members, setMembers] = useState<string[]>(asList(initial?.members));
  const [active, setActive] = useState(initial ? !!initial.active : true);
  const [err, setErr] = useState<{ message: string; issues: string[] } | null>(null);
  const { data: radiologists } = useResource<Radiologist[]>('/masters/radiologists');
  const eligible = (radiologists ?? []).filter((r) => r.active && (!specialty || r.specialties.includes(specialty)));
  const chooseSpecialty = (s: string | null) => {
    setSpecialty(s);
    // Keep only members who still qualify.
    const ok = new Set((radiologists ?? []).filter((r) => !s || r.specialties.includes(s)).map((r) => r.code));
    setMembers((m) => m.filter((c) => ok.has(c)));
  };
  const save = async () => {
    setErr(null);
    if (!code.trim() || !name.trim()) return setErr({ message: 'Enter a team code and name', issues: [] });
    try {
      const r = await api<{ code: string }>('/masters/teams', { method: 'PUT', body: { code: code.trim().toUpperCase(), name, specialty, members, active } });
      onDone(`Saved team ${r.code}. Link its rules below.`, r.code);
    } catch (e) {
      setErr({ message: (e as Error).message, issues: e instanceof ApiError ? e.issues : [] });
    }
  };
  return (
    <div className="panel">
      <h3 style={{ marginTop: 0 }}>{initial ? `Edit team ${String(initial.code)}` : 'Create a team'}</h3>
      <div className="row">
        <label>
          Team code
          <input disabled={!!initial} value={code} placeholder="for example MSK" onChange={(e) => setCode(e.target.value.toUpperCase())} />
        </label>
        <label>
          Team name
          <input value={name} placeholder="for example Musculoskeletal" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Specialty
          <Pick source="specialties" value={specialty} onChange={chooseSpecialty} empty="— any specialty —" />
        </label>
        <label style={{ flexDirection: 'row', alignItems: 'center', gap: '0.4rem' }}>
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
          Active
        </label>
      </div>
      <h4 style={{ marginBottom: '0.3rem' }}>
        Radiologists {specialty ? `with ${specialty}` : ''} <span className="muted small">({members.length} chosen)</span>
      </h4>
      {!eligible.length ? (
        <p className="muted small">No active radiologists {specialty ? `have ${specialty}` : 'yet'}. Add the specialty to radiologists on the Radiologists tab.</p>
      ) : (
        <div className="chips">
          {eligible.map((r) => (
            <label key={r.code} className={`chip ${members.includes(r.code) ? 'on' : ''}`}>
              <input
                type="checkbox"
                checked={members.includes(r.code)}
                onChange={() => setMembers((m) => (m.includes(r.code) ? m.filter((x) => x !== r.code) : [...m, r.code]))}
              />
              {r.fullName} <span className="muted small">· {r.code}{r.grade ? ` · ${r.grade.toLowerCase()}` : ''}</span>
            </label>
          ))}
        </div>
      )}
      <div className="row" style={{ marginTop: '0.4rem' }}>
        <button className="secondary" onClick={() => setMembers(eligible.map((r) => r.code))} disabled={!eligible.length}>
          Choose all
        </button>
        <button className="secondary" onClick={() => setMembers([])} disabled={!members.length}>
          Clear
        </button>
      </div>
      {err && <ErrorBox error={err.message} issues={err.issues} />}
      <div className="row" style={{ marginTop: '0.8rem' }}>
        <button onClick={save}>{initial ? 'Save team' : 'Create team'}</button>
        <button className="secondary" onClick={() => onDone()}>
          Cancel
        </button>
      </div>
    </div>
  );
}

interface TeamRulesView {
  team: { code: string; name: string; specialty: string | null };
  publishedVersion: number | null;
  routing: {
    id: string;
    name: string;
    priority: number;
    teamCode: string;
    teamSpecialty: string | null;
    extraTeamCodes: string[];
    radiologistCodes: string[];
    linked: boolean;
    related: boolean;
  }[];
  exclusions: { id: string; name: string; reasonCode: string }[];
  waiting: { id: string; version: number; status: string; note: string | null }[];
}

/** The rules for one team: choose routing rules to send work here, with a priority, as a draft for approval. */
function TeamRules({ code, onClose }: { code: string; onClose: () => void }) {
  const { data, error, reload } = useResource<TeamRulesView>(`/rules/teams/${code}`);
  const can = useCan();
  const [chosen, setChosen] = useState<Record<string, number>>({});
  const [err, setErr] = useState<{ message: string; issues: string[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <p className="muted">Loading rules…</p>;
  const ordered = [...data.routing].sort((a, b) => Number(b.linked) - Number(a.linked) || Number(b.related) - Number(a.related) || a.priority - b.priority);
  const send = async (submit: boolean) => {
    setErr(null);
    try {
      const links = Object.entries(chosen).map(([ruleId, priority]) => ({ ruleId, priority }));
      const r = await api<{ version: number; status: string }>(`/rules/teams/${code}/link`, { method: 'POST', body: { links, submit } });
      setChosen({});
      setNotice(
        submit
          ? `Rule set version ${r.version} is waiting for approval. A rule approver (someone other than you) publishes it on the Rules page.`
          : `Draft version ${r.version} saved. Submit it for approval on the Rules page.`,
      );
      reload();
    } catch (e) {
      setErr({ message: (e as Error).message, issues: e instanceof ApiError ? e.issues : [] });
    }
  };
  return (
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}>
          Rules for {data.team.name} ({data.team.code}){data.team.specialty ? ` · ${data.team.specialty}` : ''}
        </h3>
        <button className="secondary" onClick={onClose}>
          Close
        </button>
      </div>
      <p className="muted small">
        From the published rule set{data.publishedVersion ? ` (version ${data.publishedVersion})` : ''}. Tick a routing rule and give it a priority to send its
        studies to this team. Lower numbers are checked first, and each priority can be used once. Changes become a new rule set version that someone else
        must approve.
      </p>
      {notice && <div className="notice">{notice}</div>}
      {data.waiting.length > 0 && (
        <div className="notice">
          Waiting for this team:{' '}
          {data.waiting.map((w) => `version ${w.version} (${w.status === 'submitted' ? 'waiting for approval' : 'draft'})`).join(', ')}
        </div>
      )}
      {data.exclusions.length > 0 && (
        <>
          <h4 style={{ marginBottom: '0.3rem' }}>Exclusion rules that use {data.team.specialty}</h4>
          <ul className="small">
            {data.exclusions.map((x) => (
              <li key={x.id}>
                {x.name} <code>{x.reasonCode}</code>
              </li>
            ))}
          </ul>
        </>
      )}
      <h4 style={{ marginBottom: '0.3rem' }}>Routing rules</h4>
      {!ordered.length ? (
        <p className="muted small">There are no routing rules yet. Add one on the Rules page.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Send to this team</th>
              <th>Rule</th>
              <th>Sends to now</th>
              <th>Priority now</th>
              <th>New priority</th>
            </tr>
          </thead>
          <tbody>
            {ordered.map((r) => {
              const on = chosen[r.id] !== undefined;
              return (
                <tr key={r.id}>
                  <td>
                    {r.linked ? (
                      <span className="badge good">Linked</span>
                    ) : (
                      <input
                        type="checkbox"
                        aria-label={`Link ${r.name}`}
                        disabled={!can('rules.author')}
                        checked={on}
                        onChange={() =>
                          setChosen((c) => {
                            const next = { ...c };
                            if (on) delete next[r.id];
                            else next[r.id] = r.priority;
                            return next;
                          })
                        }
                      />
                    )}
                  </td>
                  <td>
                    {r.name} {r.related && <span className="badge">Same specialty</span>}
                  </td>
                  <td className="small">
                    {[r.teamCode, ...r.extraTeamCodes].join(', ')}
                    {r.radiologistCodes.length > 0 && ` + ${r.radiologistCodes.join(', ')}`}
                    {r.teamSpecialty && <span className="muted"> · {r.teamSpecialty}</span>}
                  </td>
                  <td>{r.priority}</td>
                  <td>
                    {on && (
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        style={{ width: '6rem' }}
                        value={chosen[r.id]}
                        onChange={(e) => setChosen((c) => ({ ...c, [r.id]: Number(e.target.value) }))}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <p className="muted small">Priorities in use: {data.routing.map((r) => `${r.priority} (${r.name})`).join(', ') || 'none'}</p>
      {err && <ErrorBox error={err.message} issues={err.issues} />}
      {can('rules.author') ? (
        <div className="row">
          <button disabled={!Object.keys(chosen).length} onClick={() => send(true)}>
            Send for approval
          </button>
          <button className="secondary" disabled={!Object.keys(chosen).length} onClick={() => send(false)}>
            Save as draft
          </button>
        </div>
      ) : (
        <p className="muted small">You need the rule author role to change rules.</p>
      )}
    </div>
  );
}

export function Masters() {
  const [kind, setKind] = useState('hospitals');
  const { data, error, reload } = useResource<Rec[]>(`/masters/${kind}`);
  const can = useCan();
  const [editing, setEditing] = useState<Rec | null | 'new'>(null);
  const [teamRules, setTeamRules] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const spec = KINDS[kind];
  const done = (msg?: string, teamCode?: string) => {
    setEditing(null);
    if (msg) setNotice(msg);
    if (teamCode) setTeamRules(teamCode);
    reload();
  };
  const rotate = async (code: string) => {
    if (!window.confirm(`Issue a new key for ${code}? The current key stops working straight away.`)) return;
    try {
      const r = await api<{ apiKey: string }>(`/masters/partners/${code}/rotate-key`, { method: 'POST' });
      setNotice(`New key for ${code} (copy it now, it is not shown again): ${r.apiKey}`);
    } catch (e) {
      setNotice((e as Error).message);
    }
  };
  const editor =
    editing &&
    (kind === 'teams' ? (
      <TeamForm key={editing === 'new' ? 'new' : String(editing.code)} initial={editing === 'new' ? null : editing} onDone={done} />
    ) : (
      <Form key={editing === 'new' ? 'new' : String(editing.code)} kind={kind} initial={editing === 'new' ? null : editing} onDone={done} />
    ));
  return (
    <>
      <h1>Masters</h1>
      <div className="tabs">
        {Object.entries(KINDS).map(([k, v]) => (
          <button key={k} className={k === kind ? 'active' : ''} onClick={() => (setKind(k), setEditing(null), setNotice(null), setTeamRules(null))}>
            {v.title}
          </button>
        ))}
      </div>
      {notice && <div className="notice" style={{ wordBreak: 'break-all' }}>{notice}</div>}
      <ErrorBox error={error} />
      {editor}
      {kind === 'teams' && teamRules && !editing && <TeamRules key={teamRules} code={teamRules} onClose={() => setTeamRules(null)} />}
      {can('masters.manage') && !editing && (
        <button style={{ marginBottom: '0.6rem' }} onClick={() => setEditing('new')}>
          {kind === 'teams' ? 'Create team' : 'Add'}
        </button>
      )}
      <table>
        <thead>
          <tr>
            {spec.fields.map((f) => (
              <th key={f.key}>{f.label}</th>
            ))}
            <th />
          </tr>
        </thead>
        <tbody>
          {data?.map((r) => (
            <tr key={`${String(r.hospitalCode ?? '')}${String(r.code)}`}>
              {spec.fields.map((f) => (
                <td key={f.key}>{cell(r[f.key])}</td>
              ))}
              <td>
                <div className="row">
                  {can('masters.manage') && (
                    <button className="secondary" onClick={() => (setEditing(r), setTeamRules(null))}>
                      Edit
                    </button>
                  )}
                  {kind === 'teams' && (
                    <button className="secondary" onClick={() => (setEditing(null), setTeamRules(String(r.code)))}>
                      Rules
                    </button>
                  )}
                  {can('masters.manage') && kind === 'partners' && r.direction === 'inbound' && (
                    <button className="secondary" onClick={() => rotate(String(r.code))}>
                      New key
                    </button>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
