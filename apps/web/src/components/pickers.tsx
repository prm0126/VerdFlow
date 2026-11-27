import { GRADES, PRIORITIES, VISIT_TYPES } from '@vf/shared';
import { useResource } from '../hooks';

/** Where a dropdown gets its choices: a master list, or a fixed list. */
export type OptionSource =
  | 'hospitals'
  | 'rooms'
  | 'modalities'
  | 'services'
  | 'specialties'
  | 'body-parts'
  | 'teams'
  | 'radiologists'
  | 'employees'
  | 'partners'
  | 'priorities'
  | 'visit-types'
  | 'grades';

export interface Option {
  value: string;
  label: string;
}

const FIXED: Partial<Record<OptionSource, Option[]>> = {
  priorities: PRIORITIES.map((p) => ({ value: p, label: p.charAt(0) + p.slice(1).toLowerCase() })),
  'visit-types': VISIT_TYPES.map((v) => ({ value: v, label: v.charAt(0) + v.slice(1).toLowerCase() })),
  grades: GRADES.map((g) => ({ value: g, label: g.charAt(0) + g.slice(1).toLowerCase() })),
};

type Rec = Record<string, unknown>;

/** Active records of a master as choices, or a fixed list. */
export function useOptions(source: OptionSource): { options: Option[]; loading: boolean } {
  const fixed = FIXED[source];
  const { data, loading } = useResource<Rec[]>(fixed ? null : `/masters/${source}`);
  if (fixed) return { options: fixed, loading: false };
  const options = (data ?? [])
    .filter((r) => r.active !== false)
    .map((r) => {
      const value = String(r.code);
      const name = String(r.name ?? r.fullName ?? '');
      const where = source === 'rooms' ? ` (${String(r.hospitalCode)})` : '';
      return { value, label: name && name !== value ? `${name}${where} · ${value}` : `${value}${where}` };
    });
  return { options, loading };
}

/** Tick boxes for choosing several values. Values no longer in the master stay visible so they can be removed. */
export function MultiPick({
  source,
  value,
  onChange,
  only,
  disabled,
}: {
  source: OptionSource;
  value: string[];
  onChange: (v: string[]) => void;
  /** Limit the choices, for example to radiologists with a specialty. */
  only?: (o: Option) => boolean;
  disabled?: boolean;
}) {
  const { options, loading } = useOptions(source);
  const shown = only ? options.filter(only) : options;
  const stale = value.filter((v) => !options.some((o) => o.value === v));
  const toggle = (v: string) => onChange(value.includes(v) ? value.filter((x) => x !== v) : [...value, v]);
  if (loading) return <span className="muted small">Loading…</span>;
  if (!shown.length && !stale.length) return <span className="muted small">None yet. Add them in Masters first.</span>;
  return (
    <div className="chips">
      {shown.map((o) => (
        <label key={`${o.value}|${o.label}`} className={`chip ${value.includes(o.value) ? 'on' : ''}`}>
          <input type="checkbox" disabled={disabled} checked={value.includes(o.value)} onChange={() => toggle(o.value)} />
          {o.label}
        </label>
      ))}
      {stale.map((v) => (
        <label key={v} className="chip on stale" title="Not in the master any more">
          <input type="checkbox" disabled={disabled} checked onChange={() => toggle(v)} />
          {v} (not in master)
        </label>
      ))}
    </div>
  );
}

/** A dropdown for one value. */
export function Pick({
  source,
  value,
  onChange,
  empty = '— none —',
  disabled,
}: {
  source: OptionSource;
  value: string | null | undefined;
  onChange: (v: string | null) => void;
  /** Label for "no value"; pass null to require a choice. */
  empty?: string | null;
  disabled?: boolean;
}) {
  const { options } = useOptions(source);
  const current = value ?? '';
  return (
    <select disabled={disabled} value={current} onChange={(e) => onChange(e.target.value || null)}>
      {(empty !== null || !current) && <option value="">{empty ?? 'Choose…'}</option>}
      {current && !options.some((o) => o.value === current) && <option value={current}>{current} (not in master)</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}
