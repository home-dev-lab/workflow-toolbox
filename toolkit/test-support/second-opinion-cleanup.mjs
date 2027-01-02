// Teardown must attempt every known resource even when process discovery failed.
export async function cleanupFixtureResources({ markers, roots, list, kill, remove, selfPid }) {
  const failures = []
  const table = fixtureProcessTable(list)
  if (!table.supported) failures.push(`cannot discover fixture processes for ${markers.join(', ')}: ${table.reason}`)
  await Promise.all((table.supported ? table.processes : []).map(async entry => {
    if (entry.pid === selfPid || !markers.some(marker => entry.command.includes(marker))) return
    try { await kill(entry.pid) } catch (error) {
      if (error.code !== 'ESRCH') failures.push(`cannot stop fixture pid ${entry.pid}: ${error.message}`)
    }
  }))
  for (const root of roots) {
    try { remove(root) } catch (error) { failures.push(`fixture folder left at ${root}: ${error.message}`) }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

function fixtureProcessTable(list) {
  try { return list() } catch (error) {
    return { supported: false, reason: error.message }
  }
}
