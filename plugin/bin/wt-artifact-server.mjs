#!/usr/bin/env node

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ARTIFACT_CHECK_EXIT_CODES,
  ARTIFACT_SERVER_ID,
  ARTIFACT_SERVER_VERSION,
  artifactDiscoveryPath,
  artifactIntentPath,
  artifactRegistrationsDir,
  artifactServerProcessStatus,
  artifactUid,
  artifactUrlResult,
  assignArtifactMounts,
  atomicWriteJson,
  checkArtifactUrl,
  configuredArtifactPort,
  detectTailscale,
  ensureSecureStateDir,
  formatArtifactCheck,
  listenArtifactLoopback,
  listenArtifactTailnet,
  normalizeRoots,
  pathIsDenied,
  pathIsUnder,
  probeArtifactServer,
  readArtifactDiscovery,
  registrationPidStatus,
} from './lib/artifact-server.mjs'
import { handleHelpFlag } from './lib/cli-help.mjs'
import { markdownTitle } from './lib/artifact-markdown-title.mjs'
import { lockedScriptReason } from './lib/artifact-script-check.mjs'
import { readArtifactScriptSource } from './lib/host/artifact-script-source.mjs'
import { closeMarkdownFence, markdownFenceTag, markdownScripts, MERMAID_FILE } from './lib/artifact-mermaid.mjs'
import { artifactMermaidRouteIndex, artifactMermaidRouteMatches, readArtifactAsset } from './lib/host/artifact-assets.mjs'
import { formatTailnetStatus, normalizeTailnetHost } from './lib/artifact-tailnet.mjs'
import { ArtifactTailnetAdmission } from './lib/artifact-tailnet-admission.mjs'
import { hostProcfs } from './lib/host/procfs.mjs'
import { hostAdapter } from './lib/host/adapter.mjs'
import { acquireArtifactControlClaim } from './lib/host/artifact-control-claim.mjs'
import { resolveWorkflowToolboxOption } from './lib/plugin-options.mjs'
import { signalProcess } from './lib/host/process-signal-boundary.mjs'
import { isInvokedDirectly } from './lib/host/entry-guard.mjs'
import { ARTIFACT_MEDIA_TYPES, sendArtifactMedia } from './lib/host/artifact-media.mjs'

const HELP = `wt-artifact-server - serve registered artifacts through local or tailnet URLs

Usage:
  wt-artifact-server serve
  wt-artifact-server url <path> [--remote | --local] [--check] [--allow-locked]
  wt-artifact-server status
  wt-artifact-server stop [--force]
  wt-artifact-server restart [--force]

  url prints the tailnet URL by default; if none exists, it prints the local URL
  with a reason on stderr. Tools on this host (Playwright, curl, a local fetch)
  use --local.

Configuration:
  WT_ARTIFACT_SERVER=0              disable the session monitor
  WT_ARTIFACT_SERVER_PORT           first candidate port (default: per-user 48000-48999)
  WT_ARTIFACT_SERVER_ROOTS          path-delimited name=path or bare-path list
  WT_ARTIFACT_SERVER_IDLE_GRACE_S   dead-session grace (default: 600)
  WT_ARTIFACT_SERVER_DENY           comma-separated additional denied basename patterns

Options:
  --force     stop or restart despite registered sessions
  --remote    print the tailnet URL or exit 3 without falling back
  --local     always print the localhost URL (mutually exclusive with --remote)
  --allow-locked  print the link even when the page's scripts are blocked by its policy
  --check     after printing the URL, fetch it (from the host tailscale runs on with
              a tailnet URL) and report on stderr: exit 0 reachable, 4 unreachable,
              5 unverified; 3 means no URL could be printed, 2 is a usage error.
              A remote URL is checked from the host tailscale runs on, not from a peer.
  --help, -h  print this text and exit 0
`

const CONTENT_TYPES = new Map(Object.entries({
  '.css': 'text/css; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.pdf': 'application/pdf', '.png': 'image/png',
  '.svg': 'image/svg+xml; charset=utf-8', '.webp': 'image/webp', '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
}))

function escapeHtml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export function inlineMarkdown(value) {
  const formatted = value.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>')
  return markdownLinks(formatted)
}

function markdownLinks(value) {
  let result = '', offset = 0, opening = value.indexOf('[')
  while (opening !== -1) {
    const closing = value.indexOf(']', opening + 1)
    if (closing === -1) break
    const url = value.slice(closing + 1).match(/^\(([^\s)]+)\)/)
    if (closing > opening + 1 && url) {
      result += value.slice(offset, opening) + `<a href="${url[1]}">${value.slice(opening + 1, closing)}</a>`
      offset = closing + 1 + url[0].length
      opening = value.indexOf('[', offset)
    } else opening = value.indexOf('[', closing + 1)
  }
  return result + value.slice(offset)
}

