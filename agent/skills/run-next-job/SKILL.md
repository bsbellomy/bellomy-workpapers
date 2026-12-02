---
name: run-next-job
description: Claim and run the next queued Bellomy Workpapers job on this box - a document request (tax-preprep), a CUT of the intake files (tax-tearsheet, cut half), a tax prep guide (tax-tearsheet, guide half), or a return prep (ultratax-robot / UltraTax RPA). Use when Billy says run the next job, run the job queue, drain the queue, or start the job someone queued from Workpapers. Must run in the DESKTOP app so computer-use is available for the RPA.
---

# Run the next Workpapers job

Jobs are queued from the football button in the Workpapers app (any firm machine) and
run **here, on the dev box**, inside this desktop Claude Code session - because the
return-prep RPA drives UltraTax with the **computer-use tools**, which only exist in the
desktop app. This skill claims the next job and runs it under Billy's oversight.

Job CLI (keeps the queue secret in one place):
`D:\Projects\bellomy-workpapers\agent\job-cli.mjs` - commands `list`, `claim`, `status <id> <state> [note]`.

## Steps

### 1. Claim the next job — ALWAYS WITH `--only`

```
node D:\Projects\bellomy-workpapers\agent\job-cli.mjs claim --only <this box's set>
```

| Box | Set | Why |
|---|---|---|
| **cvadserver** | `--only return` plus whatever else it is told to take | the only box that touches UltraTax |
| **any second box** | `--only cut,guide` | no AVD, so safe to run in parallel |

⛔ **Never a bare `claim`.** It takes the oldest queued job of ANY type. On a second box that
means it can take a **`return`** — and Thomson Virtual Office allows **ONE connection
firm-wide**, so opening the Windows App there evicts whoever is mid-keying (ultratax-robot
RULES §8e). It can also take a **`request`**, which publishes a client-facing worksheet link
and must be started by a human. `--only` gives each box a **disjoint** set, which is what
makes two boxes orderable at all; the queue itself does not enforce any of this.

This returns `{ ok, job }`. Read the response before acting on it:

- **`job` is `null`** — nothing queued that this box may run. Tell Billy and stop. A `request`
  or a `return` may still be sitting there, so name it rather than reporting "queue empty".
- **`"lost": true`** — another agent won a concurrent claim; exit code is 1. **Do not run it
  and do not retry past it.** The claim is not atomic (the Worker read-modify-writes one KV
  key with no compare-and-swap), so this is the designed outcome, not a transient error. Say
  who won and stop.
- **`"verified": "unchecked"`** — the claim stands but could not be confirmed, because the
  verifying read can be edge-cached. Proceed, and say so when you announce the job.

Claiming already flips the job to `running` on the queue, so the Workpapers badge updates.
That is why **nothing** may happen before the claim succeeds: a claim on a box that cannot
finish the work strands the job in-flight.

Read these fields off the claimed job: `id`, `process`, `client`, `year`, `path`, `prompt`, `requester`.

**Then ARM THE STOP HOOK - not optional, not conditional.** Write the job identity into
**this session's own** sentinel, so the turn cannot end while the job is in flight:

```bash
printf '%s\n' "<process> job <id> - <client> <year> - claimed <today>" > "$USERPROFILE/.claude/active-jobs/<session-id>"
```

**`<session-id>` is YOUR session's id, and you always know it** - it is the last directory
component of your scratchpad path, and the basename of your transcript `.jsonl`. Use that
exact string; do not invent one and do not reuse another session's.

Why one file per session: the sentinel lives outside any repo so a job that changes working
directory in step 3 keeps it, **but it is named for the session so it affects only this
one**. The first version used a single global `~/.claude/KEEP-GOING` and it blocked every
other session on the box mid-job (Billy, 2026-10-08). A stale global file is now ignored
entirely. Hook and kill switch: `~/.claude/hooks/keep-going.py` and
`~/.claude/active-jobs/<session-id>`.

### 2. Announce it
Tell Billy in one line what you're about to run, e.g.
`Running return prep for Cluck, Robert (2025) - queued by billy@LAPTOP.`

### 3. Move to the job's home repo
The process skills live in specific repos, so switch this session's working directory:

| process | repo | skill the prompt will name |
|---------|------|----------------------------|
| `request` | `D:\Projects\request-builder` | `tax-preprep` |
| `cut` | `D:\Projects\taxguide-builder` | `tax-tearsheet` (its CUT half) |
| `guide` | `D:\Projects\taxguide-builder` | `tax-tearsheet` (its GUIDE half) |
| `return` | `D:\Projects\taxguide-builder` | `ultratax-robot` |

Use the change-directory capability (`change_directory`) to set the working directory to that
repo so its project skills load. If that tool isn't available, ask Billy to reopen this
session in that repo and re-run the skill - or, as a fallback, read the named skill's
`SKILL.md` directly from the repo and follow it by hand.

### 4. Do the job
Follow the claimed job's `prompt` verbatim - it already names the client, tax year, T: folder
path, and which skill to follow. Load and obey that skill end to end:

- **request** -> the `tax-preprep` skill: review what's on hand, produce PRE-PREP.md + the hosted
  worksheet, publish the upload request.
