import assert from 'node:assert/strict'
import { catalogPictures, paramsForPicture, pictureLevels, resolvePicture } from '../mobile/src/data/catalog.ts'
import type { ArtLevel } from '../mobile/src/data/catalog.ts'
import { createArtFavoritePreference } from '../mobile/src/data/favoritePreference.ts'
import { artFavoritesKey } from '../mobile/src/data/storageKeys.ts'
import { drawingLessonForPicture } from '../shared/lessons/drawingLessons.ts'
import {
  advanceLibraryRetry, featuredSubjectIds, homeStyle, idleRetry, layoutStyle, pictureOpening, wordsStyle, recentWork, searchSubjects, startLibraryRetry, subjectsFor,
  thumbnailSide,
} from '../mobile/src/features/home/homeModel.ts'
import { previewSide, styleChoice, styleLabel, subjectHasLesson } from '../mobile/src/features/picture/subjectModel.ts'

const resolve = (id: string, level: ArtLevel) => resolvePicture({ id, level })
const featured = (level: ArtLevel) => subjectsFor(featuredSubjectIds, level, resolve).map(({ id, level: style }) => `${id}:${style}`)

// A new household draws Simple once the read confirms there is no choice; a stored choice is kept as it is.
assert.equal(homeStyle({ status: 'ready', value: null }), 'simple')
assert.equal(homeStyle({ status: 'ready', value: 'simple' }), 'simple')
assert.equal(homeStyle({ status: 'ready', value: 'detailed' }), 'detailed')
// A pending, failed or retrying read is not Simple: there is no style yet.
assert.equal(homeStyle({ status: 'loading' }), undefined)
assert.equal(homeStyle({ status: 'failed' }), undefined)
assert.equal(homeStyle({ status: 'retrying' }), undefined)

// Coming back to a screen keeps the last confirmed style for layout only. It never routes from it.
const checking = { status: 'loading', shown: { value: 'simple' } } as const
assert.equal(homeStyle(checking), undefined, 'a refocus read in flight confirms nothing')
assert.equal(layoutStyle(checking), 'simple', 'but the pictures keep their place')
assert.equal(layoutStyle({ status: 'failed', shown: { value: null } }), 'simple')
assert.equal(layoutStyle({ status: 'retrying', shown: { value: 'detailed' } }), 'detailed')
assert.equal(layoutStyle({ status: 'loading' }), undefined, 'a first read has nothing to show')
assert.equal(layoutStyle({ status: 'ready', value: 'detailed' }), 'detailed')
// Picture tiles open only with a confirmed style. While a refocus read runs they wait in place; after a
// failure they are disabled beside Retry.
assert.equal(pictureOpening({ status: 'ready', value: null }), 'ready')
assert.equal(pictureOpening(checking), 'pending')
assert.equal(pictureOpening({ status: 'retrying', shown: { value: 'simple' } }), 'pending')
assert.equal(pictureOpening({ status: 'failed', shown: { value: 'simple' } }), 'blocked')
assert.equal(pictureOpening({ status: 'failed' }), 'blocked')

// My words never submits Bubble on a guess. A deliberate choice works at once and outlasts any late read;
// otherwise it needs a confirmed household style, or Home's confirmed style passed in.
assert.equal(wordsStyle(undefined, undefined, { status: 'loading' }), undefined, 'no silent Bubble while unknown')
assert.equal(wordsStyle(undefined, undefined, { status: 'failed' }), undefined)
assert.equal(wordsStyle(undefined, undefined, checking), undefined, 'a shown style is not confirmation')
assert.equal(wordsStyle(undefined, undefined, { status: 'ready', value: null }), 'simple', 'a confirmed new household is Bubble')
assert.equal(wordsStyle(undefined, undefined, { status: 'ready', value: 'detailed' }), 'detailed')
assert.equal(wordsStyle(undefined, 'detailed', { status: 'loading' }), 'detailed', 'Home’s confirmed style')
assert.equal(wordsStyle('simple', undefined, { status: 'loading' }), 'simple', 'an explicit pick while unknown')
assert.equal(wordsStyle('detailed', undefined, { status: 'failed' }), 'detailed', 'an explicit pick after a failure')
assert.equal(wordsStyle('simple', undefined, { status: 'ready', value: 'detailed' }), 'simple', 'a late read never overrides the pick')
assert.equal(wordsStyle('simple', 'detailed', { status: 'ready', value: 'detailed' }), 'simple')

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
for (const level of ['simple', 'detailed'] as const) {
  const digits = searchSubjects('7', catalogPictures(level), catalogPictures(level === 'simple' ? 'detailed' : 'simple'))
  assert.deepEqual(digits.map(({ id, level: style }) => `${id}:${style}`), [`number-7:${level}`], `a digit finds its ${level} picture`)
  assert.equal(digits[0].category, 'letters')
}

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

