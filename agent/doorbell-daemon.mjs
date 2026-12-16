// Bellomy Workpapers — job doorbell daemon
//
// Runs as a Windows service (see scripts/install-doorbell-service.ps1) so job
// pickup does not depend on a Claude session being open. It holds the Worker's
// WebSocket doorbell and dispatches what it is allowed to dispatch.
//
// WHY A DAEMON AT ALL
// The desktop session used to be the only thing holding the socket. When it
// restarted, nothing was listening, and a job sat queued until the agent's
// fallback poll woke up — that is what cost a real job 10.8 minutes. A service
// survives restarts, reboots and crashes; NSSM restarts it if it dies.
//
// WHAT IT MAY RUN (Billy, 2026-10-01; `cut` added 2026-10-30)
//   guide    -> run headless, end to end. The deliverable is an INTERNAL
//               preparer document, so a bad one costs review time, not client
//               trust.
//   cut      -> run headless, end to end, INCLUDING the TaxDome upload and the
//               archive of the originals into Private/<year>. Billy decided this
//               explicitly on 2026-10-30 after being shown that it differs from
//               `guide`: a cut writes into the client's own `Client uploaded
//               documents/<year>` folder and MOVES their originals, so unlike a
//               guide it IS client-visible. He wanted pickup within seconds and
//               accepted that. The mitigations are the phase-1 gate (which must
//               exit 0 before the upload) and the fact that the archive MOVES
//               documents rather than deleting them, keeping their TaxDome id,
//               upload timestamp and creator.
//               A finished cut makes the Worker queue the matching `guide`.
//   request  -> NEVER run unattended. It publishes a client-facing worksheet
//               link. Leave it queued and say so; a human starts it.
//   return   -> NEVER run headless. The UltraTax RPA needs computer-use, which
//               only exists inside a desktop Claude session.
//
// WHICH of those this daemon actually takes is PER MACHINE - config.local.json
// { "autoRun": [...] } or BW_AUTO_RUN - so two machines get disjoint sets instead
// of racing for the same head of the queue. Billy's split, 2026-11-16: cvadserver
// takes `cut`, the second box takes `guide`, which rides the cut -> guide chain
// above so they pipeline on different clients. Unconfigured means 'cut,guide',
// i.e. today's behaviour, so a SECOND machine must set its own.
//
// ONE JOB AT A TIME is now PER AGENT, not global (was: global until 2026-11-16,
// which silently serialised the two machines). Still global, on purpose:
//   - a job this agent already owns, so a restart cannot double-run one
//   - ANY `return` job anywhere, because Virtual Office allows one connection
//     firm-wide and keying is the delicate, expensive one

