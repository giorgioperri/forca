import assert from 'node:assert/strict'
import { test } from 'node:test'
import { excerptOf, hashPrefix, hasAllTerms, searchTerms, splitMarks } from './search.ts'

test('searchTerms lower-cases, splits on spaces and drops repeats', () => {
  assert.deepEqual(searchTerms('  Fix  the FIX  bug '), ['fix', 'the', 'bug'])
  assert.deepEqual(searchTerms('   '), [])
  assert.equal(searchTerms('a b c d e f g h i j').length, 8)
})

test('searchTerms keeps quoted phrases whole', () => {
  assert.deepEqual(searchTerms('"Fix  the graph" lanes'), ['fix the graph', 'lanes'])
  assert.deepEqual(searchTerms('crash "dev 245'), ['crash', 'dev 245'])
  assert.deepEqual(searchTerms('"" " "'), [])
})

test('hashPrefix accepts Git abbreviations and full SHA-1 or SHA-256 values', () => {
  assert.equal(hashPrefix(['a1b2c3d']), 'a1b2c3d')
  assert.equal(hashPrefix(['2024']), '2024')
  assert.equal(hashPrefix(['abc']), null)
  assert.equal(hashPrefix(['a1b2c3d', 'x']), null)
  assert.equal(hashPrefix(['g1b2c3d']), null)
  assert.equal(hashPrefix(['a'.repeat(40)]), 'a'.repeat(40))
  assert.equal(hashPrefix(searchTerms('A'.repeat(64))), 'a'.repeat(64))
  assert.equal(hashPrefix(['a'.repeat(65)]), null)
})

test('hasAllTerms wants every term, in any case', () => {
  assert.ok(hasAllTerms('Fix the Graph layout', ['graph', 'fix']))
  assert.ok(!hasAllTerms('Fix the Graph layout', ['graph', 'diff']))
  assert.ok(hasAllTerms('anything', []))
})

test('excerptOf picks the first body line with a term and cuts long ones around it', () => {
  assert.equal(excerptOf('first line\n  the Lanes converge here\nlast', ['lanes']), 'the Lanes converge here')
  assert.equal(excerptOf('nothing here', ['lanes']), null)
  const long = `${'a'.repeat(200)} needle ${'b'.repeat(200)}`
  const cut = excerptOf(long, ['needle'], 60)!
  assert.ok(cut.includes('needle'))
  assert.ok(cut.startsWith('…') && cut.endsWith('…'))
  assert.equal(cut.length, 62)
})

test('splitMarks marks every occurrence and keeps the text whole', () => {
  assert.deepEqual(splitMarks('Fix the fix', ['fix']), [
    { text: 'Fix', hit: true },
    { text: ' the ', hit: false },
    { text: 'fix', hit: true }
  ])
  assert.deepEqual(splitMarks('feature/x', ['feat', 'feature']), [
    { text: 'feature', hit: true },
    { text: '/x', hit: false }
  ])
  assert.deepEqual(splitMarks('plain', []), [{ text: 'plain', hit: false }])
  assert.deepEqual(splitMarks('plain', ['zzz']), [{ text: 'plain', hit: false }])
  assert.deepEqual(splitMarks('', ['a']), [])
})
