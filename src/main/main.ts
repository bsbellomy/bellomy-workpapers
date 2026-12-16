import { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeImage } from 'electron'
import { autoUpdater } from 'electron-updater'
import { spawn, execFile } from 'child_process'
import path from 'path'
import fs from 'fs'
import crypto from 'crypto'
import os from 'os'
import { pathToFileURL } from 'url'
import * as ann from './annotations'
import { NOTES_FONT_FACES, NOTES_FONT_FACE_MAP } from './notesFonts'

// Default handwriting font for a new note. New notes embed only this font's face;
// other fonts are injected live by the editor and embedded on save only if used.
const DEFAULT_NOTE_FONT = 'Permanent Marker'

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged

autoUpdater.autoDownload = true
autoUpdater.autoInstallOnAppQuit = true
autoUpdater.logger = null // suppress to stderr; we surface status via IPC

// ── Scan inbox ────────────────────────────────────────────────────────────────
let mainWin: BrowserWindow | null = null
let scanWatcher: fs.FSWatcher | null = null

function scanInboxPath(): string {
  const p = path.join(app.getPath('userData'), 'scans')
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true })
  return p
}

function cleanScanInbox() {
  try {
    const inbox = scanInboxPath()
    for (const f of fs.readdirSync(inbox)) {
      try { fs.unlinkSync(path.join(inbox, f)) } catch {}
    }
  } catch {}
}

function stopScanWatcher() {
  if (scanWatcher) { try { scanWatcher.close() } catch {} scanWatcher = null }
}

function getScanHelperPath(): string {
  if (isDev) return path.join(app.getAppPath(), 'scanner', 'ScanHelper', 'bin', 'publish', 'ScanHelper.exe')
  return path.join(process.resourcesPath, 'scanner', 'ScanHelper.exe')
}

// Turn a raw fs error into a plain-English diagnosis of *why* a write to a
// network/TaxDome folder likely failed, so users don't have to guess between
// "file is open elsewhere," "no permission," and "antivirus is blocking it."
function diagnoseWriteFailure(destFolder: string, destFile: string, err: unknown): string {
  const base = String(err instanceof Error ? err.message : err)
  const code = (err as { code?: string })?.code
  if (fs.existsSync(destFile)) {
    try { const fd = fs.openSync(destFile, 'r+'); fs.closeSync(fd) }
    catch {
      return `The file "${path.basename(destFile)}" already exists at the destination and appears to be open in another program. Close it and try again. (${base})`
    }
  }
  try { fs.accessSync(destFolder, fs.constants.W_OK) }
  catch {
    return `This computer does not have write permission to "${destFolder}". This is usually a TaxDome folder-permission issue, not an app bug — check with your TaxDome admin, or try saving a test file there via File Explorer to confirm. (${base})`
  }
  if (code === 'EPERM') {
    return `Windows blocked the write to "${destFolder}" (EPERM) even though the folder looks writable. This is often antivirus "Controlled Folder Access" / ransomware protection silently blocking the app. Check Windows Security > Virus & threat protection > Ransomware protection > Controlled folder access, and allow "Bellomy Workpapers" if it's on. (${base})`
  }
  return base
}

ipcMain.handle('fs:testWriteAccess', async (_e, folderPath: string) => {
  try {
    if (!fs.existsSync(folderPath)) return { ok: false, error: `Folder does not exist or is not reachable: ${folderPath}` }
    const testFile = path.join(folderPath, `.bellomy-write-test-${Date.now()}.tmp`)
    fs.writeFileSync(testFile, 'test')
    fs.unlinkSync(testFile)
    return { ok: true }
  } catch (err: unknown) {
    return { ok: false, error: diagnoseWriteFailure(folderPath, folderPath, err) }
  }
})

let currentRootPath = 'Z:\\'

// ── App config file ───────────────────────────────────────────────────────────
function configPath() { return path.join(app.getPath('userData'), 'bellomy-config.json') }
function readConfig(): Record<string, unknown> {
  try { if (fs.existsSync(configPath())) return JSON.parse(fs.readFileSync(configPath(), 'utf8')) } catch {}
  return {}
}
ipcMain.handle('fs:getConfig', (_e, key: string) => readConfig()[key] ?? null)
ipcMain.handle('fs:setConfig', (_e, key: string, value: unknown) => {
  try { const c=readConfig(); c[key]=value; fs.writeFileSync(configPath(), JSON.stringify(c,null,2),'utf8'); return true }
  catch { return false }
})

// ── Encrypted secrets (magic link Worker URL + upload secret) ────────────────
function secretsPath() { return path.join(app.getPath('userData'), 'bellomy-secrets.json') }
function readSecretsRaw(): Record<string, string> {
  try { if (fs.existsSync(secretsPath())) return JSON.parse(fs.readFileSync(secretsPath(), 'utf8')) } catch {}
  return {}
}
function readSecrets(): Record<string, string> {
  const raw = readSecretsRaw()
  const out: Record<string, string> = {}
  for (const k of Object.keys(raw)) {
    try { out[k] = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(raw[k], 'base64')) : raw[k] }
    catch { out[k] = '' }
  }
  return out
}
function writeSecret(key: string, value: string) {
  const raw = readSecretsRaw()
  raw[key] = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(value).toString('base64') : value
  fs.writeFileSync(secretsPath(), JSON.stringify(raw, null, 2), 'utf8')
}
ipcMain.handle('fs:setSecret', (_e, key: string, value: string) => {
  try { writeSecret(key, value); return true } catch { return false }
})
// Not a secret — just the default Worker endpoint. The upload secret itself is never hardcoded
// since this repo is public; it must be entered once in Settings and is stored encrypted.
const DEFAULT_WORKER_URL = 'https://share.bellomycpa.com'

ipcMain.handle('fs:getMagicLinkConfig', () => {
  const s = readSecrets()
  return { workerUrl: s.workerUrl || DEFAULT_WORKER_URL, hasUploadSecret: !!s.uploadSecret }
})

// ── Magic links: upload file(s) to the Cloudflare Worker, get back single-view links ──
function parsePageRanges(rangeStr: string, totalPages: number): number[] {
  const indices: number[] = []
  for (const part of rangeStr.split(',')) {
    const t = part.trim()
    const dash = t.indexOf('-')
    if (dash > 0) {
      const a = parseInt(t.slice(0, dash)) - 1
      const b = parseInt(t.slice(dash + 1)) - 1
      for (let i = Math.max(0, a); i <= Math.min(totalPages - 1, b); i++) indices.push(i)
    } else {
      const n = parseInt(t) - 1
      if (n >= 0 && n < totalPages) indices.push(n)
    }
  }
  return [...new Set(indices)].sort((a, b) => a - b)
}

