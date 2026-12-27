import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { coverageReport, readCodePointRanges, runSubset } from '../lib/subset.js'

function wrapCmap(sub, encoding) {
  const cmap = Buffer.alloc(12 + sub.length)
  cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(encoding, 6); cmap.writeUInt32BE(12, 8)
  sub.copy(cmap, 12)
  const font = Buffer.alloc(28 + cmap.length)
  font.writeUInt32BE(0x00010000, 0); font.writeUInt16BE(1, 4); font.write('cmap', 12)
  font.writeUInt32BE(28, 20); font.writeUInt32BE(cmap.length, 24); cmap.copy(font, 28)
  return font
}

function fontWithHole() {
  const f = Buffer.alloc(36)
  f.writeUInt16BE(4, 0); f.writeUInt16BE(f.length, 2); f.writeUInt16BE(4, 6)
  f.writeUInt16BE(66, 14); f.writeUInt16BE(65535, 16); f.writeUInt16BE(65, 20); f.writeUInt16BE(65535, 22)
  f.writeInt16BE(1, 26); f.writeUInt16BE(4, 28); f.writeUInt16BE(1, 32)
  return wrapCmap(f, 1)
}

test('cmap glyph zero is missing and truncated tables report unknown', () => {
  const f = fontWithHole()
  assert.deepEqual(readCodePointRanges(f), [[65, 65]])
  assert.deepEqual(coverageReport('synthetic.ttf', f, ['A', 'B']).missing, ['B'])
  assert.equal(readCodePointRanges(f.subarray(0, -1)), null)
  const fmt12 = Buffer.alloc(28); fmt12.writeUInt16BE(12, 0); fmt12.writeUInt32BE(28, 4)
  fmt12.writeUInt32BE(1, 12); fmt12.writeUInt32BE(0x10000, 16); fmt12.writeUInt32BE(0x10001, 20)
  const nonBmp = wrapCmap(fmt12, 10)
  assert.deepEqual(readCodePointRanges(nonBmp), [[0x10001, 0x10001]])
})

test('subsetting rejects an output that aliases the original font before writing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'font-safety-fixture-'))
  try {
    const file = path.join(dir, 'synthetic.ttf'), original = fontWithHole()
    fs.writeFileSync(file, original)
    let called = 0
    const mockedSubset = async () => { called++; return Buffer.from('mock derived font') }
    const refused = await runSubset({ font: file, text: 'A', formats: ['ttf'], outDir: dir }, {}, mockedSubset)
    assert.match(refused, /^ERROR:/)
    assert.equal(called, 0)
    assert.deepEqual(fs.readFileSync(file), original)
    await runSubset({ font: file, text: 'A', formats: ['woff2'], outDir: dir }, {}, mockedSubset)
    assert.equal(called, 1)
    assert.deepEqual(fs.readFileSync(file), original)
    assert.equal(fs.readFileSync(path.join(dir, 'synthetic.woff2'), 'utf8'), 'mock derived font')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
