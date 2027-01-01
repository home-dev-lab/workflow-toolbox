import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

// Pause at the actual write boundary, not after a writer has already published.
// A partial temporary file must stay invisible; a partial destination must fail.
function writerSource(library, cachePath, data, configDir) {
  return `import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFile;
    fs.writeFile = async (file, text, ...options) => {
      const released = new Promise(resolve => process.once('message', resolve));
      await write(file, text.slice(0, Math.floor(text.length / 2)), ...options);
      process.send('partial');
      await released;
      return write(file, text, ...options);
    };
    syncBuiltinESMExports();
    const { writeQuotaCacheAtomic } = await import(${JSON.stringify(pathToFileURL(library).href)});
    await writeQuotaCacheAtomic(${JSON.stringify(cachePath)}, ${JSON.stringify(data)}, ${JSON.stringify(configDir)});
    process.disconnect();`
}

function startWriter(source, sample) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('message', () => { sample(true); child.send('continue') })
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => {
      if (code === 0) resolve()
      else reject(new Error(`concurrent writer failed: ${stderr}`))
    })
  })
  return { child, done }
}

export async function sampleConcurrentQuotaWrites(cachePath, library, configDir, writers = 24) {
  const samples = []
  let during = 0, pending = writers, failure
  const sample = (held = false) => {
    try {
      const raw = readFileSync(cachePath, 'utf8')
      if (raw !== samples.at(-1)) samples.push(raw)
      if (held && pending > 0) during += 1
    }
    catch (error) { failure ??= error }
  }
  const running = Array.from({ length: writers }, (_, writer) => {
    const data = { configDir, writer, pad: 'x'.repeat(200 + writer * 37), five_hour: { pct: writer } }
    return startWriter(writerSource(library, cachePath, data, configDir), sample)
  })
  const completed = Promise.all(running.map(async ({ done }) => {
    try { await done } catch (error) { failure ??= error } finally { pending -= 1 }
  }))
  while (pending > 0) { sample(); await setImmediate() }
  await completed
  sample() // Always read again after the last child closes.
  if (failure) throw failure
  return { samples, during }
}
