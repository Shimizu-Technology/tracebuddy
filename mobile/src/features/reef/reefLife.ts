import type { Creature, CreatureMotion } from './reefCreature'
import { createWindow, critterAt, critters, groundAt, seaWidth, settleWindow, stepWindow, surfaceAt, tourAfter } from './reefWorld'
import type { Window } from './reefWorld'

/**
 * The reef's life, as plain numbers. Every function here runs on the UI thread once a frame and changes the world in place,
 * so a frame allocates nothing. A UI-thread function only knows the functions above it. Distances are sea units (see reefWorld),
 * times are seconds and angles are radians.
 */
export type Mood =
  | 'held' // waiting in its bubble, in the preview
  | 'arrive' // rising from the sand in a growing bubble
  | 'wake' // the bubble just popped
  | 'roam' | 'rest' | 'dart' | 'called' | 'visit'

export type Swimmer = {
  /** Which drawing this is, so it can carry on where it was. */
  who: string
  motion: CreatureMotion
  facing: number
  /** Half the drawing's size on screen. */
  halfWidth: number; halfHeight: number
  /** Nearer the beach than this, the water is too shallow for it. */
  shore: number
  x: number; y: number; vx: number; vy: number
  targetX: number; targetY: number
  /** Which way it is going, and the flip that follows it: 1 as drawn, -1 mirrored, and edge-on on the way between. */
  heading: number; flip: number
  tilt: number; spin: number
  /** Stretch is a spring: above 0 it is long and thin, below 0 short and wide. */
  stretch: number; stretchSpeed: number
  /** Where the bend is in its beat, and how big it is. */
  beat: number; bend: number
  mood: Mood; moodFor: number; moodLength: number
  /** When it last let out bubbles, and where. */
  burstAt: number; burstX: number; burstY: number
  /** The finish stamp trails behind in its own bubble. */
  tagX: number; tagY: number
  seed: number
}

/** The sea, and the window a child sees it through. The drawings go wherever the window goes. */
export type World = Window & {
  time: number
  seed: number
  swimmers: (Swimmer | null)[]
  /** The last tap on open water. */
  callAt: number; callX: number; callY: number
  nextPlay: number
  /** When each critter was last tapped. */
  pokes: number[]
}

export const never = -100
export const arriveSeconds = 2.4
const wakeSeconds = 0.7
const visitSeconds = 4.2
const calledSeconds = 3.6
/** The most a drawing squashes and stretches. */
const shortest = -0.3
const longest = 0.34

function random(world: World) {
  'worklet'
  world.seed = (world.seed * 16807) % 2147483647
  return world.seed / 2147483647
}

function clamp(value: number, low: number, high: number) {
  'worklet'
  return Math.min(Math.max(value, low), Math.max(low, high))
}

/** Moves `from` toward `to` by the same share each second, whatever the frame rate. */
function ease(from: number, to: number, rate: number, dt: number) {
  'worklet'
  return to + (from - to) * Math.exp(-rate * dt)
}

export function isBubbled(swimmer: Pick<Swimmer, 'mood'>) {
  'worklet'
  return swimmer.mood === 'held' || swimmer.mood === 'arrive'
}

/** How far a drawing's bubble reaches from its middle. */
export function bubbleRadius(swimmer: Pick<Swimmer, 'halfWidth' | 'halfHeight'>) {
  'worklet'
  return Math.hypot(swimmer.halfWidth, swimmer.halfHeight) * 0.8 + 12
}

/** A new friend's bubble starts as nothing on the sand, and grows as it rises. 1 is full size. */
export function grownBy(swimmer: Pick<Swimmer, 'mood' | 'moodFor'>) {
  'worklet'
  if (swimmer.mood !== 'arrive') return 1
  const share = clamp(swimmer.moodFor / 1.1, 0.001, 1)
  return share * share * (3 - 2 * share)
}

/** How far a stretched or squashed drawing is from its natural size, across and down, as LivingReef draws it. */
export function shapeOf(swimmer: Pick<Swimmer, 'stretch'>) {
  'worklet'
  return { across: 1 + swimmer.stretch, down: 1 - swimmer.stretch * 0.8 }
}

/** How far a drawing can reach from its middle in the squash and stretch of a somersault. */
function turningReach(swimmer: Swimmer) {
  'worklet'
  return Math.hypot(swimmer.halfWidth * shapeOf({ stretch: longest }).across, swimmer.halfHeight * shapeOf({ stretch: shortest }).down)
}

