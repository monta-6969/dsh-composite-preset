import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MAX_SEGMENT_CHARS, StoreError, createStore } from '../prompt-store.js'

const ASSET = path.join(import.meta.dirname, '..', 'assets', 'prompt.default.json')
/** A store over a throwaway data directory and the real shipped baseline. */
function open() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-store-'))
  return { dataDir, store: createStore({ assetPath: ASSET, dataDir }) }
}

test('baseline: every segment is present, ordered, and portable', () => {
  const { store } = open()
  const state = store.state()
  assert.equal(state.revision, 0)
  assert.equal(state.order.length, 11)
  assert.deepEqual(
    state.order,
    [
      'identity',
      'language',
      'writing',
      'working',
      'final',
      'tools',
      'rules',
      'file_editing',
      'autonomy',
      'destructive',
      'skills',
    ],
  )
  for (const id of state.order) {
    const segment = state.segments[id]
    assert.ok(segment.en.trim().length > 0, `${id} has no English text`)
    assert.ok(segment.zh.trim().length > 0, `${id} has no seed translation`)
    assert.equal(segment.zhSource, 'seed')
    assert.equal(segment.stale, false)
  }
  assert.match(state.segments.identity.en, /复合子个体/)
  assert.match(state.segments.tools.en, /run_code/)
  // The 2026-11-26 slimming pass took the baseline from 17,898 to 8,203 chars; keep it slim.
  assert.ok(store.totalChars() < 9000, `baseline grew to ${store.totalChars()} chars`)
})

test('render(): joins enabled segments in order and only ever uses English', () => {
  const { store } = open()
  const state = store.state()
  const expected = state.order
    .map((id) => state.segments[id].en.trim())
    .filter((value) => value.length > 0)
    .join('\n\n')
  assert.equal(store.render(), expected)
  // A distinctive Chinese word from the seed translation must never appear.
  assert.doesNotMatch(store.render(), /复合子个体（复合子个体）/)
})

test('save(): writes atomically, bumps the revision, and backs the old file up', () => {
  const { dataDir, store } = open()
  const before = store.state()
  const saved = store.save({
    revision: before.revision,
    segments: { language: { en: 'Answer in Chinese only.' } },
  })
  assert.equal(saved.revision, 1)
  assert.equal(saved.segments.language.en, 'Answer in Chinese only.')
  assert.match(store.render(), /Answer in Chinese only\./)

  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'prompt.json'), 'utf8'))
  assert.equal(onDisk.revision, 1)
  assert.equal(onDisk.segments.language.en, 'Answer in Chinese only.')
  assert.equal(onDisk.segments.language.zh, '', 'a save must not invent a translation')
  assert.equal(onDisk.segments.identity, undefined, 'untouched segments stay out of the user file')

  store.save({ revision: 1, segments: { language: { en: 'Answer in Chinese.' } } })
  const backups = fs.readdirSync(dataDir).filter((name) => name.startsWith('prompt.bak-'))
  assert.equal(backups.length, 1, 'the pre-save file is kept as a backup')
})

test('save(): a stale browser revision is rejected instead of clobbering', () => {
  const { store } = open()
  store.save({ revision: 0, segments: { language: { en: 'first' } } })
  assert.throws(
    () => store.save({ revision: 0, segments: { language: { en: 'second' } } }),
    (error) => error instanceof StoreError && error.code === 'CONFLICT',
  )
})

test('save(): unknown segments, oversized text and empty prompts are rejected', () => {
  const { store } = open()
  assert.throws(
    () => store.save({ revision: 0, segments: { nope: { en: 'x' } } }),
    (error) => error instanceof StoreError && error.code === 'UNKNOWN_SEGMENT',
  )
  assert.throws(
    () => store.save({ revision: 0, segments: { language: { en: 'x'.repeat(MAX_SEGMENT_CHARS + 1) } } }),
    (error) => error instanceof StoreError && error.code === 'TOO_LARGE',
  )
  store.save({ revision: 0, segments: { tools: { enabled: false } } })
  // Disabling one segment is fine; disabling every segment is not.
  const state = store.state()
  const everything = {}
  for (const id of state.order) everything[id] = { enabled: false }
  assert.throws(
    () => store.save({ revision: store.state().revision, segments: everything }),
    (error) => error instanceof StoreError && error.code === 'EMPTY',
  )
})

