import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('opening the sidebar reads the existing switch without rearming it', async () => {
  const actions = []
  let main, state
  const react = {
    createElement(type, props) { if (typeof type === 'function') type(props) },
    useState(value) { return [value, next => { if (value === null) state = next }] },
    useEffect(fn) { fn() },
  }
  const ctx = {
    get() {},
    slots: {
      inject: (_, fn) => fn(),
      register(slot, component) { if (slot.name === 'main') main = component },
    },
  }
  runInNewContext(await readFile(new URL('./client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: mod => mod.factory(() => react).apply(ctx) } },
    async fetch(_, options) {
      const body = JSON.parse(options.body || '{}')
      if (body.action) actions.push(body.action)
      return { ok: true, json: async () => ({ ok: true, armed: false, driverFound: true, daemon: true }) }
    },
  })
  main()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(state.armed, false)
  assert.ok(!actions.includes('arm'))
})
