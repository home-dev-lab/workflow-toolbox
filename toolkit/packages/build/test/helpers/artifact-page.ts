import { expect } from 'vitest'
// @ts-expect-error plugin runtime modules are untyped JavaScript.
import { ArtifactService } from '../../../../../plugin/bin/wt-artifact-server.mjs'

type Reply = { status: number, body: string, headers: Record<string, string | string[] | undefined> }
const pages = new Map<number, (pathname: string) => Promise<Reply>>()

export function resetArtifactPages() { pages.clear() }

export function artifactPageRequest(port: number, pathname: string) {
  return pages.get(port)?.(pathname)
}

export async function registerArtifactPage(root: string, file: string) {
  // Bypass startup only: the real request handler, containment checks, file reads,
  // Markdown rendering and response writer still execute for every assertion.
  const service = Object.create(ArtifactService.prototype)
  service.requestedPort = 48001
  service.tailnetAdmission = { request: (host: string) => {
    expect(host).toBe('localhost:48001')
    return { status: 200, recovery: Promise.resolve() }
  } }
  service.registrations = new Map([['fixture', {
    live: true, roots: [{ name: 'artifacts', canonical: root, declared: root }], deny: [],
  }]])
  service.mountAssignments = new Map()
  const port = -pages.size - 1
  pages.set(port, (pathname) => requestPage(service, pathname))
  const response = await requestPage(service, `/artifacts/${file}`)
  expect(response.status).toBe(200)
  return { title: response.body.match(/<title>(.*?)<\/title>/)?.[1], port, root }
}

async function requestPage(service: { handler: (request: object, response: object) => Promise<void> }, pathname: string): Promise<Reply> {
  const result: Reply = { status: 0, body: '', headers: {} }
  const calls: string[] = []
  await service.handler({ method: 'GET', url: pathname, headers: { host: 'localhost:48001' } }, {
    writeHead: (status: number, headers: Reply['headers']) => {
      calls.push('writeHead'); result.status = status; result.headers = headers
    },
    end: (body: Buffer) => { calls.push('end'); result.body = body.toString() },
  })
  expect(calls).toEqual(['writeHead', 'end'])
  expect(result.headers['Content-Length']).toBe(Buffer.byteLength(result.body))
  return result
}