ipcMain.handle('fs:sendMagicLinks', async (_e, items: { name: string; path?: string; bytes?: ArrayBuffer; pages?: string }[], expiresDays: number) => {
  const secrets = readSecrets()
  const workerUrl = (secrets.workerUrl || DEFAULT_WORKER_URL).replace(/\/$/, '')
  const uploadSecret = secrets.uploadSecret ?? ''
  if (!workerUrl || !uploadSecret) return { ok: false, error: 'Magic link is not configured. Set the upload secret in Settings.' }
  const results: { name: string; url?: string; error?: string }[] = []
  for (const item of items) {
    try {
      let data: Buffer = item.bytes ? Buffer.from(item.bytes) : fs.readFileSync(item.path!)
      if (item.pages && item.pages.trim() && item.path) {
        const { PDFDocument } = await import('pdf-lib')
        const srcDoc = await PDFDocument.load(data)
        const indices = parsePageRanges(item.pages, srcDoc.getPageCount())
        if (indices.length === 0) { results.push({ name: item.name, error: `No valid pages in range "${item.pages}"` }); continue }
        const outDoc = await PDFDocument.create()
        const copied = await outDoc.copyPages(srcDoc, indices)
        copied.forEach(p => outDoc.addPage(p))
        data = Buffer.from(await outDoc.save())
      }
      const resp = await fetch(`${workerUrl}/upload`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${uploadSecret}`,
          'X-File-Name': encodeURIComponent(item.name),
          'X-Expires-Days': String(expiresDays),
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(data),
      })
      if (!resp.ok) {
        const body = await resp.text().catch(()=>'')
        results.push({ name: item.name, error: `Upload failed (HTTP ${resp.status}): ${body}` }); continue
      }
      const json = await resp.json() as { url: string }
      results.push({ name: item.name, url: json.url })
    } catch (err: unknown) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
      results.push({ name: item.name, error: msg })
    }
  }
  return { ok: true, results }
})

// ── Upload requests: request files FROM clients ───────────────────────────────

function workerAuth() {
  const secrets = readSecrets()
  return {
    workerUrl: (secrets.workerUrl || DEFAULT_WORKER_URL).replace(/\/$/, ''),
    uploadSecret: secrets.uploadSecret ?? '',
  }
}

ipcMain.handle('fs:createUploadRequest', async (_e, label: string, instructions: string, expiresDays: number, folderPath: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Magic link is not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/create-upload-request`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uploadSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, instructions, expiresDays, folderPath }),
    })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    const { token, url } = await resp.json() as { token: string; url: string }
    // Store token→folderPath mapping locally so we know where to save files
    type UReqs = Record<string, { label: string; folderPath: string; url: string; createdAt: string; expiresDays: number }>
    const cfg = readConfig()
    const requests: UReqs = (cfg.uploadRequests as UReqs) ?? {}
    requests[token] = { label, folderPath, url, createdAt: new Date().toISOString(), expiresDays }
    const merged = { ...cfg, uploadRequests: requests }
    fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2), 'utf8')
    return { ok: true, token, url }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// Upload-request folderPaths bake in whatever drive letter was current when the
// request was created. A path on a different drive than the client root can mean
// two very different things:
//   (a) TaxDome re-lettered its drive (Z: -> T:) and this stored path still names
//       the OLD letter — it must be re-lettered to the current root drive; or
//   (b) the user deliberately picked a folder on another, real drive — e.g. Google
//       Drive mounted at G: — and it must be left exactly as chosen.
// Blindly re-lettering broke (b): a G:\My Drive\... pick became T:\My Drive\...,
// which does not exist, and the save failed with ENOENT. Tell the cases apart by
// what actually resolves: keep the path when it exists; only re-letter when it does
// not but the re-lettered path does.
function remapDrive(p: string, rootPath: string): string {
  const rd = (rootPath.match(/^[A-Za-z]:/) || [])[0]
  const pd = (p.match(/^[A-Za-z]:/) || [])[0]
  if (!rd || !pd || rd.toUpperCase() === pd.toUpperCase()) return p
  try {
    if (fs.existsSync(p)) return p                         // (b) real folder on another drive — keep it
    const remapped = rd + p.slice(pd.length)
    if (fs.existsSync(remapped)) return remapped           // (a) old drive letter, tree now under the root drive
  } catch { /* fall through and trust the original */ }
  return p
}

type UploadReq = { label: string; folderPath: string; url: string; createdAt: string; expiresDays: number }
type InboxReq = {
  token: string; label: string; folderPath: string; createdAt: number | null; expiresAt: number
  expired: boolean; daysLeft: number; hasPage: boolean
  files: { name: string; size: number; uploaded: string }[]
  worksheet: { answered: number; total: number; submitted: boolean; savedAt: number | null } | null
}

// The inbox is the server's view of every live request (GET /inbox), so it is the
// SAME on every machine — not this box's local config. folderPath comes from the
// server; for the pre-folderPath requests it may be empty, so fall back to this
// machine's local record if it happens to have one, then remap the drive letter.
ipcMain.handle('fs:listUploadRequests', async () => {
  const { workerUrl, uploadSecret } = workerAuth()
  const cfg = readConfig()
  const root = (cfg.rootPath as string) || currentRootPath
  const localReqs = (cfg.uploadRequests as Record<string, UploadReq>) ?? {}
  if (!uploadSecret) return { ok: false, error: 'Magic link is not configured.', requests: [] as InboxReq[] }
  try {
    const resp = await fetch(`${workerUrl}/inbox`, { headers: { 'Authorization': `Bearer ${uploadSecret}` } })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}`, requests: [] as InboxReq[] }
    const data = await resp.json() as { ok: boolean; requests: InboxReq[] }
    const requests = (data.requests || []).map(r => {
      const raw = r.folderPath || localReqs[r.token]?.folderPath || ''
      return { ...r, folderPath: raw ? remapDrive(raw, root) : '' }
    })
    return { ok: true, requests }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), requests: [] as InboxReq[] }
  }
})

ipcMain.handle('fs:checkUploads', async (_e, token: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/check-uploads/${token}`, {
      headers: { 'Authorization': `Bearer ${uploadSecret}` },
    })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    const data = await resp.json() as { ok: boolean; files: string[]; label: string; expiresAt: number }
    return data
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:downloadAndSaveUpload', async (_e, token: string, filename: string, folderPath?: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  const cfg = readConfig()
  const root = (cfg.rootPath as string) || currentRootPath
  // Destination comes from the server inbox record (passed by the renderer), not a
  // local token map — that local map is exactly why the inbox used to be
  // machine-dependent. Fall back to a local record only if the renderer passed none.
  const localReqs = (cfg.uploadRequests as Record<string, UploadReq>) ?? {}
  const raw = folderPath || localReqs[token]?.folderPath || ''
  const destFolder = raw ? remapDrive(raw, root) : ''
  if (!destFolder) return { ok: false, error: 'No destination folder set for this request. Choose a folder and try again.' }
  try {
    const resp = await fetch(`${workerUrl}/download-upload/${token}/${encodeURIComponent(filename)}`, {
      headers: { 'Authorization': `Bearer ${uploadSecret}` },
    })
    if (!resp.ok) {
      const detail = await resp.text().catch(() => '')
      let msg = `HTTP ${resp.status}`
      try {
        const j = JSON.parse(detail)
        if (j?.error === 'File not found in storage') {
          msg = 'This upload is no longer in storage — the client may need to re-upload it.'
        } else if (j?.error) { msg = j.error }
      } catch { if (detail) msg += `: ${detail}` }
      return { ok: false, error: msg }
    }
    const buf = Buffer.from(await resp.arrayBuffer())
    const dest = path.join(destFolder, filename)
    fs.writeFileSync(dest, buf)
    // Delete from R2 after saving
    fetch(`${workerUrl}/delete-upload/${token}/${encodeURIComponent(filename)}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${uploadSecret}` },
    }).catch(() => {})
    return { ok: true, path: dest }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:revokeUploadRequest', async (_e, token: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    await fetch(`${workerUrl}/upload-request/${token}`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${uploadSecret}` },
    })
    type UReqs = Record<string, unknown>
    const cfg = readConfig()
    const requests = { ...((cfg.uploadRequests as UReqs) ?? {}) }
    delete requests[token]
    const merged = { ...cfg, uploadRequests: requests }
    fs.writeFileSync(configPath(), JSON.stringify(merged, null, 2), 'utf8')
    return { ok: true }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// Backfill the destination folder on a request that has none on the server (the
// requests created before folderPath existed). The renderer calls this once, on
// the first save, after asking which folder — then the request self-heals.
ipcMain.handle('fs:setUploadFolder', async (_e, token: string, folderPath: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  if (!folderPath) return { ok: false, error: 'No folder given.' }
  try {
    const resp = await fetch(`${workerUrl}/upload-request/${token}/folder`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uploadSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath }),
    })
    if (!resp.ok) { const b = await resp.text().catch(() => ''); return { ok: false, error: `HTTP ${resp.status}${b ? ': ' + b : ''}` } }
    // Mirror into the local cache too, so this machine also resolves it offline.
    const cfg = readConfig()
    const reqs = (cfg.uploadRequests as Record<string, UploadReq>) ?? {}
    if (reqs[token]) { reqs[token].folderPath = folderPath; try { fs.writeFileSync(configPath(), JSON.stringify({ ...cfg, uploadRequests: reqs }, null, 2), 'utf8') } catch { /* best effort */ } }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// Fetch a client's worksheet answers (GET /worksheet/:token is token-gated, no