/** The highest ground under a drawing that is at `x`. */
function groundUnder(x: number, halfWidth: number) {
  'worklet'
  return Math.min(groundAt(x - halfWidth), groundAt(x), groundAt(x + halfWidth))
}

/** How deep the middle of a bubble can be at `x` before its round side touches the sand, on a slope too. */
export function bubbleRest(x: number, radius: number) {
  'worklet'
  let lowest = Infinity
  for (let step = -6; step <= 6; step += 1) {
    const share = step / 6
    lowest = Math.min(lowest, groundAt(x + share * radius) - Math.sqrt(1 - share * share) * radius)
  }
  return lowest
}

/** Up to here the water is too shallow for a drawing this tall. */
function shoreFor(halfWidth: number, halfHeight: number) {
  'worklet'
  let x = halfWidth
  while (x < 1200 && groundUnder(x, halfWidth) - surfaceAt < halfHeight * 2 + 44) x += 20
  return x
}

/**
 * The swimming room for a drawing at `x`: whole inside the window, below the surface and above the sand. A somersault needs
 * more. Where the window shows only shallow water, it is the nearest water deep enough.
 */
export function roomFor(world: World, swimmer: Swimmer, x = swimmer.x) {
  'worklet'
  const { halfWidth, halfHeight } = swimmer
  const reach = Math.abs(swimmer.spin) > 0.02 ? turningReach(swimmer) : 0
  const side = Math.min(Math.max(halfWidth + 6, reach), world.width / 2)
  let left = Math.max(world.left + side, swimmer.shore)
  const right = Math.max(world.left + world.width - side, left)
  const tall = Math.max(halfHeight + 10, reach)
  // On a slope, only where the window shows enough water above the sand.
  while (left < right && groundUnder(left, halfWidth) - Math.max(world.top, surfaceAt) < tall * 2 + 34) left = Math.min(left + 24, right)
  const under = groundUnder(clamp(x, left, right), halfWidth)
  const top = Math.max(world.top + Math.min(tall, world.height / 2), surfaceAt + tall + 8)
  const bottom = Math.min(world.top + world.height - Math.min(tall, world.height / 2), under + 14 - Math.max(halfHeight, reach))
  // Looking up at the sky, the drawings wait just under the surface.
  return { left, right, top: Math.min(top, Math.max(bottom, surfaceAt + tall + 8)), bottom: Math.max(bottom, Math.min(top, surfaceAt + tall + 8)) }
}

function aim(world: World, swimmer: Swimmer, x: number, y: number) {
  'worklet'
  const room = roomFor(world, swimmer, x)
  swimmer.targetX = clamp(x, room.left, room.right)
  swimmer.targetY = clamp(y, room.top, room.bottom)
}

function become(swimmer: Swimmer, mood: Mood, length: number) {
  'worklet'
  swimmer.mood = mood
  swimmer.moodFor = 0
  swimmer.moodLength = length
}

function wander(world: World, swimmer: Swimmer, slot: number) {
  'worklet'
  const { left, right, top, bottom } = roomFor(world, swimmer)
  // Mostly long crossings, so there is time to watch it swim, with a different depth each time.
  const across = (swimmer.x - left) / Math.max(1, right - left)
  const other = world.swimmers[1 - slot]
  let bestX = swimmer.x
  let bestY = swimmer.y
  let best = -1
  // Of a few places to go, the one with the most open water around it.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const share = random(world) * 0.42
    const x = left + (right - left) * (across > 0.5 ? share : 1 - share)
    const y = top + (bottom - top) * random(world)
    const open = other ? Math.min(Math.hypot(x - other.x, (y - other.y) * 1.6), Math.hypot(x - other.targetX, (y - other.targetY) * 1.6)) : random(world)
    if (open > best) {
      best = open
      bestX = x
      bestY = y
    }
  }
  aim(world, swimmer, bestX, bestY)
  become(swimmer, 'roam', 5 + random(world) * 4)
}

function burst(world: World, swimmer: Swimmer) {
  'worklet'
  swimmer.burstAt = world.time
  swimmer.burstX = swimmer.x
  swimmer.burstY = swimmer.y
}

