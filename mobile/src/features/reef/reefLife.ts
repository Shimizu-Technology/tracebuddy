import type { Creature, CreatureMotion } from './reefCreature'

/**
 * The reef's life, as plain numbers. Every function here runs on the UI thread once a frame and changes the world in place,
 * so a frame allocates nothing. A UI-thread function only knows the functions above it. Distances are points in the scene, times are seconds, angles are radians.
 */
export type Mood =
  | 'held' // waiting in its bubble, in the preview
  | 'arrive' // rising in its bubble
  | 'wake' // the bubble just popped
  | 'roam' | 'rest' | 'dart' | 'called' | 'visit'

export type Swimmer = {
  /** Which drawing this is, so it can carry on where it was. */
  who: string
  motion: CreatureMotion
  facing: number
  /** Half the drawing's size on screen. */
  halfWidth: number; halfHeight: number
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

export type World = {
  time: number
  width: number; height: number
  seed: number
  swimmers: (Swimmer | null)[]
  /** The last tap on open water. */
  callAt: number; callX: number; callY: number
  nextPlay: number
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

/** The swimming room: the drawing stays whole at the sides, below the surface and above the sand. A somersault needs more. */
export function roomFor(world: World, swimmer: Swimmer) {
  'worklet'
  const { width, height } = world
  const { halfWidth, halfHeight } = swimmer
  const reach = Math.abs(swimmer.spin) > 0.02 ? turningReach(swimmer) : 0
  const side = Math.max(halfWidth + 6, reach)
  return {
    left: Math.min(side, width / 2), right: Math.max(width - side, width / 2),
    top: Math.min(Math.max(halfHeight + 10, reach), height / 2), bottom: Math.max(Math.min(height * 0.9 - halfHeight, height - reach), height / 2),
  }
}

function aim(world: World, swimmer: Swimmer, x: number, y: number) {
  'worklet'
  const room = roomFor(world, swimmer)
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
  const x = mood === 'held' ? world.width / 2 : world.width * (slot === 0 ? 0.3 : 0.7)
  const y = mood === 'held' ? world.height * 0.5 : mood === 'arrive' ? world.height + size.height : world.height * (slot === 0 ? 0.4 : 0.54)
  return {
    who, motion: creature.motion, facing: creature.facing, halfWidth: size.width / 2, halfHeight: size.height / 2,
    x, y, vx: 0, vy: 0, targetX: x, targetY: y, heading: creature.facing, flip: 1, tilt: 0, spin: 0, stretch: 0, stretchSpeed: 0,
    beat: slot * 2, bend: 0, mood, moodFor: 0, moodLength: mood === 'arrive' ? arriveSeconds : mood === 'roam' ? 0.6 + slot * 0.8 : Infinity,
    burstAt: never, burstX: x, burstY: y, tagX: x, tagY: y, seed: slot * 2.4 + 1,
  }
}

export function createWorld(width: number, height: number, swimmers: World['swimmers'], seed: number): World {
  return { time: 0, width, height, seed: 1 + Math.floor(Math.abs(seed)) % 2147483645, swimmers, callAt: never, callX: 0, callY: 0, nextPlay: 11 }
}

/** The reef as it is now, with swimmers of its own. */
export function copyWorld(world: World): World {
  'worklet'
  return { ...world, swimmers: world.swimmers.map((swimmer) => swimmer && { ...swimmer }) }
}

/** The reef carries on from how it was left: the same moment, and the same last call with its ripple. `placeSwimmer` brings back who was there. */
export function resumeWorld(world: World, last: World) {
  'worklet'
  world.time = last.time
  world.nextPlay = last.nextPlay
  world.callAt = last.callAt
  world.callX = last.callX
  world.callY = last.callY
}

/** The window changed: everything keeps its share of the scene. */
export function resizeWorld(world: World, width: number, height: number) {
  'worklet'
  const across = width / world.width
  const down = height / world.height
  world.width = width
  world.height = height
  world.callX *= across
  world.callY *= down
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer) continue
    swimmer.x *= across
    swimmer.targetX *= across
    swimmer.burstX *= across
    swimmer.tagX *= across
    swimmer.y *= down
    swimmer.targetY *= down
    swimmer.burstY *= down
    swimmer.tagY *= down
  }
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
    if (!isBubbled(same)) {
      const room = roomFor(world, same)
      same.x = clamp(same.x, room.left, room.right)
      same.y = clamp(same.y, room.top, room.bottom)
      aim(world, same, same.targetX, same.targetY)
    }
  }
  world.swimmers[slot] = same ?? next
}