import { readFileSync, appendFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const CFG = JSON.parse(readFileSync(join(HERE, 'config.local.json'), 'utf8'))

const BASE = (process.env.BW_WORKER_URL || CFG.workerUrl || 'https://share.bellomycpa.com').replace(/\/$/, '')
const SECRET = process.env.BW_UPLOAD_SECRET || CFG.uploadSecret
const WS_URL = BASE.replace(/^http/, 'ws') + '/job-events'
const CLAUDE = process.env.BW_CLAUDE_BIN || CFG.claudeBin || 'claude'

const PING_MS = 25000        // the edge drops an idle socket; the DO answers "ping" with "pong"
const SWEEP_MS = 10 * 60e3   // backstop only, for a frame missed during a reconnect — NOT the mechanism
const BACKOFF = [1000, 2000, 5000, 10000, 20000, 30000]

// Which process types this daemon may run with nobody watching.
//
// PER MACHINE, from config.local.json { "autoRun": ["cut"] } or BW_AUTO_RUN=cut. It used to
// be hardcoded ['guide','cut'], which is fine with one machine and wrong with two: both
// daemons would draw from the same head of the same queue and ordering would come down to
// who asked first.
//
// Billy's split, 2026-11-16: cvadserver takes `cut`, the second box takes `guide`. That rides
// the chain the Worker already has - a finished `cut` queues the matching `guide` - so the
// boxes PIPELINE on different clients instead of racing for the same job.
//
// The default stays 'cut,guide' so an unconfigured machine behaves as before. That means a
// second machine MUST set its own autoRun; config.local.json is per-machine and gitignored
// (it holds the secret), so that is where it belongs. The set is logged at startup.
const AUTO_RUNNABLE = ['cut', 'guide']        // request and return are NEVER headless
const AUTO_RUN = new Set(
  String(process.env.BW_AUTO_RUN ||
         (Array.isArray(CFG.autoRun) ? CFG.autoRun.join(',') : CFG.autoRun) ||
         'cut,guide')
    .split(',').map(s => s.trim()).filter(Boolean)
)
for (const p of AUTO_RUN) {
  // Refuse to start rather than silently ignoring a bad value. An autoRun of ["guid"] would
  // otherwise leave a daemon that holds the socket, logs nothing unusual and runs nothing;
  // and an autoRun naming `request` or `return` must never be honoured at all - a request
  // publishes a client-facing link and a return needs computer-use, which does not exist
  // here.
  if (!AUTO_RUNNABLE.includes(p)) {
    // NOT log(): it closes over LOG, a const declared below this point, so calling it here
    // would throw a TDZ ReferenceError instead of printing why the daemon refused to start.
    process.stderr.write(
      `FATAL: autoRun contains "${p}". Only ${AUTO_RUNNABLE.join(' and ')} may run headless.\n`)
    process.exit(2)
  }
}

// config.local.json's `repos` has existed since this daemon was written and was read by
// NOTHING - REPO_FOR was hardcoded, so a machine whose checkouts live elsewhere would have
// been sent to a path that does not exist on it. Merging it over the defaults makes that key
// real. cvadserver's own config names the same paths as the defaults, so nothing moves here.
const REPO_FOR = {
  guide: 'D:\\Projects\\taxguide-builder',
  cut: 'D:\\Projects\\taxguide-builder',
  request: 'D:\\Projects\\request-builder',
  return: 'D:\\Projects\\taxguide-builder',
  ...(CFG.repos && typeof CFG.repos === 'object' && !Array.isArray(CFG.repos) ? CFG.repos : {}),
}

const LOG_DIR = join(REPO, 'logs')
try { mkdirSync(LOG_DIR, { recursive: true }) } catch {}
const LOG = join(LOG_DIR, 'doorbell.log')

function log(...parts) {
  const line = `${new Date().toISOString()}  ${parts.join(' ')}`
  try { appendFileSync(LOG, line + '\n') } catch {}
  process.stdout.write(line + '\n')
}

async function api(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${SECRET}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await r.text()
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 200)}`)
  try { return JSON.parse(text) } catch { return { ok: false, raw: text } }
}

const setStatus = (id, status, note) => api('POST', `/job/${id}/status`, { status, note })
const findJob = async id => ((await api('GET', '/jobs')).jobs || []).find(j => j.id === id) || null
const AGENT = `doorbell-daemon@${process.env.COMPUTERNAME || 'unknown'}`

// -- credential preflight ---------------------------------------------------
// A dead Claude CLI credential kills a headless run in about three seconds, and the job is
// burned to `error` on the way past: the daemon claims it, spawns claude, claude exits 1
// with "OAuth session expired and could not be refreshed", and the log says only that it
// failed. That is job Gu1IxXqsImRo (2026-12-16) and PNKLDg2T7ZJs (
// 2026-10-28) -- the same cause seven weeks apart, diagnosed from scratch both times.
//
// The OAuth refresh token EXPIRES (one lapsed 2026-11-25, three weeks before the job
// that tripped over it), so this is a certainty on a long-lived unattended box, not an edge
// case. Check BEFORE claiming, so a dead credential costs a log line and not a client's job.
const CRED = join(process.env.USERPROFILE || process.env.HOME || '', '.claude', '.credentials.json')

function credentialTrouble() {
  let c
  try {
    c = JSON.parse(readFileSync(CRED, 'utf8')).claudeAiOauth
  } catch (e) {
    return `cannot read ${CRED}: ${e.message}`
  }
  if (!c) return `no claudeAiOauth block in ${CRED} -- the CLI has never signed in as this account`
  if (!c.accessToken && !c.refreshToken) return 'both CLI tokens are EMPTY -- sign in again'
  const now = Date.now()
  if (c.refreshTokenExpiresAt && c.refreshTokenExpiresAt < now)
    return `the refresh token expired ${new Date(c.refreshTokenExpiresAt).toISOString()} -- nothing left to refresh with`
  if (!c.refreshToken && c.expiresAt && c.expiresAt < now)
    return `the access token expired ${new Date(c.expiresAt).toISOString()} and there is no refresh token`
  return null
}

// Warn while it can still be fixed calmly, rather than at the moment a job needs it.
function credentialWarning() {
  try {
    const c = JSON.parse(readFileSync(CRED, 'utf8')).claudeAiOauth
    const days = c && c.refreshTokenExpiresAt ? (c.refreshTokenExpiresAt - Date.now()) / 864e5 : null
    if (days !== null && days > 0 && days < 7) return `CLI refresh token expires in ${days.toFixed(1)} days`
  } catch {}
  return null
}

let credComplained = ''

function credentialBlocks(why) {
  const trouble = credentialTrouble()
  if (!trouble) {
    if (credComplained) {
      log('CLI credential is healthy again -- resuming auto-run')
      credComplained = ''
    }
    const warn = credentialWarning()
    if (warn) log('WARNING:', warn, '-- run `claude` once on this box to refresh it')
    return false
  }
  // Say it once per distinct cause, not on every 10-minute sweep.
  if (credComplained !== trouble) {
    credComplained = trouble
    log(`[${why}] AUTO-RUN PAUSED -- ${trouble}.`)
    log('  Jobs stay QUEUED and nothing is claimed until this is fixed. On this box, as the')
    log('  account the service runs as, run `claude` once interactively and finish sign-in.')
  }
  return true
}

// -- did it actually finish? ------------------------------------------------
// A headless run that exits 0 without reporting is NOT the same as one that crashed. See the
// header comment: the work may be complete and committed. Rather than trust the child or
// guess, ask the gate that already decides whether a cut is finished.
//
// The job carries the client's NAME and T: path, never the TaxFlow id, so the folder has to
// be found rather than looked up: exactly one clients/<ID>/<year> directory should have been
// written during the run. Exactly one, or we decline to judge.
function clientFolderTouched(repo, year, startedAt) {
  const root = join(repo, 'clients')
  let ids
  try { ids = readdirSync(root) } catch { return [] }
  const hits = []
  for (const id of ids) {
    const dir = join(root, id, String(year))
    try {
      if (!statSync(dir).isDirectory()) continue
      // the run wrote into it: the directory itself, or extracted/, moved after it started
      const stamps = [statSync(dir).mtimeMs]
      for (const sub of ['extracted', 'split']) {
        try { stamps.push(statSync(join(dir, sub)).mtimeMs) } catch {}
      }
      if (Math.max(...stamps) >= startedAt) hits.push({ id, dir })
    } catch {}
  }
  return hits
}

// Run the phase-appropriate gate. Returns {ok, detail}.
function gatePasses(repo, process_, rel) {
  const args = process_ === 'cut'
    ? ['tools/audit_intake.py', rel, '--phase', '1']
    : ['tools/audit_intake.py', rel]
  const r = spawnSync('python', ['-I', ...args], { cwd: repo, encoding: 'utf8', shell: true })
  const out = String((r.stdout || '') + (r.stderr || ''))
  const line = (out.split(/\r?\n/).filter(l => /^RESULT:/.test(l.trim())).pop() || '').trim()
  if (r.status !== 0) return { ok: false, detail: line || `gate exited ${r.status}` }
  if (process_ !== 'guide') return { ok: true, detail: line }
  // a guide must also satisfy the format gate before anyone calls it finished
  const g = spawnSync('python', ['-I', 'tools/audit_guide.py', rel],
                      { cwd: repo, encoding: 'utf8', shell: true })
  const gline = (String((g.stdout || '') + (g.stderr || '')).split(/\r?\n/)
                 .filter(l => /^RESULT:/.test(l.trim())).pop() || '').trim()
  return { ok: g.status === 0, detail: `${line}; ${gline}` }
}

// Decide a job whose run exited 0 but said nothing. Returns a {status, note}.
function judgeSilentRun(job, startedAt) {
  const repo = REPO_FOR[job.process] || REPO
  const year = job.year || new Date().getFullYear()
  const hits = clientFolderTouched(repo, year, startedAt)
  const stillSays = 'the run exited CLEANLY (0) without reporting. DO NOT simply requeue a cut: ' +
                    'if it finished, re-running it uploads the split set to the client a second time.'
  if (hits.length !== 1) {
    return {
      status: 'error',
      note: `${stillSays} Could not verify: ${hits.length} client folder(s) under ` +
            `${repo}\\clients matched the run window, so the gate was not run.`,
    }
  }
  const { id, dir } = hits[0]
  const rel = `clients/${id}/${year}`
  let verdict
  try { verdict = gatePasses(repo, job.process, rel) } catch (e) {
    return { status: 'error', note: `${stillSays} Gate could not be run on ${rel}: ${e.message}` }
  }
  if (verdict.ok) {
    return {
      status: 'done',
      note: `run exited 0 without reporting, but the work is complete: ${rel} passes the ` +
            `gate (${verdict.detail}). Status set by the daemon, not by the run.`,
    }
  }
  return {
    status: 'error',
    note: `${stillSays} ${rel} does NOT pass the gate (${verdict.detail}), so the work is ` +
          `genuinely incomplete.`,
  }
}

// ── dispatch ────────────────────────────────────────────────────────────────
let busy = false
const announced = new Set()   // job ids we have already said "waiting for a human" about

// KV is eventually consistent: a read issued the instant the doorbell fires can
// still miss the job that caused it. Observed in testing — the frame arrived,
// /jobs came back empty, and the job would have waited for the sweep, which is
// exactly the delay this daemon exists to remove. So a doorbell dispatch looks
// again a few times before concluding there is nothing to do.
const LOOK_AGAIN = { doorbell: 6 }
const LOOK_GAP_MS = 1500

async function dispatch(why) {
  if (busy) return
  busy = true
  try {
    let jobs = []
    const attempts = LOOK_AGAIN[why] || 1
    for (let i = 0; i < attempts; i++) {
      ;({ jobs = [] } = await api('GET', '/jobs'))
      if (jobs.some(j => j.status === 'queued' || j.status === 'running')) break
      if (i < attempts - 1) await new Promise(r => setTimeout(r, LOOK_GAP_MS))
    }
    if (why === 'doorbell' && !jobs.some(j => j.status === 'queued')) {
      log('[doorbell] frame received but no queued job appeared after ' +
          `${attempts} looks — already claimed elsewhere, or KV is lagging badly`)
    }

    // One at a time PER AGENT, not globally (Billy, 2026-11-16).
    //
    // This used to stand down whenever ANY job was running anywhere, "whoever owns it".
    // With one machine that is just a safety net. With two it silently serialises them: a
    // guide running on the second box stopped this daemon from cutting, which cancels out
    // the whole reason for a second box.
    //
    // Two checks keep their GLOBAL reach, because neither is about throughput:
    const mine = jobs.find(j => j.status === 'running' && j.agent === AGENT)
    if (mine) {
      // A restart can leave a job this agent owns marked `running`. Starting another would
      // double-run it.
      log(`[${why}] this agent already owns running job ${mine.id}; standing down`)
      return
    }
    const keying = jobs.find(j => j.status === 'running' && j.process === 'return')
    if (keying) {
      // Thomson Virtual Office allows ONE connection firm-wide (ultratax-robot RULES 8e),
      // and an entry run drives computer-use on a desktop session of this machine. Keying is
      // the delicate, expensive one and a cut can wait a few minutes; the reverse is not
      // true. This is deliberately conservative - remove it only with a reason.
      log(`[${why}] a return job is keying (${keying.id}, ${keying.agent || 'unknown agent'}); standing down`)
      return
    }

    const queued = jobs.filter(j => j.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
    if (!queued.length) return

    // Say once, per job, that a human has to start it. These do NOT block the
    // auto-runnable jobs behind them — that is what the claim filter is for.
    for (const j of queued.filter(j => !AUTO_RUN.has(j.process))) {
      if (announced.has(j.id)) continue
      announced.add(j.id)
      log(`[${why}] job ${j.id} (${j.process}, ${j.client}) NEEDS A HUMAN — ` +
          (j.process === 'return'
            ? 'the UltraTax RPA needs computer-use, so it must run in the desktop app'
            : 'a request job publishes a client-facing worksheet; left queued on purpose'))
    }

    if (!queued.some(j => AUTO_RUN.has(j.process))) return

    // Do not claim what we cannot run: a burned job is worse than a late one.
    if (credentialBlocks(why)) return

    // Claim the oldest job OF A TYPE WE MAY RUN. Without the filter the claim
    // takes the oldest queued job of any type, so a request or return job
    // parked at the head of the queue would block every guide behind it.
    const { job } = await api('POST', '/claim-job', { agent: AGENT, processes: [...AUTO_RUN] })
    if (!job) return
    if (!AUTO_RUN.has(job.process)) {
      log(`claimed ${job.id} but it is a ${job.process} job — releasing it back to the queue`)
      await setStatus(job.id, 'queued', 'released by doorbell daemon: not auto-runnable')
      return
    }

    log(`[${why}] running ${job.process} job ${job.id} — ${job.client} ${job.year}`)
    const startedAt = Date.now()
    const code = await runHeadless(job)

    // The run marks its own status. If it did not, do NOT assume it failed: exit 0 means it
    // finished cleanly and may simply have skipped the report (see judgeSilentRun).
    const after = await findJob(job.id).catch(() => null)
    const stillRunning = after ? after.status === 'running' : true
    if (stillRunning) {
      if (code === 0) {
        const { status, note } = judgeSilentRun(job, startedAt)
        await setStatus(job.id, status, note)
        log(`job ${job.id} exited 0 without reporting — daemon judged it ${status.toUpperCase()}: ${note}`)
      } else {
        await setStatus(job.id, 'error',
          `headless run exited ${code} without reporting status — see logs/doorbell.log`)
        log(`job ${job.id} FAILED: exit ${code}, status not reported`)
      }
    } else {
      log(`job ${job.id} finished, exit ${code}`)
    }
  } catch (e) {
    log('dispatch error:', e.message)
  } finally {
    busy = false
  }
}

function runHeadless(job) {
  const cwd = REPO_FOR[job.process] || REPO
  const prompt = [
    `You are running as an unattended background agent. Nobody is watching, so do not ask questions —`,
    `make the careful call a colleague would and write down what you assumed.`,
    ``,
    `Job ${job.id} has ALREADY BEEN CLAIMED for you. Do not claim another one.`,
    `Follow the run-next-job skill from step 3 onward (the claim is done), and obey the skill its`,
    `prompt names, end to end, including reading that skill and its references in full first.`,
    ``,
    `--- job prompt, verbatim ---`,
    job.prompt,
    `--- end job prompt ---`,
    ``,
    `Client: ${job.client}   Year: ${job.year}   Path: ${job.path}   Requester: ${job.requester}`,
    ``,
    `When you are finished you MUST report status yourself:`,
    `  node "${REPO}\\agent\\job-cli.mjs" status ${job.id} done "<one-line result>"`,
    `or, if you could not finish:`,
    `  node "${REPO}\\agent\\job-cli.mjs" status ${job.id} error "<why>"`,
  ].join('\n')

  return new Promise(resolve => {
    // THE PROMPT GOES ON STDIN, NEVER ON THE COMMAND LINE.
    // With shell:true Node does not escape args, it concatenates them into a cmd.exe line
    // (that is what DEP0190 warns about). cmd then split this prompt on whitespace and -p
    // received only its first word, "You" — job J0hwoq4wiVSi, 2026-10-15. The prompt also
    // carries newlines and cmd metacharacters: a client named "Brande N & Jared" supplies
    // the & on its own, and the "<one-line result>" placeholders above supply < and >.
    // cmd caps a command line at 8191 chars too. stdin has none of those limits.
    // bypassPermissions, not acceptEdits (Billy, 2026-10-15). acceptEdits auto-approves file
    // EDITS only; Bash, the TaxDome connector and anything outside cwd still prompt, and in an
    // unattended run nobody can answer. Job J0hwoq4wiVSi died exactly there: it read the skill,
    // resolved the client, then could not run python, node, curl or the T: drive, and could not
    // even report its own status. What keeps this bounded is AUTO_RUN above — only `guide` ever
    // runs with nobody watching, and it runs in taxguide-builder.
    const child = spawn(CLAUDE, ['-p', '--permission-mode', 'bypassPermissions'], {
      cwd, shell: true, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, BW_HEADLESS: '1' },
    })
    child.stdin.on('error', () => {})        // the child can exit before the write drains
    child.stdin.end(prompt)
    child.stdout.on('data', d => log('  | ' + String(d).trimEnd()))
    child.stderr.on('data', d => log('  ! ' + String(d).trimEnd()))
    child.on('error', e => { log('spawn failed:', e.message); resolve(-1) })
    child.on('close', code => resolve(code ?? -1))
  })
}

// ── doorbell ────────────────────────────────────────────────────────────────
async function token() {
  const r = await api('GET', '/job-events/token')
  if (!r.protocol) throw new Error('token endpoint returned no protocol')
  return r.protocol
}

function hold(proto) {
  return new Promise(resolve => {
    let ws, timer
    try { ws = new WebSocket(WS_URL, [proto]) } catch (e) { return resolve('open failed: ' + e.message) }
    const shut = why => { clearInterval(timer); try { ws.close() } catch {} ; resolve(why) }

    ws.addEventListener('open', () => {
      log('doorbell connected')
      failures = 0
      timer = setInterval(() => { try { ws.send('ping') } catch {} }, PING_MS)
      dispatch('connect')          // catch anything queued while we were away
    })
    ws.addEventListener('message', ev => {
      const body = typeof ev.data === 'string' ? ev.data.trim() : ''
      if (!body || body === 'pong') return
      log('doorbell frame:', body)
      dispatch('doorbell')
    })
    ws.addEventListener('error', () => shut('error'))
    ws.addEventListener('close', ev => shut(`closed ${ev.code || 1006}`))
  })
}

let failures = 0

if (typeof WebSocket === 'undefined') {
  log('FATAL: this node build has no global WebSocket (need node >= 22)')
  process.exit(1)
}

setInterval(() => dispatch('sweep'), SWEEP_MS)
log(`doorbell daemon starting — worker ${BASE}, auto-run: ${[...AUTO_RUN].join(',') || 'nothing'}`)

// Say the credential is dead AT STARTUP, not only when a job arrives. The claim-time
// guard sits behind an "is anything queued?" check, so a box whose credential lapsed
// while the queue was empty would look perfectly healthy until the next job tripped
// over it -- which is exactly how the 2026-12-16 job was lost.
{
  const trouble = credentialTrouble()
  if (trouble) {
    log(`STARTUP: the Claude CLI credential is NOT USABLE -- ${trouble}.`)
    log('  Auto-run is paused. Jobs will stay QUEUED until `claude` is signed in again')
    log('  on this box, as the account this service runs as.')
  } else {
    const warn = credentialWarning()
    log(warn ? `STARTUP: credential OK, but ${warn}` : 'STARTUP: Claude CLI credential OK')
  }
}

for (;;) {
  let why
  try { why = await hold(await token()) } catch (e) { why = 'token: ' + e.message }
  failures++
  if (failures === 4) log(`doorbell degraded: repeated reconnect failures (${why})`)
  await new Promise(r => setTimeout(r, BACKOFF[Math.min(failures, BACKOFF.length - 1)]))
}
