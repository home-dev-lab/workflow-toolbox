import { test } from 'node:test';
import { statSync } from 'node:fs';

// Checkout integrations are optional in a vendored plugin. Only absence is a
// skip: permissions, malformed contents and missing transitive imports stay red.
// externalTest hands the external URL only to the guarded test callback.
// externalSource is the same guard for a file that registers its own `test` calls:
// it returns the URL with the skip reason, and the caller must read it only in a
// test registered with that skip.
// A test whose files live in memory passes `mount`, which shows it that one checkout file before the guard looks.
export function externalSource(relativePath, parentURL, { mount } = {}) {
  const url = new URL(relativePath, parentURL);
  mount?.(url);
  let skip = false;
  try { statSync(url); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    skip = `toolbox dependency absent: ${relativePath} (${url.href})`;
  }
  return { url, skip };
}

export function externalTest(relativePath, parentURL, options) {
  const { url, skip } = externalSource(relativePath, parentURL, options);
  return (name, callback) => test(name, { skip }, (t) => callback(t, url));
}
