import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

import { catalogPictures } from '../mobile/src/data/catalog.ts'
import { sameSnapshot } from '../mobile/src/data/reefSnapshot.ts'
import type { ReefSnapshot } from '../mobile/src/data/reefSnapshot.ts'
import { pageGrid, paperBody, paperBorder } from '../mobile/src/features/reef/paperBody.ts'
import { missingSolids, pictureGrid, pictureShape } from '../mobile/src/features/reef/pictureShape.ts'
import { creatureFor, hasFace } from '../mobile/src/features/reef/reefCreature.ts'
import type { Creature } from '../mobile/src/features/reef/reefCreature.ts'
import { arriveSeconds, callOver, bubbleRadius, castWorld, companyFor, copyWorld, createSwimmer, createWorld, gather, grownBy, isBubbled, isInSight, resizeWorld, poke, resumeWorld, roomFor, shapeOf, stepWorld, swimmerAt, tickle } from '../mobile/src/features/reef/reefLife.ts'
import type { Mood, Start, World } from '../mobile/src/features/reef/reefLife.ts'
import { forgetGone, readyToSwim } from '../mobile/src/features/reef/cutOuts.ts'
import { coveringFill, reefLayout, withoutCovered } from '../mobile/src/features/reef/reefModel.ts'
import { pixelsFor } from '../mobile/src/features/reef/reefResident.ts'
import { critterAt, critters, critterUnder, dragWindow, farthestFor, goToward, groundAt, headedFor, holdWindow, isFar, jumpToward, lookFrom, pinchWindow, placeIn, places, placeToward, releaseWindow, zoomWindow, seaScale, seaWidth, surfaceAt, tourAfter } from '../mobile/src/features/reef/reefWorld.ts'
import { artHeight, movers, placePictures, skyPicture } from '../mobile/src/features/reef/seaArt.ts'
import { bendShader, sandShader, waterShader } from '../mobile/src/features/reef/reefShaders.ts'
import type * as ReefCast from '../mobile/src/features/reef/useReefCast.native'
import type { ReefResident } from '../mobile/src/features/reef/reefResident.ts'
import { createFakeTimers, createHookRuntime, loadHookModule } from './paper-hook-harness.ts'

const title = (text: string) => console.log('✓ ' + text)
const fish = creatureFor('tb2-simple-fish')
const drawing = creatureFor(undefined)
const size = { width: 200, height: 130 }

