import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { apply } from './index.js'

// Exercise the registered HTTP and tool entry points without a Windows driver.
function fixture(t, respond = () => ({})) {
  const original = process.env.CUA_DRIVER_BIN
  process.env.CUA_DRIVER_BIN = fileURLToPath(new URL('./index.js', import.meta.url))
  const calls = []
  const spawn = t.mock.method(childProcess, 'spawn', (_, argv) => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
    })
    const tool = argv[0] === 'serve' ? 'serve' : argv[3]
    calls.push({ tool, args: tool === 'serve' ? {} : JSON.parse(argv[4]) })
    queueMicrotask(async () => {
      const { code = 0, result = {}, error } = await respond(tool)
      if (error) return proc.emit('error', error)
      proc.stdout.end(code && result === null ? '' : JSON.stringify(result))
      proc.emit('close', code)
    })
    return proc
  })
  syncBuiltinESMExports()
  t.after(() => {
    spawn.mock.restore()
    syncBuiltinESMExports()
    if (original === undefined) delete process.env.CUA_DRIVER_BIN
    else process.env.CUA_DRIVER_BIN = original
  })
  let execute, handler
  apply({
    effect() {}, // Start on the first request, so tests can control the probe.
    inject([name], attach) {
      if (name === 'computerUse') return
      attach({
        effect: fn => fn(),
        tools: { register: tool => { execute = tool.execute } },
        webServer: { register: route => { handler = route.handler } },
      })
    },
  })
  async function post(body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST', url: '/computer-use/api/run', headers: {},
    })
    let response
    await handler(req, { writeHead() {}, end(data) { response = JSON.parse(data) } })
    return response
  }
  return { execute, post, calls }
}

test('missing and blank window targets never reach the driver', async t => {
  const { execute, calls } = fixture(t)
  for (const target of [{ pid: 7 }, { windowId: 8 }, { pid: ' ', windowId: 8 }, { pid: null, windowId: 8 }]) {
    const result = await execute({ action: 'key', key: 'a', ...target })
    assert.equal(result.ok, false)
    assert.match(result.error, /pid and windowId/)
  }
  assert.deepEqual(calls, [])
})

test('scroll defaults to three ticks and stays in the advertised range', async t => {
  const { execute, calls } = fixture(t)
  for (const amount of [undefined, 0, 21]) {
    await execute({ action: 'scroll', pid: 7, windowId: 8, direction: 'down', amount })
  }
  assert.deepEqual(calls.filter(call => call.tool === 'scroll').map(call => call.args.amount), [3, 1, 20])
})

test('switching off during startup blocks pending input', async t => {
  const { execute, post, calls } = fixture(t, async tool => {
    if (tool === 'get_screen_size') await post({ action: 'arm', armed: false })
    return {}
  })
  const result = await execute({ action: 'key', key: 'a', pid: 7, windowId: 8 })
  assert.equal(result.ok, false)
  assert.equal(result.armed, false)
  assert.match(result.error, /turned off/)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size'])
})

test('re-arming cancels stale input without telling the agent the switch is off', async t => {
  let toggled = false
  const { execute, post, calls } = fixture(t, async tool => {
    if (!toggled && tool === 'get_screen_size') {
      toggled = true
      await post({ action: 'arm', armed: false })
      await post({ action: 'arm', armed: true })
    }
    return {}
  })
  const request = { action: 'key', key: 'a', pid: 7, windowId: 8 }
  const result = await execute(request)
  assert.equal(result.ok, false)
  assert.equal(result.armed, true)
  assert.match(result.error, /cancelled/i)
  assert.doesNotMatch(result.error, /is turned off|do not retry/i)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size'])
  assert.equal((await execute(request)).ok, true)
  assert.equal(calls.filter(call => call.tool === 'press_key').length, 1)
})

