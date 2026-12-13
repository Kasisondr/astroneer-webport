'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const block = 1024 * 1024
const heap = new Uint8Array(6 * block)
const Module = {}
const requests = []
let loaded
const ready = new Promise(resolve => { loaded = resolve })
const index = [
  'uewasm-files 1 ' + 16 * block,
  [5 * block, 0, 0, '/game/large'].join('\t'),
  [3 * block, 0, 1, '/game/placeholder'].join('\t'),
  [block, 0, 0, '/game/failure'].join('\t'),
].join('\n')

const context = {
  Module, HEAPU8: heap, Uint8Array, URLSearchParams, AbortController, performance, window: {},
  location: { search: '?cachemb=1', pathname: '/test' },
  addRunDependency() {}, removeRunDependency: () => loaded(), err: assert.fail,
  setInterval() {}, setTimeout(fn, delay) { if (delay < 30000) queueMicrotask(fn) }, clearTimeout() {},
  async fetch(url, options) {
    if (url.endsWith('index.txt')) return { ok: true, text: () => index }
    if (url.endsWith('/2')) throw new Error('simulated failure')
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(options.headers.Range).map(Number)
    requests.push([from, to])
    const data = new Uint8Array(to - from + 1)
    for (let pos = from; pos <= to; pos += block) data.fill(1 + pos / block, pos - from, pos - from + block)
    return { ok: true, status: 206, arrayBuffer: () => data.buffer }
  },
}
vm.runInNewContext(fs.readFileSync('uewasm/runtime/web/uew_files.js', 'utf8'), context)
Module.preRun.forEach(run => run())

async function test() {
  await ready
  const f = Module.uewFiles
  assert.equal(f.cacheMax, block)
  assert.equal(f.readCached(0, 0, 4 * block, 0, 0), -1)
  f.start(0, 0, 4 * block)
  f.start(0, block + 11, 2 * block)
  assert.equal(f.ready(0, 0, 4 * block), 0)
  await Promise.all(f.pending.values())
  assert.equal(f.ready(0, 0, 4 * block), 1)
  assert.equal(f.readCached(0, 0, 4 * block, 0, 1), 4 * block)
  for (let i = 0; i < 4; i++) assert.equal(heap[i * block + 1], 1 + i)
  // Force unrelated traffic before the overlapping reader resumes.
  f.start(0, 4 * block, block)
  await Promise.all(f.pending.values())
  assert.equal(f.readCached(0, 4 * block, block, 4 * block, 1), block)
  assert.equal(heap[4 * block], 5)
  assert.equal(f.ready(0, block + 11, 2 * block), 1)
  assert.equal(f.readCached(0, block + 11, 2 * block, 0, 1), 2 * block)
  assert.equal(heap[0], 2)
  assert.equal(heap[block - 11], 3)
  assert.equal(heap[2 * block - 1], 4)
  assert.ok(f.cacheBytes <= block)
  const n = requests.length
  assert.equal(f.readCached(1, 0, 3 * block, 5, 0), 3 * block)
  assert.equal(heap[4], 2)
  assert.equal(heap[5], 0)
  assert.equal(heap[3 * block + 4], 0)
  assert.equal(heap[3 * block + 5], 4)
  assert.equal(requests.length, n)
  f.start(2, 0, block)
  await Promise.allSettled(f.pending.values())
  assert.equal(f.ready(2, 0, block), 1)
  assert.equal(f.readCached(2, 0, block, 0, 1), -1)
  assert.ok(f.cacheBytes <= block)
  console.log('Oversized, overlapping, zero-filled and failed file reads passed with a 1 MiB cache.')
}
test().catch(error => { console.error(error); process.exitCode = 1 })