// auth header needed). Used by the inbox "view answers" panel, which highlights
// the questions left blank — something the submitted .txt does not surface.
ipcMain.handle('fs:getWorksheet', async (_e, token: string) => {
  const { workerUrl } = workerAuth()
  try {
    const resp = await fetch(`${workerUrl}/worksheet/${token}`)
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// Decode the HTML entities the worksheet page stores in its text (W&#8209;2,
// &mdash;) so the saved transcript is clean. &amp; last, to avoid double-decode.
function decodeHtmlEntities(s: string): string {
  if (!s) return s
  const named: Record<string, string> = { '&nbsp;': ' ', '&mdash;': '—', '&ndash;': '–', '&hellip;': '…', '&lsquo;': '‘', '&rsquo;': '’', '&ldquo;': '“', '&rdquo;': '”', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' }
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => { try { return String.fromCodePoint(parseInt(h, 16)) } catch { return '' } })
    .replace(/&#(\d+);/g, (_m, d) => { try { return String.fromCodePoint(parseInt(d, 10)) } catch { return '' } })
    .replace(/&(?:nbsp|mdash|ndash|hellip|lsquo|rsquo|ldquo|rdquo|quot|apos|lt|gt);/g, m => named[m])
    .replace(/&amp;/g, '&')
}

// Save a client's worksheet answers into the destination folder as a readable
// .txt, so the answers live in the tax folder next to the uploaded documents —
// not just on screen. Works for an in-progress worksheet too (the worker only
// drops its own .txt on submit). The header surfaces how many were left blank.
ipcMain.handle('fs:saveWorksheet', async (_e, token: string, folderPath: string, label: string) => {
  const { workerUrl } = workerAuth()
  if (!folderPath) return { ok: false, error: 'No destination folder for this request.' }
  const cfg = readConfig()
  const dest = remapDrive(folderPath, (cfg.rootPath as string) || currentRootPath)
  try {
    const resp = await fetch(`${workerUrl}/worksheet/${token}`)
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    const data = await resp.json() as { ok: boolean; error?: string; answers?: Record<string, string>; answered?: number; total?: number; submitted?: boolean; label?: string }
    if (!data.ok) return { ok: false, error: data.error || 'Could not load answers.' }
    const name = label || data.label || 'Worksheet'
    const total = data.total || 0, answered = data.answered || 0, blank = Math.max(0, total - answered)
    const lines: string[] = [
      name,
      `Answered ${answered} of ${total}${blank > 0 ? ` — ${blank} left blank` : ''}${data.submitted ? ' — SUBMITTED' : ' — in progress'}`,
      `Saved ${new Date().toLocaleString()}`,
      '',
    ]
    for (const [q, a] of Object.entries(data.answers || {})) lines.push(`${decodeHtmlEntities(q)}: ${decodeHtmlEntities(String(a))}`)
    const safe = name.replace(/[^a-zA-Z0-9._\-\s]/g, '_').trim()
    const outPath = path.join(dest, `${safe} - worksheet answers.txt`)
    fs.writeFileSync(outPath, lines.join('\r\n'), 'utf8')
    return { ok: true, path: outPath }
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// ── Jobs: queue request/guide/return runs on the dev box ──────────────────────
// Any Workpapers machine enqueues a job on the Worker; the always-up agent on the
// dev box claims and runs them one at a time. Every call is auth-gated exactly
// like the upload-request endpoints.
function requesterId(): string {
  const user = process.env.USERNAME || (() => { try { return os.userInfo().username } catch { return 'user' } })()
  let host = ''
  try { host = os.hostname() } catch { /* ignore */ }
  return host ? `${user}@${host}` : user
}

ipcMain.handle('fs:getJobTemplates', async () => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/job-templates`, { headers: { 'Authorization': `Bearer ${uploadSecret}` } })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:saveJobTemplates', async (_e, templates: Record<string, string>) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/job-templates`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uploadSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(templates),
    })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:enqueueJob', async (_e, job: { process: string; prompt: string; client: string; path: string; year: string }) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/job`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uploadSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...job, requester: requesterId() }),
    })
    if (!resp.ok) { const b = await resp.text().catch(() => ''); return { ok: false, error: `HTTP ${resp.status}${b ? ': ' + b : ''}` } }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:listJobs', async () => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/jobs`, { headers: { 'Authorization': `Bearer ${uploadSecret}` } })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:cancelJob', async (_e, id: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/job/${id}/status`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${uploadSecret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'canceled' }),
    })
    if (!resp.ok) { const b = await resp.text().catch(() => ''); try { return JSON.parse(b) } catch { return { ok: false, error: `HTTP ${resp.status}` } } }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

ipcMain.handle('fs:clearJob', async (_e, id: string) => {
  const { workerUrl, uploadSecret } = workerAuth()
  if (!uploadSecret) return { ok: false, error: 'Not configured.' }
  try {
    const resp = await fetch(`${workerUrl}/job/${id}`, { method: 'DELETE', headers: { 'Authorization': `Bearer ${uploadSecret}` } })
    if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` }
    return await resp.json()
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
})

// For mailto: links, detect which email client is currently running and launch it
// directly rather than going through the Windows default-app registry, which may
// point to the wrong Outlook version.
async function openMailto(mailto: string): Promise<void> {
  const { execSync } = await import('child_process')

  let exePath: string | null = null
  try {
    const list = execSync('tasklist /FO CSV /NH', { encoding: 'utf8', timeout: 5000 }).toLowerCase()

    if (list.includes('outlook.exe')) {
      // Both Classic and New Outlook can appear as OUTLOOK.EXE — get all paths and
      // prefer the one in the Microsoft Office directory (Classic) over WindowsApps (New).
      const wmicOut = execSync(
        `wmic process where "name='OUTLOOK.EXE'" get ExecutablePath /VALUE`,
        { encoding: 'utf8', timeout: 5000 }
      )
      const paths = [...wmicOut.matchAll(/ExecutablePath=(.+)/gi)]
        .map(m => m[1].trim()).filter(p => p.length > 0)
      exePath =
        paths.find(p => /\\microsoft office\\/i.test(p)) ??   // Classic: ...Microsoft Office\...
        paths.find(p => /\\office1\d\\/i.test(p)) ??          // Classic: ...Office16\...
        paths.find(p => !/windowsapps/i.test(p)) ??           // anything not in WindowsApps
        paths[0] ?? null
    } else {
      // Fall back to other supported clients
      for (const exe of ['thunderbird.exe', 'mailbird.exe', 'mailspring.exe']) {
        if (list.includes(exe)) {
          const wmicOut = execSync(
            `wmic process where "name='${exe}'" get ExecutablePath /VALUE`,
            { encoding: 'utf8', timeout: 5000 }
          )
          const match = wmicOut.match(/ExecutablePath=(.+)/i)
          if (match) { exePath = match[1].trim(); break }
        }
      }
    }
  } catch { /* detection failed; fall through to shell.openExternal */ }

  if (exePath) {
    // Use /c IPM.Note /m to open a compose window directly in Classic Outlook,
    // bypassing the Windows mailto: protocol handler (which may point to New Outlook).
    const isClassicOutlook = /\\microsoft office\\|\\office1\d\\/i.test(exePath)
    const args = isClassicOutlook
      ? ['/c', 'IPM.Note', '/m', mailto.replace(/^mailto:/i, '')]
      : [mailto]
    const child = spawn(exePath, args, { detached: true, stdio: 'ignore', shell: false })
    child.on('error', () => shell.openExternal(mailto))
    child.unref()
    return
  }

  shell.openExternal(mailto)
}

ipcMain.handle('fs:openExternal', (_e, url: string) => {
  if (url.startsWith('mailto:')) openMailto(url).catch(() => shell.openExternal(url))
  else shell.openExternal(url)
  return true
})

// Annotation sidecars live in [root]\[Client]\Private\. See annotations.ts for
// the layout and for why a sidecar is only written when there is something to
// record — the root is the TaxDome drive, so every sidecar is a real TaxDome
// document.
const annFile          = (pdfPath: string) => ann.annFile(currentRootPath, pdfPath)
const ensurePrivateDir = (pdfPath: string) => ann.ensurePrivateDir(currentRootPath, pdfPath)
const loadAnnotations  = (pdfPath: string) => ann.loadAnnotations(currentRootPath, pdfPath)

// Sort folders/files: folders first, year folders descending, rest alphabetical
// Parse a leading MM-DD-YYYY (1-2 digit month/day) date out of a filename,
// e.g. "08-19-2026.pdf" or "08-19-2026 IRS letter.pdf". Returns a timestamp,
// or null if the name doesn't start with a valid date.
function parseFileDate(name: string): number | null {
  const m = name.match(/^(\d{1,2})-(\d{1,2})-(\d{4})\b/)
  if (!m) return null
  const mm = +m[1], dd = +m[2], yyyy = +m[3]
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null
  return new Date(yyyy, mm - 1, dd).getTime()
}

function sortedEntries(entries: fs.Dirent[]) {
  return entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1
    if (!a.isDirectory() && b.isDirectory()) return 1
    const aYear = /^\d{4}$/.test(a.name)
    const bYear = /^\d{4}$/.test(b.name)
    if (aYear && bYear) return parseInt(b.name) - parseInt(a.name) // newest first
    // Date-named files (MM-DD-YYYY) sort by actual date, newest first, and come
    // before non-dated files. Otherwise plain localeCompare treats them as text
    // and sorts by month, ignoring the year.
    const aDate = parseFileDate(a.name)
    const bDate = parseFileDate(b.name)
    if (aDate !== null && bDate !== null) return bDate - aDate // newest first
    if (aDate !== null) return -1
    if (bDate !== null) return 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    titleBarStyle: 'hidden',
    title: 'Bellomy Workpapers',
    backgroundColor: '#F4EFE6',
  })

  if (isDev) {
    win.loadURL('http://localhost:5173')
  } else {
    win.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'))
  }

  mainWin = win
  ipcMain.on('win:minimize', () => win.minimize())
  ipcMain.on('win:maximize', () => win.isMaximized() ? win.unmaximize() : win.maximize())
  ipcMain.on('win:close',    () => win.close())
}

