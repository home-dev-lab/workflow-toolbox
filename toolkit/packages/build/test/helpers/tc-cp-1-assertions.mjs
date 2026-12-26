import assert from 'node:assert/strict'
import { test } from 'node:test'

test('strict assertions retain keys, types, prototypes and callable identity', () => {
  assert.throws(() => assert.deepEqual({ extra: undefined }, {}), { code: 'ERR_ASSERTION' })
  assert.throws(() => assert.deepEqual({ port: '8123' }, { port: 8123 }), { code: 'ERR_ASSERTION' })
  assert.throws(() => assert.deepEqual({ extra: true }, {}), { code: 'ERR_ASSERTION' })
  assert.throws(() => assert.deepEqual(Object.create(null), {}), { code: 'ERR_ASSERTION' })
  class First { value = 1 }
  class Second { value = 1 }
  assert.throws(() => assert.deepEqual(new First(), new Second()), { code: 'ERR_ASSERTION' })
  const instance = new First()
  assert.deepEqual(instance, new First())
  assert.deepStrictEqual({ nested: [undefined, NaN, -0] }, { nested: [undefined, NaN, -0] })
  assert.notDeepEqual({ extra: undefined }, {})
  assert.equal(instance, instance)
  assert(true)
})
