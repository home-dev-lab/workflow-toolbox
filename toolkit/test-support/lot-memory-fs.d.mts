export function memoryFilesystem(): typeof import('node:fs')
export function installMemoryFilesystem(memory: typeof import('node:fs')): () => void
