import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { catalogPictures } from '../mobile/src/data/catalog.ts'
import { sameSnapshot } from '../mobile/src/data/reefSnapshot.ts'
import type { ReefSnapshot } from '../mobile/src/data/reefSnapshot.ts'
import { pageGrid, paperBody, paperBorder } from '../mobile/src/features/reef/paperBody.ts'
import { creatureFor } from '../mobile/src/features/reef/reefCreature.ts'
import type { Creature } from '../mobile/src/features/reef/reefCreature.ts'
import { arriveSeconds, callOver, createSwimmer, createWorld, isBubbled, placeSwimmer, resizeWorld, roomFor, stepWorld, swimmerAt, tickle } from '../mobile/src/features/reef/reefLife.ts'
import type { Mood, Start, World } from '../mobile/src/features/reef/reefLife.ts'
import { reefLayout } from '../mobile/src/features/reef/reefModel.ts'
import { bendShader, waterShader } from '../mobile/src/features/reef/reefShaders.ts'

const title = (text: string) => console.log('✓ ' + text)
const fish = creatureFor('tb2-simple-fish')
const drawing = creatureFor(undefined)
const size = { width: 200, height: 130 }

function reef(cast: [Creature, Start][], { width = 712, height = 640, seed = 7, body = size } = {}) {
  return createWorld(width, height, [0, 1].map((slot) => cast[slot] ? createSwimmer(`friend-${slot}`, cast[slot][0], body, slot, { width, height }, cast[slot][1]) : null), seed)
}
function run(world: World, seconds: number, each?: (world: World) => void, fps = 60) {
  for (let frame = 0; frame < seconds * fps; frame += 1) {
    stepWorld(world, 1 / fps)
    each?.(world)
  }
}

// 1. Who turns around.
assert.deepEqual(fish, { motion: 'swim', facing: 1 })
assert.deepEqual(creatureFor('tb2-detailed-whale'), { motion: 'swim', facing: -1 }, 'the whale looks left in both levels')
assert.equal(creatureFor('tb2-simple-fox').motion, 'paddle')
assert.equal(creatureFor('tb2-simple-jellyfish').motion, 'pulse')
for (const id of [undefined, '', 'blank', 'my-name', 'fish', 'tb2-simple-not-a-picture', 'tb2-simple-guam-island', 'tb2-simple-fire-truck']) {
  assert.equal(creatureFor(id).motion, 'float', `${id} never turns around`)
}
for (const level of ['simple', 'detailed'] as const) {
  for (const { id, category } of catalogPictures(level)) {
    const { motion } = creatureFor(`tb2-${level}-${id}`)
    if (['letters', 'guam', 'shapes', 'food', 'people', 'patterns'].includes(category)) assert.equal(motion, 'float', `${id} never turns around`)
  }
}
title('Animals turn to face where they swim; letters, names, maps and unknown drawings are never mirrored')

// 2. Hundreds of seconds of swimming stay in the water and stay sane, in every layout.
for (const [windowWidth, windowHeight] of [[390, 844], [844, 390], [744, 1133], [1133, 744], [820, 1180], [1280, 1024]]) {
  const { contentWidth: width, sceneHeight: height, swimmerSide } = reefLayout(windowWidth, windowHeight, 1)
  for (const seed of [1, 99, 4242]) {
    for (const body of [{ width: swimmerSide, height: swimmerSide * 0.6 }, { width: swimmerSide * 0.3, height: swimmerSide }, { width: 6, height: 6 }]) {
      const world = reef([[fish, 'arrive'], [drawing, 'roam']], { width, height, seed, body })
      let tap = 0
      run(world, 90, (now) => {
        tap += 1
        if (tap % 400 === 0) tickle(now, tap % 800 ? 0 : 1)
        if (tap % 950 === 0) callOver(now, (tap * 37) % width, (tap * 53) % height)
        for (const swimmer of now.swimmers) {
          assert.ok(swimmer)
          for (const [name, value] of Object.entries(swimmer)) if (typeof value === 'number' && name !== 'moodLength') assert.ok(Number.isFinite(value), name)
          if (isBubbled(swimmer)) continue
          const room = roomFor(now, swimmer)
          // The bubble pops inside the room, so it is only ever clamped by the room itself.
          assert.ok(swimmer.x >= room.left - 0.01 && swimmer.x <= room.right + 0.01, 'stays between the sides')
          assert.ok(swimmer.y >= room.top - 0.01 && swimmer.y <= room.bottom + 0.01, 'stays between the surface and the sand')
          assert.ok(Math.abs(swimmer.tilt) < 0.6 && Math.abs(swimmer.stretch) <= 0.34, 'is never bent out of recognition')
          assert.ok(Math.abs(swimmer.flip) <= 1.001)
        }
        assert.equal(now.swimmers[1]!.flip, 1, 'a drawing we know nothing about is never mirrored')
      }, 30)
    }
  }
}
title('Swimmers stay whole and in the water for minutes at a time, in every window, whatever is tapped')