// Hearts record what was asked for. An add for a heart already saved, or a remove for one that isn't, changes
// nothing, so a repeated or late tap can't undo the first.
await relaunched.set('fish', true)
await relaunched.set('fish', true)
assert.deepEqual((await createArtFavoritePreference(read, write).read()).value, ['owl-doodle', 'fish'])
await relaunched.set('owl-doodle', false)
await relaunched.set('owl-doodle', false)
assert.deepEqual((await createArtFavoritePreference(read, write).read()).value, ['fish'])
// The storage format is unchanged: the same key, a JSON list of subject ids.
assert.equal(store.get(artFavoritesKey), JSON.stringify(['fish']))

// The picture sheet sizes its preview from the subject. Fish has a lesson only in Simple, so both styles
// get the same preview and the style switch doesn't move when pressed.
const lessonFor = (id: string) => (level: ArtLevel | undefined) => Boolean(level && drawingLessonForPicture(id, level))
assert.ok(drawingLessonForPicture('fish', 'simple'))
assert.ok(!drawingLessonForPicture('fish', 'detailed'))
const fishLevels = pictureLevels('fish')
assert.equal(subjectHasLesson(fishLevels, lessonFor('fish'), 'simple'), subjectHasLesson(fishLevels, lessonFor('fish'), 'detailed'))
assert.equal(previewSide(844, subjectHasLesson(fishLevels, lessonFor('fish'), 'simple'), 248),
  previewSide(844, subjectHasLesson(fishLevels, lessonFor('fish'), 'detailed'), 248))
assert.equal(subjectHasLesson(pictureLevels('owl-doodle'), lessonFor('owl-doodle'), 'detailed'), Boolean(drawingLessonForPicture('owl-doodle', 'detailed')))
assert.equal(subjectHasLesson([], () => false, undefined), false)

// Recent thumbnails share one row at 390 pt and on wider screens, never 3 + 1.
const card = (width: number) => width - 16 * 2 - 12 * 2
for (const width of [320, 390, 1280]) {
  const side = thumbnailSide(card(width), 4, 8, 84)
  assert.ok(side * 4 + 8 * 3 <= card(width), `four thumbnails fit at ${width}`)
  assert.ok(side <= 84 && side > 0)
}
assert.equal(thumbnailSide(card(1280), 4, 8, 84), 84)

// Try again on a library notice keeps the notice until the reload answers (see useLibraryRetry).
const failedFirst = startLibraryRetry<string>({ kind: 'failed' }, undefined)
assert.deepEqual(failedFirst, { phase: 'requested', notice: 'failed', drawings: undefined })
const running = advanceLibraryRetry(failedFirst, undefined, false)
assert.equal(running.phase, 'running')
assert.equal(advanceLibraryRetry(failedFirst, undefined, true), failedFirst, 'unchanged until the reload starts')
assert.equal(advanceLibraryRetry(running, undefined, false), running, 'still reading')
assert.equal(advanceLibraryRetry(running, undefined, true), idleRetry, 'failed again: the notice comes back enabled')
assert.equal(advanceLibraryRetry(running, ['a'], false), idleRetry, 'answered')
const some = ['a']
const partial = startLibraryRetry<string>({ kind: 'ready', preview: some, count: 1, partial: true }, some)
assert.equal(partial.phase === 'requested' && partial.notice, 'partial')
assert.equal(advanceLibraryRetry(advanceLibraryRetry(partial, some, false), ['a', 'b'], false), idleRetry)
assert.equal(startLibraryRetry<string>({ kind: 'ready', preview: some, count: 1, partial: false }, some), idleRetry)

console.log('home model check passed')
