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