function pop(world: World, swimmer: Swimmer) {
  'worklet'
  burst(world, swimmer)
  swimmer.stretchSpeed = 5.5
  become(swimmer, 'wake', wakeSeconds)
}

/** The first swims over to say hello to the second. The next hello is a while away. */
function visit(world: World) {
  'worklet'
  const [first, second] = world.swimmers
  if (!first || !second) return
  world.nextPlay = world.time + 15 + random(world) * 9
  become(first, 'visit', visitSeconds)
  become(second, 'visit', visitSeconds)
}

export type Start = 'held' | 'arrive' | 'roam'

export function createSwimmer(who: string, creature: Creature, size: { width: number; height: number }, slot: number,
  world: Pick<World, 'width' | 'height'>, mood: Start): Swimmer {
  // In the window for now: `placeSwimmer` puts it in the sea, because only the UI thread knows where the window is.
  const x = mood === 'held' ? world.width / 2 : world.width * (slot === 0 ? 0.3 : 0.7)
  const y = mood === 'held' ? world.height * 0.5 : mood === 'arrive' ? world.height + size.height : world.height * (slot === 0 ? 0.4 : 0.54)
  return {
    who, motion: creature.motion, facing: creature.facing, halfWidth: size.width / 2, halfHeight: size.height / 2,
    shore: shoreFor(size.width / 2, size.height / 2),
    x, y, vx: 0, vy: 0, targetX: x, targetY: y, heading: creature.facing, flip: 1, tilt: 0, spin: 0, stretch: 0, stretchSpeed: 0,
    beat: slot * 2, bend: 0, mood, moodFor: 0, moodLength: mood === 'arrive' ? arriveSeconds : mood === 'roam' ? 0.6 + slot * 0.8 : Infinity,
    burstAt: never, burstX: x, burstY: y, tagX: x, tagY: y, seed: slot * 2.4 + 1,
  }
}

export function createWorld(width: number, height: number, swimmers: World['swimmers'], seed: number): World {
  const world: World = {
    ...createWindow(width, height), time: 0, seed: 1 + Math.floor(Math.abs(seed)) % 2147483645, swimmers: [null, null],
    callAt: never, callX: 0, callY: 0, nextPlay: 11, pokes: critters.map(() => never),
  }
  swimmers.forEach((swimmer, slot) => placeSwimmer(world, slot, swimmer, false, null))
  return world
}

/** The reef as it is now, with swimmers of its own. */
export function copyWorld(world: World): World {
  'worklet'
  return { ...world, pokes: [...world.pokes], swimmers: world.swimmers.map((swimmer) => swimmer && { ...swimmer }) }
}

/** The reef carries on from how it was left: the same moment, the same part of the sea, and the same last call with its ripple. `placeSwimmer` brings back who was there. */
export function resumeWorld(world: World, last: World) {
  'worklet'
  world.time = last.time
  world.nextPlay = last.nextPlay
  world.callAt = last.callAt
  world.callX = last.callX
  world.callY = last.callY
  world.left = last.left + (last.width - world.width) / 2
  world.level = last.level
  world.tourAt = Math.max(last.tourAt, last.time + 5)
  world.tourStep = last.tourStep
  world.pokes = [...last.pokes]
  settleWindow(world)
}

/** The window changed size: it still looks at the same part of the sea, and every drawing keeps its share of the window. */
export function resizeWorld(world: World, width: number, height: number) {
  'worklet'
  const { left, top } = world
  const across = width / world.width
  const down = height / world.height
  world.left += (world.width - width) / 2
  world.width = width
  world.height = height
  settleWindow(world)
  const acrossTo = (x: number) => world.left + (x - left) * across
  const downTo = (y: number) => world.top + (y - top) * down
  world.callX = acrossTo(world.callX)
  world.callY = downTo(world.callY)
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer) continue
    swimmer.x = acrossTo(swimmer.x)
    swimmer.targetX = acrossTo(swimmer.targetX)
    swimmer.burstX = acrossTo(swimmer.burstX)
    swimmer.tagX = acrossTo(swimmer.tagX)
    swimmer.y = downTo(swimmer.y)
    swimmer.targetY = downTo(swimmer.targetY)
    swimmer.burstY = downTo(swimmer.burstY)
    swimmer.tagY = downTo(swimmer.tagY)
  }
}

