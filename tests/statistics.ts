/** Run: node --test tests/statistics.ts (temporary storage, no DSH profile required). */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { BUCKET_LIMIT, HOST_LIMIT, createRecorder } from '../lib/proxy.js'
import { createStatisticsStore } from '../lib/statistics.js'

function fixture(t, intervalMs = 5_000) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clash-statistics-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'stats.json')
  let time = 1_000_000
  const logs = []
  const make = () => {
    const recorder = createRecorder(() => time)
    const fallback = { count: 0, lastAt: 0, lastHost: '' }
    const blocked = { count: 0, lastAt: 0, lastHost: '' }
    const store = createStatisticsStore({ file, recorder, fallback, blocked, warn: line => logs.push(line), intervalMs })
    t.after(() => store.close())
    return { recorder, fallback, blocked, store }
  }
  return { file, make, logs, advance: ms => { time += ms } }
}

test('round trip retains every host and aggregate, but never restores live sockets', t => {
  const f = fixture(t)
  const first = f.make()
  for (let i = 0; i < HOST_LIMIT; i += 1) {
    first.recorder.request(`host-${i}.example`, 'upstream', 'global')
    first.recorder.traffic(`host-${i}.example`, 'upstream', 'global', 10, i + 1)
  }
  first.recorder.connection(1)
  first.recorder.connection(-1)
  first.recorder.connection(1)
  first.fallback.count = 2
  first.fallback.lastAt = 1_000_000
  first.fallback.lastHost = 'fallback.example'
  first.blocked.count = 3
  first.store.flush()
  const saved = JSON.parse(readFileSync(f.file, 'utf8'))
  assert.equal(saved.stats.hosts.length, HOST_LIMIT)
  assert.deepEqual(saved.stats.connections, { total: 2 })
  const second = f.make()
  const before = first.recorder.snapshot({ top: HOST_LIMIT })
  const after = second.recorder.snapshot({ top: HOST_LIMIT })
  for (const key of ['startedAt', 'totals', 'byMode', 'byRoute', 'hosts', 'buckets']) {
    assert.deepEqual(after[key], before[key], key)
  }
  assert.deepEqual(after.connections, { total: 2, live: 0 })
  assert.deepEqual(second.fallback, first.fallback)
  assert.deepEqual(second.blocked, first.blocked)
  second.recorder.request('new.example', 'direct', 'direct')
  assert.equal(second.recorder.snapshot().totals.req, HOST_LIMIT + 1)
  assert.equal(second.recorder.snapshot({ top: HOST_LIMIT }).hosts.length, HOST_LIMIT)
})

test('old chart history expires and idle reads report zero rates', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.traffic('example.com', 'direct', 'direct', 50, 100)
  f.advance(1_000)
  first.recorder.snapshot()
  assert.equal(first.recorder.snapshot().rate.down, 100)
  first.store.flush()
  f.advance((BUCKET_LIMIT + 10) * 1_000)
  const resumed = f.make().recorder.snapshot()
  assert.deepEqual(resumed.rate, { up: 0, down: 0 })
  assert.equal(resumed.buckets.length, 1)
  assert.equal(resumed.totals.down, 100)
  const idle = first.recorder.snapshot({ history: BUCKET_LIMIT })
  assert.deepEqual(idle.rate, { up: 0, down: 0 })
  assert.equal(idle.buckets.length, BUCKET_LIMIT)
  for (let i = 1; i < idle.buckets.length; i += 1) {
    assert.equal(idle.buckets[i].t, idle.buckets[i - 1].t + 1)
  }
})

test('reset is durable and begins a new window while existing sockets can still close', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.request('example.com', 'direct', 'direct')
  first.recorder.connection(1)
  first.store.flush()
  f.advance(10_000)
  first.recorder.reset()
  first.store.flush(true)
  first.recorder.connection(-1)
  assert.deepEqual(first.recorder.snapshot().connections, { total: 0, live: 0 })
  const resumed = f.make().recorder.snapshot()
  assert.deepEqual(resumed.totals, { up: 0, down: 0, req: 0 })
  assert.deepEqual(resumed.hosts, [])
  assert.equal(resumed.startedAt, 1_010_000)
})

