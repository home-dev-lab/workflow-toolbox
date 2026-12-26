import { posix } from 'node:path'

export function marketplaceOutsideRoots(plugins: { name: string; source: string }[], pluginNames: readonly string[]) {
  return plugins.map(plugin => ({ name: plugin.name, source: posix.normalize(plugin.source).replace(/^\.\//, '') }))
    .filter(({ source }) => {
      if (source === 'plugin' || source.startsWith('plugin/')) return false
      const [root, name] = source.split('/')
      return !(root === 'plugins' && name !== undefined && pluginNames.includes(name))
    })
}