function turns(swimmer: Swimmer) {
  'worklet'
  return swimmer.motion === 'swim' || swimmer.motion === 'paddle'
}

/** Calls everyone who is swimming to `x, y`. They stop beside it, not on it, so nobody hides what was tapped. */
export function callOver(world: World, x: number, y: number) {
  'worklet'
  world.callAt = world.time
  world.callX = x
  world.callY = y
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer || isBubbled(swimmer) || swimmer.mood === 'wake') continue
    const other = world.swimmers[1 - slot]
    const side = other ? (swimmer.x < other.x || (swimmer.x === other.x && slot === 0) ? -1 : 1) : swimmer.x < x ? -1 : 1
    aim(world, swimmer, x + side * swimmer.halfWidth * 0.95, y)
    become(swimmer, 'called', calledSeconds + slot * 0.4)
  }
}

/** Which drawing is under a tap, the nearest one first. -1 for open water. */
export function swimmerAt(world: World, x: number, y: number) {
  'worklet'
  let found = -1
  let nearest = Infinity
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    if (!swimmer) continue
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
    if (swimmer.y < world.height * 0.8) pop(world, swimmer)
    return
  }
  burst(world, swimmer)
  swimmer.stretchSpeed = -7
  const reach = turningReach(swimmer)
  const canTurn = Math.min(swimmer.x, world.width - swimmer.x, swimmer.y, world.height - swimmer.y) >= reach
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
    const middleX = swimmer.mood === 'held' ? width / 2 : width * (slot === 0 ? 0.36 : 0.66)
    const middleY = height * (swimmer.mood === 'held' ? 0.5 : 0.46)
    const rise = swimmer.mood === 'held' ? 1 : 1 - Math.pow(1 - clamp(swimmer.moodFor / 1.7, 0, 1), 3)
    swimmer.x = middleX + sway
    swimmer.y = middleY + (1 - rise) * (height * 0.54 + swimmer.halfHeight * 1.5) + Math.sin(time * 2.1) * 4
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

  const distance = Math.hypot(swimmer.targetX - swimmer.x, swimmer.targetY - swimmer.y)
  const arriving = Math.min(1, distance / (cruise * 0.7))
  const wantX = distance > 1 ? (swimmer.targetX - swimmer.x) / distance * speed * arriving : 0
  const wantY = distance > 1 ? (swimmer.targetY - swimmer.y) / distance * speed * arriving : 0
  const grip = swimmer.mood === 'dart' ? 7 : 2.2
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
  const room = roomFor(world, swimmer)
  swimmer.x = clamp(swimmer.x + swimmer.vx * dt, room.left, room.right)
  swimmer.y = clamp(swimmer.y + swimmer.vy * dt, room.top, room.bottom)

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

  const behind = swimmer.heading * (swimmer.halfWidth + 16)
  swimmer.tagX = ease(swimmer.tagX, swimmer.x - behind, 2.6, dt)
  swimmer.tagY = ease(swimmer.tagY, swimmer.y + Math.sin(time * 2.3) * 6 + swimmer.halfHeight * 0.3, 2.6, dt)

  const arrived = swimmer.mood === 'roam' && distance < cruise * 0.22
  if (arrived || swimmer.moodFor >= swimmer.moodLength) nextMood(world, swimmer, slot)
}

export function stepWorld(world: World, elapsed: number) {
  'worklet'
  // Coming back from a pause is one short step, not a jump.
  const dt = clamp(elapsed, 0, 1 / 20)
  world.time += dt
  const [first, second] = world.swimmers
  if (first && second && world.time > world.nextPlay && first.mood === 'roam' && second.mood === 'roam') visit(world)
  for (let slot = 0; slot < world.swimmers.length; slot += 1) stepSwimmer(world, slot, dt)
}