ipcMain.handle('fs:getVersion', () => app.getVersion())

ipcMain.handle('fs:checkForUpdates', async () => {
  if (isDev) return { status: 'dev', message: 'Updates disabled in dev mode.' }
  try {
    const result = await autoUpdater.checkForUpdates()
    if (!result) return { status: 'error', message: 'Could not reach update server.' }
    const latest = result.updateInfo.version
    const current = app.getVersion()
    if (latest === current) return { status: 'latest', message: `You're on the latest version (${current}).` }
    return { status: 'available', message: `Update available: v${latest} (you have v${current}). It will install on next restart.`, version: latest }
  } catch (err: unknown) {
    return { status: 'error', message: `Update check failed: ${err instanceof Error ? err.message : String(err)}` }
  }
})

autoUpdater.on('update-downloaded', () => {
  mainWin?.webContents.send('update:downloaded')
})

// TaxDome has shipped under several install paths over time. Prefer the newer
// "TaxDomeApp" (Program Files) and fall back to older/per-user locations. Both
// run as TaxDome.exe, so the "already running" check works for either.
const LOCALAPPDATA = process.env.LOCALAPPDATA || 'C:\\__no_localappdata__'
const TAXDOME_EXES = [
  'C:\\Program Files\\TaxDomeApp\\TaxDome.exe',
  'C:\\Program Files (x86)\\TaxDomeApp\\TaxDome.exe',
  'C:\\Program Files (x86)\\TaxDome\\TaxDome.exe',
  path.join(LOCALAPPDATA, 'Programs', 'TaxDomeApp', 'TaxDome.exe'),
  path.join(LOCALAPPDATA, 'TaxDomeApp', 'TaxDome.exe'),
]

// Append a line to %APPDATA%\bellomy-workpapers\taxdome-launch.log. The whole
// launch step is best-effort and used to swallow every error silently, which
// made "it didn't launch TaxDome" impossible to diagnose. Now it records what
// it found and did so a single startup on the affected machine is diagnosable.
function taxDomeLog(msg: string): void {
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'taxdome-launch.log'), `[${new Date().toISOString()}] ${msg}\n`)
  } catch { /* logging must never throw */ }
}

async function ensureTaxDomeRunning(): Promise<void> {
  try {
    // Already running (any install)? Then the drive is up — nothing to do.
    let running = false
    try {
      const { execSync } = await import('child_process')
      const list = execSync('tasklist /FI "IMAGENAME eq TaxDome.exe" /FO CSV /NH', { encoding: 'utf8', timeout: 5000 })
      running = list.toLowerCase().includes('taxdome.exe')
    } catch (e) { taxDomeLog('tasklist check failed (treating as not running): ' + String(e)) }
    if (running) { taxDomeLog('TaxDome already running — no launch needed'); return }

    const exe = TAXDOME_EXES.find(p => { try { return fs.existsSync(p) } catch { return false } })
    if (!exe) { taxDomeLog('TaxDome not found at any known path. Checked: ' + TAXDOME_EXES.join(' | ')); return }

    taxDomeLog('Launching TaxDome: ' + exe)
    let launched = false
    try {
      const err = await shell.openPath(exe) // '' on success, else an error message
      if (err) { taxDomeLog('shell.openPath failed: ' + err) } else { launched = true; taxDomeLog('shell.openPath OK') }
    } catch (e) { taxDomeLog('shell.openPath threw: ' + String(e)) }
    if (!launched) {
      try {
        const child = spawn(exe, [], { detached: true, stdio: 'ignore' })
        child.on('error', (e) => taxDomeLog('spawn error: ' + e.message))
        child.unref()
        taxDomeLog('spawn fallback issued (pid ' + (child.pid ?? '?') + ')')
      } catch (e) { taxDomeLog('spawn threw: ' + String(e)) }
    }
    await new Promise(resolve => setTimeout(resolve, 4000)) // wait for drive to mount
  } catch (e) { taxDomeLog('ensureTaxDomeRunning error: ' + String(e)) }
}

app.whenReady().then(async () => {
  cleanScanInbox() // purge any leftover files from previous session
  await ensureTaxDomeRunning()
  createWindow()
  if (!isDev) autoUpdater.checkForUpdatesAndNotify()
})
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

// ── List clients ──────────────────────────────────────────────────────────────
ipcMain.handle('fs:listClients', async (_e, rootPath: string) => {
  currentRootPath = rootPath
  try {
    const entries = fs.readdirSync(rootPath, { withFileTypes: true })
    return entries.filter(e => e.isDirectory()).map(e => e.name).sort((a, b) => a.localeCompare(b))
  } catch { return [] }
})

// ── Shallow one-level read: returns folders (empty children) + files ─────────
function shallowRead(dir: string): unknown[] {
  try {
    const entries = sortedEntries(fs.readdirSync(dir, { withFileTypes: true }))
    return entries.map(e => {
      const fullPath = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'Private') return null
        return { name: e.name, type: 'folder', path: fullPath, children: [] }
      }
      if (/\.(pdf|docx?|xlsx?|txt|html?|jpe?g|png|gif|bmp|webp)$/i.test(e.name)) {
        return { name: e.name, type: 'file', path: fullPath, annotations: { tickmarks: [], signoffs: [] } }
      }
      return null
    }).filter(Boolean) as unknown[]
  } catch { return [] }
}

// ── List doc tree (shallow: top-level only, folders have empty children) ─────
ipcMain.handle('fs:listDocs', async (_e, clientPath: string) => {
  return shallowRead(clientPath)
})