function tableCells(line) {
  const value = line.trim()
  const cells = []
  let cell = ''
  let delimiterCount = 0
  let inCode = false
  let endedWithDelimiter = false
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === '\\' && value[index + 1] === '|') {
      cell += '|'
      index += 1
      endedWithDelimiter = false
    } else if (character === '`') {
      cell += character
      inCode = !inCode
      endedWithDelimiter = false
    } else if (character === '|' && !inCode) {
      cells.push(cell.trim())
      cell = ''
      delimiterCount += 1
      endedWithDelimiter = true
    } else {
      cell += character
      endedWithDelimiter = false
    }
  }
  cells.push(cell.trim())
  if (delimiterCount === 0) return null
  if (value.startsWith('|')) cells.shift()
  if (endedWithDelimiter) cells.pop()
  return cells
}

function htmlPage(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><style>body{font:16px/1.55 system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#202124}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f5f5;padding:1rem;border-radius:.35rem}code{font-family:ui-monospace,monospace}a{color:#0759b6}.table-scroll{overflow-x:auto}table{border-collapse:collapse;min-width:max-content}th,td{border:1px solid #bbb;padding:.35rem .6rem;text-align:left}</style></head><body>${body}</body></html>`
}

function markdownTable({ line, lines, lineIndex }, flush) {
  const headers = tableCells(line)
  const separators = tableCells(lines[lineIndex + 1] ?? '')
  if (!(headers && separators && headers.length === separators.length &&
    separators.every((cell) => /^:?-{3,}:?$/.test(cell)))) return null
  flush()
  const body = []
  let nextIndex = lineIndex + 2
  while (nextIndex < lines.length) {
    const cells = tableCells(lines[nextIndex])
    if (!cells || cells.length > headers.length) break
    while (cells.length < headers.length) cells.push('')
    const row = cells.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join('')
    body.push(`<tr>${row}</tr>`)
    nextIndex += 1
  }
  return { headers, body, nextIndex }
}

function renderTable(table) {
  const headers = table.headers.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('')
  return `<div class="table-scroll"><table><thead><tr>${headers}</tr></thead><tbody>${table.body.join('')}</tbody></table></div>`
}

function markdownListItem(line, { output, listOpen, flushParagraph, openList }) {
  const item = markdownLineToken(line, /^[-*+]/)
  if (!item) return false
  flushParagraph()
  if (!listOpen) output.push('<ul>')
  openList()
  output.push(`<li>${inlineMarkdown(item[1])}</li>`)
  return true
}

function markdownLineToken(line, prefix) {
  const marker = prefix.exec(line)
  if (!marker) return null
  const start = marker[0].length
  let end = start
  while (end < line.length && /\s/.test(line[end])) end++
  if (end === start) return null
  // The old greedy whitespace match backtracks one character for an all-space body.
  if (end === line.length) {
    if (end - start < 2) return null
    end--
  }
  const body = line.slice(end)
  const match = /^(.+)$/.exec(body)
  if (!match) return null
  return [line, match[1], marker[1]]
}

export function renderMarkdown(source, fallback) {
  const lines = escapeHtml(source).split(/\r?\n/)
  const output = []
  let paragraph = []
  let listOpen = false
  const fence = { open: false, mermaid: false, hasMermaid: false }
  const flushParagraph = () => {
    if (paragraph.length > 0) output.push(`<p>${inlineMarkdown(paragraph.join(' '))}</p>`)
    paragraph = []
  }
  const closeList = () => {
    if (listOpen) output.push('</ul>')
    listOpen = false
  }
  let nextLineIndex
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex = nextLineIndex) {
    nextLineIndex = lineIndex + 1
    const line = lines[lineIndex]
    const fenceTag = markdownFenceTag(line, fence)
    if (fenceTag !== null) {
      flushParagraph(); closeList(); output.push(fenceTag)
      continue
    }
    if (fence.open) { output.push(`${line}\n`); continue }
    const table = markdownTable({ line, lines, lineIndex }, () => { flushParagraph(); closeList() })
    if (table) {
      output.push(renderTable(table))
      nextLineIndex = table.nextIndex; continue
    }
    const heading = markdownLineToken(line, /^(#{1,6})/)
    if (heading) {
      flushParagraph(); closeList(); output.push(`<h${heading[2].length}>${inlineMarkdown(heading[1])}</h${heading[2].length}>`)
      continue
    }
    if (markdownListItem(line, { output, listOpen, flushParagraph, openList: () => { listOpen = true } })) continue
    if (line.trim() === '') { flushParagraph(); closeList() } else paragraph.push(line)
  }
  flushParagraph(); closeList(); if (fence.open) output.push(closeMarkdownFence(fence))
  return { html: htmlPage(markdownTitle(source, fallback), output.join('\n')), hasMermaid: fence.hasMermaid }
}

function decodeRequestPath(rawUrl) {
  const rawPath = rawUrl.split('?', 1)[0]
  const segments = []
  try {
    for (const rawSegment of rawPath.split('/')) {
      let decoded = rawSegment
      for (let pass = 0; pass < 3; pass += 1) {
        const next = decodeURIComponent(decoded)
        if (next === decoded) break
        decoded = next
      }
      if (decoded.includes('\0')) return null
      for (const segment of decoded.split(/[\\/]/)) {
        if (segment === '..') return null
        if (segment !== '' && segment !== '.') segments.push(segment)
      }
    }
  } catch { return undefined }
  return segments
}

function send(response, method, statusCode, body, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body)
  response.writeHead(statusCode, {
    'Content-Type': contentType, 'Content-Length': buffer.length, 'X-Content-Type-Options': 'nosniff', ...extraHeaders,
  })
  response.end(method === 'HEAD' ? undefined : buffer)
}

const GENERATED_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
const RAW_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"
const RICH_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; img-src data:; media-src data:; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'"
const ANNOTATABLE_CSP = "default-src 'none'; script-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const INTERACTIVE_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"
const REGISTRATION_OWNERSHIP_MISS_LIMIT = 3

function fileContentType(file) {
  return CONTENT_TYPES.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream'
}

const HTML_MODE_CSP = new Map([['rich', RICH_CSP], ['annotatable', ANNOTATABLE_CSP], ['interactive', INTERACTIVE_CSP]])

function htmlCsp(file) {
  const mode = /^\s*<!--\s*wt-artifact-server:\s*(rich|annotatable|interactive)\s*-->/i.exec(file.toString('utf8', 0, 256))?.[1].toLowerCase()
  return HTML_MODE_CSP.get(mode) ?? RAW_CSP
}

async function directoryPage(root, target, urlSegments) {
  const entries = await readdir(target, { withFileTypes: true })
  const visible = []
  for (const entry of entries) {
    try {
      const canonical = realpathSync(path.join(target, entry.name))
      const relative = path.relative(root.canonical, canonical)
      if (!pathIsUnder(root.canonical, canonical) || pathIsDenied([path.basename(root.canonical), ...relative.split(path.sep)], root.deny)) continue
      visible.push(entry)
    } catch { /* Unreadable directory entries are omitted. */ }
  }
  visible.sort((left, right) => left.name.localeCompare(right.name))
  const requestPath = `/${urlSegments.map(encodeURIComponent).join('/')}/`
  const parent = target === root.canonical ? '' : '<li><a href="../">../</a></li>'
  const items = visible.map((entry) => {
    const suffix = entry.isDirectory() ? '/' : ''
    return `<li><a href="${requestPath}${encodeURIComponent(entry.name)}${suffix}">${escapeHtml(entry.name)}${suffix}</a></li>`
  }).join('\n')
  return htmlPage(`${urlSegments.at(-1)}/ — ${requestPath}`, `<h1>Index of ${escapeHtml(requestPath)}</h1><ul>${parent}${items}</ul>`)
}

function idleGraceMs() {
  const seconds = Number(resolveWorkflowToolboxOption('artifact_server_idle_grace_s').value)
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('WT_ARTIFACT_SERVER_IDLE_GRACE_S must be a non-negative number')
  return seconds * 1_000
}

export function createArtifactTailnetAdmission(service, options = {}) {
  return new ArtifactTailnetAdmission({
    port: service.requestedPort, tailscale: options.tailscale ?? detectTailscale(service.requestedPort),
    ...options,
    listen: async (address) => {
      const listener = await service.listen(address)
      if (service.shuttingDown) listener?.close()
      return listener
    },
    publish: (recovered) => {
      Object.assign(service.discovery, {
        remoteUrl: recovered.remoteUrl, tailnetDetection: recovered.detection, tailnetVia: recovered.via,
        tailnetBinary: recovered.binary, tailnetServeUrl: recovered.serveUrl,
      })
      service.writeDiscovery()
    },
    active: () => Boolean(service.discovery), stopped: () => service.shuttingDown,
  })
}

export class ArtifactService {
  constructor({ now = Date.now, pidStatus = registrationPidStatus } = {}) {
    ensureSecureStateDir()
    this.requestedPort = configuredArtifactPort()
    this.startToken = process.env.WT_ARTIFACT_SERVER_START_TOKEN ?? randomUUID()
    this.tailnetAdmission = createArtifactTailnetAdmission(this)
    this.registrations = new Map()
    this.mountAssignments = new Map()
    this.shuttingDown = false
    this.discovery = undefined
    this.pollTimer = undefined
    this.ownershipMisses = 0
    this.now = now
    this.pidStatus = pidStatus
    this.noLiveSince = this.now()
    this.servers = []
    this.diagnosticFile = process.env.WT_ARTIFACT_SERVER_TEST_MODE === '1'
      ? process.env.WT_ARTIFACT_SERVER_TEST_SWEEP_DIAGNOSTIC
      : null
  }

  diagnose(value) {
    if (!this.diagnosticFile) return
    try { appendFileSync(this.diagnosticFile, `${JSON.stringify({ at: new Date().toISOString(), ...value })}\n`) } catch {
      // Diagnostics must not alter server behavior.
    }
  }

  liveRoots() {
    const candidates = []
    for (const [registrationId, registration] of this.registrations) {
      if (!registration.live) continue
      for (const root of registration.roots) candidates.push({ ...root, registrationId, deny: registration.deny })
    }
    return assignArtifactMounts(candidates, this.mountAssignments)
  }

  writeDiscovery(roots = this.liveRoots()) {
    if (!this.discovery) return
    this.discovery.roots = roots.map((root) => ({ name: root.name, path: root.canonical }))
    this.discovery.mounts = [...this.mountAssignments].map(([canonical, name]) => ({ name, path: canonical }))
    atomicWriteJson(artifactDiscoveryPath(), this.discovery)
  }

  readRegistration(file) {
    const registrationPath = path.join(artifactRegistrationsDir(), file)
    const info = statSync(registrationPath)
    // Node reports synthetic permission bits on Windows; 0600 is a POSIX ownership contract.
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o777) !== 0o600)) throw new Error('registration must be a mode-0600 file')
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('registration is owned by another uid')
    const value = JSON.parse(readFileSync(registrationPath, 'utf8'))
    validateRegistration(value)
    const roots = normalizeRoots(value.roots).map((root) => ({
      name: root.name, declared: root.path, canonical: realpathSync(root.path),
    }))
    let identity = null
    if (value.identity && value.identity.pid === value.pid && Array.isArray(value.identity.argv) &&
      Number.isFinite(value.identity.startTime)) identity = value.identity
    return { pid: value.pid, identity, roots, deny: value.deny, live: false, deadAt: null }
  }

  syncRegistrationFiles() {
    const files = new Set(readdirSync(artifactRegistrationsDir()).filter((file) => file.endsWith('.json')))
    let cleanRemoval = false
    for (const [file, registration] of this.registrations) {
      if (!files.has(file)) {
        this.diagnose({ file, pid: registration.pid, filePresent: false, fileMtimeMs: null, decision: 'file-absent-remove' })
        if (registration.live) cleanRemoval = true
        this.registrations.delete(file)
      }
    }
    for (const file of files) {
      if (!this.registrations.has(file)) {
        try { this.registrations.set(file, this.readRegistration(file)) } catch { /* Invalid registrations are ignored. */ }
      }
    }
    return cleanRemoval
  }

  registrationEvidence(file) {
    const registrationPath = path.join(artifactRegistrationsDir(), file)
    const filePresent = existsSync(registrationPath)
    let fileMtimeMs = null
    try { fileMtimeMs = statSync(registrationPath).mtimeMs } catch {
      // Presence and mtime are diagnostic evidence; the sweep decision remains authoritative.
    }
    return { filePresent, fileMtimeMs, classifier: null }
  }

  expireRegistration(file, registration, now, evidence) {
    if (now >= registration.deadAt + idleGraceMs()) {
      this.diagnose({ file, pid: registration.pid, ...evidence, decision: 'gone-remove', deadAt: new Date(registration.deadAt).toISOString() })
      rmSync(path.join(artifactRegistrationsDir(), file), { force: true })
      this.registrations.delete(file)
    } else {
      this.diagnose({ file, pid: registration.pid, ...evidence, decision: 'gone-wait-grace', deadAt: new Date(registration.deadAt).toISOString() })
    }
  }

  async scanRegistrations() {
    if (this.shuttingDown) return
    const cleanRemoval = this.syncRegistrationFiles()
    const now = this.now()
    let liveCount = 0
    let nextDeadline = Infinity
    for (const [file, registration] of this.registrations) {
      registration.live = false
      const evidence = this.registrationEvidence(file)
      try {
        const status = this.pidStatus(registration.pid, {
          expectedIdentity: registration.identity,
          diagnostic: (value) => { evidence.classifier = value },
        })
        requireLiveStatus(status)
        registration.live = true
        registration.deadAt = null
        liveCount += 1
        this.diagnose({ file, pid: registration.pid, ...evidence, decision: liveDecision(status) })
      } catch (error) {
        if (error?.code === 'EPERM') {
          registration.live = true
          registration.deadAt = null
          liveCount += 1
        } else {
          registration.deadAt ??= now
          nextDeadline = Math.min(nextDeadline, registration.deadAt + idleGraceMs())
          this.expireRegistration(file, registration, now, evidence)
        }
      }
    }
    if (liveCount > 0) this.noLiveSince = null
    else this.noLiveSince ??= now
    this.writeDiscovery()
    if (this.isIdle(liveCount, cleanRemoval, now, nextDeadline)) await this.shutdown('idle')
  }

  isIdle(liveCount, cleanRemoval, now, nextDeadline) {
    return liveCount === 0 && (cleanRemoval || now >= this.noLiveSince + idleGraceMs() || (nextDeadline !== Infinity && now >= nextDeadline))
  }

  get tailscale() { return this.tailnetAdmission.tailscale }

  async requestMethod(request, response) {
    const admission = this.tailnetAdmission.request(request.headers.host)
    admission.recovery.catch((error) => {
      process.stderr.write(`wt-artifact-server: tailnet recovery failed: ${error.message}\n`)
    })
    const method = request.method ?? ''
    const host = normalizeTailnetHost(request.headers.host)
    if (admission.status === 421) {
      send(response, method, 421, `Misdirected Request: Host "${host ?? '<missing>'}" is not in the allow-list\n`); return null
    }
    if (method !== 'GET' && method !== 'HEAD') {
      send(response, method, 405, 'Method Not Allowed\n', 'text/plain; charset=utf-8', { Allow: 'GET, HEAD' }); return null
    }
    return method
  }

  async handler(request, response) {
    const method = await this.requestMethod(request, response)
    if (method === null) return
    const { requestedPort } = this
    const requestUrl = this.requestUrl(request, response, method)
    if (requestUrl === null) return
    if (requestUrl.pathname === '/__wt-artifact-server/health') {
      send(response, method, 200, `${JSON.stringify({
        service: ARTIFACT_SERVER_ID, version: ARTIFACT_SERVER_VERSION, pid: process.pid,
        uid: artifactUid(), port: requestedPort, startToken: this.startToken,
        processIdentity: this.healthIdentity(),
        registeredSessions: [...this.registrations.values()].filter((registration) => registration.live).length,
      })}\n`, 'application/json; charset=utf-8')
      return
    }
    const segments = this.requestSegments(request, response, method)
    if (segments == null) return
    // The reserved segment is the server's at ANY depth: a Markdown page reached by a non-canonical path (trailing or
    // repeated slash) resolves its relative script URL one level off, and that URL must still land on the bundled
    // build, never on a root file of the same name.
    const reserved = artifactMermaidRouteIndex(segments)
    if (reserved !== -1) {
      if (artifactMermaidRouteMatches(segments, reserved)) {
        send(response, method, 200, await readArtifactAsset(MERMAID_FILE), 'text/javascript; charset=utf-8', { 'Content-Security-Policy': RAW_CSP })
      } else send(response, method, 404, 'Not Found\n')
      return
    }
    const roots = this.liveRoots()
    if (segments.length === 0) {
      const links = roots.map((root) => `<li><a href="${encodeURIComponent(root.name)}/">${escapeHtml(root.name)}/</a></li>`).join('')
      send(response, method, 200, htmlPage(path.posix.sep, `<h1>Artifact roots</h1><ul>${links}</ul>`), 'text/html; charset=utf-8', { 'Content-Security-Policy': GENERATED_CSP })
      return
    }
    const rootRecord = roots.find((root) => root.name === segments[0])
    if (!rootRecord) { send(response, method, 404, 'Not Found\n'); return }
    const target = this.requestTarget(rootRecord, segments.slice(1), response, method)
    if (target === null) return
    return this.serveTarget({ rootRecord, target, segments, response, method, range: request.headers.range, scriptHost: normalizeTailnetHost(request.headers.host) })
  }

  healthIdentity() { return hostAdapter.readProcessIdentity(process.pid) }

  requestSegments(request, response, method) {
    const segments = decodeRequestPath(request.url ?? '/')
    if (segments === undefined) { send(response, method, 400, 'Bad Request\n'); return undefined }
    if (segments === null) { send(response, method, 403, 'Forbidden\n'); return null }
    return segments
  }

  requestUrl(request, response, method) {
    try { return new URL(request.url ?? '/', `http://localhost:${this.requestedPort}`) } catch {
      send(response, method, 400, 'Bad Request\n'); return null
    }
  }

  requestTarget(rootRecord, fileSegments, response, method) {
    if (pathIsDenied([path.basename(rootRecord.canonical), ...fileSegments], rootRecord.deny)) { send(response, method, 403, 'Forbidden\n'); return null }
    try {
      if (realpathSync(rootRecord.declared) !== rootRecord.canonical) { send(response, method, 403, 'Forbidden\n'); return null }
    } catch { send(response, method, 403, 'Forbidden\n'); return null }
    const lexicalTarget = path.resolve(rootRecord.canonical, ...fileSegments)
    if (!pathIsUnder(rootRecord.canonical, lexicalTarget)) { send(response, method, 403, 'Forbidden\n'); return null }
    let target
    try { target = realpathSync(lexicalTarget) } catch { send(response, method, 404, 'Not Found\n'); return null }
    if (!pathIsUnder(rootRecord.canonical, target)) { send(response, method, 403, 'Forbidden\n'); return null }
    const canonicalSegments = path.relative(rootRecord.canonical, target).split(path.sep)
    if (pathIsDenied([path.basename(rootRecord.canonical), ...canonicalSegments], rootRecord.deny)) { send(response, method, 403, 'Forbidden\n'); return null }
    return target
  }

  async serveTarget({ rootRecord, target, segments, response, method, range, scriptHost }) {
    try {
      const info = await stat(target)
      if (info.isDirectory()) {
        send(response, method, 200, await directoryPage(rootRecord, target, segments), 'text/html; charset=utf-8', { 'Content-Security-Policy': GENERATED_CSP }); return
      }
      if (!info.isFile()) { send(response, method, 404, 'Not Found\n'); return }
      const extension = path.extname(target).toLowerCase()
      if (ARTIFACT_MEDIA_TYPES.has(extension)) {
        return await sendArtifactMedia({ target, size: info.size, contentType: ARTIFACT_MEDIA_TYPES.get(extension), range, response, method, csp: RAW_CSP })
      }
      const file = await readFile(target)
      if (extension === '.md') {
        const rendered = markdownScripts(renderMarkdown(file.toString('utf8'), path.basename(target)), { host: scriptHost, depth: segments.length - 1, generatedCsp: GENERATED_CSP })
        send(response, method, 200, rendered.html, 'text/html; charset=utf-8', { 'Content-Security-Policy': rendered.csp })
      } else if (['.txt', '.log', '.json'].includes(extension)) send(response, method, 200, htmlPage(path.basename(target), `<pre>${escapeHtml(file.toString('utf8'))}</pre>`), 'text/html; charset=utf-8', { 'Content-Security-Policy': GENERATED_CSP })
      else if (extension === '.html' || extension === '.htm') send(response, method, 200, file, 'text/html; charset=utf-8', { 'Content-Security-Policy': htmlCsp(file) })
      else send(response, method, 200, file, fileContentType(target), { 'Content-Security-Policy': RAW_CSP })
    } catch { send(response, method, 500, 'Internal Server Error\n') }
  }

  listen(host) {
    const existing = this.servers.find((server) => server.address()?.address === host)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        Promise.resolve(this.handler(request, response)).catch(() => {
          if (!response.headersSent) send(response, request.method ?? '', 500, 'Internal Server Error\n')
          else response.end()
        })
      })
      server.once('error', reject)
      server.listen(this.requestedPort, host, () => {
        server.removeListener('error', reject)
        server.on('error', (error) => process.stderr.write(`wt-artifact-server: ${error.message}\n`))
        this.servers.push(server)
        resolve(server)
      })
    })
  }

  async shutdown() {
    if (this.shuttingDown) return
    this.shuttingDown = true
    if (this.pollTimer) clearInterval(this.pollTimer)
    await Promise.all(this.servers.map((server) => new Promise((resolve) => server.close(resolve))))
    const current = readArtifactDiscovery()
    if (current?.pid === process.pid) rmSync(artifactDiscoveryPath(), { force: true })
    rmSync(artifactIntentPath(), { force: true })
    process.exit(0)
  }

  ownsRegistrationState() {
    try {
      if (!statSync(artifactRegistrationsDir()).isDirectory()) return false
      return readArtifactDiscovery()?.pid === process.pid
    } catch {
      return false
    }
  }

  async pollRegistrations() {
    if (!this.ownsRegistrationState()) {
      this.ownershipMisses += 1
      if (this.ownershipMisses >= REGISTRATION_OWNERSHIP_MISS_LIMIT) await this.shutdown('unregistered')
      return
    }
    this.ownershipMisses = 0
    await this.scanRegistrations()
  }

  async start() {
    const { requestedPort, tailscale } = this
    const listen = (host) => this.listen(host)
    if (!await listenArtifactLoopback(listen, requestedPort)) return
    await listenArtifactTailnet(listen, tailscale, requestedPort)
    this.discovery = {
      version: ARTIFACT_SERVER_VERSION, pid: process.pid, port: requestedPort,
      processIdentity: hostAdapter.readProcessIdentity(process.pid), startToken: this.startToken,
      baseUrl: `http://localhost:${requestedPort}`, remoteUrl: tailscale.remoteUrl,
      tailnetDetection: tailscale.detection, tailnetVia: tailscale.via,
      tailnetBinary: tailscale.binary, tailnetServeUrl: tailscale.serveUrl,
      roots: [], mounts: [], startedAt: new Date().toISOString(),
    }
    await this.scanRegistrations()
    this.writeDiscovery()
    const pollMs = Number(process.env.WT_ARTIFACT_SERVER_REGISTRATION_POLL_MS ?? 2_000)
    if (!Number.isFinite(pollMs) || pollMs < 10) throw new Error('WT_ARTIFACT_SERVER_REGISTRATION_POLL_MS must be at least 10')
    this.pollTimer = setInterval(() => { this.pollRegistrations().catch((error) => process.stderr.write(`wt-artifact-server: ${error.message}\n`)) }, pollMs)
    this.pollTimer.unref()
    const shutdown = () => this.shutdown()
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  }
}