// 3. It goes somewhere, faces that way, and gives its friend room.
{
  const world = reef([[fish, 'roam'], [fish, 'roam']])
  let [left, right, backwards, moving, together, count] = [Infinity, -Infinity, 0, 0, 0, 0]
  const flips = new Set<number>()
  run(world, 180, (now) => {
    const [first, second] = now.swimmers
    left = Math.min(left, first!.x)
    right = Math.max(right, first!.x)
    if (Math.abs(first!.vx) > 40) {
      moving += 1
      if (Math.sign(first!.vx) !== Math.sign(first!.flip)) backwards += 1
      flips.add(Math.sign(first!.flip))
    }
    if (first!.mood !== 'visit') {
      count += 1
      if (Math.hypot(first!.x - second!.x, first!.y - second!.y) < 70) together += 1
    }
  })
  assert.ok(right - left > world.width * 0.5, 'a fish crosses the scene')
  assert.equal(flips.size, 2, 'and comes back')
  assert.ok(moving > 1000 && backwards / moving < 0.08, `it only faces backwards while turning (${backwards} of ${moving} frames)`)
  assert.ok(together / count < 0.06, `friends don't sit on each other (${together} of ${count} frames)`)
  const whale = reef([[creatureFor('tb2-simple-whale'), 'roam']])
  let wrong = 0
  run(whale, 60, ({ swimmers: [first] }) => { if (Math.abs(first!.vx) > 40 && Math.sign(first!.vx) === Math.sign(first!.flip)) wrong += 1 })
  assert.ok(wrong < 150, 'a picture that looks left swims left unmirrored')
}
title('A fish crosses the reef, turns to face where it is going and keeps clear of its friend')

// 4. Arriving.
{
  const world = reef([[fish, 'roam'], [drawing, 'arrive']])
  const second = world.swimmers[1]!
  assert.ok(second.y - second.halfHeight >= world.height, 'a new friend starts out of sight')
  const moods = new Set<Mood>()
  run(world, arriveSeconds - 0.1)
  assert.ok(isBubbled(second) && second.y < world.height * 0.7, 'it rises in its bubble')
  assert.ok(second.burstAt < 0)
  run(world, 0.2)
  assert.ok(!isBubbled(second) && second.burstAt > 0, 'the bubble pops')
  let closest = Infinity
  run(world, 5, ({ swimmers: [first] }) => {
    moods.add(first!.mood)
    closest = Math.min(closest, Math.abs(first!.x - second.x))
  })
  assert.ok(moods.has('visit'), 'the first swimmer comes to say hello')
  assert.ok(closest < size.width * 1.1, 'right up to the new friend')
  run(world, 4)
  assert.notEqual(second.mood, 'visit', 'then both swim on')

  // A swap can bring a new friend to the first place too.
  const swapped = reef([[drawing, 'arrive'], [fish, 'roam']])
  let greeted = false
  run(swapped, arriveSeconds + 3, ({ swimmers: [, host] }) => { greeted ||= host!.mood === 'visit' })
  assert.ok(greeted, 'whoever is home greets whoever arrives')

  const impatient = reef([[fish, 'arrive']])
  tickle(impatient, 0)
  assert.ok(isBubbled(impatient.swimmers[0]!), 'a bubble nobody can see yet does not pop')
  run(impatient, 1.2)
  tickle(impatient, 0)
  assert.ok(!isBubbled(impatient.swimmers[0]!), 'a tap pops a bubble early')

  const preview = reef([[fish, 'held']])
  run(preview, 60)
  tickle(preview, 0)
  callOver(preview, 10, 10)
  assert.ok(isBubbled(preview.swimmers[0]!), 'the preview waits in its bubble until the child sends it')
}
title('A drawing arrives in a bubble that pops, and the first swimmer comes over to say hello')