// ── Load a single folder's direct children (for lazy expand) ─────────────────
ipcMain.handle('fs:listFolder', async (_e, folderPath: string) => {
  return shallowRead(folderPath)
})

// ── Load annotations for a single file (called on file open) ─────────────────
ipcMain.handle('fs:getAnnotations', async (_e, pdfPath: string) => {
  return loadAnnotations(pdfPath)
})

// ── Combine two PDFs (merge fileAbove + selectedFile → overwrite fileAbove) ───
ipcMain.handle('fs:combineFiles', async (_e, topPath: string, bottomPath: string) => {
  const tmpPath = topPath + '.combining.tmp'
  try {
    const { PDFDocument } = await import('pdf-lib')
    const topBytes    = fs.readFileSync(topPath)
    const bottomBytes = fs.readFileSync(bottomPath)
    const merged = await PDFDocument.create()
    const topDoc    = await PDFDocument.load(topBytes)
    const bottomDoc = await PDFDocument.load(bottomBytes)
    const topPages    = await merged.copyPages(topDoc,    topDoc.getPageIndices())
    const bottomPages = await merged.copyPages(bottomDoc, bottomDoc.getPageIndices())
    topPages.forEach(p => merged.addPage(p))
    bottomPages.forEach(p => merged.addPage(p))
    const expectedPages = topDoc.getPageCount() + bottomDoc.getPageCount()
    const mergedBytes = await merged.save()

    // Write to temp file — originals stay untouched until new file is verified
    fs.writeFileSync(tmpPath, mergedBytes)

    // Read back and verify page count matches both source documents combined
    const verify = await PDFDocument.load(fs.readFileSync(tmpPath))
    if (verify.getPageCount() !== expectedPages)
      throw new Error(`Merge verification failed: expected ${expectedPages} pages, got ${verify.getPageCount()}`)

    // Verified — delete originals then rename temp into place
    fs.unlinkSync(topPath)
    fs.unlinkSync(bottomPath)
    try { const ann = annFile(bottomPath); if (fs.existsSync(ann)) fs.unlinkSync(ann) } catch {}
    fs.renameSync(tmpPath, topPath)

    return { ok: true }
  } catch (e: unknown) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath) } catch {}
    return { ok: false, error: String(e) }
  }
})

// ── Read PDF bytes ────────────────────────────────────────────────────────────
ipcMain.handle('fs:readPdf', async (_e, filePath: string) => {
  try {
    const buf = fs.readFileSync(filePath)
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
  } catch { return null }
})

// ── Save annotations ──────────────────────────────────────────────────────────
ipcMain.handle('fs:saveAnnotations', async (_e, pdfPath: string, annotations: unknown) => {
  return ann.saveAnnotations(currentRootPath, pdfPath, annotations)
})

// ── Move file (drag & drop) ───────────────────────────────────────────────────
// Uses PowerShell Move-Item — fs.rename/copyFile both fail on TaxDome's mapped drive
ipcMain.handle('fs:moveFile', async (_e, srcPath: string, destFolder: string) => {
  const { execFile } = await import('child_process')
  const fileName = path.basename(srcPath)
  const destPath = path.join(destFolder, fileName)

  if (fs.existsSync(destPath)) return { ok: false, error: 'A file with that name already exists in the destination folder.' }

  return new Promise(resolve => {
    const script = `Move-Item -LiteralPath '${srcPath.replace(/'/g,"''")}' -Destination '${destPath.replace(/'/g,"''")}' -Force`
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], (err, _stdout, stderr) => {
      if (err || stderr.trim()) {
        resolve({ ok: false, error: stderr.trim() || String(err) })
        return
      }
      // Move annotation sidecar if present
      try {
        const srcAnn = annFile(srcPath)
        if (fs.existsSync(srcAnn)) {
          // annFile() no longer creates the folder, and the destination may be a
          // different client whose Private folder does not exist yet.
          ensurePrivateDir(destPath)
          const destAnn = annFile(destPath)
          execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            `Move-Item -LiteralPath '${srcAnn.replace(/'/g,"''")}' -Destination '${destAnn.replace(/'/g,"''")}' -Force`
          ], ()=>{})
        }
      } catch { /* annotation move best-effort */ }
      resolve({ ok: true })
    })
  })
})

// ── Rename file ───────────────────────────────────────────────────────────────
ipcMain.handle('fs:renameFile', async (_e, filePath: string, newName: string) => {
  const { execFile } = await import('child_process')
  const dir = path.dirname(filePath)
  const newPath = path.join(dir, newName)
  if (fs.existsSync(newPath)) return { ok: false, error: 'A file with that name already exists.' }
  return new Promise(resolve => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
       `Rename-Item -LiteralPath '${filePath.replace(/'/g,"''")}' -NewName '${newName.replace(/'/g,"''")}'`],
      (err, _out, stderr) => {
        if (err || stderr.trim()) { resolve({ ok: false, error: stderr.trim() || String(err) }); return }
        // Rename annotation sidecar (local file, plain rename is fine)
        try {
          const oldAnn = annFile(filePath)
          if (fs.existsSync(oldAnn)) fs.renameSync(oldAnn, annFile(newPath))
        } catch {}
        resolve({ ok: true, newPath })
      }
    )
  })
})

// ── Pick scanner application (.exe) and persist to config ────────────────────
ipcMain.handle('fs:pickScanner', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'Programs', extensions: ['exe'] }],
  })
  if (result.canceled || !result.filePaths[0]) return null
  const p = result.filePaths[0]
  const c = readConfig(); c.scannerPath = p
  fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), 'utf8')
  return p
})

// ── Scan inbox path (shown in settings so user can configure scanner output) ──
ipcMain.handle('fs:getScanInbox', () => scanInboxPath())

