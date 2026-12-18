import assert from 'node:assert/strict'
import { catalogPictures, paramsForPicture, pictureLevels, resolvePicture } from '../mobile/src/data/catalog.ts'
import type { ArtLevel } from '../mobile/src/data/catalog.ts'
import { createArtFavoritePreference } from '../mobile/src/data/favoritePreference.ts'
import { artFavoritesKey } from '../mobile/src/data/storageKeys.ts'
import {
  featuredSubjectIds, homeStyle, recentWork, searchSubjects, styleChoice, styleLabel, subjectsFor,
} from '../mobile/src/features/home/homeModel.ts'

const resolve = (id: string, level: ArtLevel) => resolvePicture({ id, level })
const featured = (level: ArtLevel) => subjectsFor(featuredSubjectIds, level, resolve).map(({ id, level: style }) => `${id}:${style}`)

// A new household draws Simple; a stored choice is kept as it is.
assert.equal(homeStyle(null), 'simple')
assert.equal(homeStyle(undefined), 'simple')
assert.equal(homeStyle('simple'), 'simple')
assert.equal(homeStyle('detailed'), 'detailed')

// Fresh Home shows real, recognizable subjects with Fish first, and every one resolves.
assert.deepEqual(featured('simple'), ['fish:simple', 'puppy:simple', 'owl-doodle:detailed', 'rocket:simple', 't-rex:simple', 'butterfly:simple'])
assert.deepEqual(featured('detailed'), ['fish:detailed', 'puppy:detailed', 'owl-doodle:detailed', 'rocket:detailed', 't-rex:detailed', 'butterfly:detailed'])
assert.equal(subjectsFor(featuredSubjectIds, 'simple', resolve).length, featuredSubjectIds.length)

// Featured subjects ignore saved work, so their positions are the same before and after recent work appears.
const keepGoing = (drawings: readonly { id: string; photo?: boolean }[]) => drawings.find((drawing) => !drawing.photo)
const fresh = recentWork<{ id: string; photo?: boolean }>([], false, keepGoing)
const returning = recentWork([{ id: 'paper', photo: true }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }], false, keepGoing)
assert.deepEqual(fresh, { kind: 'empty' })
assert.deepEqual(returning, {
  kind: 'ready', keepGoing: { id: 'b' }, count: 5, partial: false,
  preview: [{ id: 'paper', photo: true }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
})
assert.deepEqual(recentWork([{ id: 'paper', photo: true }], false, keepGoing), {
  kind: 'ready', keepGoing: undefined, count: 1, partial: false, preview: [{ id: 'paper', photo: true }],
})
// Loading and an empty library add no rows. A failed first read offers Retry, never an empty library.
assert.deepEqual(recentWork(undefined, false, keepGoing), { kind: 'loading' })
assert.deepEqual(recentWork(undefined, true, keepGoing), { kind: 'failed' })
assert.deepEqual(recentWork([], true, keepGoing), { kind: 'failed' })
assert.equal(recentWork([{ id: 'b' }], true, keepGoing).kind, 'ready')
assert.equal((recentWork([{ id: 'b' }], true, keepGoing) as { partial: boolean }).partial, true)

// Fish compares both styles; Doodle Owl offers only its Detailed style and never implies a Simple one.
assert.deepEqual(pictureLevels('fish'), ['simple', 'detailed'])
assert.deepEqual(styleChoice(pictureLevels('fish')), { kind: 'compare', levels: ['simple', 'detailed'] })
assert.deepEqual(pictureLevels('owl-doodle'), ['detailed'])
assert.deepEqual(styleChoice(pictureLevels('owl-doodle')), { kind: 'only', level: 'detailed' })
assert.deepEqual(styleChoice([]), { kind: 'none' })
assert.equal(styleLabel('simple'), 'Simple')
assert.equal(styleLabel('detailed'), 'Detailed')
// Asking a Simple household for Doodle Owl still opens the Detailed subject, not a missing Simple one.
assert.equal(resolvePicture({ id: 'owl-doodle', level: 'simple' })?.level, 'detailed')

// Tiles route to the selected subject in the selected style.
for (const level of ['simple', 'detailed'] as const) {
  for (const picture of subjectsFor(featuredSubjectIds, level, resolve)) {
    const params = paramsForPicture(picture)
    assert.equal(params.id, picture.id)
    assert.equal(params.level, picture.level)
    const opened = resolvePicture(params)
    assert.equal(opened?.id, picture.id)
    assert.equal(opened?.level, picture.level)
  }
}
const detailedFish = resolvePicture({ ...paramsForPicture(resolve('fish', 'simple')!), level: 'detailed' })
assert.equal(detailedFish?.level, 'detailed')
assert.deepEqual(paramsForPicture(detailedFish!), { id: 'fish', level: 'detailed' })

// Unknown and legacy-only ids never become a tile, and repeats appear once.
assert.deepEqual(subjectsFor(['missing-subject', 'fish', 'fish'], 'simple', resolve).map(({ id }) => id), ['fish'])
assert.deepEqual(subjectsFor(['missing-subject'], 'simple', () => ({ id: 'other', name: 'Other', category: 'fun', line: { kind: 'inline', xml: '' } })), [])

// Search keeps the household style first and still reaches subjects that only exist in the other style.
const owls = searchSubjects(' OWL ', catalogPictures('simple'), catalogPictures('detailed'))
assert.deepEqual(owls.map(({ id, level }) => `${id}:${level}`), ['owl:simple', 'owl-doodle:detailed'])
assert.deepEqual(searchSubjects('   ', catalogPictures('simple'), catalogPictures('detailed')), [])
assert.ok(searchSubjects('fish', catalogPictures('detailed'), catalogPictures('simple')).every(({ level }) => level === 'detailed'))
// Search still reaches letters and digits.
assert.ok(searchSubjects('a', catalogPictures('simple'), catalogPictures('detailed')).some(({ category }) => category === 'letters'))

// A heart survives a restart and a style change, and opens the real subject.
const store = new Map<string, string>()
const read = async (key: string) => store.get(key) ?? null
const write = async (key: string, value: string) => { store.set(key, value) }
const firstRun = createArtFavoritePreference(read, write)
await firstRun.toggle('owl-doodle')
await firstRun.toggle('fish')
const relaunched = createArtFavoritePreference(read, write)
const { value: favorites } = await relaunched.read()
assert.deepEqual(favorites, ['owl-doodle', 'fish'])
assert.equal(store.get(artFavoritesKey), JSON.stringify(['owl-doodle', 'fish']))
for (const level of ['simple', 'detailed'] as const) {
  const shelf = subjectsFor(favorites, level, resolve)
  assert.deepEqual(shelf.map(({ id }) => id), ['owl-doodle', 'fish'])
  assert.equal(shelf[1].level, level)
  assert.deepEqual(resolvePicture(paramsForPicture(shelf[0]))?.id, 'owl-doodle')
}
await relaunched.toggle('fish')
assert.deepEqual((await createArtFavoritePreference(read, write).read()).value, ['owl-doodle'])

console.log('home model check passed')