// 5. Touch.
{
  const world = reef([[fish, 'roam'], [drawing, 'roam']])
  run(world, 1)
  const [first, second] = world.swimmers
  assert.equal(swimmerAt(world, first!.x, first!.y), 0)
  assert.equal(swimmerAt(world, second!.x, second!.y), 1)
  assert.equal(swimmerAt(world, 1, 1), -1)
  const tiny = reef([[fish, 'roam']], { body: { width: 4, height: 4 } })
  assert.equal(swimmerAt(tiny, tiny.swimmers[0]!.x + 30, tiny.swimmers[0]!.y), 0, 'a dot is still easy to touch')
  for (let tap = 0; tap < 12; tap += 1) {
    const [x, y, spin] = [first!.x, first!.y, first!.spin]
    tickle(world, 0)
    assert.equal(first!.burstAt, world.time, 'every tap lets out bubbles')
    let most = 0
    run(world, 0.8, () => { most = Math.max(most, Math.hypot(first!.x - x, first!.y - y), Math.abs(first!.spin - spin) * 40) })
    assert.ok(most > 30, 'and the drawing darts or somersaults')
    run(world, 3)
  }
  callOver(world, 600, 200)
  run(world, 3.2)
  assert.ok(first!.mood === 'called' && Math.abs(first!.y - 200) < 60 && Math.abs(first!.x - 600) < size.width * 1.4, 'a tap on the water calls them over')
}
title('A tapped drawing darts or somersaults, and a tap on the water calls the swimmers over')

// 6. The clock.
{
  const at = (fps: number) => {
    const world = reef([[fish, 'roam']])
    world.swimmers[0]!.targetX = 600
    run(world, 0.5, undefined, fps)
    return world.swimmers[0]!.x
  }
  assert.ok(Math.abs(at(120) - at(30)) < 6, 'the same pace at 30 and 120 frames a second')
  const world = reef([[fish, 'roam']])
  run(world, 2)
  const { x, y } = world.swimmers[0]!
  stepWorld(world, 3600)
  assert.ok(Math.hypot(world.swimmers[0]!.x - x, world.swimmers[0]!.y - y) < 20, 'coming back after an hour is not a jump')
}
title('Motion keeps its pace at any frame rate and picks up gently after a pause')

// 7. The reef reloads after every send, and windows change size.
{
  const place = (world: World, slot: number, who: string, start: Start, again: boolean, before: World | null) =>
    placeSwimmer(world, slot, createSwimmer(who, fish, size, slot, world, start), again, before)
  const before = reef([[fish, 'roam']])
  run(before, 21)
  const { x, y, vx, flip, mood } = before.swimmers[0]!
  const after = reef([])
  after.time = before.time
  place(after, 0, 'friend-0', 'roam', false, before)
  place(after, 1, 'friend-1', 'arrive', false, before)
  const [first, second] = after.swimmers
  assert.deepEqual({ x: first!.x, y: first!.y, vx: first!.vx, flip: first!.flip, mood: first!.mood }, { x, y, vx, flip, mood }, 'a friend joining never restarts the first swimmer')
  assert.ok(isBubbled(second!), 'and the friend still arrives')
  run(after, 1)
  const rising = second!.y
  place(after, 1, 'friend-1', 'arrive', true, before)
  assert.equal(after.swimmers[1]!.y, rising, 'an arrival is not started over')
  place(after, 0, 'someone-else', 'roam', true, before)
  assert.notEqual(after.swimmers[0], first, 'a different drawing starts fresh')
  place(after, 0, 'friend-0', 'arrive', false, before)
  assert.ok(isBubbled(after.swimmers[0]!), 'a drawing sent in again arrives again')
  placeSwimmer(after, 0, null, true, before)
  assert.equal(after.swimmers[0], null, 'and an empty place is empty')

  for (const [width, height] of [[300, 285], [1000, 400], [120, 150]]) {
    const world = reef([[fish, 'roam'], [drawing, 'roam']])
    run(world, 33)
    const share = world.swimmers[0]!.targetX / world.width
    resizeWorld(world, width, height)
    assert.ok(Math.abs(world.swimmers[0]!.targetX / width - share) < 0.001, 'a resize keeps each share of the scene')
    for (const slot of [0, 1]) place(world, slot, `friend-${slot}`, 'roam', true, null)
    for (const swimmer of world.swimmers) {
      const room = roomFor(world, swimmer!)
      assert.ok(swimmer!.x >= room.left && swimmer!.x <= room.right && swimmer!.y >= room.top && swimmer!.y <= room.bottom, 'nobody is left outside a smaller window, even before the next frame')
    }
  }
}
title('Swimmers carry on where they were when a friend joins, and stay in view when the window changes')