test('structured session errors trigger recovery but disarming prevents a retry', async t => {
  const { execute, post, calls } = fixture(t, async tool => {
    if (tool === 'press_key') return { result: { isError: true, error: { message: 'session has ended' } } }
    if (tool === 'start_session') await post({ action: 'arm', armed: false })
    return {}
  })
  const result = await execute({ action: 'key', key: 'a', pid: 7, windowId: 8 })
  assert.equal(result.armed, false)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size', 'press_key', 'start_session'])
})

test('an ended session recovers once and returns the retried result', async t => {
  let ended = true
  const { execute, calls } = fixture(t, tool => {
    if (tool === 'start_session') ended = false
    if (tool !== 'list_windows') return {}
    return ended
      ? { result: { isError: true, content: [{ text: 'Call start_session' }] } }
      : { result: { windows: [{ pid: 7, window_id: 8 }] } }
  })
  const result = await execute({ action: 'windows' })
  assert.equal(result.windows[0].windowId, 8)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size', 'list_windows', 'start_session', 'list_windows'])
})

test('a failed command or invalid JSON result cannot report success', async t => {
  const replies = [
    { result: { isError: true, message: 'unavailable' } },
    { code: 1, result: { error: 'driver failed' } },
    { result: null },
  ]
  const { execute } = fixture(t, tool => tool === 'list_windows' ? replies.shift() : {})
  for (const message of [/unavailable/, /driver failed/, /invalid/i]) {
    const result = await execute({ action: 'windows' })
    assert.equal(result.ok, false)
    assert.match(result.error, message)
  }
})

test('daemon spawn errors are reported to the caller', async t => {
  const { post } = fixture(t, tool => tool === 'serve'
    ? { error: new Error('spawn failed') }
    : { code: 1, result: null })
  const result = await post({ action: 'daemon', running: true })
  assert.equal(result.ok, false)
  assert.match(result.error, /spawn failed/)
})

test('stopping during the initial probe prevents a late daemon launch', async t => {
  const { post, calls } = fixture(t, async tool => {
    if (tool === 'get_screen_size') await post({ action: 'daemon', running: false })
    return { code: 1, result: null }
  })
  const result = await post({ action: 'daemon', running: true })
  assert.equal(result.ok, false)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size'])
})

test('restart shares a fresh probe even when the cancelled probe settles later', async t => {
  const oldProbe = Promise.withResolvers()
  const newProbe = Promise.withResolvers()
  let probes = 0
  const { execute, post, calls } = fixture(t, tool => {
    if (tool !== 'get_screen_size') return {}
    return ++probes === 1 ? oldProbe.promise : newProbe.promise
  })
  const stale = execute({ action: 'windows' })
  await post({ action: 'daemon', running: false })
  const restart = post({ action: 'daemon', running: true })
  await new Promise(resolve => setImmediate(resolve))
  oldProbe.resolve({})
  const stopped = await stale
  const fresh = execute({ action: 'windows' })
  newProbe.resolve({})
  const [started, result] = await Promise.all([restart, fresh])
  assert.equal(stopped.ok, false)
  assert.match(stopped.error, /driver stopped/)
  assert.equal(started.ok, true)
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(call => call.tool), ['get_screen_size', 'get_screen_size', 'list_windows'])
})

test('a restart can recover its session independently of an old pending revival', async t => {
  const oldRecovery = Promise.withResolvers()
  let recoveries = 0
  const { execute, post, calls } = fixture(t, tool => {
    if (tool === 'start_session' && ++recoveries === 1) return oldRecovery.promise
    if (tool === 'get_screen_size' && recoveries < 2) {
      return { result: { isError: true, message: 'session has ended' } }
    }
    return {}
  })
  const stale = execute({ action: 'windows' })
  await new Promise(resolve => setImmediate(resolve))
  await post({ action: 'daemon', running: false })
  const fresh = execute({ action: 'windows' })
  await new Promise(resolve => setImmediate(resolve))
  oldRecovery.resolve({})
  assert.equal((await stale).ok, false)
  assert.equal((await fresh).ok, true)
  assert.equal(recoveries, 2)
  assert.equal(calls.filter(call => call.tool === 'list_windows').length, 1)
})