async function serve() {
  // Runtime assignment updates Linux comm; unsupported hosts keep their default name.
  try { process.title = 'wt-artifact-srv' } catch { /* Unsupported hosts retain the default title. */ }
  return new ArtifactService().start()
}

function validateRegistration(value) {
  if (!value || !Number.isSafeInteger(value.pid) || value.pid <= 0 || !Array.isArray(value.roots) ||
    !Array.isArray(value.deny) || !value.deny.every((item) => typeof item === 'string') ||
    typeof value.startedAt !== 'string' || !Number.isFinite(Date.parse(value.startedAt))) throw new Error('invalid registration')
}

function requireLiveStatus(status) {
  if (status === 'gone') throw Object.assign(new Error('registration process is gone'), { code: 'ESRCH' })
}

function liveDecision(status) { return status === 'unknown' ? 'unknown-keep-live' : 'running-keep-live' }

const URL_FLAGS = new Set(['--remote', '--local', '--check', '--allow-locked'])

function artifactScriptRefusal(argument) {
  try {
    const file = readArtifactScriptSource(argument)
    return file == null ? null : lockedScriptReason(file, htmlCsp)
  } catch (error) { return `Could not read the HTML page to check its scripts (${error.code ?? 'unknown error'}).\nUse --allow-locked to print the link without this check.` }
}