// 8. The paper body comes only from the child's marks.
{
  const grid = () => new Uint8Array(pageGrid * pageGrid)
  const mark = (alpha: Uint8Array, x: number, y: number) => { alpha[y * pageGrid + x] = 255 }
  assert.equal(paperBody(grid()), null, 'no marks, no body')
  const dot = grid()
  mark(dot, 100, 80)
  const dotBody = paperBody(dot)!
  assert.ok(dotBody.cover.filter(Boolean).length <= (2 * paperBorder + 1) ** 2, 'a dot gets a dot of paper, not a page')
  assert.deepEqual([dotBody.left, dotBody.top, dotBody.right, dotBody.bottom], [97, 77, 104, 84])
  const ring = (gap: number) => {
    const alpha = grid()
    for (let step = 0; step < 900; step += 1) {
      const angle = step / 900 * Math.PI * 2
      if (angle * 50 > gap) mark(alpha, Math.round(100 + 50 * Math.cos(angle)), Math.round(100 + 50 * Math.sin(angle)))
    }
    return paperBody(alpha)!.cover[100 * pageGrid + 100]
  }
  assert.equal(ring(0), 255, 'a closed outline is filled with paper')
  assert.equal(ring(paperBorder), 255, 'and so is one that nearly meets')
  assert.equal(ring(40), 0, 'an open one lets the water through')
  const edge = grid()
  mark(edge, 0, 0)
  mark(edge, pageGrid - 1, pageGrid - 1)
  const edgeBody = paperBody(edge)!
  assert.deepEqual([edgeBody.left, edgeBody.top, edgeBody.right, edgeBody.bottom], [0, 0, pageGrid, pageGrid])
}
title('A drawing’s paper is a border around its own marks and what they close in')

// 9. No tracing outline (#261), and no question about one.
{
  const look: ReefSnapshot = { document: { strokes: [], stickers: [], guideOpacity: 0.5, stamp: 'star' }, guideSvg: '<svg />' }
  assert.ok(sameSnapshot(look, { document: { ...look.document, guideOpacity: 1, guideHidden: true } }), 'fading or hiding the outline is not a new look')
  assert.ok(!sameSnapshot(look, { document: { ...look.document, stamp: 'heart' } }))
  for (const file of ['ReefArtwork.tsx', 'LivingReef.tsx', 'LivingReef.native.tsx', 'creatureSprite.native.ts']) {
    assert.doesNotMatch(readFileSync(new URL(`../mobile/src/features/reef/${file}`, import.meta.url), 'utf8'), /guideSvg|guideOpacity/, `${file} never reads the outline`)
  }
}
const scene = readFileSync(new URL('../mobile/src/features/reef/LivingReef.native.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(scene, /usePathValue\(|onPressIn/, 'a path that listens to itself never pauses, and a scroll is not a tap')
title('The reef never draws the tracing outline, and changing it never asks to update a fish')

// 10. The shaders compile in Skia, so a typo can't close the reef on a device.
{
  const require = createRequire(new URL('../mobile/package.json', import.meta.url))
  const canvasKit = await require('canvaskit-wasm/bin/full/canvaskit.js')({ locateFile: (file: string) => require.resolve('canvaskit-wasm/bin/full/' + file) })
  for (const [name, source] of Object.entries({ waterShader, bendShader })) {
    const effect = canvasKit.RuntimeEffect.Make(source, (error: string) => assert.fail(`${name}: ${error}`))
    assert.ok(effect, name)
    effect.delete()
  }
}
title('Both reef shaders compile')