// ── Start scan via NAPS2.Sdk helper ──────────────────────────────────────────
ipcMain.handle('fs:startScan', (_e, destFolder: string, useNativeUI: boolean, dpi?: number, colorMode?: string, scanName?: string, skipBlank?: boolean, appendToPath?: string) => {
  const helperPath = getScanHelperPath()
  if (!fs.existsSync(helperPath))
    return Promise.resolve({ ok: false, error: 'Scanner helper not found. Please reinstall the app.' })

  // Scan to local inbox first so ScanHelper.exe never needs to access the
  // TaxDome virtual drive (or any mapped network drive), which may not be
  // visible to spawned child processes on some machines.
  const localInbox = scanInboxPath()
  const args = ['scan', localInbox]
  if (useNativeUI) args.push('--ui')
  args.push('--dpi', String(dpi ?? 200))
  if (colorMode === 'color') args.push('--color')
  else if (colorMode === 'bw') args.push('--bw')
  // else default grayscale
  if (scanName) args.push('--name', scanName)
  if (skipBlank) args.push('--skip-blank')
  // Once we know which driver actually found the scanner (TWAIN vs WIA), skip
  // re-probing both on every scan — cuts a redundant device enumeration that
  // isn't needed once the right driver is known.
  const cachedDriver = readConfig().scanDriver
  if (typeof cachedDriver === 'string') args.push('--driver', cachedDriver)

  return new Promise<{ ok: boolean; error?: string }>(resolve => {
    const child = spawn(helperPath, args)
    let stdout = ''
    let stderr = ''

    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => {
      const chunk = d.toString()
      stderr += chunk
      for (const line of chunk.split('\n')) {
        if (line.startsWith('PAGE:')) {
          const n = parseInt(line.slice(5))
          if (!isNaN(n)) mainWin?.webContents.send('scan:progress', { page: n })
        }
      }
    })

    child.on('close', (code: number | null) => {
      const tryParse = (s: string) => { try { return JSON.parse(s.trim()) } catch { return null } }
      if (code === 0) {
        const result = tryParse(stdout)
        if (result?.ok) {
          if (typeof result.driver === 'string') {
            const c = readConfig(); c.scanDriver = result.driver
            try { fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), 'utf8') } catch {}
          }
          const src = path.join(localInbox, result.name)
          if (appendToPath) {
            // Merge the newly scanned pages onto the back of an existing PDF instead
            // of saving as a separate file.
            ;(async () => {
              try {
                const { PDFDocument } = await import('pdf-lib')
                const existingBytes = fs.readFileSync(appendToPath)
                const newBytes = fs.readFileSync(src)
                const merged = await PDFDocument.create()
                const existingDoc = await PDFDocument.load(existingBytes)
                const newDoc = await PDFDocument.load(newBytes)
                const existingPages = await merged.copyPages(existingDoc, existingDoc.getPageIndices())
                const newPages = await merged.copyPages(newDoc, newDoc.getPageIndices())
                existingPages.forEach(p => merged.addPage(p))
                newPages.forEach(p => merged.addPage(p))
                const mergedBytes = await merged.save()
                fs.writeFileSync(appendToPath, mergedBytes)
                try { fs.unlinkSync(src) } catch {}
                mainWin?.webContents.send('scan:fileArrived', { name: path.basename(appendToPath), destFolder: path.dirname(appendToPath), appended: true })
                resolve({ ok: true })
              } catch (mergeErr: unknown) {
                resolve({ ok: false, error: `Scan succeeded but could not append to "${path.basename(appendToPath)}": ${String(mergeErr)}` })
              }
            })()
            return
          }
          // Copy from local inbox to the actual destination (runs in the main
          // process which has full access to the TaxDome virtual drive).
          try {
            if (!fs.existsSync(destFolder)) fs.mkdirSync(destFolder, { recursive: true })
            const dest = path.join(destFolder, result.name)
            fs.copyFileSync(src, dest)
            try { fs.unlinkSync(src) } catch {}
            mainWin?.webContents.send('scan:fileArrived', { name: result.name, destFolder })
            resolve({ ok: true })
          } catch (copyErr: unknown) {
            const dest = path.join(destFolder, result.name)
            resolve({ ok: false, error: `Scan succeeded but could not save to destination: ${diagnoseWriteFailure(destFolder, dest, copyErr)}` })
          }
        } else {
          if (cachedDriver && /no scanner devices found|device not found/i.test(result?.error ?? '')) {
            const c = readConfig(); delete c.scanDriver
            try { fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), 'utf8') } catch {}
          }
          resolve({ ok: false, error: result?.error ?? 'Scan failed' })
        }
      } else {
        const errLines = stderr.trim().split('\n').filter((l: string) => l.startsWith('{'))
        const result = errLines.length ? tryParse(errLines[errLines.length - 1]) : null
        if (cachedDriver && /no scanner devices found|device not found/i.test(result?.error ?? '')) {
          const c = readConfig(); delete c.scanDriver
          try { fs.writeFileSync(configPath(), JSON.stringify(c, null, 2), 'utf8') } catch {}
        }
        // If no JSON error was parsed, include raw stderr so the actual .NET exception
        // text is visible rather than just the numeric exit code.
        const rawErr = stderr.trim().replace(/^PAGE:\d+\n?/gm, '').trim()
        const fallback = rawErr
          ? `Scanner crashed (code ${code}): ${rawErr.split('\n')[0]}`
          : `Scanner exited with code ${code}`
        resolve({ ok: false, error: result?.error ?? fallback })
      }
    })

    child.on('error', (err: Error) => resolve({ ok: false, error: err.message }))
  })
})

// ── List TWAIN devices ────────────────────────────────────────────────────────
ipcMain.handle('fs:listScanDevices', () => {
  const helperPath = getScanHelperPath()
  if (!fs.existsSync(helperPath))
    return Promise.resolve({ ok: false, devices: [], error: 'Scanner helper not found.' })

  return new Promise<{ ok: boolean; devices: { ID: string; Name: string }[]; error?: string }>(resolve => {
    const child = spawn(helperPath, ['list'])
    let stdout = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.on('close', () => {
      try { resolve(JSON.parse(stdout.trim())) }
      catch { resolve({ ok: false, devices: [], error: 'Failed to list devices' }) }
    })
    child.on('error', (err: Error) => resolve({ ok: false, devices: [], error: err.message }))
  })
})

ipcMain.handle('fs:stopScanWatcher', () => stopScanWatcher())

// ── Folder picker ─────────────────────────────────────────────────────────────
ipcMain.handle('fs:pickFolder', async () => {
  const result = await dialog.showOpenDialog({ properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0]
})

// ── Delete file ───────────────────────────────────────────────────────────────
ipcMain.handle('fs:deleteFile', async (_e, filePath: string) => {
  const { execFile } = await import('child_process')
  return new Promise(resolve => {
    const script = `Remove-Item -LiteralPath '${filePath.replace(/'/g,"''")}' -Force`
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], (err, _out, stderr) => {
      if (err || stderr.trim()) { resolve({ ok: false, error: stderr.trim() || String(err) }); return }
      try { const ann = annFile(filePath); if (fs.existsSync(ann)) fs.unlinkSync(ann) } catch {}
      resolve({ ok: true })
    })
  })
})

// ── Copy file (creates "(Copy N)" sibling) ────────────────────────────────────
ipcMain.handle('fs:copyFile', async (_e, srcPath: string) => {
  const { execFile } = await import('child_process')
  const dir  = path.dirname(srcPath)
  const ext  = path.extname(srcPath)
  const base = path.basename(srcPath, ext)
  let n = 2
  let destPath = path.join(dir, `${base} (Copy ${n})${ext}`)
  while (fs.existsSync(destPath)) { n++; destPath = path.join(dir, `${base} (Copy ${n})${ext}`) }
  return new Promise(resolve => {
    const script = `Copy-Item -LiteralPath '${srcPath.replace(/'/g,"''")}' -Destination '${destPath.replace(/'/g,"''")}' -Force`
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], (err, _out, stderr) => {
      if (err || stderr.trim()) { resolve({ ok: false, error: stderr.trim() || String(err) }); return }
      resolve({ ok: true, destPath })
    })
  })
})

// ── Save PDF bytes back to disk ───────────────────────────────────────────────
ipcMain.handle('fs:savePdf', async (_e, filePath: string, bytes: ArrayBuffer) => {
  try {
    fs.writeFileSync(filePath, Buffer.from(bytes))
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

// ── Print file (full doc) ─────────────────────────────────────────────────────
// Printing a PDF has three layers, tried in order, so a machine that lacks a
// print-verb association (Allen, 2026-11-04: "No application is associated with the
// specified file") still prints:
//   1. Start-Process -Verb Print — the user's own PDF app. Works where configured;
//      unchanged, so no machine that prints today regresses.
//   2. Chromium via a hidden BrowserWindow — needs no file association at all.
//   3. Open the PDF in the default app so the user can Ctrl+P it themselves.
function startProcessPrint(filePath: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    const script = `Start-Process -FilePath '${filePath.replace(/'/g,"''")}' -Verb Print`
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], (err, _out, stderr) => {
      if (err || stderr.trim()) resolve({ ok: false, error: stderr.trim() || String(err) })
      else resolve({ ok: true })
    })
  })
}

function electronPrintPdf(filePath: string): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    // Shown (not hidden): a print dialog attached to a hidden window can fail to
    // surface and hang. A brief Chromium window with the PDF + print dialog is fine.
    let win: BrowserWindow | null = new BrowserWindow({ show: true, width: 900, height: 700, title: 'Print', webPreferences: { sandbox: false } })
    let settled = false
    const done = (r: { ok: boolean; error?: string }) => {
      if (settled) return
      settled = true
      try { win?.destroy() } catch { /* already gone */ }
      win = null
      resolve(r)
    }
    win.webContents.once('did-finish-load', () => {
      // Give Chromium's PDF viewer a moment to lay out before invoking print.
      setTimeout(() => {
        win?.webContents.print({ silent: false, printBackground: true }, (success, reason) => {
          done(success ? { ok: true } : { ok: false, error: reason || 'Printing was canceled.' })
        })
      }, 700)
    })
    win.webContents.once('did-fail-load', (_e, _code, desc) => done({ ok: false, error: `Could not open the PDF to print: ${desc}` }))
    win.loadURL(pathToFileURL(filePath).toString()).catch((e: unknown) => done({ ok: false, error: String(e) }))
    setTimeout(() => done({ ok: false, error: 'Print timed out.' }), 60000)
  })
}