async function urlCommand(args) {
  const remote = args.includes('--remote')
  const local = args.includes('--local')
  const positionals = args.filter((value) => !URL_FLAGS.has(value))
  // One path and the url flags only: a second path is refused, never silently dropped.
  if (positionals.length > 1 || (remote && local)) {
    process.stderr.write('usage: wt-artifact-server url <path> [--remote | --local] [--check] [--allow-locked]\n')
    process.exitCode = 2
    return
  }
  const argument = positionals[0]
  if (!argument) { process.stderr.write('url requires a path\n'); process.exitCode = 3; return }
  const result = artifactUrlResult(path.resolve(argument), { remote, preferRemote: !local })
  if (result.url === null) { process.stderr.write(`${result.reason}\n`); process.exitCode = 3; return }
  const refusal = args.includes('--allow-locked') ? null : artifactScriptRefusal(path.resolve(argument))
  if (refusal) { process.stderr.write(`${refusal}\n`); process.exitCode = 3; return }
  process.stdout.write(`${result.url}\n`)
  if (result.note) process.stderr.write(`${result.note}\n`)
  if (!args.includes('--check')) return
  const check = await checkArtifactUrl(result.url, { remote: result.remote, via: result.via })
  process.stderr.write(`${formatArtifactCheck(check)}\n`)
  process.exitCode = ARTIFACT_CHECK_EXIT_CODES[check.verdict]
}

