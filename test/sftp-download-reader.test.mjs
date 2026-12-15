import assert from 'node:assert/strict'
import { buffer } from 'node:stream/consumers'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import { readSftpDownload } from '../lib/sftp-download-reader.js'
import { nextTransferTabName, normalizeTransferTabNames } from '../lib/file-transfer-tab-names.js'

const block = 32 * 1024

function controlledReads() {
  const requests = [], pending = new Map()
  let closed = 0
  const sftp = {
    open(_path, _mode, done) { done(null, Buffer.from('file')) },
    close(_handle, done) { closed++; done() },
    read(_handle, target, offset, length, position, done) {
      requests.push(position)
      pending.set(position, (error, bytes = length) => {
        pending.delete(position)
        target.fill(Math.floor(position / block), offset, offset + bytes)
        done(error, bytes)
      })
    },
  }
  return { sftp, requests, pending, closed: () => closed }
}

test('each completed read frees a slot even when the first block is delayed, with bounded ordered output', async () => {
  const { sftp, requests, pending, closed } = controlledReads()
  const result = buffer(readSftpDownload(sftp, '/test', 12 * block + 17, 4))
  await tick()
  assert.equal(pending.size, 4)
  for (let i = 1; i < 8; i++) {
    pending.get(i * block)()
    await tick()
    if (i <= 4) assert.equal(pending.size, 4)
  }
  assert.equal(requests.length, 8, 'a stalled first read must bound out-of-order buffering')
  pending.get(0)()
  await tick()
  while (pending.size) {
    assert.ok(pending.size <= 4)
    for (const finish of [...pending.values()].reverse()) finish()
    await tick()
  }
  const expected = Array.from({ length: 13 }, (_, i) => Buffer.alloc(i === 12 ? 17 : block, i))
  assert.deepEqual(await result, Buffer.concat(expected))
  assert.equal(closed(), 1)
})

test('a slow last block does not delay delivery of the contiguous prefix', async () => {
  const { sftp, pending, closed } = controlledReads()
  const stream = readSftpDownload(sftp, '/test', 5 * block, 4)
  let written = 0
  stream.on('data', data => { written += data.length })
  const result = buffer(stream)
  await tick()
  for (const i of [2, 0, 1]) pending.get(i * block)()
  await tick()
  assert.equal(written, 3 * block)
  assert.ok(pending.has(4 * block))
  pending.get(4 * block)()
  pending.get(3 * block)()
  assert.equal((await result).length, 5 * block)
  assert.equal(closed(), 1)
})

test('backpressure stops new requests until the consumer resumes', async () => {
  const { sftp, requests, pending, closed } = controlledReads()
  const stream = readSftpDownload(sftp, '/test', 10 * block, 4)
  stream.read(0)
  await tick()
  for (const finish of [...pending.values()]) finish()
  await tick()
  assert.equal(requests.length, 4)
  assert.equal(stream.readableLength, block)
  const result = buffer(stream)
  await tick()
  while (pending.size) {
    for (const finish of [...pending.values()]) finish()
    await tick()
  }
  assert.equal((await result).length, 10 * block)
  assert.equal(closed(), 1)
})

test('cancelling a pending open finishes immediately and releases a late handle', async () => {
  const { sftp, requests, closed } = controlledReads()
  const controller = new AbortController()
  let opened
  sftp.open = (_path, _mode, done) => { opened = done }
  const result = buffer(readSftpDownload(sftp, '/test', 12 * block, 4, controller.signal))
  await tick()
  controller.abort()
  await assert.rejects(result, /aborted/i)
  assert.equal(closed(), 0)
  opened(null, Buffer.from('late'))
  assert.equal(closed(), 1)
  assert.equal(requests.length, 0)
})

test('cancellation and out-of-order errors stop scheduling even with late or missing callbacks', async () => {
  for (const abort of [true, false]) {
    const { sftp, pending, requests, closed } = controlledReads()
    const controller = new AbortController()
    const result = buffer(readSftpDownload(sftp, '/test', 12 * block, 4, controller.signal))
    await tick()
    if (abort) controller.abort()
    else pending.get(2 * block)(new Error('disconnected'))
    await assert.rejects(result, abort ? /aborted/i : /disconnected/)
    assert.equal(closed(), 1)
    pending.get(0)(null, 10)
    pending.get(block)(new Error('late channel failure'))
    await tick()
    assert.equal(requests.length, 4)
    assert.equal(closed(), 1)
  }
})

test('read sizes respect ssh2 limits, cap large ranges and preserve parallelism on smaller files', async () => {
  for (const [limit, size, expected] of [
    [31952, 512 * 1024, 31952],
    [64 * 1024, 512 * 1024, 64 * 1024],
    [261120, 1024 * 1024, 128 * 1024],
    [261120, 128 * 1024, block],
    [NaN, 512 * 1024, block],
  ]) {
    const { sftp, pending, requests } = controlledReads()
    sftp._maxReadLen = limit
    const result = buffer(readSftpDownload(sftp, '/test', size, 4))
    await tick()
    assert.deepEqual(requests, [0, expected, 2 * expected, 3 * expected])
    while (pending.size) {
      for (const finish of [...pending.values()]) finish()
      await tick()
    }
    assert.equal((await result).length, size)
  }
})

test('parallel SFTP reads keep byte order, retry partial reads and close the handle', async () => {
  const data = Buffer.from(Array.from({ length: 117013 }, (_, index) => index % 251))
  let active = 0
  let peak = 0
  let closed = 0
  const sftp = {
    open(_path, _mode, done) { done(null, Buffer.from('file')) },
    close(_handle, done) { closed++; done() },
    read(_handle, target, offset, length, position, done) {
      peak = Math.max(peak, ++active)
      setTimeout(() => {
        const bytes = Math.min(length, 12000, data.length - position)
        const copied = data.copy(target, offset, position, position + bytes)
        active--
        done(null, copied)
      }, position === 0 ? 8 : 0)
    },
  }
  assert.deepEqual(await buffer(readSftpDownload(sftp, '/test', data.length, 4)), data)
  assert.equal(peak, 4)
  assert.equal(closed, 1)

  await assert.rejects(buffer(readSftpDownload(sftp, '/test', data.length + 10, 4)), /incomplete/)
  assert.equal(closed, 2)
})

test('transfer tab numbers fill gaps and older duplicates preserve the first label and each tab identity', () => {
  assert.equal(nextTransferTabName(new Set(['任务 1', '任务 3'])), '任务 2')
  assert.equal(nextTransferTabName(new Set(['任务 2', '任务 3'])), '任务 1')
  const tabs = [{id:'a',name:'任务 2'}, {id:'b',name:'任务 2'}, {id:'c',name:'任务 3'}]
  assert.deepEqual(normalizeTransferTabNames(tabs), [tabs[0], {id:'b',name:'任务 1'}, tabs[2]])
})