/** The finish stamp's place, just behind its drawing. */
function hangTag(swimmer: Swimmer) {
  'worklet'
  swimmer.tagX = swimmer.x - swimmer.heading * (swimmer.halfWidth + 16)
  swimmer.tagY = swimmer.y + swimmer.halfHeight * 0.3
}

/**
 * Puts a drawing in its place. The same drawing carries on from where it was: `again` when it is already in this world at the
 * same start, and `before` for the reef as it was left. Anyone else starts fresh.
 */
export function placeSwimmer(world: World, slot: number, next: Swimmer | null, again: boolean, before: World | null) {
  'worklet'
  const here = world.swimmers[slot]
  const left = before ? before.swimmers[slot] : null
  const same = !next ? null : again && here && here.who === next.who ? here
    : next.mood === 'roam' && left && left.who === next.who ? { ...left } : null
  if (next && same) {
    same.motion = next.motion
    same.facing = next.facing
    same.halfWidth = next.halfWidth
    same.halfHeight = next.halfHeight
    same.shore = next.shore
    if (!isBubbled(same)) {
      const room = roomFor(world, same)
      same.x = clamp(same.x, room.left, room.right)
      same.y = clamp(same.y, room.top, room.bottom)
      aim(world, same, same.targetX, same.targetY)
    }
  }
  world.swimmers[slot] = same ?? next
  if (!next || same) return
  if (next.mood === 'arrive') {
    // Everyone stays to meet the new friend.
    world.going = 'nowhere'
    world.slide = 0
    world.lift = 0
    world.tourAt = Math.max(world.tourAt, world.time + tourAfter)
  }
  next.x += world.left
  next.y += world.top
  if (!isBubbled(next)) {
    const room = roomFor(world, next)
    next.x = clamp(next.x, room.left, room.right)
    next.y = clamp(next.y, roomFor(world, next).top, roomFor(world, next).bottom)
  }
  next.targetX = next.x
  next.targetY = next.y
  next.burstX = next.x
  next.burstY = next.y
  hangTag(next)
}

/** Two drawings that would lie on each other go to either side of the room they have. */
function spread(world: World) {
  'worklet'
  const [first, second] = world.swimmers
  if (!first || !second) return
  if (Math.abs(first.x - second.x) >= first.halfWidth + second.halfWidth || Math.abs(first.y - second.y) >= first.halfHeight + second.halfHeight) return
  first.x = roomFor(world, first).left
  second.x = roomFor(world, second).right
  const [here, there] = [roomFor(world, first), roomFor(world, second)]
  first.y = clamp(first.y, here.top, here.bottom)
  second.y = clamp(second.y, there.top, there.bottom)
}

/** With Reduce Motion nobody swims after the window. Everyone is simply where the child looks. */
export function gather(world: World) {
  'worklet'
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer) continue
    const x = world.left + world.width * (slot === 0 ? 0.3 : 0.7)
    const room = roomFor(world, swimmer, x)
    swimmer.x = clamp(x, room.left, room.right)
    swimmer.y = clamp(world.top + world.height * (slot === 0 ? 0.4 : 0.54), room.top, room.bottom)
  }
  spread(world)
  for (const swimmer of world.swimmers) {
    if (!swimmer) continue
    swimmer.targetX = swimmer.x
    swimmer.targetY = swimmer.y
    hangTag(swimmer)
  }
}

function turns(swimmer: Swimmer) {
  'worklet'
  return swimmer.motion === 'swim' || swimmer.motion === 'paddle'
}

/** Calls everyone who is swimming to `x, y`. They stop beside it, not on it, so nobody hides what was tapped. `reach`: how big it is. */
export function callOver(world: World, x: number, y: number, reach = 0) {
  'worklet'
  world.callAt = world.time
  world.callX = x
  world.callY = y
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer || isBubbled(swimmer) || swimmer.mood === 'wake') continue
    const other = world.swimmers[1 - slot]
    const side = other ? (swimmer.x < other.x || (swimmer.x === other.x && slot === 0) ? -1 : 1) : swimmer.x < x ? -1 : 1
    aim(world, swimmer, x + side * (reach + swimmer.halfWidth * 0.95), y - reach * 0.6)
    if (reach && Math.abs(swimmer.targetX - x) < reach * 0.6 + swimmer.halfWidth) {
      // No room on that side: look from above.
      aim(world, swimmer, x - side * swimmer.halfWidth * 0.4, y - reach * 1.2 - swimmer.halfHeight * (other ? 1 + slot * 2 : 1))
    }
    become(swimmer, 'called', calledSeconds + slot * 0.4)
  }
}