async function stopRunning(action, force) {
  const state = readArtifactDiscovery()
  if (!state) return { ok: false, message: 'artifact server: unknown, nothing stopped (discovery unavailable)' }
  if (state.processIdentity == null) return { ok: false, message: 'artifact server: no recorded process identity; nothing was stopped' }
  const probe = await probeArtifactServer(state.port)
  const refusal = artifactStopHealthRefusal(state, probe, force) ?? artifactStopProcessRefusal(state)
  if (refusal) return refusal
  atomicWriteJson(artifactIntentPath(), { pid: state.pid, action })
  // POSIX numeric-PID signals still have a race between this identity re-read and kernel delivery.
  if (!artifactStopIdentityMatches(state)) return artifactStopIdentityRefusal()
  try { signalProcess(state.pid, 'SIGTERM') } catch (error) {
    if (error.code === 'ESRCH') return artifactStoppedResult(state, action)
    return { ok: false, message: `artifact server: failed to signal verified PID ${state.pid}: ${error.message}` }
  }
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    // Listener closure and replacement health say nothing about draining connections.
    // Only host-confirmed exit (including an unreaped zombie) authorizes replacement.
    if (artifactServerProcessStatus(state.pid, undefined, state.processIdentity).status === 'gone') return artifactStoppedResult(state, action)
  }
  return { ok: false, message: `artifact server: verified PID ${state.pid} did not stop` }
}

