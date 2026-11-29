# Phase 19B — reporting policies

Status (2026-11-29): the policies below are decided by the owner unless a section says "pending". Current state
authority: CLAUDE.md §2.

This file records the POLICY. How each is built is in the code it names.

## 1. What a report audit entry records (owner, 2026-11-29)

> "Audit entries: no filter values, ever. Record that a filter was used and its type or field, with actor, company,
> report, time and request id; never the value, free text, or an account or customer identifier."

An entry is written for each act on a report: a saved report created, changed, shared or archived; a schedule made or
ended; each run, on screen or scheduled; each open of a delivered copy.

| An entry records | An entry never records |
| --- | --- |
| The actor (taken from the database connection, never from the writer) | The value a filter was set to |
| The company of the request | An account's, customer's or supplier's identifier chosen in a filter |
| The report: the dataset's name, and a saved report's id | Free text: a saved report's name, a search term, a note |
| The act, and the database's own time and order | Anything a row of the report holds: a name, a number, an amount |
| The request's id (a scheduled run: `scheduled-run:<run id>`) | |
| WHICH filters were used, by field name (for example `account_id`) | |
| The column names asked for, the grouping column, the sort column | |
| The report's period: its kind and its start and end dates | |
| Counts: rows served, the page, how many copies were delivered | |
| The paths withheld from the reader's role | |
| For a schedule and its runs: the members it names, by member id, and each one's outcome | |

- **The period's dates are recorded.** They say which period a report covered. They are not a value taken from a
  row and they name no account or party. If the owner wants them left out as well, that is a one-line change in each
  writer; entries already written cannot be changed.
- **A member id is the actor's or a recipient's identity**, which the trail exists to record. It is not an account or
  customer identifier.
- A refused act writes no entry here. Refusals have their own record.
- An entry cannot be changed or removed by any role. The same request cannot record the same act twice.

Where it lives: `apps/api/src/services/reporting/reportAudit.service.ts` and its callers. Held by
`apps/api/src/tests/s7-report-audit.test.ts` ("a filter is recorded by its field, never its value").

## 2. Retention — three separate policies, all PENDING (owner, 2026-11-29)

> "Retention: document three separate policies, all pending, none applied: delivered copies (90 days proposed),
> backups, and the audit trail. Implement no deletion."

Each is open until the privacy adviser answers B3 (design v4 §9). Each is decided on its own: an answer for one says
nothing about the others. No deletion was built for this record.

### 2.1 Delivered copies of a scheduled report — PENDING: 90 days proposed

| | |
| --- | --- |
| What it is | One stored copy per recipient of each scheduled run (`report_deliveries`) |
| Proposed period | 90 days from delivery (`REPORT_DELIVERY_RETENTION_DAYS_PROPOSED`) |
| What the code does today | At creation the copy's expiry is set 90 days ahead. At expiry a job clears its content and keeps a tombstone (id, report, recipient, created, expired, hash). An expired copy opens as "This delivery expired on {date}" and shows no data. |
| Why it runs although the period is pending | The clearing is decision D7 (approved 2026-11-21): a stored copy's content is deleted at expiry. Only the period is a proposal. Owner, 2026-11-29: keep D7 as built, and record that it runs with the proposed 90 days until B3 is answered. |
| What has been cleared so far | Nothing. Checked 2026-11-29: sl_e2e, sl_test and dev54322 hold no delivered copy at all; copies exist only in disposable test databases. |
| What would change it | B3's answer. A different period is a one-constant change for new copies; copies already stored keep the expiry set at their creation unless a migration moves it. |

### 2.2 Backups — PENDING: no period proposed

| | |
| --- | --- |
| What exists | No production backups: nothing is deployed and no hosted database exists. The local backups taken before each environment rollout (`pg_dump` files in the evidence folders) are kept on one machine with no end date. |
| What the code does | Nothing. No backup is made, kept or removed by the platform. |
| The open conflict | A backup holds every stored copy's content as it was. A copy cleared at 90 days therefore lives on in any backup kept longer. Design v4 §9 says the store is "never in a backup kept longer than its retention", and the adviser's recorded answer on destruction says all copies go, backups included (Implementing Regulation Art. 8(2)(c); `advisor-questions.md`). Neither is met by keeping the rollout backups with no end date. |
| What would change it | B3's answer on backup retention, and a hosting decision (C6). Until then the rollout backups are kept, and none is deleted. |

### 2.3 The audit trail — PENDING: no period proposed

| | |
| --- | --- |
| What it is | `audit_logs` and `security_audit_logs`, the report entries of §1 included |
| What the code does | Keeps every entry with no end date. The database refuses every role an UPDATE or a DELETE (0132); no job removes entries. |
| What an entry holds | No field's value (§1), but the actor and the request's IP address, the report entries included. An IP address is personal data (advisor-questions B3). |
| What would change it | B3's answer on how long an audit trail is kept and what may be removed from it. A period would need a design: the trail is append-only by construction. |
