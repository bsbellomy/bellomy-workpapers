// Bellomy Workpapers — job queue CLI
//
// Thin client the run-next-job skill uses from inside a desktop Claude Code
// session to talk to the Worker's job queue. Keeps the UPLOAD_SECRET in one
// place (config.local.json / env) instead of scattering it through skill text.
//
//   node agent/job-cli.mjs list                     # all jobs (JSON)
//   node agent/job-cli.mjs claim                     # claim + return the oldest queued job (or {job:null})
//   node agent/job-cli.mjs claim --only cut,guide    # ... restricted to those process types
//   node agent/job-cli.mjs status <id> <status> [note...]   # done | error | running | canceled
//   node agent/job-cli.mjs get <id>                  # one job
//
// --only IS HOW TWO MACHINES STAY OUT OF EACH OTHER'S WAY.
//
// POST /claim-job accepts an optional `processes` filter and always serves the oldest
// queued job that matches. Until 2026-11-15 this CLI never sent one, so every desktop
// session claimed ANY process type. With a second box that means both machines draw from
// the same head of the same queue, and which one gets a job is decided by who asks first.
//
// Give each box a DISJOINT set and they cannot contend at all:
//
//   cvadserver    claim --only return       the only box that touches UltraTax
//   second box    claim --only cut,guide    no AVD, so safe to run in parallel
//
// That also removes the RULES 8e eviction risk by construction. Thomson Virtual Office
// allows ONE connection firm-wide, so a second box claiming a `return` would evict
// whoever was mid-keying. If only one box can ever claim one, it cannot happen.
//
// `request` is deliberately in no box's default set: it publishes a client-facing
// worksheet link, so a human starts it.
//
// Config (first hit wins): env BW_WORKER_URL / BW_UPLOAD_SECRET, else
// agent/config.local.json { workerUrl, uploadSecret }. Prints JSON to stdout so
// the skill can parse it; errors go to stderr with a non-zero exit.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { hostname, userInfo } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))

function loadConfig() {
  let cfg = {}
  try { cfg = JSON.parse(readFileSync(join(here, 'config.local.json'), 'utf8')) } catch { /* env only */ }
  const workerUrl = (process.env.BW_WORKER_URL || cfg.workerUrl || 'https://share.bellomycpa.com').replace(/\/$/, '')
  const secret = process.env.BW_UPLOAD_SECRET || cfg.uploadSecret || ''
  return { workerUrl, secret }
}

function agentId() {
  let user = 'user'
  try { user = userInfo().username } catch { /* ignore */ }
  let host = ''
  try { host = hostname() } catch { /* ignore */ }
  return host ? `${user}@${host}` : user
}

// Throw rather than process.exit(): calling process.exit() while fetch's socket
// is still closing trips a libuv assertion on Windows. Let the event loop drain
// and set exitCode via the top-level catch instead.
function die(msg) { throw new Error(msg) }
function out(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n') }

async function call(method, path, body) {
  const { workerUrl, secret } = loadConfig()
  if (!secret) die('No upload secret. Set BW_UPLOAD_SECRET or agent/config.local.json.')
  const resp = await fetch(`${workerUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${secret}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await resp.text()
  let json
  try { json = JSON.parse(text) } catch { json = { ok: false, raw: text } }
  if (!resp.ok) die(`HTTP ${resp.status}: ${text}`)
  return json
}

const PROCESSES = ['request', 'cut', 'guide', 'return']

// `--only cut,guide` or `--only cut --only guide`. Unknown names are rejected rather than
// dropped: a typo that silently widened the filter back to "everything" would reintroduce
// exactly the cross-box contention the flag exists to prevent.
function parseOnly(args) {
  const picked = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--only' && !args[i].startsWith('--only=')) continue
    const raw = args[i].startsWith('--only=') ? args[i].slice('--only='.length) : args[++i]
    if (!raw) die('--only needs a value, e.g. --only cut,guide')
    for (const p of raw.split(',').map(s => s.trim()).filter(Boolean)) {
      if (!PROCESSES.includes(p)) die(`unknown process "${p}" - known: ${PROCESSES.join(', ')}`)
      if (!picked.includes(p)) picked.push(p)
    }
  }
  return picked.length ? picked : null
}

// A claim is NOT atomic: the Worker read-modify-writes one KV key with no compare-and-swap,
// so two simultaneous claims can both read the same map, both pick the same oldest job, and
// both be told they own it. Last write wins on the `agent` field, which gives a consistent
// tie-break IF both sides check: re-read the job and stand down unless the recorded agent is
// me.
//
// ⚠ This is a MITIGATION, not a guarantee. GET /jobs goes through readJobs(), a plain KV
// get, so the value can be edge-cached and up to ~60s stale - a verify can read back my own
// name even though the other box wrote after me. Disjoint --only sets are what actually
// prevents contention; this only narrows the window for the case where both boxes do run the
// same filter.
async function verifyClaim(res) {
  await new Promise(r => setTimeout(r, 1500))
  let mine
  try {
    const all = await call('GET', '/jobs')
    mine = (all.jobs || []).find(j => j.id === res.job.id)
  } catch {
    res.verified = 'unchecked'          // the claim stands; say so rather than implying it was checked
    return
  }
  if (!mine) { res.verified = 'unchecked'; return }
  if (mine.agent && mine.agent !== agentId()) {
    // Another agent's write landed after mine. Do not run it.
    res.ok = false
    res.lost = true
    res.claimedBy = mine.agent
    res.job = null
    res.error = `lost a concurrent claim on ${mine.id} to ${mine.agent} - do NOT run it`
    process.exitCode = 1
    return
  }
  res.verified = 'agent-confirmed'
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  switch (cmd) {
    case 'list':
      out(await call('GET', '/jobs'))
      break
    case 'claim': {
      const only = parseOnly(rest)
      const body = { agent: agentId() }
      if (only) body.processes = only
      const res = await call('POST', '/claim-job', body)   // { ok, job }; job is null when empty
      if (res?.job) await verifyClaim(res)
      out(res)
      break
    }
    case 'get': {
      if (!rest[0]) die('usage: get <id>')
      const r = await call('GET', '/jobs')
      out({ ok: true, job: (r.jobs || []).find(j => j.id === rest[0]) || null })
      break
    }
    case 'status': {
      const [id, status, ...noteParts] = rest
      if (!id || !status) die('usage: status <id> <done|error|running|canceled> [note...]')
      out(await call('POST', `/job/${id}/status`, { status, note: noteParts.join(' ') }))
      break
    }
    // The dispatcher subscribes to the job doorbell instead of polling. This
    // prints the ws:// URL and the subprotocol to open; the frame it pushes is
    // only "job-queued", so claiming still goes through the authed claim above.
    case 'subscribe': {
      const { workerUrl } = loadConfig()
      const r = await call('GET', '/job-events/token')
      out({ ok: true, url: workerUrl.replace(/^http/, 'ws') + '/job-events', protocol: r.protocol })
      break
    }
    default:
      die('usage: node agent/job-cli.mjs <list|claim [--only a,b]|get|status|subscribe> ...')
  }
}

main().catch(err => { process.stderr.write((err?.message || String(err)) + '\n'); process.exitCode = 1 })
