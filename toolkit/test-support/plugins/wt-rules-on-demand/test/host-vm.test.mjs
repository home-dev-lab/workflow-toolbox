import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';

class FixtureDate extends Date {
  constructor(...args) { super(...(args.length ? args : [2_051_222_400_000])); }
  static now() { return 2_051_222_400_000; }
}

// The host only imports relative named exports. Evaluate that committed graph in an
// isolated realm without requiring Node's experimental VM-module process flag.
class HostModule {
  constructor(source, { context, identifier }) {
    this.source = source; this.context = context; this.identifier = identifier; this.dependencies = [];
  }
  async link(linker) {
    if (this.linked) return;
    this.linked = true;
    for (const match of this.source.matchAll(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?/gm)) {
      const dependency = await linker(match[2], this);
      this.dependencies.push({ bindings: match[1].split(',').map(binding => binding.trim().split(/\s+as\s+/)), dependency });
      await dependency.link(linker);
    }
  }
  async evaluate() {
    if (this.namespace) return;
    this.namespace = {};
    for (const { dependency } of this.dependencies) await dependency.evaluate();
    const exported = [...this.source.matchAll(/^export\s+(?:(?:async\s+)?function\*?\s+|const\s+)(\w+)/gm)].map(match => match[1]);
    for (const match of this.source.matchAll(/^export\s*\{([^}]+)\};?/gm)) exported.push(...match[1].split(',').map(name => name.trim()));
    const imports = {};
    for (const { bindings, dependency } of this.dependencies) {
      for (const [name, alias = name] of bindings) Object.defineProperty(imports, alias, { get: () => dependency.namespace[name], enumerable: true });
    }
    const source = this.source.replace(/^import\s+\{[^}]+\}\s+from\s+['"][^'"]+['"];?/gm, '')
      .replace(/^export\s*\{[^}]+\};?/gm, '').replace(/^export\s+/gm, '')
      .replaceAll('import.meta.url', () => JSON.stringify(this.identifier));
    const evaluate = runInContext(`(imports) => { with (imports) { ${source}\nreturn {${exported.join(',')}}; } }`, this.context);
    Object.assign(this.namespace, evaluate(imports));
  }
}

test('Function Hooks imports and three event channels run without process, with and without cwd', async () => {
  const fixture = new URL('./fixtures/host-vm.txt', import.meta.url);
  const script = (await readFile(fixture, 'utf8')).replace(/^import .*;\n/gm, '')
    .replaceAll('import.meta.url', () => JSON.stringify(fixture.href));
  await runInNewContext(`(async () => {\n${script}\n})()`, {
    SourceTextModule: HostModule, readFile, assert, URL, TextEncoder, console,
    createContext: (globals) => createContext({ ...globals, Date: FixtureDate,
      Math: Object.assign(Object.create(Math), { random: () => 0.25 }) }),
  });
});

// Node's global `process`, however reached; the host's `$.process` noun is another object, always present where it is called.
const nodeProcess = /(?<!\$\.)\bprocess\b/;

test('the Node process pattern finds the global, never the host noun', () => {
  for (const line of ['process.env.X', 'globalThis.process.env', 'const { env } = process;']) assert.match(line, nodeProcess, line);
  assert.doesNotMatch("await $.process.run(['node'], { timeoutMs: 1 })", nodeProcess);
});

test('every hooks import process reference has a typeof guard', async () => {
  const visited = new Set();
  async function visit(url) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    const source = await readFile(url, 'utf8');
    for (const line of source.split('\n')) {
      if (nodeProcess.test(line)) assert.match(line, /typeof process\s*!==\s*['"]undefined['"]/, `${fileURLToPath(url)}: ${line.trim()}`);
    }
    for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) await visit(new URL(match[1], url));
  }
  await visit(new URL('../hooks/hooks.js', import.meta.url));
});