function artifactStopIdentityRefusal() {
  return { ok: false, message: "artifact server: could not verify the server's identity; nothing was stopped" }
}

function artifactStopIdentityMatches(state) {
  try {
    const actual = hostAdapter.readProcessIdentity(state.pid)
    const recorded = state.processIdentity
    return actual.status === 'known' && recorded?.status === 'known' &&
      actual.pid === state.pid && recorded.pid === state.pid &&
      typeof recorded.startIdentity === 'string' && recorded.startIdentity.length > 0 &&
      actual.startIdentity === recorded.startIdentity
  } catch { return false }
}

function artifactStopHealthMatches(state, probe) {
  return probe.kind === 'ours' && probe.health.pid === state.pid && probe.health.port === state.port &&
    typeof state.startToken === 'string' && state.startToken.length > 0 && probe.health.startToken === state.startToken
}

function artifactStopHealthRefusal(state, probe, force) {
  if (!artifactStopHealthMatches(state, probe)) return artifactStopIdentityRefusal()
  if (!Number.isInteger(probe.health.registeredSessions) || probe.health.registeredSessions < 0) {
    return { ok: false, message: 'artifact server: refusing because registered session count cannot be measured' }
  }
  if (!force && probe.health.registeredSessions > 0) {
    return { ok: false, message: `artifact server: refusing with ${probe.health.registeredSessions} registered session(s); use --force` }
  }
}

