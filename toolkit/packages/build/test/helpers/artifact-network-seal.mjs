import net from 'node:net'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import dgram from 'node:dgram'
import dns from 'node:dns'
import dnsPromises from 'node:dns/promises'
import { syncBuiltinESMExports } from 'node:module'

// Install before importing production in a worker; caught exceptions still leave receipts.
export function sealArtifactNetwork() {
  const violations = [], restore = []
  const guard = (object, name, label) => {
    const original = object[name]
    object[name] = () => {
      violations.push(label)
      throw new Error(`artifact network seal: ${label}`)
    }
    restore.push(() => { object[name] = original })
  }
  for (const [object, names, label] of [
    [net.Socket.prototype, ['connect'], 'net.Socket'], [net.Server.prototype, ['listen'], 'net.Server'],
    [http, ['request', 'get'], 'http'], [https, ['request', 'get'], 'https'],
    [tls, ['connect'], 'tls'], [dgram, ['createSocket'], 'dgram'],
    [dns, ['lookup', 'resolve'], 'dns'], [dnsPromises, ['lookup', 'resolve'], 'dns.promises'],
    [globalThis, ['fetch', 'WebSocket'], 'global'],
  ]) for (const name of names) guard(object, name, `${label}.${name}`)
  syncBuiltinESMExports()
  return { violations, restore: () => {
    for (const reset of restore.reverse()) reset()
    syncBuiltinESMExports()
  } }
}