async function printPdf(filePath: string): Promise<{ ok: boolean; error?: string }> {
  const viaVerb = await startProcessPrint(filePath)
  if (viaVerb.ok) return viaVerb
  const viaChromium = await electronPrintPdf(filePath)
  if (viaChromium.ok) return viaChromium
  // Last resort: open it so the user can print manually, and say so.
  try { await shell.openPath(filePath) } catch { /* best effort */ }
  return { ok: false, error: 'Could not print directly on this PC. The file was opened — press Ctrl+P to print it.' }
}

ipcMain.handle('fs:printFile', async (_e, filePath: string) => printPdf(filePath))

// Print a self-contained HTML note: render it in Chromium (which honours its embedded
// fonts and @media print CSS) rather than the PDF print-verb path. Falls back to opening
// the file for a manual Ctrl+P if the render-print can't complete.
ipcMain.handle('fs:printHtml', async (_e, filePath: string) => {
  const viaChromium = await electronPrintPdf(filePath)
  if (viaChromium.ok) return viaChromium
  try { await shell.openPath(filePath) } catch { /* best effort */ }
  return { ok: false, error: 'Could not print directly on this PC. The note was opened — press Ctrl+P to print it.' }
})

// ── Print bytes (single page) — write temp file and print ─────────────────────
ipcMain.handle('fs:printBytes', async (_e, bytes: ArrayBuffer) => {
  const tmpPath = path.join(app.getPath('temp'), `bellomy-print-${Date.now()}.pdf`)
  try {
    fs.writeFileSync(tmpPath, Buffer.from(bytes))
    return await printPdf(tmpPath)
  } catch (e: unknown) { return { ok: false, error: String(e) } }
})

// ── Rename folder ─────────────────────────────────────────────────────────────
ipcMain.handle('fs:renameFolder', async (_e, folderPath: string, newName: string) => {
  const { execFile } = await import('child_process')
  const parent  = path.dirname(folderPath)
  const newPath = path.join(parent, newName)
  if (fs.existsSync(newPath)) return { ok: false, error: 'A folder with that name already exists.' }
  return new Promise(resolve => {
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
       `Rename-Item -LiteralPath '${folderPath.replace(/'/g,"''")}' -NewName '${newName.replace(/'/g,"''")}'`],
      (err, _out, stderr) => {
        if (err || stderr.trim()) { resolve({ ok: false, error: stderr.trim() || String(err) }); return }
        resolve({ ok: true, newPath })
      }
    )
  })
})

