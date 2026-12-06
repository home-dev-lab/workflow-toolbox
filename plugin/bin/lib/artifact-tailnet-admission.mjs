import { listenArtifactTailnet } from './artifact-server.mjs'
import { createTailnetRetry, detectTailnetInWorker, normalizeTailnetHost } from './artifact-tailnet.mjs'

// The listener supplies publication and binding; tests can drive the same admission/recovery
// boundary with an injected clock and detector (including detectTailscale's command-runner double).
export class ArtifactTailnetAdmission {
  constructor({ port, tailscale, detect = detectTailnetInWorker, now = Date.now,
    listen, publish = () => {}, active = () => true, stopped = () => false }) {
    this.port = port
    this.tailscale = tailscale
    this.retry = createTailnetRetry({ detect, now })
    this.listen = listen
    this.publish = publish
    this.active = active
    this.stopped = stopped
  }

  async refresh(host) {
    if (!this.active()) return
    const pending = this.retry(this.tailscale, this.port, host)
    if (!pending) return
    const recovered = await pending
    if (this.stopped()) return
    this.tailscale = recovered
    await listenArtifactTailnet(this.listen, recovered, this.port)
    if (this.stopped()) return
    this.publish(recovered)
  }

  request(host) {
    const recovery = this.refresh(host)
    const normalized = normalizeTailnetHost(host)
    const { port, tailscale } = this
    const allowed = new Set([`localhost:${port}`, `127.0.0.1:${port}`])
    if (tailscale.ip) { allowed.add(tailscale.ip); allowed.add(`${tailscale.ip}:${port}`) }
    if (tailscale.dnsName) { allowed.add(tailscale.dnsName.toLowerCase()); allowed.add(`${tailscale.dnsName.toLowerCase()}:${port}`) }
    return { status: normalized && allowed.has(normalized) ? 200 : 421, recovery }
  }
}