function artifactStopProcessRefusal(state) {
  if (process.platform === 'linux') {
    let commandLine = ''
    try { commandLine = hostProcfs.readCommandLine(state.pid, 'utf8') } catch { /* Missing evidence fails identity matching below. */ }
    // process.title replaces Linux argv storage; legacy servers still expose the script path.
    if (!commandLine.includes('wt-artifact-server.mjs') && commandLine.replaceAll('\0', '') !== 'wt-artifact-srv') {
      return artifactStopIdentityRefusal()
    }
  }
}

function artifactStoppedResult(state, action) {
  return { ok: true, message: `artifact server: ${action === 'restart' ? 'stopped for restart' : 'stopped'}`, port: state.port }
}

function spawnServer(port) {
  const script = fileURLToPath(import.meta.url)
  const token = randomUUID()
  const child = spawn(process.execPath, [script, 'serve'], {
    // Shared, long-lived: run from the state directory it owns, never the caller's cwd (see the ensure).
    cwd: ensureSecureStateDir(),
    detached: true, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, WT_ARTIFACT_SERVER_PORT: String(port), WT_ARTIFACT_SERVER_START_TOKEN: token },
  })
  const replacement = { child, token, failed: false }
  child.once('error', () => { replacement.failed = true })
  child.unref()
  return replacement
}

