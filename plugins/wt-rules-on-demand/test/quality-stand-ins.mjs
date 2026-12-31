export async function completeQuality() {
  return { complete: true, scan: { filesFailed: 0, badLines: 0, linesRead: 1 }, coverage: { missingTimestamps: 0 }, scopes: [] };
}

export async function incompleteQuality() {
  return { complete: false, scan: { filesFailed: 1 }, coverage: {}, scopes: [] };
}

export async function emptyQuality() {
  return { complete: true, scan: {}, coverage: {}, scopes: [] };
}