test('save(): rejecting after validation leaves the file and the cache untouched', () => {
  const { store } = open()
  store.save({ revision: 0, segments: { language: { en: 'kept' } } })
  const revision = store.state().revision
  assert.throws(() => store.save({ revision, segments: { language: { en: 'x'.repeat(MAX_SEGMENT_CHARS + 5) } } }))
  assert.equal(store.state().revision, revision)
  assert.equal(store.state().segments.language.en, 'kept')
})

test('reset(): one segment, then everything, returns to the shipped baseline', () => {
  const { store } = open()
  const baselineLanguage = store.state().segments.language.en
  store.save({ revision: 0, segments: { language: { en: 'changed' }, tools: { enabled: false } } })
  store.reset({ revision: 1, id: 'language' })
  assert.equal(store.state().segments.language.en, baselineLanguage)
  assert.equal(store.state().segments.tools.enabled, false, 'resetting one segment leaves the rest alone')

  store.reset({ revision: 2 })
  assert.equal(store.state().segments.tools.enabled, true)
  assert.equal(store.state().revision, 3)
})

test('corrupt user file: quarantined, defaults restored, next save works', () => {
  const { dataDir, store } = open()
  store.save({ revision: 0, segments: { language: { en: 'hello' } } })
  fs.writeFileSync(path.join(dataDir, 'prompt.json'), '{ this is not json', 'utf8')

  const state = store.state()
  assert.equal(state.revision, 0)
  assert.deepEqual(
    fs.readdirSync(dataDir).filter((name) => name.startsWith('prompt.corrupt-')).length,
    1,
  )
  store.save({ revision: 0, segments: { language: { en: 'recovered' } } })
  assert.equal(store.state().segments.language.en, 'recovered')
})

test('setTranslation(): stores the translation with a hash and reports staleness', () => {
  const { store } = open()
  const english = store.state().segments.language.en
  store.setTranslation({ id: 'language', zh: '用中文回答。', hash: 'hash-of-english' })
  const segment = store.state().segments.language
  assert.equal(segment.zh, '用中文回答。')
  assert.equal(segment.zhSource, 'runtime')
  assert.equal(segment.stale, true, 'hash does not match the current English')

  store.setTranslation({ id: 'language', zh: '用中文回答。' })
  assert.equal(store.state().segments.language.stale, false)
  assert.equal(store.state().segments.language.en, english, 'translating never rewrites the English')
})

test('setTranslation(): unknown segments are rejected', () => {
  const { store } = open()
  assert.throws(
    () => store.setTranslation({ id: 'nope', zh: 'x' }),
    (error) => error instanceof StoreError && error.code === 'UNKNOWN_SEGMENT',
  )
})

test('setTranslation(): a later-started translation is not rolled back by an older one', () => {
  const { store } = open()
  const older = store.nextTicket()
  const newer = store.nextTicket()
  assert.ok(newer > older, 'tickets are handed out in order')

  assert.equal(store.setTranslation({ id: 'language', zh: '新的', seq: newer }), true)
  assert.equal(store.setTranslation({ id: 'language', zh: '旧的', seq: older }), false)
  assert.equal(store.state().segments.language.zh, '新的')

  // 反方向要真的写得进去，否则「永远只认第一次」就成了新的静默失败。
  assert.equal(store.setTranslation({ id: 'language', zh: '更新的', seq: newer + 1 }), true)
  assert.equal(store.state().segments.language.zh, '更新的')
})

test('nextTicket(): survives a restart above whatever the file already recorded', () => {
  const { store, dataDir } = open()
  const written = store.nextTicket() + 100
  store.setTranslation({ id: 'language', zh: 'x', seq: written })

  // 同一份目录上重开一个 store，等于进程重启：票号不能从头再来。
  const reopened = createStore({ assetPath: ASSET, dataDir })
  assert.ok(reopened.nextTicket() > written, 'a restarted process must not reuse a ticket')
})