test('malformed or unsupported files are ignored without partial restoration', t => {
  const f = fixture(t)
  const first = f.make()
  first.recorder.request('example.com', 'direct', 'direct')
  first.store.flush()
  const valid = JSON.parse(readFileSync(f.file, 'utf8'))
  for (const content of ['{broken', JSON.stringify({ ...valid, version: 99 }),
    JSON.stringify({ ...valid, stats: { ...valid.stats, hosts: [null] } }),
    JSON.stringify({ ...valid, stats: { ...valid.stats, totals: { up: -1, down: 0, req: 1 } } })]) {
    writeFileSync(f.file, content)
    const resumed = f.make()
    assert.equal(resumed.recorder.snapshot().totals.req, 0)
    assert.equal(resumed.fallback.count, 0)
  }
  assert.equal(f.logs.length, 4)
})

test('periodic saves write changed counters and failed writes can retry', async t => {
  const f = fixture(t, 10)
  const first = f.make()
  first.store.start()
  first.recorder.request('example.com', 'direct', 'direct')
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).stats.totals.req, 1)
  first.store.close()
  rmSync(f.file)
  mkdirSync(f.file)
  first.recorder.request('example.com', 'direct', 'direct')
  first.store.flush()
  assert.match(f.logs.at(-1), /cannot persist statistics/)
  assert.equal(existsSync(`${f.file}.${process.pid}.tmp`), false)
  rmSync(f.file, { recursive: true })
  first.store.flush()
  assert.equal(JSON.parse(readFileSync(f.file, 'utf8')).stats.totals.req, 2)
})

test('plugin unload, restart, API reset and second restart preserve the expected report', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clash-statistics-host-'))
  const previousHome = process.env.HOME
  process.env.HOME = dir
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  })
  const mount = async () => {
    let route
    const disposers = []
    const ctx = {
      logger: { info() {}, warn() {} },
      effect(factory) { disposers.push(factory()) },
      webServer: { register(value) { route = value; return () => {} } },
    }
    await apply(ctx)
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      for (const dispose of disposers) if (typeof dispose === 'function') await dispose()
    }
    t.after(close)
    return {
      close,
      async call(action = 'state', token: string = undefined) {
        let payload
        let status
        const req = Readable.from([])
        Object.assign(req, { method: token ? 'POST' : 'GET', url: `/clash-verge/api/${action}`,
          headers: { host: 'localhost', ...(token ? { 'x-clash-verge-token': token, 'content-type': 'application/json' } : {}) } })
        await route.handler(req, { writeHead(code) { status = code }, end(text) { payload = JSON.parse(text) } })
        assert.equal(status, 200)
        return payload
      },
    }
  }
  const origin = http.createServer((req, res) => res.end('persisted traffic'))
  await new Promise(resolve => origin.listen(0, '127.0.0.1', () => resolve(undefined)))
  t.after(() => new Promise(resolve => origin.close(resolve)))
  const first = await mount()
  const initial = await first.call()
  await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: initial.proxy.port, agent: false,
      path: `http://127.0.0.1:${(origin.address() as import("node:net").AddressInfo).port}/` }, res => {
      res.resume()
      res.on('end', resolve)
    })
    req.on('error', reject)
  })
  const before = await first.call()
  assert.equal(before.stats.totals.req, 1)
  assert.ok(before.stats.totals.down > 0)
  await first.close()
  const second = await mount()
  const resumed = await second.call()
  assert.deepEqual(resumed.stats.totals, before.stats.totals)
  assert.deepEqual(resumed.stats.connections, { total: 1, live: 0 })
  await second.call('reset', resumed.token)
  const file = path.join(dir, '.dsh', 'storages', 'clash-verge', 'stats.json')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).stats.totals.req, 0)
  await second.close()
  const third = await mount()
  assert.equal((await third.call()).stats.totals.req, 0)
  await third.close()
})
