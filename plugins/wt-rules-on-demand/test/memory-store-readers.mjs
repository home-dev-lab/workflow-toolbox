import { readFile } from 'node:fs/promises';
const original = new URL('./store-budget-readers.mjs', import.meta.url);
const text = (await readFile(original, 'utf8'))
  .replaceAll("'./in-process-cli.mjs'", () => JSON.stringify(new URL('./memory-cli.mjs', import.meta.url).href))
  .replace(/from '([^']+)'/g, (whole, name) => name.startsWith('.')
    ? `from '${new URL(name, original).href}'` : whole)
  .replaceAll('import.meta.url', () => JSON.stringify(original.href));
export const { readerTotals, readerEnv } = await import(`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`);
