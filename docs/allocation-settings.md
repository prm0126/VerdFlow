# Where allocation is defined

| You want | Where | Setting |
|---|---|---|
| CT goes to radiologists who do MSK | **Rules** → routing rule | `If study.modality is CT → team MSK` (lower priority number wins) |
| …and never to someone without the MSK specialty | **Rules** → exclusion | `study.modality is CT` and not `radiologist.specialties includes MSK` |
| Who is in MSK and who has the specialty | **Masters → Teams** (MSK) and **Masters → Radiologists** (Teams, Specialties) | |
| The schedule is respected | **Rota** → shifts | No shift now = `NO_SHIFT`, no new work (`ROTA_REQUIRED=true`) |
| Breaks are respected | **Rota** → "Add leave, a planned break…" (planned), or **Availability** → Start/End break (now) | During a break = `ON_BREAK`, no new work |
| Whoever clocked in first gets the work first | **Rules** → Choosing the radiologist → "whoever clocked in first this shift" | Clock-in = first workstation heartbeat of the session, or the radiologist's own VerdFlow sign-in, whichever is earlier; only counts for the current shift; cleared when they go offline |
| Same patient, same specialty → same doctor | **Rules** → Choosing the radiologist → "the same patient and specialty (team)" | Within `CONTINUITY_WINDOW_HOURS` (default 24) |

Order used for every study, after the hard checks (shift, break, leave, status, presence, privileges,
hospital, capacity, exclusions): **same patient first → then earliest clock-in (or least loaded) →
then least loaded → then code.** The same patient's doctor is only preferred while they are eligible;
on a break or at capacity, the next person gets it and the trace says why.

Capacity is what spreads work when ranking by clock-in: the first person in gets studies until they
reach their work-unit capacity (Availability page), then the next.

Every decision's trace (study page → "Why this radiologist") shows the order used, each candidate's
load and clock-in time, and the reason anyone was excluded.

`pnpm db:seed` adds an MSK team and specialties to the demo data and submits an example rule set
("Example: CT to MSK radiologists…") for approval. Approve it as `approver@verdflow.local` on the Rules page.
Its CT rule (priority 5) is ahead of "CT head → Neuro" (priority 10); give CT head a lower number than 5
if head CTs should still go to neuroradiology.

## Masters, teams and smart allocation

**Masters → Specialties** and **Masters → Body parts** hold the lists everything else picks from.
On **Masters → Radiologists**, tick a radiologist's specialties, the body parts they report, their
modalities, hospitals and teams. Each **test** (Masters → Tests) has a modality and a body part, and each
**room** picks its modalities from the Modalities master.

**Masters → Teams → Create team**: enter the code and name, choose a specialty, and tick the radiologists
who have it (only they are offered, and the API refuses anyone without it). After saving, the team's
**Rules** panel lists the routing rules (rules for teams with the same specialty first) and the exclusion
rules that use the specialty. Tick a rule, give it a priority, and send it for approval: it becomes a new
rule set version that someone else approves.

**Rules**: every condition is a dropdown (hospital, modality, test, priority, visit type, body part, room;
for exclusions also radiologist, grade, specialty and the body parts they report). "Is one of" gives tick
boxes. A routing rule can send work to several teams (the first is the main team, used for "same patient
and specialty") and to named radiologists. Each rule shows the rules checked before and after it.

**Smart allocation** (inside each routing rule): the order used to choose between radiologists who passed
every check: same patient → same radiologist, named radiologists first, main team first, whoever clocked
in first, least loaded. The checks always come first and cannot be turned off: on a reporting shift, not
on a break, leave or training, signed in with a recent heartbeat and status Ready, has capacity, may report
the modality and hospital, not excluded. A rule without its own order uses "Choosing the radiologist".

**Rota**: each shift has duties: reporting, vetting, peer review (tick one or more). Only reporting shifts
receive new studies. Peer reviews go first to radiologists rostered for peer review that day. The Vetting
page shows who is on vetting duty now.

### Smart allocation steps that learn from history

- **Quickest expected report**: expected minutes until the final report, worked out as the radiologist's
  current queue (work units in hand × their minutes per unit) plus their usual time for this test.
  Uses their own last 30 days when they have at least 3 finished reports; otherwise their usual pace,
  then the team's figures, then a standard 20 minutes per work unit.
- **Fair share**: the fewest work units given to them today (declined work does not count).
- **Has the main team's specialty** and **Reports this body part**: experts first, others still eligible.

The study page shows, for every radiologist, the expected report time (and what it was based on), the
work they have had today, and which preferences they matched. The demo "Everything else" rule uses:
same patient → quickest expected report → fair share → least loaded.