function artifactReplacementReady(probe, { child, token, failed }, port) {
  if (failed || child.exitCode !== null || child.signalCode !== null) return false
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return false
  return probe.kind === 'ours' && probe.health.pid === child.pid &&
    probe.health.port === port && probe.health.startToken === token
}

async function controlCommand(command, force) {
  const release = acquireArtifactControlClaim(ensureSecureStateDir())
  if (!release) return { ok: false, message: 'artifact server: another stop/restart may be active; nothing was stopped (control.d claim unavailable)' }
  try { return await controlWhileClaimed(command, force) } finally { release() }
}

async function controlWhileClaimed(command, force) {
  if (command === 'stop') return stopRunning('stop', force)
  const old = readArtifactDiscovery()
  const stopped = await stopRunning('restart', force)
  if (!stopped.ok) return stopped
  const port = stopped.port ?? old?.port ?? configuredArtifactPort()
  const replacement = spawnServer(port)
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const probe = await probeArtifactServer(port, 200)
    if (artifactReplacementReady(probe, replacement, port)) return { ok: true, message: `artifact server: restarted on ${port}` }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return { ok: false, message: `artifact server: restart failed on ${port}` }
}

function answeringPidNote(probe, state) {
  if (probe.kind !== 'ours') return ''
  const pid = probe.health?.pid
  return `; answering pid ${Number.isSafeInteger(pid) && pid > 0 ? pid : '(invalid)'}, recorded pid ${state.pid}`
}

function unverifiedStatusLine(state, probe) {
  const identity = state.processIdentity?.status === 'known' ? state.processIdentity : null
  const evidence = artifactServerProcessStatus(state.pid, undefined, identity)
  if (evidence.status === 'gone') return null
  return `artifact server: unknown (health probe ${probe.kind}${answeringPidNote(probe, state)}; ${evidence.reason ?? 'process exit not confirmed'})\nrecorded state (not verified):`
}

async function statusCommand({ readDiscovery = readArtifactDiscovery, probe = probeArtifactServer } = {}) {
  const state = readDiscovery()
  if (!state) return 'artifact server: stopped'
  const result = await probe(state.port)
  const serving = result.kind === 'ours' && result.health.pid === state.pid
  const status = serving ? 'artifact server: running' : unverifiedStatusLine(state, result)
  if (status === null) return 'artifact server: stopped (stale state)'
  const roots = state.roots.map((root) => `${root.name}=${root.path}`).join(', ') || '(none)'
  return `${status}\nport: ${state.port}\nbaseUrl: ${state.baseUrl}\nremoteUrl: ${state.remoteUrl ?? 'null'}\n${formatTailnetStatus(state)}\nroots: ${roots}`
}

if (isInvokedDirectly(import.meta.url)) await runArtifactServer()

export async function runArtifactServer(argv = process.argv.slice(2), options = {}) {
handleHelpFlag(argv, HELP, {
  valueFlags: [],
  booleanFlags: ['--check', '--force', '--remote', '--local', '--allow-locked'],
})
const [command, ...args] = argv
// `serve` takes no arguments: an extra token is refused (usage, exit 2) instead of being ignored while a
// listener starts.
if (command === undefined || (command === 'serve' && args.length === 0)) await serve()
else if (command === 'url') await urlCommand(args)
else if (command === 'status' && args.length === 0) (options.stdout ?? process.stdout).write(`${await statusCommand(options)}\n`)
else await controlOrUsage(command, args)
return artifactCommandExitCode()
}

function artifactCommandExitCode() { return process.exitCode ?? 0 }

async function controlOrUsage(command, args) {
if ((command === 'stop' || command === 'restart') && args.every((arg) => arg === '--force')) {
  const result = await controlCommand(command, args.includes('--force'))
  ;(result.ok ? process.stdout : process.stderr).write(`${result.message}\n`)
  if (!result.ok) process.exitCode = 1
} else {
  process.stderr.write('usage: wt-artifact-server [serve | url <path> [--remote | --local] [--check] [--allow-locked] | status | stop [--force] | restart [--force]]\n')
  process.exitCode = 2
}
}
