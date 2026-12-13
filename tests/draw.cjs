'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')

const memory = new ArrayBuffer(4096)
const I = new Int32Array(memory)
const U = new Uint32Array(memory)
const F = new Float32Array(memory)
let library
const bound = []
const calls = []
function makePass() {
  return {
    setPipeline() {}, setViewport() {}, setScissorRect() {},
    setStencilReference() {}, setBlendConstant() {},
    setBindGroup(slot, group, offsets, first, count) {
      bound.push([slot, group, offsets ? Array.from(offsets.subarray(first, first + count)) : []])
    },
    draw(...args) { calls.push(args) },
  }
}
const g = {
  o: [null, {}, 'constants', 'textures'], pass: makePass(), pendingLayered: [],
  draws: 0, skip: {}, fail(where, error) { throw error },
}
vm.runInNewContext(fs.readFileSync('uewasm/runtime/web/uew_webgpu.js', 'utf8'), {
  Module: { uewg: g }, LibraryManager: { library: {} }, mergeInto(_, exports) { library = exports },
  HEAP32: I, HEAPU32: U, HEAPF32: F,
})

function draw(offset, resources = 3) {
  I.set([1, 2, 2, 2, 256, offset, resources, 0, 0])
  F.set([0, 0, 2560, 1600, 0, 1], 9)
  I.set([0, 0, 2560, 1600, 0], 15)
  F.set([1, 1, 1, 1], 20)
  I.set([0, 6, 3, 12, 0, 2], 24)
  library.uewg_draw(0)
}
draw(512)
draw(512)
draw(768)
assert.deepEqual(bound, [
  [0, 'constants', [256, 512]], [1, 'textures', []],
  [0, 'constants', [256, 768]],
])
assert.equal(calls.length, 3)
assert.deepEqual(calls[2], [6, 3, 12, 2])
// A stale resource must not mutate any of the valid bindings or issue a draw.
draw(1024, 99)
assert.equal(g.skip.nobg, 1)
assert.equal(bound.length, 3)
assert.equal(calls.length, 3)
g.pass = makePass()
draw(768)
assert.equal(bound.length, 5)
assert.equal(g.draws, 4)
console.log('Draw packets preserve offsets, skip stale resources and reset bindings on a pass change.')