/** A tapped critter does its trick, and the drawings come to look. */
export function poke(world: World, index: number) {
  'worklet'
  world.pokes[index] = world.time
  const { x, y, reach } = critterAt(index, world.time, world.time)
  callOver(world, x, y, reach)
  // The ripple is for open water.
  world.callAt = never
}

/** Which drawing is under a tap, the nearest one first. -1 for open water. */
export function swimmerAt(world: World, x: number, y: number) {
  'worklet'
  let found = -1
  let nearest = Infinity
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    // A bubble that is still growing can't be popped yet, so a tap there is for what is behind it.
    if (!swimmer || grownBy(swimmer) < 1) continue
    // A small drawing still has a child-sized target.
    const across = (x - swimmer.x) / Math.max(36, swimmer.halfWidth)
    const down = (y - swimmer.y) / Math.max(36, swimmer.halfHeight)
    const distance = Math.max(Math.abs(across), Math.abs(down))
    if (distance <= 1.05 && distance < nearest) {
      nearest = distance
      found = slot
    }
  }
  return found
}

/** A tapped drawing pops its bubble, or squeals with bubbles: a somersault where there is room to turn, or a dash. */
export function tickle(world: World, slot: number) {
  'worklet'
  const swimmer = world.swimmers[slot]
  if (!swimmer || swimmer.mood === 'held' || swimmer.mood === 'wake') return
  if (swimmer.mood === 'arrive') {
    // Not before the child can see it.
    if (grownBy(swimmer) === 1 && swimmer.y < world.top + world.height * 0.8) pop(world, swimmer)
    return
  }
  burst(world, swimmer)
  swimmer.stretchSpeed = -7
  const turning = roomFor(world, { ...swimmer, spin: 1 })
  const canTurn = swimmer.x >= turning.left && swimmer.x <= turning.right && swimmer.y >= turning.top && swimmer.y <= turning.bottom
  if (random(world) < 0.5 && canTurn) {
    swimmer.spin = (swimmer.spin % (Math.PI * 2)) + Math.PI * 2 * swimmer.heading
    become(swimmer, 'rest', 1.1)
    return
  }
  const room = roomFor(world, swimmer)
  const away = swimmer.x - room.left > room.right - swimmer.x ? room.left : room.right
  aim(world, swimmer, away, room.top + (room.bottom - room.top) * random(world))
  become(swimmer, 'dart', 1.5)
}

function nextMood(world: World, swimmer: Swimmer, slot: number) {
  'worklet'
  if (swimmer.mood === 'arrive') return pop(world, swimmer)
  if (swimmer.mood === 'wake') {
    const friend = world.swimmers[1 - slot]
    if (friend && !isBubbled(friend)) return visit(world)
    return wander(world, swimmer, slot)
  }
  if (swimmer.mood === 'visit') burst(world, swimmer)
  if (swimmer.mood === 'roam' && random(world) < 0.3) return become(swimmer, 'rest', 1 + random(world) * 1.4)
  wander(world, swimmer, slot)
}

