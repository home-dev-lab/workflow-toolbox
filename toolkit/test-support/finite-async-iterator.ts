/** A finite SDK-shaped stream exposing only the iterator protocol its callers need. */
export function iterOf(items: readonly unknown[]): AsyncIterator<unknown> {
  let i = 0
  return {
    next: () => Promise.resolve(i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true }),
  }
}