function reef(cast: [Creature, Start][], { width = 712, height = 640, seed = 7, body = size } = {}) {
  const world = createWorld(width, height, seed)
  castWorld(world, cast.map(([creature, start], slot) => createSwimmer(`friend-${slot}`, creature, body, start)), cast.map(() => false), null)
  // The window stays where it is. Section 11 moves it.
  world.tourAt = Infinity
  return world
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
assert.ok(hasFace('tb2-simple-fish') && hasFace('tb2-detailed-firefighter') && hasFace('tb2-simple-sun'))
for (const id of [undefined, 'my-name', 'blank', 'tb2-simple-guam-island', 'tb2-simple-moon-stars', 'tb2-detailed-kite', 'tb2-simple-apple-tree', 'tb2-simple-seashell']) assert.ok(!hasFace(id), `${id} has no eyes to keep`)
title('Animals turn to face where they swim; letters, names, maps and unknown drawings are never mirrored')

// 2. Hundreds of seconds of swimming stay in the water and stay sane, in every layout.
for (const [windowWidth, windowHeight] of [[390, 844], [844, 390], [744, 1133], [1133, 744], [820, 1180], [1280, 1024]]) {
  const unit = seaScale(windowWidth, windowHeight)
  const [width, height, swimmerSide] = [windowWidth / unit, windowHeight / unit, reefLayout(windowWidth, windowHeight, 1).roamSide / unit]
  for (const [place, seed] of [1, 99, 4242, 7, 31].entries()) {
    for (const body of [{ width: swimmerSide, height: swimmerSide * 0.6 }, { width: swimmerSide * 0.3, height: swimmerSide }, { width: 6, height: 6 }]) {
      const world = reef([[fish, 'arrive'], [drawing, 'roam']], { width, height, seed, body })
      for (let step = 1; step !== place; step += place > step ? 1 : -1) jumpToward(world, 0, place > step ? 1 : -1)
      gather(world)
      world.tourAt = Infinity
      let tap = 0
      run(world, 90, (now) => {
        tap += 1
        if (tap % 400 === 0) tickle(now, tap % 800 ? 0 : 1)
        if (tap % 950 === 0) callOver(now, now.left + (tap * 37) % width, now.top + (tap * 53) % height)
        for (const swimmer of now.swimmers) {
          assert.ok(swimmer)
          for (const [name, value] of Object.entries(swimmer)) if (typeof value === 'number' && name !== 'moodLength') assert.ok(Number.isFinite(value), name)
          if (isBubbled(swimmer)) continue
          const room = roomFor(now, swimmer)
          // The bubble pops inside the room, so it is only ever clamped by the room itself.
          assert.ok(swimmer.x >= room.left - 0.01 && swimmer.x <= room.right + 0.01, `stays between the sides (${swimmer.mood} ${swimmer.x} in ${room.left}..${room.right}, ${windowWidth}x${windowHeight}, place ${place}, ${body.width}x${body.height}, t ${now.time})`)
          assert.ok(swimmer.y >= room.top - 0.01 && swimmer.y <= room.bottom + 0.01, `stays between the surface and the sand (${swimmer.mood} ${swimmer.y} in ${room.top}..${room.bottom}, spin ${swimmer.spin}, ${windowWidth}x${windowHeight} ${body.width}x${body.height} t${now.time})`)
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
  assert.ok(second.y - second.halfHeight >= world.top + world.height, 'a new friend starts out of sight')
  assert.ok(grownBy(second) < 0.01)
  const moods = new Set<Mood>()
  run(world, arriveSeconds - 0.1)
  assert.ok(isBubbled(second) && second.y < world.top + world.height * 0.7, 'it rises in its bubble')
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
  // A tall drawing turning on its side needs room for it, so near an edge it dashes off instead.
  const tall = reef([[drawing, 'roam']], { width: 960, body: { width: 74, height: 254 } })
  const [post] = tall.swimmers
  let turned = 0
  for (let tap = 0; tap < 60; tap += 1) {
    const atEdge = tap % 3 === 0
    if (atEdge) post!.x = roomFor(tall, post!).left
    // Just about room for a drawing that keeps its size, which this one does not.
    if (tap % 3 === 1) post!.x = tall.left + 133
    tickle(tall, 0)
    const turning = Math.abs(post!.spin) > 1
    if (turning) turned += 1
    assert.ok(!atEdge || !turning, 'no somersault against the glass')
    run(tall, 4, () => {
      if (Math.abs(post!.spin) < 0.05) return
      const angle = post!.tilt + post!.spin
      const [wide, high] = [post!.halfWidth * shapeOf(post!).across, post!.halfHeight * shapeOf(post!).down]
      const across = Math.abs(Math.cos(angle)) * wide + Math.abs(Math.sin(angle)) * high
      const down = Math.abs(Math.sin(angle)) * wide + Math.abs(Math.cos(angle)) * high
      assert.ok(post!.x - tall.left >= across && post!.x + across <= tall.left + tall.width && post!.y >= tall.top + down && post!.y + down <= tall.top + tall.height, 'a somersault stays in the window')
      assert.ok(post!.y - down >= surfaceAt - 1 && post!.y + down <= groundAt(post!.x) + 30, 'in the water, above the sand')
    })
  }
  assert.ok(turned > 5, 'and there are still somersaults')

  const [callX, callY] = [world.left + 600, world.top + 200]
  callOver(world, callX, callY)
  run(world, 3.2)
  assert.ok(first!.mood === 'called' && Math.abs(first!.y - callY) < 60 && Math.abs(first!.x - callX) < size.width * 1.4, 'a tap on the water calls them over')
}
title('A tapped drawing darts or somersaults, and a tap on the water calls the swimmers over')

// 6. The clock.
{
  const at = (fps: number) => {
    const world = reef([[fish, 'roam']])
    world.swimmers[0]!.targetX = world.left + 600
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
  const cast = (world: World, who: [string, Start][], again: string[], before: World | null) =>
    castWorld(world, who.map(([name, start]) => createSwimmer(name, fish, size, start)), who.map(([name]) => again.includes(name)), before)
  const before = reef([[fish, 'roam']])
  run(before, 21)
  const { x, y, vx, flip, mood } = before.swimmers[0]
  const after = reef([])
  after.time = before.time
  cast(after, [['friend-0', 'roam'], ['friend-1', 'arrive']], [], before)
  const [first, second] = after.swimmers
  assert.deepEqual({ x: first.x, y: first.y, vx: first.vx, flip: first.flip, mood: first.mood }, { x, y, vx, flip, mood }, 'a friend joining never restarts the first swimmer')
  assert.ok(isBubbled(second), 'and the friend still arrives')
  const meeting = reef([])
  resumeWorld(meeting, { ...before, tourAt: before.time - 1 })
  cast(meeting, [['friend-0', 'arrive']], [], null)
  const stayed = meeting.left
  run(meeting, tourAfter - 1)
  assert.equal(meeting.left, stayed, 'and the window stays to watch')
  run(after, 1)
  const rising = second.y
  cast(after, [['friend-0', 'roam'], ['friend-1', 'arrive']], ['friend-0', 'friend-1'], before)
  assert.equal(after.swimmers[1].y, rising, 'an arrival is not started over')
  cast(after, [['friend-1', 'arrive'], ['someone-else', 'roam']], ['friend-1'], before)
  assert.deepEqual([after.swimmers[0], after.swimmers[1].who], [second, 'someone-else'], 'whoever leaves the list leaves the water, and nobody else notices')
  cast(after, [['friend-1', 'roam'], ['friend-0', 'arrive']], [], before)
  assert.ok(isBubbled(after.swimmers[1]), 'a drawing sent in again arrives again')
  cast(after, [], [], before)
  assert.equal(after.swimmers.length, 0, 'and an empty reef is empty')

  // Two in the middle of a hello go on with it when a third joins, wherever they are in the list.
  const hello = reef([[fish, 'roam'], [fish, 'roam']])
  for (let step = 0; step < 900 && hello.swimmers[0].mood !== 'visit'; step += 1) run(hello, 0.1)
  cast(hello, [['new', 'roam'], ['friend-0', 'roam'], ['friend-1', 'roam']], ['friend-0', 'friend-1'], null)
  assert.deepEqual(hello.swimmers.slice(1).map((swimmer) => [swimmer.mood, hello.swimmers[swimmer.friend].who]), [['visit', 'friend-1'], ['visit', 'friend-0']])
  cast(hello, [['friend-0', 'roam']], ['friend-0'], null)
  assert.equal(hello.swimmers[0].mood, 'roam', 'and nobody says hello to someone who left')

  // Coming back in the middle of a call, everyone still faces the tap, and its ripple plays out.
  callOver(before, 700, 100)
  const back = reef([])
  resumeWorld(back, before)
  assert.deepEqual([back.time, back.nextPlay, back.callAt, back.callX, back.callY], [before.time, before.nextPlay, before.time, 700, 100])

  // The reef that was left and the one on screen never share a swimmer, so turning the iPad moves each one once.
  const left = copyWorld(before)
  assert.notEqual(left.swimmers[0], before.swimmers[0])
  const next = reef([])
  cast(next, [['friend-0', 'roam']], [], left)
  const share = (next.swimmers[0]!.x - next.left) / next.width
  resizeWorld(next, 1000, 500)
  resizeWorld(left, 1000, 500)
  assert.ok(Math.abs((next.swimmers[0]!.x - next.left) / 1000 - share) < 0.001 && Math.abs((left.swimmers[0]!.x - left.left) / 1000 - share) < 0.001)

  for (const [width, height] of [[300, 285], [1000, 400], [120, 150]]) {
    const world = reef([[fish, 'roam'], [drawing, 'roam']])
    run(world, 33)
    const share = (world.swimmers[0]!.targetX - world.left) / world.width
    resizeWorld(world, width, height)
    assert.ok(Math.abs((world.swimmers[0]!.targetX - world.left) / width - share) < 0.001, 'a resize keeps each share of the scene')
    cast(world, [['friend-0', 'roam'], ['friend-1', 'roam']], ['friend-0', 'friend-1'], null)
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
  // A ring standing in for a picture, 50 cells wide, and what a child might do on it (#267).
  const arc = (from: number, to: number, radius = 50, x = 100) => {
    const alpha = grid()
    for (let step = 0; step < 900; step += 1) {
      const angle = (from + (to - from) * step / 900) * Math.PI * 2
      mark(alpha, Math.round(x + radius * Math.cos(angle)), Math.round(100 + radius * Math.sin(angle)))
    }
    return alpha
  }
  const add = (...layers: Uint8Array[]) => layers.reduce((sum, layer) => sum.map((value, index) => Math.max(value, layer[index])))
  const picture = arc(0, 1)
  const at = (body: { cover: Uint8Array }, x: number, y = 100) => body.cover[y * pageGrid + x]
  const onPicture = (marks: Uint8Array, byHand = marks) => paperBody(marks, { lines: picture, byHand })!
  // The same tracing much smaller, far off, or with a gap is still the child's own (#270 review).
  const small = onPicture(arc(0, 1, 34, 88))
  assert.deepEqual([at(small, 88), at(small, 140), at(small, 150)], [255, 0, 0], 'a small tracing is not grown to the picture')
  // Stripes inside it, as on the app's fish, don't make it loose marks.
  const stripes = grid()
  for (let y = 60; y < 140; y += 12) for (let x = 55; x < 122; x += 1) if (Math.hypot(x - 88, y - 100) < 34) mark(stripes, x, y)
  const striped = onPicture(add(arc(0, 1, 34, 88), stripes))
  assert.deepEqual([at(striped, 88), at(striped, 140), at(striped, 150)], [255, 0, 0], 'a small tracing with stripes is its own')
  assert.equal(at(onPicture(stripes), 148), 255, 'the stripes alone are loose marks')
  assert.equal(at(onPicture(arc(0, 1, 17, 80)), 148), 255, 'one traced fin is too small, and gets the whole picture')
  // At half the size, also with a gap, a stray dash or loose lines beside it.
  assert.deepEqual([small.isOwn, onPicture(stripes).isOwn], [true, undefined], 'and it says so')
  const tiny = arc(0, 1, 25, 80)
  for (const [what, marks] of Object.entries({ whole: tiny, 'with a gap': arc(0.06, 1, 25, 80), 'with a dash': add(tiny, arc(0.48, 0.52, 75)), 'with loose lines': add(tiny, arc(-0.1, 0.1)) })) {
    const body = onPicture(marks)
    assert.deepEqual([at(body, 80), at(body, 120)], [255, 0], `a small tracing ${what} is its own`)
  }
  // The dash gets its own paper, and none between it and the drawing, however near it is.
  const crab = add(arc(0, 1, 25, 124), arc(0.72, 1.28, 12, 88))
  const crabAlone = onPicture(crab).cover
  for (const away of [16, 20, 24, 28]) {
    const { cover } = onPicture(add(crab, arc(0.47, 0.53, away, 88)))
    assert.equal(cover.filter((cell, index) => cell && !crabAlone[index]).length < 120, true, `no blank paper by a dash ${away} away`)
  }
  // An eye inside an outline that nearly meets is no such dash.
  const flat = grid()
  for (let step = 0; step < 900; step += 1) {
    const angle = (0.29 + 0.92 * step / 900) * Math.PI * 2
    mark(flat, Math.round(100 + 46 * Math.cos(angle)), Math.round(100 + 21 * Math.sin(angle)))
  }
  for (const marks of [flat, add(flat, arc(0, 1, 2, 126))]) assert.deepEqual([onPicture(marks).isOwn, at(onPicture(marks), 110)], [true, 255], 'an eye keeps the paper')
  // And an outline may be made of short strokes, or finished with a few.
  const strokes = (count: number, from: number, gap: number) =>
    Array.from({ length: count }, (_, step) => arc(from + (1 - from) * step / count + gap, from + (1 - from) * (step + 1) / count, 44, 92))
  for (const marks of [add(...strokes(12, 0, 0.03)), add(arc(0, 0.7, 44, 92), ...strokes(4, 0.7, 0.038))]) {
    const body = onPicture(marks)
    assert.deepEqual([body.isOwn, at(body, 92), at(body, 145)], [true, 255, 0], 'an outline of short strokes holds its paper')
  }
  // Half a tracing is what the child drew: that half.
  const halved = onPicture(add(arc(0.25, 0.75), arc(0.25, 0.75, 42), arc(0.25, 0.75, 34)))
  assert.deepEqual([at(halved, 55), at(halved, 148)], [255, 0], 'half a tracing is cut to that half')
  const faraway = onPicture(arc(0.03, 1, 38, 45))
  assert.deepEqual([at(faraway, 45), at(faraway, 130), at(faraway, 150)], [255, 0, 0], 'nor is one beside it, with a gap')
  const wonky = onPicture(arc(0, 1, 44, 92))
  assert.deepEqual([at(wonky, 92), at(wonky, 136), at(wonky, 142)], [255, 255, 0], 'a traced picture is cut to the tracing, not to the picture')
  const gapped = onPicture(arc(0.08, 1, 44, 92))
  assert.deepEqual([at(gapped, 92), at(gapped, 125), at(gapped, 145)], [255, 255, 0], 'also when the ends don’t meet')
  const wide = onPicture(arc(0.075, 1, 44, 92))
  assert.equal(at(wide, 92), 255, 'even a wide gap')
  const half = add(...Array.from({ length: 16 }, (_, step) => arc(0, 1, step * 2 + 1, 85)))
  assert.deepEqual([at(onPicture(half), 85), at(onPicture(half), 148)], [255, 0], 'coloring in part of the picture by hand is cut to the color')
  assert.deepEqual([at(onPicture(add(half, arc(0, 1, 44, 92))), 92), at(onPicture(add(half, arc(0, 1, 44, 92))), 142)], [255, 0], 'but not inside a tracing')
  const dotted = grid()
  mark(dotted, 100, 100)
  const sticker = add(...Array.from({ length: 48 }, (_, step) => arc(0, 1, step + 1)))
  assert.equal(at(onPicture(add(sticker, dotted), dotted), 50), 255, 'a big shape beside a dot is not a tracing')
  const loose = onPicture(arc(0, 0.2))
  assert.deepEqual([at(loose, 100), at(loose, 50)], [255, 255], 'a few loose marks keep the whole picture')
  const patch = add(...Array.from({ length: 30 }, (_, step) => arc(0, 1, step + 1, 85)))
  assert.equal(at(onPicture(patch, grid()), 148), 255, 'so do patches of Fill')
  const both = onPicture(add(patch, arc(0, 1, 44, 92)), arc(0, 1, 44, 92))
  assert.deepEqual([at(both, 92), at(both, 142)], [255, 0], 'Fill inside a tracing is cut to the tracing')
  // Fill tapped on the picture itself says this is the picture, whatever else is drawn on it.
  const withFill = (marks: Uint8Array, filled: Uint8Array) => paperBody(add(marks, filled), { lines: picture, byHand: marks, filled })!
  const corner = add(...Array.from({ length: 12 }, (_, step) => arc(0, 1, step * 2 + 1, 70)))
  const colored = add(...Array.from({ length: 30 }, (_, step) => arc(0, 1, step + 1, 112)))
  assert.equal(at(withFill(corner, grid()), 148), 0)
  assert.equal(at(withFill(corner, colored), 148), 255, 'Fill on the picture and some coloring keep the whole picture')
  assert.equal(at(withFill(arc(0, 1, 44, 92), patch), 142), 0, 'Fill inside a tracing doesn’t')
  // A hook outside the picture is not filled in, though its ends nearly meet. A free drawing of the same ring is.
  const hooked = onPicture(add(picture, arc(0.09, 0.91, 20, 170)))
  assert.deepEqual([at(hooked, 100), at(hooked, 170)], [255, 0], 'water outside the picture stays water')
  assert.equal(at(paperBody(arc(0.04, 1))!, 100), 255, 'a free ring with a gap gets its paper')
  assert.equal(at(paperBody(arc(0.07, 1, 17))!, 100), 255, 'so does a small one')
  const letters = add(arc(0.05, 0.95, 14, 40), arc(0.05, 0.95, 14, 100), arc(0.05, 0.95, 14, 160))
  assert.deepEqual([40, 70, 100, 130, 160].map((x) => at(paperBody(letters)!, x)), [0, 0, 0, 0, 0], 'a word of open letters doesn’t, inside or between')
}
title('A drawing’s paper is cut to what the child drew, and to the picture only for loose marks and Fill')

// 9. No tracing outline (#261), and no question about one.
{
  const look: ReefSnapshot = { document: { strokes: [], stickers: [], guideOpacity: 0.5, stamp: 'star' }, guideSvg: '<svg />' }
  assert.ok(sameSnapshot(look, { ...look, document: { ...look.document, guideOpacity: 1, guideHidden: true } }), 'fading or hiding the outline is not a new look')
  assert.ok(sameSnapshot(look, { document: look.document }), 'nor is hiding it so the picture is left out')
  assert.ok(!sameSnapshot(look, { ...look, guideSvg: '<svg width="1" />' }), 'the same marks on another picture are')
  assert.ok(sameSnapshot({ ...look, guideSvg: '<svg><text>Hello!</text></svg>' }, { document: look.document }), 'words in a font were never a shape')
  assert.ok(!sameSnapshot(look, { document: { ...look.document, stamp: 'heart' } }))
  for (const file of ['ReefArtwork.tsx', 'LivingReef.tsx', 'LivingReef.native.tsx']) {
    assert.doesNotMatch(readFileSync(new URL(`../mobile/src/features/reef/${file}`, import.meta.url), 'utf8'), /guideSvg|guideOpacity/, `${file} never reads the outline`)
  }
}
// The one place that reads the outline takes its shape and solid parts, and paints neither the outline nor its picture.
const spriteSource = readFileSync(new URL('../mobile/src/features/reef/creatureSprite.native.ts', import.meta.url), 'utf8')
assert.equal(spriteSource.match(/MakeFromString\(guideSvg\)/g)?.length, 1, 'the outline is only parsed in readShape')
assert.equal(spriteSource.slice(spriteSource.indexOf('export function drawingSprite')).match(/guideSvg/g)?.length, 3, 'and only its shape reaches a drawing')
assert.match(spriteSource, /pictureShape\(readPage\(\(canvas\) => canvas\.drawSvg\(svg, page, page\), pictureGrid, AlphaType\.Unpremul\)\)/)
{
  // A fish like the app's: a thick outline, one stripe joined to it, an eye with a ring, and a faint handwriting rule.
  const size = pictureGrid
  const art = new Uint8Array(size * size * 4)
  const dab = (x: number, y: number, reach: number, alpha = 255) => {
    for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) {
      if (dx * dx + dy * dy <= reach * reach) art.set([23, 32, 51, alpha], ((y + dy) * size + x + dx) * 4)
    }
  }
  for (let step = 0; step < 2000; step += 1) {
    const angle = step / 2000 * Math.PI * 2
    dab(Math.round(250 + 150 * Math.cos(angle)), Math.round(250 + 100 * Math.sin(angle)), 4)
    dab(Math.round(330 + 24 * Math.cos(angle)), Math.round(220 + 24 * Math.sin(angle)), 2)
  }
  for (let y = 152; y < 348; y += 1) dab(220, y, 3)
  dab(334, 222, 12)
  // A smile, an eye with its rim, an apple with a thick stem, and a thick ring like a cookie's chip.
  for (let step = 0; step < 500; step += 1) dab(Math.round(320 + 26 * Math.cos(step / 500 * Math.PI)), Math.round(280 + 20 * Math.sin(step / 500 * Math.PI)), 5)
  dab(120, 60, 11)
  // A pupil with a sparkle near its edge.
  dab(250, 60, 14)
  for (let y = 52; y <= 56; y += 1) art.fill(0, (y * size + 254) * 4, (y * size + 259) * 4)
  for (let step = 0; step < 2000; step += 1) {
    const angle = step / 2000 * Math.PI * 2
    dab(Math.round(420 + 30 * Math.cos(angle)), Math.round(80 + 30 * Math.sin(angle)), 2)
    dab(Math.round(60 + 14 * Math.cos(angle)), Math.round(400 + 14 * Math.sin(angle)), 5)
    dab(Math.round(116 + 18 * Math.cos(angle)), Math.round(60 + 18 * Math.sin(angle)), 2)
  }
  dab(420, 50, 6)
  for (let x = 20; x < 480; x += 1) dab(x, 450, 2, 77)
  const { grid, solids, dots } = pictureShape(art)
  const at = (x: number, y: number) => solids[y * size + x]
  assert.equal(at(334, 222), 255, 'the pupil stays')
  assert.equal(at(330 + 24, 220), 0, 'its thin ring goes')
  assert.deepEqual([at(120, 60), at(98, 60), at(103, 60)], [255, 255, 0], 'an eye keeps its rim, and its white')
  assert.equal(at(320, 300) + at(294, 281), 0, 'a smile is a line')
  assert.deepEqual([at(256, 54), at(259, 51)], [0, 255], 'a sparkle stays inside its rim')
  assert.equal(at(420, 50) + at(450, 80) + at(420, 110), 0, 'an apple is an outline, stem and all')
  assert.equal(at(60, 386) + at(74, 400) + at(60, 414), 0, 'and so is a ring drawn with a thick line')
  assert.equal(at(100, 250) + at(220, 250) + at(250, 150), 0, 'and so do the outline and the stripe')
  assert.equal(solids.reduce((most, _, index) => solids[index] && Math.floor(index / size) > 400 ? index : most, 0), 0, 'a faint rule is not part of the picture')
  // A child who only colored the tail end still has a whole fish.
  const whole = paperBody(grid)!
  assert.equal(whole.cover[Math.floor(250 * pageGrid / size) * pageGrid + Math.floor(300 * pageGrid / size)], 255, 'the paper covers the whole picture')
  assert.equal(whole.cover[Math.floor(60 * pageGrid / size) * pageGrid + Math.floor(60 * pageGrid / size)], 0, 'and only the picture')
  // Which eyes a drawing still needs.
  const paint = (...dabs: [x: number, y: number, reach: number, color: number[]][]) => {
    const marks = new Uint8Array(size * size * 4)
    for (const [x, y, reach, color] of dabs) for (let dy = -reach; dy <= reach; dy += 1) for (let dx = -reach; dx <= reach; dx += 1) {
      if (dx * dx + dy * dy <= reach * reach) marks.set(color, ((y + dy) * size + x + dx) * 4)
    }
    return marks
  }
  const [navy, orange, faded, crossed] = [[24, 36, 58, 255], [240, 150, 40, 255], [120, 75, 20, 128], [180, 112, 30, 191]]
  const eyeAfter = (marks: Uint8Array, cover = whole.cover) => missingSolids(solids, marks, cover)[222 * size + 334]
  assert.equal(eyeAfter(paint()), 255, 'a fish without an eye gets one')
  assert.equal(eyeAfter(paint([330, 230, 100, orange])), 255, 'also under a scribble')
  assert.equal(eyeAfter(paint([330, 230, 100, faded], [340, 226, 9, crossed])), 255, 'and where two strokes of a marker cross')
  assert.equal(eyeAfter(paint([345, 230, 10, navy])), 0, 'a child’s own eye is the only one')
  assert.equal(eyeAfter(paint([330, 230, 100, orange], [345, 230, 10, navy])), 0, 'on top of color too')
  assert.equal(eyeAfter(paint(), whole.cover.map(() => 0)), 0, 'no eye floats off the paper')
  // On a fish of the child's own, its eye is where they drew it (#270 review).
  const eyeOnOwn = (marks: Uint8Array) => missingSolids(solids, marks, whole.cover, { marks, dots })[222 * size + 334]
  assert.equal(eyeAfter(paint([270, 222, 12, navy])), 255, 'a dot further off is not a colored picture’s eye')
  assert.equal(eyeOnOwn(paint([270, 222, 12, navy])), 0, 'but it is the eye of a child’s own fish')
  assert.equal(eyeOnOwn(paint([330, 230, 100, orange], [270, 222, 12, navy])), 0, 'on top of color too')
  assert.equal(eyeOnOwn(paint([270, 222, 14, navy], [270, 222, 9, [0, 0, 0, 0]])), 0, 'and so is a ring')
  const spots = [...dots, { left: 262, top: 206, width: 22, height: 22 }]
  const eyeBySpot = (x: number, reach: number) => missingSolids(solids, paint(), whole.cover, { marks: paint([x, 222, reach, navy]), dots: spots })[222 * size + 334]
  assert.deepEqual([eyeBySpot(270, 12), eyeBySpot(276, 20)], [255, 255], 'a spot of the picture that the child traced is no eye')
  assert.equal(eyeBySpot(300, 12), 0, 'but a dot beside it is')
  const spot = (x: number, reach: number) => ({ left: x - reach, top: 222 - reach, width: reach * 2 + 1, height: reach * 2 + 1 })
  const eyeWith = (parts: ReturnType<typeof spot>[], ...dabs: Parameters<typeof paint>) =>
    missingSolids(solids, paint(), whole.cover, { marks: paint(...dabs), dots: [spot(334, 12), ...parts] })[222 * size + 334]
  assert.equal(eyeWith([spot(334, 30)], [334, 222, 30, navy], [334, 222, 27, [0, 0, 0, 0]]), 255, 'a traced ring around the picture’s eye still needs the eye')
  assert.equal(eyeWith([spot(341, 24)], [341, 222, 24, navy], [341, 222, 21, [0, 0, 0, 0]]), 255, 'a small ring too')
  assert.equal(eyeWith([spot(334, 30)], [334, 222, 30, navy], [334, 222, 11, [0, 0, 0, 0]]), 255, 'also one traced with a thick marker')
  assert.equal(eyeWith([spot(334, 30)], [321, 222, 26, navy]), 0, 'a solid dot there is the child’s eye')
  assert.equal(eyeWith([spot(334, 30)], [321, 222, 26, navy], [315, 214, 4, [0, 0, 0, 0]]), 0, 'also with a sparkle')
  assert.equal(eyeWith([spot(334, 30)], [318, 222, 22, navy], [318, 222, 10, [0, 0, 0, 0]]), 0, 'and so is a ring the picture’s eye would run into')
  assert.equal(eyeWith([spot(328, 28)], [310, 222, 22, navy], [310, 222, 14, [0, 0, 0, 0]]), 0, 'or stand beside')
  assert.equal(eyeWith([], [350, 222, 12, navy]), 0, 'an eye drawn a little beside the picture’s is the child’s')
  assert.equal(eyeWith([], [352, 222, 14, navy], [352, 222, 10, [0, 0, 0, 0]]), 0, 'also when it is a ring')
  assert.equal(eyeWith([spot(273, 30)], [273, 222, 10, navy]), 0, 'and so is one inside a big spot')
  assert.equal(eyeWith([spot(273, 6)], [273, 222, 18, navy]), 0, 'or over a tiny one')
  // Two eyes in the picture. Each eye of the child's own takes the place of one.
  const pair = new Uint8Array(size * size)
  for (const x of [220, 290]) for (let dy = -12; dy <= 12; dy += 1) for (let dx = -12; dx <= 12; dx += 1) pair[(222 + dy) * size + x + dx] = 255
  const everywhere = new Uint8Array(pageGrid * pageGrid).fill(255)
  const pairWith = (...dabs: Parameters<typeof paint>) => {
    const eyes = [220, 290].map((x) => ({ left: x - 12, top: 210, width: 25, height: 25 }))
    const kept = missingSolids(pair, paint(), everywhere, { marks: paint(...dabs), dots: eyes })
    return [kept[222 * size + 220], kept[222 * size + 290]]
  }
  assert.deepEqual(pairWith([430, 222, 12, navy]), [255, 255], 'a dot far off is no eye')
  assert.deepEqual(pairWith([190, 260, 12, navy]), [0, 0], 'a child who drew an eye drew all of them')
  assert.deepEqual(pairWith([205, 235, 20, navy]), [0, 255], 'and one who traced one eye gets the other')
  assert.deepEqual(pairWith([216, 218, 5, navy]), [0, 255], 'also with a small dab')
  assert.equal(eyeOnOwn(paint([330, 230, 100, orange])), 255, 'coloring in is no eye')
  assert.equal(eyeOnOwn(paint([270, 222, 45, navy])), 255, 'nor is a big spot')
  assert.equal(eyeOnOwn(paint([150, 222, 12, navy])), 255, 'nor a dot on the tail')
  assert.equal(eyeOnOwn(paint(...Array.from({ length: 30 }, (_, step) => [250 + step, 222, 4, navy] as [number, number, number, number[]]))), 255, 'nor a line')
  // An eye the child drew and then filled over is gone, so the picture lends its own.
  const stroke = { path: 'M 0 0', color: '#18243A', opacity: 1, width: 4, mode: 'draw' as const }
  assert.deepEqual(withoutCovered([stroke, { ...stroke, kind: 'fill' }]).map(({ mode }) => mode), ['draw', 'erase'], 'Fill takes away what it covers')
  // Neither does a shape under Fill, unless the Fill was erased again. The eraser and lines take no shape away.
  const eraser = { ...stroke, mode: 'erase' as const }
  assert.deepEqual(coveringFill([stroke, { ...stroke, kind: 'fill' }, eraser]).map(({ kind, mode }) => [kind, mode]), [['fill', 'draw'], [undefined, 'erase']])
  assert.match(spriteSource, /const fill = [^\n]*coveringFill\(strokes\)/)
  assert.match(spriteSource, /drawFill: fill && drawInk\(fill\),/, 'the paper knows what is Fill')
  assert.match(spriteSource, /const covering = drawInk\(fill, BlendMode\.DstOut\)/, 'Fill takes the shapes under it away')
  assert.match(spriteSource, /drawStickers\(canvas\)\n\s+covering\(canvas\)\n\s+uncovered\(canvas\)/, 'and then come the lines')
  assert.match(spriteSource, /const marks = read\(seen\)/, 'the eyes are looked for in what still shows')
  assert.match(spriteSource, /lines = uncovered\n/, 'and so are the child’s own')
  assert.match(spriteSource, /const own = body\.isOwn \? \{ marks: stickers\.length \? read\(lines\) : marks, dots: shape\.dots \} : null\n/, 'which no star or heart is')
  assert.match(spriteSource, /drawByHand: inkByHand === ink && !stickers\.length \? null : inkByHand/, 'and shapes are never taken for a tracing')
}
title('A colored picture is cut out whole, with its eyes and without its lines')

const scene = readFileSync(new URL('../mobile/src/features/reef/LivingReef.native.tsx', import.meta.url), 'utf8')
assert.doesNotMatch(scene, /usePathValue\(|onPressIn/, 'a path that listens to itself never pauses, and a scroll is not a tap')
// A derived value only follows the shared values it names itself. One that reads them inside a helper draws once and stops.
const life = readFileSync(new URL('../mobile/src/features/reef/SeaLife.native.tsx', import.meta.url), 'utf8')
const swimmers = readFileSync(new URL('../mobile/src/features/reef/Swimmers.native.tsx', import.meta.url), 'utf8')
const derived = [scene, life, swimmers].flatMap((source) => source.split('useDerivedValue(() => ').slice(1))
assert.ok(derived.length > 20, `${derived.length} derived values`)
for (const body of derived) assert.match(body.split(/\n {2}\}\)|\n {2}const /)[0], /\b(world|pose)\.get\(\)/, body.slice(0, 80))
// The controls reach the sea, and every drawing in sight is painted, whether it lives there or comes along.
const screen = readFileSync(new URL('../mobile/src/features/reef/ReefScreen.tsx', import.meta.url), 'utf8')
const castSource = readFileSync(new URL('../mobile/src/features/reef/useReefCast.native.ts', import.meta.url), 'utf8')
assert.match(screen, /onPress=\{\(\) => setZoom\(\{ far: !look\.far \}\)\}/, 'the glass asks for the other view')
assert.match(screen, /go=\{go\} zoom=\{zoom\}/, 'and the sea hears it')
assert.match(scene, /const \{ far \} = zoom\n[^}]*?lookFrom\(reef, reef\.time, far, reduceMotion\)/, 'and goes there')
assert.match(scene, /Gesture\.Pinch\(\)\.enabled\(!onPage\)/, 'two fingers work on the reef')
assert.match(scene, /pinchWindow\(reef, zoomTo, focalX \/ across, focalY \/ down\)/, 'around the spot between them')
assert.match(scene, /Gesture\.Simultaneous\(look, pinch, touch\)/)
assert.deepEqual(swimmers.match(/if \(.*\) continue/g), ['if (!look) continue', 'if (!isInSight(now, swimmer, reach)) continue', 'if (age < 0 || age > 1.3) continue'], 'only a drawing out of sight is left out')
assert.match(castSource, /addEventListener\('memoryWarning', \(\) => forgetGone\(cutOuts, here\)\)/, 'when memory runs low, the drawings that left are forgotten')

// Whoever swims keeps swimming: when memory runs low, when another reef forgets it, and until a changed drawing is cut out again.
{
  const cutOuts = new Map([['here', { look: '1', sprite: 'a' }], ['gone', { look: '1', sprite: 'b' }], ['broken', { look: '1', sprite: null }]])
  forgetGone(cutOuts, ['here', 'broken'])
  assert.deepEqual([...cutOuts.keys()], ['here', 'broken'])
  const swims = readyToSwim(['here', 'new', 'broken'], cutOuts, new Map())
  assert.deepEqual([...swims], [['here', 'a']])
  forgetGone(cutOuts, ['new'])
  assert.deepEqual([...readyToSwim(['here', 'new'], cutOuts, swims)], [['here', 'a']], 'it stays in the water')
  assert.deepEqual([...readyToSwim(['new'], cutOuts, swims)], [], 'until it leaves the reef')
  cutOuts.set('here', { look: '2', sprite: null })
  assert.deepEqual([...readyToSwim(['here'], cutOuts, swims)], [], 'or can no longer be painted')
}
// The hook itself, with twelve drawings that are read one after the other.
{
  const timers = createFakeTimers()
  let [now, painted, broken] = [1000, 0, '']
  const pass = async (ms: number) => {
    for (let step = 0; step < ms; step += 1) {
      now += 1
      timers.advance(1)
      for (let turn = 0; turn < 4; turn += 1) await Promise.resolve()
    }
  }
  const warnings = new Set<() => void>()
  let runtime = createHookRuntime()
  const react = { useEffect: (...args: Parameters<typeof runtime.React.useEffect>) => runtime.React.useEffect(...args), useRef: (first: unknown) => runtime.React.useRef(first), useState: (first: unknown) => runtime.React.useState(first) }
  const { useReefCast } = loadHookModule<typeof ReefCast>('mobile/src/features/reef/useReefCast.native.ts', {
    react, '@shopify/react-native-skia': {}, './reefCreature': { creatureFor }, './cutOuts': { forgetGone, readyToSwim },
    'react-native': { AppState: { addEventListener: (_: string, heard: () => void) => { warnings.add(heard); return { remove: () => warnings.delete(heard) } } } },
    '../../../../shared/finishFind': { keepsakeStamps: [] }, '../../data/libraryReplay': { digestReplayPayload: (text: string) => text },
    './creatureSprite.native': { drawingSprite: ({ pictureId }: { pictureId: string }) => { painted += 1; return pictureId === broken ? null : { pictureId } } },
    './usePostcardPixels': { usePostcardPixels: () => undefined },
  }, { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, Date: { now: () => now } })
  const all = Array.from({ length: 12 }, (_, index) => ({ id: `d${index}`, entrance: false, kind: 'drawing', appearance: { document: { strokes: [], stickers: [] }, pictureId: `p${index}` } }) as unknown as ReefResident)
  let casts = new Set<unknown>()
  const look = (residents: readonly ReefResident[]) => {
    const { cast } = runtime.render(useReefCast, residents, 400)
    casts.add(cast)
    return cast.map(({ who }) => who)
  }
  const read = all.map((_, index) => all.slice(0, index + 1))
  for (const residents of read) {
    look(residents)
    await pass(12)
    look(residents)
  }
  const [everyone] = read.slice(-1)
  assert.ok(casts.size <= 3, `they join a few at a time, not in ${casts.size} goes`)
  await pass(400)
  assert.deepEqual(look(everyone), all.map(({ id }) => id), 'and soon all are there')
  assert.equal(painted, 12, 'each one is cut out once')
  // Low memory: whoever swims keeps swimming, whatever is drawn anew.
  warnings.forEach((warn) => warn())
  assert.equal(look(everyone).length, 12, 'nobody vanishes when memory runs low')
  await pass(400)
  assert.equal(look([...everyone]).length, 12)
  await pass(9000)
  assert.equal(look(everyone).length, 12)
  // One that couldn't be painted is left out, and gets another try at the next visit.
  runtime.unmount()
  assert.equal(warnings.size, 0)
  for (const works of [false, true]) {
    broken = works ? '' : 'p12'
    runtime = createHookRuntime()
    casts = new Set()
    const more = [...everyone, { ...all[0], id: 'd12', appearance: { document: { strokes: [], stickers: [] }, pictureId: 'p12' } } as unknown as ReefResident]
    assert.equal(look(more).slice(0, 12).length, 12, 'who was here before is there at once')
    await pass(400)
    assert.equal(look(more).length, works ? 13 : 12)
    runtime.unmount()
  }
}
title('The reef never draws the tracing outline, and changing it never asks to update a fish')

// A UI-thread function is made with what is above it. Anything below it is still undefined, and only a device would tell.
for (const file of ['reefWorld.ts', 'reefLife.ts']) {
  const source = readFileSync(new URL(`../mobile/src/features/reef/${file}`, import.meta.url), 'utf8')
  const functions = [...source.matchAll(/^(?:export )?function (\w+)/gm)].map((match) => ({ name: match[1], at: match.index }))
  assert.ok(functions.length > 12)
  functions.forEach(({ name, at }, index) => {
    const body = source.slice(at, functions[index + 1]?.at)
    if (!body.includes("'worklet'")) return
    for (const later of functions.slice(index + 1)) {
      assert.doesNotMatch(body.slice(body.indexOf('{')), new RegExp(`\\b${later.name}\\(`), `${name} calls ${later.name}, which is written below it`)
    }
  })
}
title('Every UI-thread function only calls functions written above it')

// 10. The shaders compile in Skia, so a typo can't close the reef on a device.
{
  const require = createRequire(new URL('../mobile/package.json', import.meta.url))
  const canvasKit = await require('canvaskit-wasm/bin/full/canvaskit.js')({ locateFile: (file: string) => require.resolve('canvaskit-wasm/bin/full/' + file) })
  for (const [name, source] of Object.entries({ waterShader, sandShader, bendShader })) {
    const effect = canvasKit.RuntimeEffect.Make(source, (error: string) => assert.fail(`${name}: ${error}`))
    assert.ok(effect, name)
    effect.delete()
  }
}
title('Every reef shader compiles')

// 11. The sea is a place to explore, and the drawings come along.
const windows = [[390, 844], [844, 390], [1180, 820], [820, 1180], [1366, 1024], [320, 1180], [320, 568], [375, 667], [744, 1133], [1133, 744]] as const
const inSea = (width: number, height: number) => {
  const unit = seaScale(width, height)
  return { width: width / unit, height: height / unit, side: reefLayout(width, height, 1).roamSide / unit }
}
/** How much of a drawing the window shows. */
const shown = (world: World, slot: number) => {
  const { x, y, halfWidth, halfHeight } = world.swimmers[slot]!
  const across = Math.min(x + halfWidth, world.left + world.width) - Math.max(x - halfWidth, world.left)
  const down = Math.min(y + halfHeight, world.top + world.height) - Math.max(y - halfHeight, world.top)
  return Math.max(0, across) * Math.max(0, down) / (halfWidth * halfHeight * 4)
}
const inView = (world: World, slot: number) => shown(world, slot) > 0.4
const shapes = [[1, 1], [1, 0.65], [0.5, 1], [0.3, 1]]
for (const [across, down] of windows) {
  const { width, height, side } = inSea(across, down)
  const sea = () => reef([[fish, 'roam'], [drawing, 'roam']], { width, height, body: { width: side, height: side * 0.65 } })
  const name = `${across}x${down}`
  assert.ok(width < seaWidth / 3 && height <= 1120.01, `${name} shows only part of the sea`)

  // Left alone it visits every place, slowly, and nobody is left behind.
  const alone = sea()
  alone.tourAt = tourAfter
  const visited = new Set<number>()
  let [unseen, before] = [0, alone.left]
  run(alone, 420, (now) => {
    visited.add(placeIn(now))
    assert.ok(Math.abs(now.left - before) <= 1.6, 'the tour never rushes')
    before = now.left
    if (!inView(now, 0) || !inView(now, 1)) unseen += 1
    assert.ok(now.left >= 0 && now.left + now.width <= seaWidth + 0.01 && now.top >= Math.min(0, now.floor) - 0.01, `${name}: the window stays in the sea`)
  })
  assert.equal(visited.size, places.length, `${name}: the tour goes everywhere`)
  assert.equal(unseen, 0, `${name}: both drawings stay in view on the tour`)

  // The arrows reach every place, and the drawings turn up soon after.
  const led = sea()
  jumpToward(led, 0, -1)
  gather(led)
  assert.equal(placeIn(led), 0)
  for (let place = 1; place < places.length; place += 1) {
    assert.equal(goToward(led, led.time, 1), place)
    run(led, 3.4)
    assert.equal(placeIn(led), place, `${name}: an arrow goes to the ${places[place].name}`)
    const middle = Math.min(seaWidth - width / 2, Math.max(width / 2, places[place].at))
    assert.ok(Math.abs(led.left + width / 2 - middle) < 12, `${name}: and stops in the middle of the ${places[place].name}, not ${Math.round(led.left + width / 2 - middle)} past it`)
    run(led, 1)
    assert.ok(inView(led, 0) && inView(led, 1), `${name}: the drawings are there too`)
    for (const [slot, swimmer] of led.swimmers.entries()) {
      assert.ok(swimmer!.y - swimmer!.halfHeight >= surfaceAt && swimmer!.y + swimmer!.halfHeight <= groundAt(swimmer!.x) + 30, `${name}: number ${slot} is in the water`)
    }
  }
  assert.equal(goToward(led, led.time, 1), places.length - 1, 'and stops at the end of the sea')
  // Two quick presses go two places on.
  const quick = sea()
  goToward(quick, 0, 1)
  assert.equal(goToward(quick, 0, 1), 3)
  assert.equal(headedFor(quick), 3, `${name}: and VoiceOver hears where the window is really going`)

  // However fast the window goes, both drawings are in it the whole time: arrows, quick presses, flicks and drags.
  for (const [wide, tall] of shapes) {
    const swept = reef([[fish, 'roam'], [drawing, 'roam']], { width, height, body: { width: side * wide, height: side * tall } })
    let was = copyWorld(swept)
    const lost = [0, 0]
    const follows = (what: string) => (now: World) => {
      const swam = Math.hypot(now.left - was.left, now.top - was.top)
      for (const slot of [0, 1]) {
        const where = `(${name}, number ${slot} ${what}, ${wide}x${tall}, t ${now.time.toFixed(2)})`
        // Where the window sinks past a shelf, a drawing may need a moment to swim off it.
        lost[slot] = inView(now, slot) ? 0 : lost[slot] + 1
        assert.ok(lost[slot] <= 15, `a drawing is never out of view for more than a moment ${where}`)
        const [here, there] = [now.swimmers[slot]!, was.swimmers[slot]!]
        assert.ok(Math.abs(here.x - there.x) <= swam + 50, `it swims and never jumps, by ${Math.round(here.x - there.x)} ${where}`)
        assert.ok(Math.abs(here.y - there.y) <= swam + 100, `nor up or down, by ${Math.round(here.y - there.y)} ${where}`)
      }
      was = copyWorld(now)
    }
    for (const direction of [1, 1, 1, 1, -1, -1, -1, -1]) {
      goToward(swept, swept.time, direction)
      run(swept, 1.7, follows('after an arrow'))
    }
    for (let press = 0; press < 4; press += 1) goToward(swept, swept.time, 1)
    run(swept, 5, follows('after four quick presses'))
    for (const [vx, vy] of [[5200, 0], [5200, 900], [-5200, 0], [-5200, -900], [0, 3000], [0, -3000], [-5200, 3000]]) {
      holdWindow(swept)
      releaseWindow(swept, swept.time, vx, vy)
      run(swept, 2.2, follows('after a flick'))
    }
    // From every place, in every direction.
    for (let place = 0; place < places.length; place += 1) for (let turn = 0; turn < 8; turn += 1) for (const speed of [1400, 5200]) {
      for (let press = 0; press < places.length; press += 1) jumpToward(swept, swept.time, -1)
      for (let press = 0; press < place; press += 1) jumpToward(swept, swept.time, 1)
      gather(swept)
      was = copyWorld(swept)
      run(swept, 0.5, follows('at rest'))
      releaseWindow(swept, swept.time, Math.cos(turn * Math.PI / 4) * speed, Math.sin(turn * Math.PI / 4) * speed)
      run(swept, 1.6, follows(`after a flick, way ${turn}, from the ${places[place].name}`))
    }
    for (let frame = 0; frame < 200; frame += 1) {
      holdWindow(swept)
      dragWindow(swept, Math.sin(frame / 14) * 60, Math.cos(frame / 9) * 20)
      run(swept, 1 / 60, follows('in a drag'))
    }
  }

  // A new friend's bubble comes out of the sand, wherever the window is. It never shows in front of the ground.
  for (let place = 0; place < places.length; place += 1) for (const [wide, tall] of shapes) for (const slot of [0, 1]) for (const level of [0, 0.94, 1]) {
    const met = reef([[fish, 'roam'], ...(slot ? [[fish, 'roam'] as [Creature, Start]] : [])], { width, height, body: { width: side * wide, height: side * tall } })
    for (let press = 0; press < places.length; press += 1) jumpToward(met, 0, -1)
    for (let press = 0; press < place; press += 1) jumpToward(met, 0, 1)
    met.level = level
    dragWindow(met, 0, 0)
    castWorld(met, [...met.swimmers, createSwimmer('new', fish, { width: side * wide, height: side * tall }, 'arrive')], met.swimmers.map(() => true), null)
    const guest = met.swimmers.at(-1)!
    assert.equal(guest.seat, slot ? 0 : 1, 'it comes up on either side')
    assert.ok(grownBy(guest) < 0.01, 'it starts as nothing')
    run(met, arriveSeconds - 0.05, () => {
      const radius = bubbleRadius(guest) * grownBy(guest)
      for (let angle = 0; angle <= Math.PI; angle += 0.1) {
        const deep = guest.y + Math.sin(angle) * radius - groundAt(guest.x + Math.cos(angle) * radius)
        assert.ok(deep <= 10, `${name}: a bubble is above the sand, not ${Math.round(deep)} into it (${places[place].name}, slot ${slot}, ${wide}x${tall}, level ${level}, ${guest.moodFor.toFixed(2)} s)`)
      }
    })
    assert.ok(grownBy(guest) === 1 && inView(met, met.swimmers.length - 1), `${name}: it is whole and in view before it pops`)
  }

  // The window stops for a new friend, even in the middle of a glide.
  const stopped = sea()
  goToward(stopped, 0, 1)
  run(stopped, 0.4)
  castWorld(stopped, [...stopped.swimmers, createSwimmer('new', fish, { width: side, height: side * 0.65 }, 'arrive')], [true, true], null)
  const stoppedAt = stopped.left
  run(stopped, arriveSeconds)
  assert.equal(stopped.left, stoppedAt, `${name}: the window stays to meet a new friend`)

  // Turning the device on the way to a place still gets there, and the tour goes on after.
  const turned = sea()
  goToward(turned, 0, -1)
  run(turned, 0.3)
  const other = inSea(down, across)
  resizeWorld(turned, other.width, other.height)
  run(turned, 5)
  assert.equal(turned.going, 'nowhere', `${name}: turning on the way doesn't leave the window waiting`)
  assert.equal(placeIn(turned), 0)

  // With Reduce Motion everything is still, and where the child looks. Two drawings never lie on each other.
  for (const [wide, tall] of shapes) for (let left = 0; left <= seaWidth; left += 90) {
    const looked = reef([[fish, 'roam'], [drawing, 'roam']], { width, height, body: { width: side * wide, height: side * tall } })
    looked.left = left
    dragWindow(looked, 0, 0)
    gather(looked)
    const [first, second] = looked.swimmers
    const [apartX, apartY] = [Math.abs(first!.x - second!.x) / (side * wide), Math.abs(first!.y - second!.y) / (side * tall)]
    // The smallest phone has room for a little less.
    assert.ok(Math.max(apartX, apartY) > (across === 320 && down === 568 ? 0.65 : 0.8), `${name}: they are side by side at ${looked.left} (${apartX.toFixed(2)}, ${apartY.toFixed(2)}, ${wide}x${tall})`)
    assert.ok(shown(looked, 0) > 0.95 && shown(looked, 1) > 0.95, `${name}: and whole`)
  }
  for (let place = 0; place < places.length; place += 1) {
    const still = sea()
    for (let press = 0; press < places.length; press += 1) jumpToward(still, 0, -1)
    for (let press = 0; press < place; press += 1) jumpToward(still, 0, 1)
    gather(still)
    assert.equal(placeIn(still), place)
    assert.equal(headedFor(still), place)
    assert.ok(inView(still, 0) && inView(still, 1), `${name}: both are in the ${places[place].name} at once`)
  }

  // Dragging: the sea follows the finger, a flick glides on and stops, and the edges hold.
  const dragged = sea()
  const left = dragged.left
  holdWindow(dragged)
  dragWindow(dragged, 100, 0)
  assert.ok(Math.abs(dragged.left - (left - 100)) < 0.01, 'a drag moves the sea with the finger')
  run(dragged, tourAfter * 2)
  assert.ok(Math.abs(dragged.left - (left - 100)) < 0.01, 'a finger on the water holds it still')
  releaseWindow(dragged, dragged.time, -900, 0)
  run(dragged, 4)
  assert.ok(dragged.left > left - 100 + 150 && dragged.slide === 0, 'a flick glides on, then stops')
  dragWindow(dragged, -99999, 99999)
  assert.ok(Math.abs(dragged.left + dragged.width - seaWidth) < 0.01 && dragged.top <= 0, 'the sea has ends')
  dragWindow(dragged, 0, -99999)
  assert.ok(dragged.top + dragged.height >= Math.min(groundAt(5500), dragged.height), 'and a ground')

  // Leaving and coming back is the same part of the sea.
  const back = sea()
  resumeWorld(back, copyWorld(led))
  assert.ok(Math.abs(back.left - led.left) < 0.01 && Math.abs(back.top - led.top) < 0.01)
}
title('The window tours, glides, drags and jumps through all five places, and the drawings always come along')

// 12. A sea with many drawings, seen close and from afar.
for (const [across, down] of windows) {
  const { width, height, side } = inSea(across, down)
  const name = `${across}x${down}`
  const sea = (count: number, seed = 7) => reef(Array.from({ length: count }, (_, index): [Creature, Start] => [index % 3 ? fish : drawing, 'roam']), { width, height, seed, body: { width: side, height: side * 0.65 } })
  const seen = (world: World) => world.swimmers.filter((_, slot) => inView(world, slot)).length

  // From afar the window is `farthest` times as wide, never past the ends of the sea, and full of water.
  const far = sea(12)
  const farthest = farthestFor(far)
  const middle = far.left + far.width / 2
  lookFrom(far, 0, true, false)
  assert.ok(isFar(far), 'the button changes at once')
  let was = far.zoom
  run(far, 3, (now) => {
    assert.ok(now.zoom >= was && now.zoom / was < 1.08, `${name}: it moves away smoothly`)
    was = now.zoom
    assert.ok(now.left >= -0.01 && now.left + now.width <= seaWidth + 0.01, `${name}: never past the ends of the sea`)
  })
  assert.ok(far.zoom === farthest && far.zoomTo === 0 && Math.abs(far.width - width * farthest) < 0.01)
  assert.ok(Math.abs(far.left + far.width / 2 - Math.min(seaWidth - far.width / 2, Math.max(far.width / 2, middle))) < 1, `${name}: around the same middle`)
  assert.ok(seen(far) >= 5, `${name}: a dozen drawings, and ${seen(far)} to see from afar`)
  const ground = Math.max(...Array.from({ length: 21 }, (_, step) => groundAt(far.left + far.width * step / 20)))
  assert.ok(far.top <= Math.max(0, surfaceAt) && far.top + far.height >= ground + 50, `${name}: from the sky to the sand`)
  if (far.floor < 0) assert.ok(far.top < -80 && far.top + far.height > ground + 200, `${name}: a tall window shows as much more sky as sand`)

  // From afar a small drawing is still easy to tap, and coming back later looks from as far.
  const [tapped] = far.swimmers
  far.swimmers.slice(1).forEach((other) => { other.x = -9999 })
  assert.equal(swimmerAt(far, tapped.x + 30 * far.zoom, tapped.y), 0, `${name}: a tap beside a drawing seen from afar is for it`)
  const later = sea(12)
  resumeWorld(later, copyWorld(far))
  assert.ok(later.zoom === farthest && Math.abs(later.left - far.left) < 0.01, `${name}: the same view as before`)
  // A new drawing brings the window close, so the child sees it arrive.
  castWorld(later, [...later.swimmers, createSwimmer('new', fish, { width: side, height: side * 0.65 }, 'arrive')], later.swimmers.map(() => true), null)
  run(later, 3)
  assert.ok(later.zoom === 1 && inView(later, 12), `${name}: everyone comes close to meet a new drawing`)
  lookFrom(far, far.time, false, false)
  run(far, 4)
  assert.ok(far.zoom === 1 && !isFar(far) && Math.abs(far.width - width) < 0.01)
  assert.ok(seen(far) >= 2, `${name}: and someone is there up close`)

  // The arrows still go all the way, to a stop that shows something new, and are gone at either end.
  for (const direction of [1, -1]) {
    let stops = 0
    lookFrom(far, far.time, true, true)
    while (placeToward(far, direction) >= 0) {
      const left = far.left
      goToward(far, far.time, direction)
      run(far, 3)
      assert.ok((far.left - left) * direction > 30, `${name}: an arrow always moves the sea`)
      stops += 1
      assert.ok(stops < places.length)
    }
    assert.ok(direction > 0 ? far.left + far.width > seaWidth - 400 : far.left < 300, `${name}: to the end of the sea`)
  }

  // Turning the device far away, or on the way there, still ends far away, and no further than the new shape goes.
  for (const wait of [0.1, 4]) {
    const turned = sea(3)
    lookFrom(turned, 0, true, false)
    run(turned, wait)
    resizeWorld(turned, height, width)
    run(turned, 4)
    assert.ok(isFar(turned) && turned.zoom <= farthestFor(turned) && turned.zoomTo === 0, `${name}: far away after a turn (${turned.zoom})`)
  }

  // What is between two fingers stays there, as long as the sea goes on that way.
  const pinched = sea(3)
  const isDeep = pinched.floor > 0
  const [atX, atY] = [pinched.left + pinched.width * 0.3, pinched.top + pinched.height * 0.6]
  for (let zoom = 1; zoom < 1.35; zoom += 0.02) zoomWindow(pinched, zoom, 0.3, 0.6)
  assert.ok(Math.abs(pinched.left + pinched.width * 0.3 - atX) < 1, `${name}: a pinch is around the fingers`)
  if (isDeep && pinched.floor > 0 && pinched.level > 0 && pinched.level < 1) assert.ok(Math.abs(pinched.top + pinched.height * 0.6 - atY) < 1)
  // Also up and down, in a window taller than the sea. It eases back to the middle once the fingers let go, with all the water in it.
  for (const shareY of [0.25, 0.75]) for (const level of [0, 1]) {
    const held = sea(3)
    held.level = level
    dragWindow(held, 0, 0)
    holdWindow(held)
    let was = held.top
    for (let zoom = 1; zoom < farthest; zoom += 0.02) {
      const at = held.top + held.height * shareY
      pinchWindow(held, zoom, 0.5, shareY)
      const lowest = held.floor > 0 ? held.floor : held.floor * 2
      const wants = at - held.height * shareY
      const top = Math.min(Math.max(wants, Math.min(0, lowest)), Math.max(0, lowest))
      assert.ok(Math.abs(held.top - top) < 1, `${name}: the sea stays under the fingers, not ${Math.round(held.top - top)} away (zoom ${zoom.toFixed(2)})`)
      assert.ok(Math.abs(held.top - was) < 60, `${name}: and never jumps`)
      was = held.top
    }
    // With Reduce Motion nothing settles by itself: it stays as the fingers left it, until a button moves the window.
    const still = copyWorld(held)
    const [stillTop, stillZoom] = [still.top, still.zoom]
    gather(still)
    assert.deepEqual([still.top, still.zoom], [stillTop, stillZoom], `${name}: a pinch holds with Reduce Motion too`)
    lookFrom(still, 0, true, true)
    if (still.floor < 0) assert.equal(still.top, still.floor)
    releaseWindow(held, 0, 0, 0)
    run(held, 3, (now) => {
      assert.ok(Math.abs(now.top - was) < 60, `${name}: it settles softly`)
      was = now.top
    })
    if (held.floor < 0) assert.ok(Math.abs(held.top - held.floor) < 2, `${name}: back in the middle`)
  }

  // An arrow pressed while the window is still on its way out names the place it ends up in.
  for (let place = 0; place < places.length; place += 1) for (const direction of [1, -1]) {
    const quick = sea(3)
    for (let press = 0; press < places.length; press += 1) jumpToward(quick, 0, -1)
    for (let press = 0; press < place; press += 1) jumpToward(quick, 0, 1)
    lookFrom(quick, 0, true, false)
    run(quick, 0.1)
    goToward(quick, quick.time, direction)
    const said = headedFor(quick)
    run(quick, 6)
    assert.equal(placeIn(quick), said, `${name}: it goes where it said, from the ${places[place].name}`)
  }

  // Two that arrive at once come up on either side.
  for (const count of [0, 1, 2, 3, 6]) {
    const both = sea(count)
    const arriving = (who: string) => createSwimmer(who, fish, { width: side, height: side * 0.65 }, 'arrive')
    castWorld(both, [...both.swimmers, arriving('first')], both.swimmers.map(() => true), null)
    run(both, 1.2)
    castWorld(both, [...both.swimmers, arriving('second')], both.swimmers.map(() => true), null)
    const [one, two] = both.swimmers.slice(-2)
    assert.notEqual(one!.seat, two!.seat, `${name}: two bubbles, ${count} others`)
    // Also when the reef opens again and the second one is ready before the first.
    const left = sea(count)
    castWorld(left, [...left.swimmers, arriving('first')], left.swimmers.map(() => true), null)
    run(left, 1.2)
    const again = sea(0)
    resumeWorld(again, left)
    castWorld(again, [arriving('second')], [false], left)
    run(again, 0.1)
    castWorld(again, [createSwimmer('first', fish, { width: side, height: side * 0.65 }, 'roam'), again.swimmers[0]!], [false, true], left)
    assert.ok(again.swimmers.every(isBubbled) && again.swimmers[0]!.seat !== again.swimmers[1]!.seat, `${name}: whichever is ready first, ${count} others`)
  }

  // One that was edited while it is out of sight has another size, and is still in the water.
  const resized = sea(30)
  run(resized, 5)
  for (const tall of [1.6, 0.4]) {
    const now = resized.swimmers.map(({ who }) => createSwimmer(who, fish, { width: side, height: side * tall }, 'roam'))
    castWorld(resized, now, now.map(() => true), null)
    for (const { x, y, halfHeight } of resized.swimmers) {
      assert.ok(y - halfHeight >= surfaceAt && y + halfHeight <= groundAt(x) + 40, `${name}: a drawing that grew is still in the water`)
    }
  }

  // Everyone in the window is painted, at home there or not.
  lookFrom(resized, resized.time, true, true)
  resized.swimmers.forEach((swimmer, slot) => {
    if (inView(resized, slot)) assert.ok(isInSight(resized, swimmer, swimmer.halfWidth))
    assert.ok(!isInSight(resized, { x: resized.left - side * 2, y: swimmer.y }, side) && !isInSight(resized, { x: resized.left + resized.width + side * 2, y: swimmer.y }, side))
  })

  // Reduce Motion can be turned on at any moment. Nothing is left halfway: no bubble, somersault or glide.
  for (const wait of [0.3, 1.2, 2.6]) {
    const caught = sea(4)
    run(caught, 2)
    tickle(caught, 0)
    castWorld(caught, [...caught.swimmers, createSwimmer('new', fish, { width: side, height: side * 0.65 }, 'arrive')], caught.swimmers.map(() => true), null)
    run(caught, wait)
    lookFrom(caught, caught.time, true, false)
    goToward(caught, caught.time, 1)
    run(caught, 0.1)
    const goal = headedFor(caught)
    const reopened = sea(0)
    resumeWorld(reopened, caught)
    castWorld(reopened, caught.swimmers.map(({ who }) => createSwimmer(who, fish, { width: side, height: side * 0.65 }, 'roam')), caught.swimmers.map(() => false), caught)
    for (const still of [reopened, caught]) {
      still.swimmers[0].spin = 2
      gather(still)
      for (const swimmer of still.swimmers) {
        assert.ok(!isBubbled(swimmer) && swimmer.spin === 0 && swimmer.tilt === 0 && swimmer.stretch === 0 && Math.abs(swimmer.flip) === 1 && still.time - swimmer.burstAt > 2, `${name}: ${swimmer.who} is still and whole`)
        assert.ok(swimmer.y + swimmer.halfHeight <= groundAt(swimmer.x) + 40)
      }
      assert.ok(still.zoom === farthest && still.zoomTo === 0 && still.going === 'nowhere', `${name}: the window is where it was going`)
    }
    assert.equal(placeIn(caught), goal)
  }

  // With Reduce Motion a new drawing skips its bubble. It is there at once, up close and whole, and stays with the child.
  for (const count of [0, 1, 2, 12]) for (const seed of [3, 7, 11]) {
    const met = sea(count, seed)
    lookFrom(met, 0, true, true)
    gather(met)
    castWorld(met, [...met.swimmers, createSwimmer('new', fish, { width: side, height: side * 0.65 }, 'arrive')], met.swimmers.map(() => true), null)
    gather(met)
    assert.ok(met.zoom === 1 && !isBubbled(met.swimmers[count]!) && shown(met, count) > 0.95, `${name}: a new drawing is there at once, ${count} others`)
    jumpToward(met, 0, -1)
    gather(met)
    assert.ok(shown(met, count) > 0.95, `${name}: and in the next place`)
    // The one after that takes over, though the clock stands still. It can be ready before the others.
    const later = sea(0)
    resumeWorld(later, met)
    const newer = createSwimmer('newer', fish, { width: side, height: side * 0.65 }, 'arrive')
    castWorld(later, [newer], [false], met)
    gather(later)
    castWorld(later, [...met.swimmers.map(({ who }) => createSwimmer(who, fish, { width: side, height: side * 0.65 }, 'roam')), newer], [...met.swimmers.map(() => false), true], met)
    gather(later)
    for (const direction of [-1, 1, 1]) {
      assert.ok(shown(later, count + 1) > 0.95, `${name}: the newest one stays in sight, ${count} others`)
      jumpToward(later, 0, direction)
      gather(later)
    }
  }

  // Also when everyone lives right below what the window shows.
  const under = sea(9)
  for (let press = 0; press < places.length; press += 1) jumpToward(under, 0, 1)
  under.level = 0
  for (const swimmer of under.swimmers) [swimmer.homeX, swimmer.homeY] = [places[4].at, 1380]
  gather(under)
  assert.ok(seen(under) >= 2, `${name}: someone comes up, ${seen(under)} are here`)

  zoomWindow(pinched, 99, 0.5, 0.5)
  assert.equal(pinched.zoom, farthest)
  zoomWindow(pinched, 0.01, 0.5, 0.5)
  assert.equal(pinched.zoom, 1)

  // A sea with a few drawings: whoever comes along swims in from its home, and never pops up at the side.
  const few = sea(7, 5)
  let past = copyWorld(few)
  run(few, 60, (now) => {
    // Each look from afar needs more of them.
    if (now.frame % 300 === 0) lookFrom(now, now.time, !isFar(now), false)
    if (now.frame % 420 === 0) goToward(now, now.time, now.frame % 1680 < 840 ? 1 : -1)
    now.swimmers.forEach((swimmer, slot) => {
      const before = past.swimmers[slot]
      if (!before.along && swimmer.along && inView(now, slot)) assert.ok(Math.hypot(swimmer.x - before.x, swimmer.y - before.y) < 60, `${name}: a drawing swims over, it doesn’t jump`)
    })
    past = copyWorld(now)
  }, 30)

  // They keep apart, also when many are in the window.
  const apart = sea(40, 3)
  lookFrom(apart, 0, true, true)
  let [counted, touching] = [0, 0]
  const turned = apart.swimmers.map(({ heading }) => ({ heading, at: -9 }))
  let dizzy = 0
  run(apart, 60, (now) => {
    now.swimmers.forEach(({ heading }, slot) => {
      if (heading === turned[slot].heading) return
      if (now.time - turned[slot].at < 1.5) dizzy += 1
      turned[slot] = { heading, at: now.time }
    })
    if (now.frame % 30 || now.frame < 120) return
    const here = now.swimmers.filter((_, slot) => inView(now, slot))
    counted += here.length
    here.forEach((one, index) => here.slice(index + 1).forEach((other) => {
      if (Math.abs(one.x - other.x) < (one.halfWidth + other.halfWidth) * 0.8 && Math.abs(one.y - other.y) < (one.halfHeight + other.halfHeight) * 0.8) touching += 1
    }))
  })
  assert.ok(touching / counted < 0.12, `${name}: a crowd spreads out (${(touching / counted).toFixed(3)})`)
  assert.ok(dizzy < 40 * 2, `${name}: and a nudge turns nobody around (${dizzy} quick turns)`)

  // Fifty drawings live all over the sea, whole and in the water. The window is never empty for long, and nobody jumps in sight.
  const crowd = sea(50, 99)
  const lived = new Set(crowd.swimmers.map(({ x }) => placeIn({ left: x, width: 0 })))
  assert.equal(lived.size, places.length, 'they live in every place')
  let [empty, longest] = [0, 0]
  let last = copyWorld(crowd)
  const moods = new Set<Mood>()
  crowd.tourAt = 0
  run(crowd, 100, (now) => {
    empty = seen(now) >= 1 ? 0 : empty + 1
    longest = Math.max(longest, empty)
    now.swimmers.forEach((swimmer, slot) => {
      const before = last.swimmers[slot]
      moods.add(swimmer.mood)
      for (const [key, value] of Object.entries(swimmer)) if (typeof value === 'number') assert.ok(Number.isFinite(value), key)
      assert.ok(swimmer.x - swimmer.halfWidth >= -1 && swimmer.x + swimmer.halfWidth <= seaWidth + 1, `${name}: in the sea`)
      assert.ok(swimmer.y - swimmer.halfHeight >= surfaceAt - 1 && swimmer.y + swimmer.halfHeight <= groundAt(swimmer.x) + 40, `${name}: in the water`)
      if (inView(now, slot) || inView(last, slot)) assert.ok(Math.hypot(swimmer.x - before.x, swimmer.y - before.y) < 130, `${name}: nobody jumps (${Math.round(Math.hypot(swimmer.x - before.x, swimmer.y - before.y))})`)
    })
    last = copyWorld(now)
    if (now.frame % 900 === 0) lookFrom(now, now.time, !isFar(now), false)
  }, 30)
  assert.ok(longest < 15, `${name}: the window is never empty for long (${longest} frames)`)
  assert.ok(moods.has('visit'), 'they say hello to each other')
  assert.equal(crowd.swimmers.filter(({ along }) => along).length, companyFor(crowd), 'as many come along as the window needs')

  // A tap brings a few, not fifty, and the one that was tapped comes along from then on.
  lookFrom(crowd, crowd.time, true, true)
  callOver(crowd, crowd.left + crowd.width / 2, crowd.top + crowd.height / 2)
  assert.ok(crowd.swimmers.filter(({ mood }) => mood === 'called').length <= 6)
  const loner = crowd.swimmers.findIndex(({ along, mood }) => !along && mood !== 'arrive')
  tickle(crowd, loner)
  lookFrom(crowd, crowd.time, false, false)
  run(crowd, 5)
  assert.ok(crowd.swimmers[loner].along && inView(crowd, loner), `${name}: the one a child tapped stays with them`)

  // However many there are, their pictures fit in the same memory, and no picture is ever too small to know.
  for (const count of [0, 1, 32, 33, 64, 200, 900]) {
    const pixels = pixelsFor(count, 660)
    assert.ok(pixels <= 660 && pixels >= 120 && count * pixels ** 2 <= 32 * 662 ** 2, `${count} drawings of ${pixels} pixels`)
  }
  assert.equal(pixelsFor(32, 660), 660)

  // With Reduce Motion everyone is still, and there is always someone to see.
  for (const from of [false, true]) for (let left = 0; left <= seaWidth; left += 400) for (const count of [1, 3, 9]) for (const level of [0, 0.94]) {
    const still = sea(count)
    lookFrom(still, 0, from, true)
    still.left = left
    still.level = level
    dragWindow(still, 0, 0)
    gather(still)
    assert.ok(seen(still) >= Math.min(count, 2), `${name}: someone is here at ${still.left}, ${count} drawings, far ${from}, level ${level}`)
  }
}
// No window is wider than the sea.
for (const [across, down] of [[2000, 320], [3000, 300]]) {
  const { width, height } = inSea(across, down)
  const wide = createWorld(width, height, 3)
  lookFrom(wide, 0, true, true)
  assert.ok(wide.left >= 0 && wide.left + wide.width <= seaWidth + 0.01 && isFar(wide), `${across}x${down}: ${Math.round(wide.width)} wide`)
}
title('Any number of drawings live all over the sea, and a child sees it close or from afar')

// 13. The sea's own animals.
{
  const placeOf = [0, 1, 1, 2, 3, 3, 4, 4, 4, 4]
  assert.equal(placeOf.length, critters.length)
  for (let time = 0; time < 600; time += 0.75) {
    critters.forEach((name, index) => {
      const { x, y } = critterAt(index, time, -100)
      assert.equal(placeIn({ left: x, width: 0 }), placeOf[index], `the ${name} stays in its place`)
      assert.ok(y > surfaceAt && y < groundAt(x) + 10, `the ${name} is in the water`)
      assert.equal(critters[critterUnder(critters.map(() => -100), time, x, y)], name, 'a tap in the middle of an animal is for that one')
    })
  }
  assert.equal(critterUnder(critters.map(() => -100), 0, 1600, 400), -1)
  const world = reef([[fish, 'roam']])
  run(world, 1)
  poke(world, 1)
  assert.equal(world.pokes[1], world.time)
  assert.equal(world.swimmers[0]!.mood, 'called', 'the drawings come to look')
  const kept = copyWorld(world)
  poke(world, 2)
  assert.notEqual(kept.pokes[2], world.pokes[2], 'the reef that was left keeps its own taps')
}
// The art is plain shapes the app's SVG reader knows, with no words, pictures or links in it.
for (const svg of [...placePictures.flatMap(({ behind, front }) => [behind, front]), skyPicture, ...Object.values(movers).map((art) => typeof art === 'function' ? art('#fff', '#fff') : art)]) {
  assert.doesNotMatch(svg, /NaN|undefined|<text|<image|<use|href|url\(|<style|filter/)
  assert.equal((svg.match(/<g[ >]/g) ?? []).length, (svg.match(/<\/g>/g) ?? []).length, 'every group is closed')
}
assert.ok(artHeight > Math.max(...Array.from({ length: 61 }, (_, step) => groundAt(step * 100))) + 100)
title('Every animal keeps to its place in the water and answers a tap')