// ── Open a file in its default native application ────────────────────────────
ipcMain.handle('fs:openFile', async (_e, filePath: string) => {
  try {
    if (!fs.existsSync(filePath)) return { ok: false, error: 'File not found.' }
    const result = await shell.openPath(filePath)
    if (result) return { ok: false, error: result || 'No application is associated with this file type.' }
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

// ── Create a subfolder ────────────────────────────────────────────────────────
ipcMain.handle('fs:createFolder', async (_e, parentPath: string, name: string) => {
  try {
    const clean = name.trim()
    if (!clean) return { ok: false, error: 'Folder name cannot be empty.' }
    const dest = path.join(parentPath, clean)
    if (fs.existsSync(dest)) return { ok: false, error: 'A folder with that name already exists.' }
    fs.mkdirSync(dest, { recursive: true })
    return { ok: true, path: dest }
  } catch (err: unknown) { return { ok: false, error: String(err) } }
})

// ── Native OS file drag (lets users drag files from the panel to email, browser, etc.) ──
ipcMain.on('fs:startNativeDrag', (event, filePaths: string[]) => {
  const paths = filePaths.filter(p => fs.existsSync(p))
  if (paths.length === 0) return
  // Build a guaranteed non-empty drag icon. The previous base64 data-URL
  // decoded to an EMPTY nativeImage, so startDrag threw "Must specify
  // non-empty 'icon' option" and the drag silently never started — which is
  // why dragging to another program never worked. A solid bitmap always
  // decodes to a valid image.
  const s = 24
  const bmp = Buffer.alloc(s * s * 4)
  for (let i = 0; i < bmp.length; i += 4) { bmp[i] = 0x88; bmp[i + 1] = 0x88; bmp[i + 2] = 0x88; bmp[i + 3] = 0xff }
  const icon = nativeImage.createFromBitmap(bmp, { width: s, height: s })
  try {
    event.sender.startDrag({ file: paths[0], files: paths, icon })
  } catch (err) {
    console.error('fs:startNativeDrag: startDrag failed:', err)
  }
})

// ── Create a rich Notes file (styled HTML stationery, edited in-app) ──────────
// The marker <meta name="bellomy-notes"> tells the renderer to open this in the
// built-in rich editor instead of the read-only HTML viewer. The content region
// is .bw-content, bracketed by markers so edits swap cleanly. The file is a valid,
// self-contained page: it also opens and prints from any browser.
function notesTemplate(title: string, metaMain: string, metaSub: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="bellomy-notes" content="1">
<title>${title}</title>
<style id="bw-fonts">${NOTES_FONT_FACE_MAP[DEFAULT_NOTE_FONT]}</style>
<style>
  :root{--ink:#2a2118;--ink-soft:#5a4e3f;--gold:#A8771F;--gold-deep:#7a5615;--paper:#fffdf6;}
  *{box-sizing:border-box;}
  html,body{margin:0;padding:0;height:100%;}
  body{font-family:Georgia,Cambria,'Times New Roman',serif;color:var(--ink);
    background:#e7dfcc;background-image:radial-gradient(1200px 600px at 50% -5%,#f8f2e3,#e3dbc6);
    padding:26px 16px;-webkit-font-smoothing:antialiased;}
  .sheet{max-width:780px;margin:0 auto;background:var(--paper);border:1px solid #e6dcc4;border-radius:4px;
    box-shadow:0 12px 40px rgba(60,46,20,.20);position:relative;overflow:hidden;padding-bottom:56px;}
  .sheet::before{content:'';position:absolute;top:0;left:0;right:0;height:6px;
    background:linear-gradient(90deg,var(--gold-deep),var(--gold),#ecd58a,var(--gold));}
  .lh{padding:30px 52px 16px;border-bottom:1px solid #efe4cb;display:flex;align-items:flex-end;justify-content:space-between;gap:16px;}
  .firm{font-size:23px;font-weight:700;letter-spacing:.3px;}
  .firm .amp{color:var(--gold);}
  .tag{font-family:Arial,Helvetica,sans-serif;font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:var(--gold-deep);margin-top:3px;}
  .meta{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:var(--ink-soft);text-align:right;line-height:1.7;}
  .meta b{color:var(--ink);font-size:12px;}
  .bw-content{padding:28px 52px 0;min-height:560px;font-family:'Permanent Marker',cursive;color:#C0392B;font-size:22px;line-height:1.45;outline:none;}
  .bw-content:empty::before{content:'Start typing your notes\\2026';color:#bcae95;font-style:italic;}
  .bw-content p{margin:0 0 12px;}
  @media print{body{background:#fff;padding:0;}.sheet{box-shadow:none;border:none;}}
</style>
</head>
<body>
  <div class="sheet">
    <div class="lh">
      <div><div class="firm">Bellomy <span class="amp">Accounting</span></div><div class="tag">Client Notes</div></div>
      <div class="meta">${metaMain}<br>${metaSub}</div>
    </div>
    <div class="bw-content" contenteditable="true"><!--bw-content-start--><!--bw-content-end--></div>
  </div>
</body>
</html>`
}

// Serves the current embedded handwriting @font-face CSS to the renderer so the notes
// editor can inject it into any note it opens — including ones created before a font
// was added — so every toolbar font renders and is persisted on the next save.
ipcMain.handle('notes:fontFaces', () => NOTES_FONT_FACES)
// family name -> its @font-face CSS, so the editor can embed only the fonts a note uses.
ipcMain.handle('notes:fontFaceMap', () => NOTES_FONT_FACE_MAP)

ipcMain.handle('fs:createNotesFile', async (_e, folderPath: string, author?: string) => {
  try {
    const folderName = path.basename(folderPath)
    const yearMatch = folderName.match(/\d{4}/)
    const dateStr = new Date().toISOString().slice(0, 10)
    const authorPart = author?.trim() ? ` - ${author.trim()}` : ''
    const baseName = yearMatch ? `${yearMatch[0]} Notes${authorPart} - ${dateStr}` : `Notes${authorPart} - ${dateStr}`
    let dest = path.join(folderPath, `${baseName}.html`)
    let n = 2
    while (fs.existsSync(dest)) { dest = path.join(folderPath, `${baseName} (${n}).html`); n++ }
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const sub: string[] = []
    if (author?.trim()) sub.push('Prepared by ' + esc(author.trim()))
    sub.push(new Date().toLocaleDateString())
    fs.writeFileSync(dest, notesTemplate(esc(baseName), `<b>${esc(folderName)}</b>`, sub.join(' &middot; ')), 'utf8')
    return { ok: true, path: dest }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

// ── Read / write a plain text file (Notes) ────────────────────────────────────
ipcMain.handle('fs:readTextFile', async (_e, filePath: string) => {
  try { return { ok: true, content: fs.readFileSync(filePath, 'utf8') } }
  catch (e: unknown) { return { ok: false, error: String(e) } }
})

ipcMain.handle('fs:writeTextFile', async (_e, filePath: string, content: string) => {
  try { fs.writeFileSync(filePath, content, 'utf8'); return { ok: true } }
  catch (e: unknown) { return { ok: false, error: String(e) } }
})

// ── Find a client's 1040/1120/1065/990 (most recent year) ────────────────────
function findTaxFormSync(clientPath: string): { path: string; name: string; year: string | null } | null {
  const formRe     = /(1040|1120s?|1065|990)/i
  const excludeRe  = /(1040-?(es|v|x|sr)|1120-?(w|x)|990-?(es|w|t|x|pf)|1065-?x|8879|8453|authorization|engagement|e-?file)/i
  const taxRetRe   = /tax\s*return/i
  const amendedRe  = /amend/i
  const federalRe  = /\b(us|u\.s\.|federal|fed)\b/i
  const reviewRe   = /review|draft|proforma/i
  const results: { path: string; name: string; year: string | null; score: number }[] = []

  function walk(dir: string, depth: number, year: string | null) {
    if (depth > 5) return
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'Private') continue
        const yr = /^\d{4}$/.test(e.name) ? e.name : year
        walk(full, depth + 1, yr)
      } else if (/\.pdf$/i.test(e.name)) {
        if (amendedRe.test(e.name)) continue
        let score = 0
        if (formRe.test(e.name) && !excludeRe.test(e.name)) score += 100
        else if (taxRetRe.test(e.name)) score += 10
        else continue
        if (federalRe.test(e.name)) score += 50
        if (reviewRe.test(e.name)) score -= 200
        results.push({ path: full, name: e.name, year, score })
      }
    }
  }
  walk(clientPath, 0, null)
  if (results.length === 0) return null
  results.sort((a, b) => (b.year ?? '0').localeCompare(a.year ?? '0') || b.score - a.score)
  return results[0]
}

function findTaxFormsSync(clientPath: string): { path: string; name: string; year: string | null }[] {
  const formRe     = /(1040|1120s?|1065|990)/i
  const excludeRe  = /(1040-?(es|v|x|sr)|1120-?(w|x)|990-?(es|w|t|x|pf)|1065-?x|8879|8453|authorization|engagement|e-?file)/i
  const taxRetRe   = /tax\s*return/i
  const amendedRe  = /amend/i
  const federalRe  = /\b(us|u\.s\.|federal|fed)\b/i
  const reviewRe   = /review|draft|proforma/i
  const results: { path: string; name: string; year: string | null; score: number }[] = []

  function walk(dir: string, depth: number, year: string | null) {
    if (depth > 5) return
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name === 'Private') continue
        const yr = /^\d{4}$/.test(e.name) ? e.name : year
        walk(full, depth + 1, yr)
      } else if (/\.pdf$/i.test(e.name)) {
        if (amendedRe.test(e.name)) continue
        let score = 0
        if (formRe.test(e.name) && !excludeRe.test(e.name)) score += 100
        else if (taxRetRe.test(e.name)) score += 10
        else continue
        if (federalRe.test(e.name)) score += 50
        if (reviewRe.test(e.name)) score -= 200
        results.push({ path: full, name: e.name, year, score })
      }
    }
  }
  walk(clientPath, 0, null)
  results.sort((a, b) => (b.year ?? '0').localeCompare(a.year ?? '0') || b.score - a.score)
  return results
}

ipcMain.handle('fs:findTaxForm', async (_e, clientPath: string) => {
  try {
    return { ok: true, result: findTaxFormSync(clientPath) }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

ipcMain.handle('fs:findTaxForms', async (_e, clientPath: string) => {
  try {
    return { ok: true, results: findTaxFormsSync(clientPath) }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

// ── Hoist folder: copy a folder's full contents to a temp "cabinet" ──────────
// PowerShell Copy-Item — fs.cpSync/copyFile throw "UNKNOWN" on TaxDome's mapped
// virtual drive (same reason moves use PowerShell). Handles files and, with
// recursive, whole folder trees.
async function psCopyItem(src: string, dest: string, recursive: boolean): Promise<void> {
  const { execFile } = await import('child_process')
  const rec = recursive ? ' -Recurse' : ''
  const script = `Copy-Item -LiteralPath '${src.replace(/'/g, "''")}' -Destination '${dest.replace(/'/g, "''")}'${rec} -Force`
  await new Promise<void>((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], (err, _out, stderr) => {
      if (err || (stderr && stderr.trim())) reject(new Error(stderr?.trim() || String(err)))
      else resolve()
    })
  })
}

ipcMain.handle('fs:hoistFolder', async (_e, folderPath: string) => {
  try {
    const id = crypto.randomUUID()
    const dest = path.join(app.getPath('temp'), 'bellomy-hoist', id, path.basename(folderPath))
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    await psCopyItem(folderPath, dest, true)
    return { ok: true, path: dest }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})

// ── Unhoist: copy back any newly created files, then delete the temp cabinet ─
ipcMain.handle('fs:unhoistFolder', async (_e, hoistPath: string, originalFolder: string) => {
  try {
    // Only ever delete inside our own temp hoist directory
    const hoistRoot = path.join(app.getPath('temp'), 'bellomy-hoist')
    const resolved = path.resolve(hoistPath)
    if (!resolved.startsWith(path.resolve(hoistRoot) + path.sep)) {
      return { ok: false, error: 'Refusing to delete outside the hoist temp directory.' }
    }

    // Copy back any files/folders that were newly created in the hoisted
    // copy and don't exist in the original folder
    async function copyNewEntries(srcDir: string, destDir: string): Promise<void> {
      let entries: fs.Dirent[]
      try { entries = fs.readdirSync(srcDir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const srcFull = path.join(srcDir, e.name)
        const destFull = path.join(destDir, e.name)
        if (e.isDirectory()) {
          if (fs.existsSync(destFull)) {
            await copyNewEntries(srcFull, destFull)
          } else {
            await psCopyItem(srcFull, destFull, true) // copies back onto the TaxDome drive
          }
        } else if (!fs.existsSync(destFull)) {
          fs.mkdirSync(destDir, { recursive: true })
          await psCopyItem(srcFull, destFull, false)
        }
      }
    }
    if (originalFolder) await copyNewEntries(resolved, originalFolder)

    // Remove the per-hoist parent directory (one level up from the copied folder)
    const hoistDir = path.dirname(resolved)
    fs.rmSync(hoistDir, { recursive: true, force: true })
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: String(e) }
  }
})