function stepSwimmer(world: World, slot: number, dt: number) {
  'worklet'
  const swimmer = world.swimmers[slot]
  if (!swimmer) return
  const { time, width, height } = world
  const cruise = Math.max(34, width * 0.125)
  swimmer.moodFor += dt

  if (isBubbled(swimmer)) {
    const sway = Math.sin(time * 1.5 + slot) * 9
    let middleX = world.left + (swimmer.mood === 'held' ? width / 2 : width * (slot === 0 ? 0.36 : 0.66))
    let middleY = world.top + height * (swimmer.mood === 'held' ? 0.5 : 0.46)
    let start = middleY
    let lowest = Infinity
    if (swimmer.mood === 'arrive') {
      const room = roomFor(world, swimmer, middleX)
      // It sways a little, and still pops inside the room.
      middleX = clamp(middleX, room.left + 10, room.right - 10)
      const radius = bubbleRadius(swimmer)
      const here = roomFor(world, swimmer, middleX + sway)
      middleY = clamp(middleY, here.top + 5, Math.min(here.bottom - 5, bubbleRest(middleX + sway, radius)))
      // Out of the sand, or from below when the window doesn't show the sand. It rests on the sand until it rises, and never shows through it.
      start = Math.min(groundAt(middleX + sway), world.top + height + radius)
      lowest = Math.max(here.top + 5, bubbleRest(middleX + sway, radius * grownBy(swimmer)) + 4)
    }
    const rise = swimmer.mood === 'held' ? 1 : 1 - Math.pow(1 - clamp(swimmer.moodFor / 1.7, 0, 1), 3)
    swimmer.x = middleX + sway
    swimmer.y = Math.min(middleY + (1 - rise) * (start - middleY) + Math.sin(time * 2.1) * 4, lowest)
    swimmer.vx = 0
    swimmer.vy = 0
    swimmer.tilt = Math.sin(time * 1.9) * 0.09
    swimmer.beat += dt * 2.4
    swimmer.bend = ease(swimmer.bend, 0.25, 3, dt)
    swimmer.tagX = swimmer.x
    swimmer.tagY = swimmer.y
    if (swimmer.moodFor >= swimmer.moodLength) nextMood(world, swimmer, slot)
    return
  }

  let speed = 0
  let look = 0
  const dx = swimmer.targetX - swimmer.x
  const dy = swimmer.targetY - swimmer.y
  if (swimmer.mood === 'visit') {
    const other = world.swimmers[1 - slot]
    if (other) {
      if (slot === 0) {
        const side = swimmer.x < other.x ? -1 : 1
        aim(world, swimmer, other.x + side * (other.halfWidth + swimmer.halfWidth) * 0.86, other.y)
        speed = cruise * 2
      }
      look = other.x > swimmer.x ? 1 : -1
      // A nod each, one after the other.
      if (Math.abs(other.x - swimmer.x) < (other.halfWidth + swimmer.halfWidth) * 1.15) {
        swimmer.stretchSpeed += Math.sin(time * 7 + slot * Math.PI) * 16 * dt
      }
    }
  } else if (swimmer.mood === 'roam') {
    // Kick and glide, instead of one steady speed.
    speed = cruise * (0.6 + 0.75 * Math.max(0, Math.sin(time * 1.25 + swimmer.seed)))
  } else if (swimmer.mood === 'called') {
    speed = cruise * 2.1
    if (Math.hypot(dx, dy) < 26) look = world.callX > swimmer.x ? 1 : -1
  } else if (swimmer.mood === 'dart') {
    speed = cruise * 4.2 * Math.max(0.2, 1 - swimmer.moodFor / swimmer.moodLength)
  }

  // The window moved on: the drawings swim after it, faster the further behind they are.
  const before = roomFor(world, swimmer)
  const behind = Math.max(before.left - swimmer.x, swimmer.x - before.right, before.top - swimmer.y, swimmer.y - before.bottom)
  if (behind > 0.5) {
    if (swimmer.mood !== 'roam' && swimmer.mood !== 'visit') become(swimmer, 'roam', 4)
    look = 0
    aim(world, swimmer, clamp(swimmer.x, before.left + (before.right - before.left) * 0.35, before.right - (before.right - before.left) * 0.35), swimmer.y)
    speed = cruise * 1.1 + behind * 3.4
  }

  const distance = Math.hypot(swimmer.targetX - swimmer.x, swimmer.targetY - swimmer.y)
  const arriving = Math.min(1, distance / (cruise * 0.7))
  const wantX = distance > 1 ? (swimmer.targetX - swimmer.x) / distance * speed * arriving : 0
  const wantY = distance > 1 ? (swimmer.targetY - swimmer.y) / distance * speed * arriving : 0
  const grip = swimmer.mood === 'dart' || behind > 60 ? 7 : 2.2
  swimmer.vx = ease(swimmer.vx, wantX, grip, dt)
  swimmer.vy = ease(swimmer.vy, wantY, grip, dt)

  // Friends give each other, and a bubble coming in, room. Not when saying hello.
  const other = world.swimmers[1 - slot]
  if (other && swimmer.mood !== 'visit' && swimmer.mood !== 'dart') {
    const apartX = swimmer.x - other.x
    const apartY = swimmer.y - other.y
    const overlap = 1 - Math.max(Math.abs(apartX) / (swimmer.halfWidth + other.halfWidth), Math.abs(apartY) / (swimmer.halfHeight + other.halfHeight))
    if (overlap > 0) {
      swimmer.vy += (apartY > 0 || (apartY === 0 && slot === 1) ? 1 : -1) * overlap * cruise * 9 * dt
      swimmer.vx += (apartX > 0 ? 1 : -1) * overlap * cruise * 4 * dt
    }
  }
  if (behind > 0.5) {
    // Outside its room only the sea itself is in the way. But however fast the window goes, most of the drawing stays in it.
    const { halfWidth, halfHeight } = swimmer
    const [slackX, slackY] = [halfWidth * 0.7, halfHeight * 0.7]
    const [sideX, sideY] = [Math.min(halfWidth + 6, width / 2) - slackX, Math.min(halfHeight + 10, height / 2) - slackY]
    const swumX = clamp(swimmer.x + swimmer.vx * dt, swimmer.shore, seaWidth - halfWidth)
    // Held to the window, not to its room: that can end far away all at once, where the window sinks past a shelf.
    const x = clamp(swumX, world.left + sideX, world.left + width - sideX)
    // Swept along, it swims that way.
    if (x !== swumX && dt > 0) swimmer.vx = clamp((x - swimmer.x) / dt, -cruise * 4, cruise * 4)
    swimmer.x = x
    const reachUp = surfaceAt + halfHeight + 18
    const y = clamp(swimmer.y + swimmer.vy * dt, world.top + sideY, world.top + height - sideY)
    swimmer.y = clamp(y, reachUp, Math.max(reachUp, groundUnder(x, halfWidth) + 14 - halfHeight))
  } else {
    swimmer.x = clamp(swimmer.x + swimmer.vx * dt, before.left, before.right)
    const room = roomFor(world, swimmer)
    swimmer.y = clamp(swimmer.y + swimmer.vy * dt, room.top, room.bottom)
  }

  const pace = Math.min(2.4, Math.hypot(swimmer.vx, swimmer.vy) / cruise)
  if (look !== 0) swimmer.heading = look
  else if (Math.abs(swimmer.vx) > cruise * 0.16) swimmer.heading = swimmer.vx > 0 ? 1 : -1
  swimmer.flip = turns(swimmer) ? ease(swimmer.flip, swimmer.heading * swimmer.facing, 6.5, dt) : 1

  const climb = Math.atan2(swimmer.vy, Math.abs(swimmer.vx) + cruise * 0.35)
  const lean = turns(swimmer) ? clamp(climb * 0.62, -0.42, 0.42) * swimmer.heading
    : clamp(swimmer.vx / cruise * 0.13, -0.24, 0.24) + Math.sin(time * 1.1 + swimmer.seed) * 0.06
  swimmer.tilt = ease(swimmer.tilt, lean, 4, dt)
  swimmer.spin = ease(swimmer.spin, 0, 4.2, dt)

  swimmer.stretchSpeed += (-150 * swimmer.stretch - 8.5 * swimmer.stretchSpeed) * dt
  if (swimmer.motion === 'pulse') swimmer.stretchSpeed += Math.sin(time * 3.4 + swimmer.seed) * 9 * dt
  swimmer.stretch = clamp(swimmer.stretch + swimmer.stretchSpeed * dt, shortest, longest)

  swimmer.beat += dt * (2.6 + 5.4 * pace)
  swimmer.bend = ease(swimmer.bend, 0.4 + 0.6 * Math.min(1.7, pace), 5, dt)

  const trail = swimmer.heading * (swimmer.halfWidth + 16)
  swimmer.tagX = ease(swimmer.tagX, swimmer.x - trail, 2.6, dt)
  swimmer.tagY = ease(swimmer.tagY, swimmer.y + Math.sin(time * 2.3) * 6 + swimmer.halfHeight * 0.3, 2.6, dt)

  const arrived = swimmer.mood === 'roam' && distance < cruise * 0.22
  if (arrived || swimmer.moodFor >= swimmer.moodLength) nextMood(world, swimmer, slot)
}

export function stepWorld(world: World, elapsed: number) {
  'worklet'
  // Coming back from a pause is one short step, not a jump.
  const dt = clamp(elapsed, 0, 1 / 20)
  world.time += dt
  stepWindow(world, world.time, dt)
  const [first, second] = world.swimmers
  if (first && second && world.time > world.nextPlay && first.mood === 'roam' && second.mood === 'roam') visit(world)
  for (let slot = 0; slot < world.swimmers.length; slot += 1) stepSwimmer(world, slot, dt)
}