- **cut** -> the `tax-tearsheet` skill, **CUT half only** (its pipeline steps 1-3b): read every
  page, split one file per unique tax document, write `page_ledger.json`, `intake_figures.json`
  and `INTAKE-NOTES.md`, pass `audit_intake.py --phase 1`, upload the split set, archive the
  originals. **Then STOP — do not build the guide.** The Worker queues the guide automatically
  when this job reports `done`.
- **guide** -> the `tax-tearsheet` skill, **GUIDE half**: build the data-entry tearsheet. Take only
  the document *inventory* from the cut and **RE-READ every figure you publish at 300-400 DPI**.
  Taking a figure from the cut's ledger collapses two independent reads into one and makes the
  guide's own cross-foots meaningless - see `taxguide-builder\ORIENTATION.md` section 1.
- **return** -> the `ultratax-robot` skill: **read its `RULES.md` FIRST**, back up the client, then
  drive UltraTax with the computer-use tools. This is the one that needs the desktop app.

**Billy, 2026-10-30: cut and guide are two INDEPENDENT processes, not two phases of one job.**
If you were handed a `cut`, you are not building a guide in this session, however convenient it
looks to carry on while the pages are fresh.

Resolve the client's TaxFlowID yourself (taxdome-api / the repo's `clients` folder) - the job
carries only the client *name* and T: path.

### 5. Oversight
Billy is watching. Honor each skill's own confirmation gates (e.g. ultratax-robot's backup +
"confirm the target client ID" steps). Don't fire irreversible actions without them.

### 6. Report status
- Finished cleanly:
  ```
  node D:\Projects\bellomy-workpapers\agent\job-cli.mjs status <id> done "<one-line result>"
  ```
- Aborted or failed:
  ```
  node D:\Projects\bellomy-workpapers\agent\job-cli.mjs status <id> error "<why>"
  ```

**Then DISARM the Stop hook - the same command on either path**, because a status of `error` is
also a finished attempt and the session must be free to take the next job:

```bash
rm -f "$USERPROFILE/.claude/active-jobs/<session-id>" "$USERPROFILE/.claude/active-jobs/.<session-id>.count"
```

Disarm **after** the status call, never before: the sentinel has to outlive the last real step of
the job. If a job is genuinely blocked on something only Billy can supply, report the blocker to
the queue with `error`, then disarm - a blocked job is not a reason to sit in a blocked turn.

### 7. Next one
Offer to drain the queue: run `list` to show what's left, and re-invoke this skill for the next
job. Run **one at a time** - never start a second job while one is in progress.

## Automatic mode (dispatcher loop)

This skill is the body of the always-on dispatcher. Rather than typing "run the next job", keep
one desktop Code session on the box running it in a loop so the queue drains on its own:

```
/loop Claim and run the next queued Bellomy Workpapers job with the run-next-job skill; if the queue is empty this cycle, just wait. One job at a time. Keep the box awake while looping.
```

Each cycle claims at most one job; a long RPA run simply holds the loop until it finishes, so jobs
never overlap. Keep that dispatcher session open with keep-awake on. When the queue is empty the
cycle does nothing and waits for the next poll. (Computer-use only exists inside a desktop session
and no script can spawn one, so this kept-open loop is what makes pickup automatic.)

---

## TWO COPIES OF THIS FILE EXIST AND THEY MUST STAY IDENTICAL

| path | role |
|---|---|
| `C:\Users\<you>\.claude\skills\run-next-job\SKILL.md` | the copy that **LOADS**, and the one `Export-Knowledge.ps1` carries to the other box as `user-skills` |
| `D:\Projects\bellomy-workpapers\agent\skills\run-next-job\SKILL.md` | the copy that lives in the repo and gets **installed** onto a new box |

**Edit one and you have changed nothing on the other.** On 2026-11-16 they were written twelve
seconds apart and diverged, and because each gained something the other never got, **neither copy
was right for two weeks**:

- the loading copy lost the whole `cut` process - the repo/skill table, the CUT and GUIDE bullets,
  the rule that the guide takes only the document *inventory* and **RE-READS every figure at
  300-400 DPI**, and Billy's 2026-10-30 *"cut and guide are two INDEPENDENT processes, not two
  phases of one job"*. That is the rule CLAUDE.md and ORIENTATION section 1 are built around, and
  it is the one that stops a guide from cross-footing against its own extraction.
- the repo copy lost the sentinel **arm** and **disarm** steps, so a box installed from the repo
  would run jobs with no stop hook at all.

Found 2026-12-01 and merged to the union. **After any edit, copy the file to the other path and confirm the two match** - do not
eyeball them, and do NOT compare raw bytes. Compare with **line endings normalised**:

```bash
diff <(tr -d '\r' < "$USERPROFILE/.claude/skills/run-next-job/SKILL.md") \
     <(tr -d '\r' < "D:/Projects/bellomy-workpapers/agent/skills/run-next-job/SKILL.md")
```

A plain `md5sum` disagrees on a freshly-cloned box even when the content is identical:
`bellomy-workpapers` sets `core.autocrlf=true` and has no `.gitattributes`, so git stores the
blob LF and writes **CRLF** on checkout, while the `~\.claude\skills` copy stays LF. Same file,
different bytes - and a new box is exactly the case this guard exists for.
