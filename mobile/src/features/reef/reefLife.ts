import type { Creature, CreatureMotion } from './reefCreature'
import { createWindow, critterAt, critters, farthestFor, groundAt, seaWidth, settleWindow, stepWindow, stopWindow, surfaceAt, tourAfter } from './reefWorld'
import type { Window } from './reefWorld'

/**
 * The reef's life, as plain numbers. Every function here runs on the UI thread once a frame and changes the world in place,
 * so a frame allocates nothing. A UI-thread function only knows the functions above it. Distances are sea units (see reefWorld),
 * times are seconds and angles are radians.
 */
export type Mood =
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
  /** Where in the sea it lives. It goes about there by itself. */
  homeX: number; homeY: number
  /** It goes wherever the window goes, so there is always someone to see. `inside`: it has caught up, and stays in the window. */
  along: boolean; inside: boolean
  /** When the child last sent or tapped it. The last ones come along first. */
  fondAt: number
  /** The nearest other drawing, or the one it is saying hello to. -1 for nobody. */
  friend: number
  /** Of two saying hello, the one that swims over. */
  goes: boolean
  /** Which side of the window its bubble comes up on: 0 left, 1 right. */
  seat: number
  /** Time it has not moved for yet. Out of sight, a drawing moves every few frames. */
  owed: number
  /** The finish stamp trails behind in its own bubble. */
  tagX: number; tagY: number
  seed: number
}

/** The sea, all the drawings that live in it, and the window a child sees it through. */
export type World = Window & {
  time: number
  seed: number
  swimmers: Swimmer[]
  /** The last tap on open water. */
  callAt: number; callX: number; callY: number
  nextPlay: number
  /** When to see again who comes along with the window. */
  nextLook: number
  frame: number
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
/** How far from home a drawing goes by itself. */
const roaming = 700
/** Where those who come along with the window start, as shares of it. */
const spotX = [0.3, 0.7, 0.5, 0.18, 0.84]
const spotY = [0.4, 0.54, 0.24, 0.66, 0.3]
/** At most this many come to a tap. */
const mostCalled = 6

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
  return swimmer.mood === 'arrive'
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

/** The pace of a drawing that is in no hurry. It is the same in the sea however far away the window looks from. */
function cruiseIn(world: World) {
  'worklet'
  return Math.max(34, world.nearWidth * 0.125)
}

/**
 * The swimming room for a drawing at `x`: below the surface and above the sand, and whole inside the window if it comes along
 * with it, or else around its home. A somersault needs more. Where that is only shallow water, it is the nearest water deep enough.
 */
export function roomFor(world: World, swimmer: Swimmer, x = swimmer.x) {
  'worklet'
  const { halfWidth, halfHeight, along } = swimmer
  const from = along ? world.left : clamp(swimmer.homeX - roaming, 0, seaWidth - 2 * roaming)
  const width = along ? world.width : 2 * roaming
  const above = along ? world.top : 0
  const height = along ? world.height : 9999
  const reach = Math.abs(swimmer.spin) > 0.02 ? turningReach(swimmer) : 0
  const side = Math.min(Math.max(halfWidth + 6, reach), width / 2)
  let left = Math.max(from + side, swimmer.shore)
  const right = Math.max(from + width - side, left)
  const tall = Math.max(halfHeight + 10, reach)
  // On a slope, only where the window shows enough water above the sand.
  while (left < right && groundUnder(left, halfWidth) - Math.max(above, surfaceAt) < tall * 2 + 34) left = Math.min(left + 24, right)
  const under = groundUnder(clamp(x, left, right), halfWidth)
  const top = Math.max(above + Math.min(tall, height / 2), surfaceAt + tall + 8)
  const bottom = Math.min(above + height - Math.min(tall, height / 2), under + 14 - Math.max(halfHeight, reach))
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

function wander(world: World, swimmer: Swimmer) {
  'worklet'
  const { left, right, top, bottom } = roomFor(world, swimmer)
  // Mostly long crossings, so there is time to watch it swim, with a different depth each time.
  const across = (swimmer.x - left) / Math.max(1, right - left)
  let bestX = swimmer.x
  let bestY = swimmer.y
  let best = -1
  // Of a few places to go, the one with the most open water around it, now and where the others are going.
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const share = random(world) * 0.42
    const x = left + (right - left) * (across > 0.5 ? share : 1 - share)
    const y = top + (bottom - top) * random(world)
    let open = 9999 + random(world)
    for (const other of world.swimmers) {
      if (other === swimmer) continue
      open = Math.min(open, Math.hypot(x - other.x, (y - other.y) * 1.6), Math.hypot(x - other.targetX, (y - other.targetY) * 1.6))
    }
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

/** The nearest other drawing, or -1. */
function nearestTo(world: World, slot: number) {
  'worklet'
  const { x, y } = world.swimmers[slot]
  let found = -1
  let nearest = Infinity
  for (let index = 0; index < world.swimmers.length; index += 1) {
    if (index === slot) continue
    const other = world.swimmers[index]
    const distance = Math.hypot(other.x - x, (other.y - y) * 1.6)
    if (distance >= nearest) continue
    nearest = distance
    found = index
  }
  return found
}

/** One swims over to say hello to another. */
function visit(goer: Swimmer, host: Swimmer, goerSlot: number, hostSlot: number) {
  'worklet'
  goer.friend = hostSlot
  goer.goes = true
  host.friend = goerSlot
  host.goes = false
  become(goer, 'visit', visitSeconds)
  become(host, 'visit', visitSeconds)
}

/** Now and then two that are near each other say hello, one of them in the window if there is one. */
function play(world: World) {
  'worklet'
  const count = world.swimmers.length
  const start = Math.floor(random(world) * count)
  for (let seen = 1; seen >= 0; seen -= 1) for (let step = 0; step < count; step += 1) {
    const slot = (start + step) % count
    const host = world.swimmers[slot]
    if (host.mood !== 'roam' || host.friend < 0) continue
    if (seen && (host.x < world.left || host.x > world.left + world.width)) continue
    const goer = world.swimmers[host.friend]
    if (goer.mood !== 'roam') continue
    const room = roomFor(world, goer)
    if (host.x < room.left - goer.halfWidth || host.x > room.right + goer.halfWidth) continue
    // The more there are, the sooner the next hello.
    world.nextPlay = world.time + (15 + random(world) * 9) / Math.max(1, Math.sqrt(count / 3))
    visit(goer, host, host.friend, slot)
    return
  }
  world.nextPlay = world.time + 1
}

export type Start = 'arrive' | 'roam'

/** A drawing that isn't in the sea yet. `castWorld` finds its place, because only the UI thread knows where the window is. */
export function createSwimmer(who: string, creature: Creature, size: { width: number; height: number }, mood: Start): Swimmer {
  return {
    who, motion: creature.motion, facing: creature.facing, halfWidth: size.width / 2, halfHeight: size.height / 2,
    shore: shoreFor(size.width / 2, size.height / 2),
    x: 0, y: 0, vx: 0, vy: 0, targetX: 0, targetY: 0, heading: creature.facing, flip: 1, tilt: 0, spin: 0, stretch: 0, stretchSpeed: 0,
    beat: 0, bend: 0, mood, moodFor: 0, moodLength: mood === 'arrive' ? arriveSeconds : 0.6,
    burstAt: never, burstX: 0, burstY: 0, homeX: 0, homeY: 0, along: false, inside: false, fondAt: never, friend: -1, goes: false, seat: 0, owed: 0,
    tagX: 0, tagY: 0, seed: 1,
  }
}

/** `width` and `height`: the window's size up close. */
export function createWorld(width: number, height: number, seed: number): World {
  return {
    ...createWindow(width, height), time: 0, seed: 1 + Math.floor(Math.abs(seed)) % 2147483645, swimmers: [],
    callAt: never, callX: 0, callY: 0, nextPlay: 11, nextLook: 0, frame: 0, pokes: critters.map(() => never),
  }
}

/** The reef as it is now, with swimmers of its own. */
export function copyWorld(world: World): World {
  'worklet'
  return { ...world, pokes: [...world.pokes], swimmers: world.swimmers.map((swimmer) => ({ ...swimmer })) }
}

/** The reef carries on from how it was left: the same moment, the same part of the sea, and the same last call with its ripple. `castWorld` brings back who was there. */
export function resumeWorld(world: World, last: World) {
  'worklet'
  world.time = last.time
  world.nextPlay = last.nextPlay
  world.callAt = last.callAt
  world.callX = last.callX
  world.callY = last.callY
  world.zoom = last.zoom
  world.zoomTo = last.zoomTo
  world.left = last.left + (last.width - world.nearWidth * last.zoom) / 2
  world.level = last.level
  world.lean = last.lean
  world.tourAt = Math.max(last.tourAt, last.time + 5)
  world.tourStep = last.tourStep
  world.pokes = [...last.pokes]
  settleWindow(world)
}

/**
 * The window has another size up close: it still looks at the same part of the sea, from as far. Those who come along keep their
 * share of the window, and everyone else stays where they are.
 */
export function resizeWorld(world: World, nearWidth: number, nearHeight: number) {
  'worklet'
  const { left, top, width, height } = world
  world.nearWidth = nearWidth
  world.nearHeight = nearHeight
  world.left += (width - nearWidth * world.zoom) / 2
  settleWindow(world)
  const across = world.width / width
  const down = world.height / height
  const acrossTo = (x: number) => world.left + (x - left) * across
  const downTo = (y: number) => world.top + (y - top) * down
  world.callX = acrossTo(world.callX)
  world.callY = downTo(world.callY)
  for (const swimmer of world.swimmers) {
    if (!swimmer.along || !swimmer.inside) continue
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

/** How many drawings come along with the window: two up close, and more to fill a wide sea. */
export function companyFor(world: Pick<World, 'zoom' | 'zoomTo' | 'nearWidth' | 'nearHeight'>) {
  'worklet'
  return Math.round(2 + 3 * ((world.zoomTo || world.zoom) - 1) / (farthestFor(world) - 1))
}

/** The home with the most open water around it, among everyone's homes so far. */
function findHome(world: World, swimmer: Swimmer, others: readonly Swimmer[]) {
  'worklet'
  const middle = world.left + world.width / 2
  let best = Infinity
  for (let step = 0; step < 14; step += 1) {
    const x = clamp(560 + step * 380 + (random(world) - 0.5) * 380, swimmer.shore, seaWidth - swimmer.halfWidth - 20)
    // The nearer to where the child looks, a little better.
    let crowd = Math.abs(x - middle) / 60000
    for (const other of others) crowd += 1 / (1 + Math.pow((other.homeX - x) / 420, 2))
    if (crowd >= best) continue
    best = crowd
    swimmer.homeX = x
  }
  const { top, bottom } = roomFor(world, swimmer, swimmer.homeX)
  let open = -1
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const y = top + (bottom - top) * random(world)
    let near = Infinity
    for (const other of others) near = Math.min(near, Math.hypot(other.homeX - swimmer.homeX, other.homeY - y))
    if (near <= open) continue
    open = near
    swimmer.homeY = y
  }
}

function settleAt(world: World, swimmer: Swimmer, x: number, y: number) {
  'worklet'
  const room = roomFor(world, swimmer, x)
  swimmer.x = clamp(x, room.left, room.right)
  const { top, bottom } = roomFor(world, swimmer)
  swimmer.y = clamp(y, top, bottom)
  swimmer.targetX = swimmer.x
  swimmer.targetY = swimmer.y
  swimmer.burstX = swimmer.x
  swimmer.burstY = swimmer.y
  hangTag(swimmer)
}

/**
 * Puts everyone in the sea. The same drawing carries on from where it was: `again` when it is already in this world at the same
 * start, and `before` for the reef as it was left. Anyone else starts fresh: a new friend in a bubble in front of the child,
 * the first few in the window, and the rest at home.
 */
export function castWorld(world: World, cast: Swimmer[], again: boolean[], before: World | null) {
  'worklet'
  const here = world.swimmers
  const next: Swimmer[] = []
  const fresh: Swimmer[] = []
  let company = 0
  for (let slot = 0; slot < cast.length; slot += 1) {
    const now = cast[slot]
    const known = (again[slot] && here.find(({ who }) => who === now.who))
      || (now.mood === 'roam' && before && before.swimmers.find(({ who }) => who === now.who)) || null
    if (!known) {
      next.push(now)
      fresh.push(now)
      continue
    }
    const isHere = again[slot] && here.includes(known)
    const same = isHere ? known : { ...known }
    // Two in the middle of a hello go on with it, if both are still here.
    const friend = same.mood === 'visit' ? (isHere ? here : before!.swimmers)[same.friend]?.who : undefined
    same.friend = friend === undefined ? -1 : cast.findIndex(({ who }) => who === friend)
    same.motion = now.motion
    same.facing = now.facing
    same.halfWidth = now.halfWidth
    same.halfHeight = now.halfHeight
    same.shore = now.shore
    // It comes back in its bubble while another one is already here: to the other side.
    const met = !isHere && isBubbled(same) ? here.find((other) => isBubbled(other)) : undefined
    if (met) same.seat = 1 - met.seat
    next.push(same)
    if (same.along) company += 1
  }
  const settled = next.filter((swimmer) => !fresh.includes(swimmer))
  // Later than any before it, also when Reduce Motion holds the clock.
  let newest = world.time
  for (const { fondAt } of before ? [...next, ...before.swimmers] : next) newest = Math.max(newest, fondAt + 0.001)
  // The newest are the last ones, and they get to be in the window.
  for (let index = fresh.length - 1; index >= 0; index -= 1) {
    const swimmer = fresh[index]
    findHome(world, swimmer, settled)
    settled.push(swimmer)
    swimmer.seed = (settled.length % 7) * 2.4 + 1
    swimmer.beat = settled.length * 2
    swimmer.moodLength += swimmer.mood === 'roam' ? (settled.length % 5) * 0.8 : 0
    swimmer.along = swimmer.mood === 'arrive' || company < companyFor(world)
    swimmer.inside = swimmer.along
    if (swimmer.mood === 'arrive') {
      // Everyone stays to meet the new friend, up close.
      swimmer.fondAt = newest
      const taken = settled.filter((other) => other !== swimmer && isBubbled(other))
      swimmer.seat = taken.length ? 1 - taken[taken.length - 1].seat : company % 2
      swimmer.x = world.left + world.nearWidth / 2
      swimmer.y = 99999
      world.going = 'nowhere'
      world.slide = 0
      world.lift = 0
      world.zoomTo = world.zoom > 1 ? 1 : 0
      world.tourAt = Math.max(world.tourAt, world.time + tourAfter)
    } else if (swimmer.along) {
      const spot = company % spotX.length
      settleAt(world, swimmer, world.left + world.width * spotX[spot], world.top + world.height * spotY[spot])
    } else settleAt(world, swimmer, swimmer.homeX, swimmer.homeY)
    if (swimmer.along) company += 1
  }
  world.swimmers = next
  for (let slot = 0; slot < next.length; slot += 1) {
    const swimmer = next[slot]
    if (swimmer.mood === 'visit' && swimmer.friend < 0) become(swimmer, 'roam', 2)
    if (swimmer.mood !== 'visit') swimmer.friend = nearestTo(world, slot)
    if (isBubbled(swimmer)) continue
    // One that has another size now still fits between the surface and the sand.
    const { halfWidth, halfHeight } = swimmer
    swimmer.x = clamp(swimmer.x, swimmer.shore, seaWidth - halfWidth)
    swimmer.y = clamp(swimmer.y, surfaceAt + halfHeight + 18, groundUnder(swimmer.x, halfWidth) + 14 - halfHeight)
    if (swimmer.along && !swimmer.inside) continue
    const room = roomFor(world, swimmer)
    if (swimmer.along) {
      swimmer.x = clamp(swimmer.x, room.left, room.right)
      swimmer.y = clamp(swimmer.y, room.top, room.bottom)
    }
    aim(world, swimmer, swimmer.targetX, swimmer.targetY)
  }
}

/** Two drawings that would lie on each other go to either side of the room they have. */
function spread(world: World, first: Swimmer, second: Swimmer) {
  'worklet'
  if (Math.abs(first.x - second.x) >= first.halfWidth + second.halfWidth || Math.abs(first.y - second.y) >= first.halfHeight + second.halfHeight) return
  first.x = roomFor(world, first).left
  second.x = roomFor(world, second).right
  const [here, there] = [roomFor(world, first), roomFor(world, second)]
  first.y = clamp(first.y, here.top, here.bottom)
  second.y = clamp(second.y, there.top, there.bottom)
}

/** How far the middle of the window is. */
function fromWindow(world: World, swimmer: Swimmer) {
  'worklet'
  return Math.abs(swimmer.x - world.left - world.width / 2)
}

/**
 * Sees who comes along with the window: enough drawings that it is never empty, the ones the child touched last and then the
 * nearest. The others go back to their own part of the sea. Nobody jumps: whoever joins swims in from the side.
 */
export function choose(world: World) {
  'worklet'
  const want = Math.min(companyFor(world), world.swimmers.length)
  let company = 0
  for (const swimmer of world.swimmers) if (swimmer.along) company += 1
  while (company !== want) {
    const joins = company < want
    let pick: Swimmer | null = null
    for (const swimmer of world.swimmers) {
      if (swimmer.along === joins || isBubbled(swimmer)) continue
      if (!pick) pick = swimmer
      else if (joins ? fromWindow(world, swimmer) < fromWindow(world, pick)
        : swimmer.fondAt < pick.fondAt || (swimmer.fondAt === pick.fondAt && fromWindow(world, swimmer) > fromWindow(world, pick))) pick = swimmer
    }
    if (!pick) return
    pick.along = joins
    pick.inside = false
    company += joins ? 1 : -1
  }
}

/** Whether all of a drawing is in the window. */
function isWhole(world: World, { x, y, halfWidth, halfHeight }: Swimmer) {
  'worklet'
  return x - halfWidth >= world.left && x + halfWidth <= world.left + world.width
    && y - halfHeight >= world.top && y + halfHeight <= world.top + world.height
}

/**
 * With Reduce Motion nobody swims after the window. Everyone is still at home, and when too few live where the child looks, the
 * nearest are simply there. So is the one the child sent or tapped last. Nothing stops halfway: no bubble, somersault or ripple is left standing.
 */
export function gather(world: World) {
  'worklet'
  const { swimmers } = world
  stopWindow(world)
  world.callAt = never
  for (let index = 0; index < world.pokes.length; index += 1) world.pokes[index] = never
  const want = Math.min(companyFor(world), swimmers.length)
  const isAll = swimmers.length <= want
  let company = 0
  let dearest: Swimmer | null = null
  for (const swimmer of swimmers) {
    if (swimmer.fondAt > never && (!dearest || swimmer.fondAt > dearest.fondAt)) dearest = swimmer
    swimmer.along = false
    swimmer.inside = false
    if (swimmer.mood !== 'roam') become(swimmer, 'roam', 2)
    swimmer.burstAt = never
    swimmer.vx = 0
    swimmer.vy = 0
    swimmer.tilt = 0
    swimmer.spin = 0
    swimmer.stretch = 0
    swimmer.stretchSpeed = 0
    swimmer.flip = swimmer.flip < 0 ? -1 : 1
    settleAt(world, swimmer, swimmer.homeX, swimmer.homeY)
    // Whole in the window, or it doesn't count.
    if (!isAll && isWhole(world, swimmer)) company += 1
  }
  const natives = company
  const isMissed = dearest && !isAll && !isWhole(world, dearest)
  while (company < want || (isMissed && dearest && !dearest.along)) {
    let pick: Swimmer | null = isMissed && dearest && !dearest.along ? dearest : null
    if (!pick) for (const swimmer of swimmers) {
      if (swimmer.along || (!isAll && isWhole(world, swimmer))) continue
      if (!pick || (!isAll && fromWindow(world, swimmer) < fromWindow(world, pick))) pick = swimmer
    }
    if (!pick) break
    pick.along = true
    pick.inside = true
    // The spot with the most room between it and whoever is there.
    let [best, open] = [company, -1]
    if (!isAll) for (let spot = 0; spot < spotX.length; spot += 1) {
      const [x, y] = [world.left + world.width * spotX[spot], world.top + world.height * spotY[spot]]
      let near = Infinity
      for (const other of swimmers) if (other !== pick) near = Math.min(near, Math.hypot(other.x - x, other.y - y))
      if (near > open) [best, open] = [spot, near]
    }
    settleAt(world, pick, world.left + world.width * spotX[best], world.top + world.height * spotY[best])
    company += 1
  }
  if (natives === 0 && company === 2) {
    const [first, second] = swimmers.filter(({ along }) => along)
    spread(world, first, second)
    settleAt(world, first, first.x, first.y)
    settleAt(world, second, second.x, second.y)
  }
}

function turns(swimmer: Swimmer) {
  'worklet'
  return swimmer.motion === 'swim' || swimmer.motion === 'paddle'
}

/**
 * Calls the nearest drawings the child can see to `x, y`. They stop beside it, not on it, so nobody hides what was tapped.
 * `reach`: how big it is.
 */
export function callOver(world: World, x: number, y: number, reach = 0) {
  'worklet'
  world.callAt = world.time
  world.callX = x
  world.callY = y
  const called = world.swimmers.filter((swimmer) => !isBubbled(swimmer) && swimmer.mood !== 'wake'
    && (swimmer.inside || fromWindow(world, swimmer) < world.width / 2))
    .sort((first, second) => Math.hypot(first.x - x, first.y - y) - Math.hypot(second.x - x, second.y - y)).slice(0, mostCalled)
    .sort((first, second) => first.x - second.x)
  for (let index = 0; index < called.length; index += 1) {
    const swimmer = called[index]
    // Half of them on either side, in the order they come from.
    const middle = (called.length - 1) / 2
    const side = index < middle ? -1 : index > middle ? 1 : swimmer.x < x ? -1 : 1
    const rank = Math.max(0, Math.ceil(Math.abs(index - middle)) - 1)
    const lift = rank === 0 ? 0 : (rank % 2 === 0 ? 1 : -1) * swimmer.halfHeight * 1.3
    aim(world, swimmer, x + side * (reach + swimmer.halfWidth * (0.95 + rank * 1.3)), y - reach * 0.6 + lift)
    if (reach && Math.abs(swimmer.targetX - x) < reach * 0.6 + swimmer.halfWidth) {
      // No room on that side: look from above.
      aim(world, swimmer, x - side * swimmer.halfWidth * 0.4, y - reach * 1.2 - swimmer.halfHeight * (called.length > 1 ? 1 + index * 2 : 1))
    }
    become(swimmer, 'called', calledSeconds + index * 0.4)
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

/** Whether any of a drawing can be seen, or of its shadow on the sand below it. `reach`: how far it is painted around its middle. */
export function isInSight(world: Pick<World, 'left' | 'top' | 'width' | 'height'>, { x, y }: Pick<Swimmer, 'x' | 'y'>, reach: number) {
  'worklet'
  return x >= world.left - reach && x <= world.left + world.width + reach && y <= world.top + world.height + reach
}

/** Which drawing is under a tap, the nearest one first. -1 for open water. */
export function swimmerAt(world: World, x: number, y: number) {
  'worklet'
  let found = -1
  let nearest = Infinity
  // A small drawing still has a child-sized target, also from afar.
  const least = 36 * world.zoom
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    // A bubble that is still growing can't be popped yet, so a tap there is for what is behind it.
    if (grownBy(swimmer) < 1) continue
    const distance = Math.max(Math.abs(x - swimmer.x) / Math.max(least, swimmer.halfWidth), Math.abs(y - swimmer.y) / Math.max(least, swimmer.halfHeight))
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
  if (!swimmer || swimmer.mood === 'wake') return
  if (swimmer.mood === 'arrive') {
    // Not before the child can see it.
    if (grownBy(swimmer) === 1 && swimmer.y < world.top + world.height * 0.8) pop(world, swimmer)
    return
  }
  burst(world, swimmer)
  swimmer.stretchSpeed = -7
  // The child likes this one, so it comes along from now on.
  swimmer.fondAt = world.time
  if (!swimmer.along) {
    swimmer.along = true
    swimmer.inside = false
  }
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
    // The nearest one comes over to say hello.
    const near = nearestTo(world, slot)
    const friend = near < 0 ? null : world.swimmers[near]
    if (friend && !isBubbled(friend) && friend.mood !== 'wake' && Math.abs(friend.x - swimmer.x) < world.width) {
      world.nextPlay = world.time + 15 + random(world) * 9
      return visit(friend, swimmer, near, slot)
    }
    return wander(world, swimmer)
  }
  if (swimmer.mood === 'visit') burst(world, swimmer)
  if (swimmer.mood === 'roam' && random(world) < 0.3) return become(swimmer, 'rest', 1 + random(world) * 1.4)
  wander(world, swimmer)
}

function stepSwimmer(world: World, slot: number, dt: number) {
  'worklet'
  const swimmer = world.swimmers[slot]
  const { time, width, height } = world
  const cruise = cruiseIn(world)
  swimmer.moodFor += dt

  if (isBubbled(swimmer)) {
    const sway = Math.sin(time * 1.5 + swimmer.seat) * 9
    // It sways a little, and still pops inside the room.
    const room = roomFor(world, swimmer, world.left + width * (swimmer.seat === 0 ? 0.36 : 0.66))
    const middleX = clamp(world.left + width * (swimmer.seat === 0 ? 0.36 : 0.66), room.left + 10, room.right - 10)
    const radius = bubbleRadius(swimmer)
    const here = roomFor(world, swimmer, middleX + sway)
    const middleY = clamp(world.top + height * 0.46, here.top + 5, Math.min(here.bottom - 5, bubbleRest(middleX + sway, radius)))
    // Out of the sand, or from below when the window doesn't show the sand. It rests on the sand until it rises, and never shows through it.
    const start = Math.min(groundAt(middleX + sway), world.top + height + radius)
    const lowest = Math.max(here.top + 5, bubbleRest(middleX + sway, radius * grownBy(swimmer)) + 4)
    const rise = 1 - Math.pow(1 - clamp(swimmer.moodFor / 1.7, 0, 1), 3)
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

  const other = swimmer.friend < 0 ? null : world.swimmers[swimmer.friend]
  let speed = 0
  let look = 0
  const dx = swimmer.targetX - swimmer.x
  const dy = swimmer.targetY - swimmer.y
  if (swimmer.mood === 'visit') {
    if (other) {
      if (swimmer.goes) {
        const side = swimmer.x < other.x ? -1 : 1
        aim(world, swimmer, other.x + side * (other.halfWidth + swimmer.halfWidth) * 0.86, other.y)
        speed = cruise * 2
      }
      look = other.x > swimmer.x ? 1 : -1
      // A nod each, one after the other.
      if (Math.abs(other.x - swimmer.x) < (other.halfWidth + swimmer.halfWidth) * 1.15) {
        swimmer.stretchSpeed += Math.sin(time * 7 + (swimmer.goes ? 0 : Math.PI)) * 16 * dt
      }
    }
  } else if (swimmer.mood === 'roam') {
    // Kick and glide, instead of one steady speed.
    speed = cruise * (0.6 + 0.75 * Math.max(0, Math.sin(time * 1.25 + swimmer.seed)))
  } else if (swimmer.mood === 'called') {
    // From afar a call reaches further.
    speed = cruise * 2.1 * Math.sqrt(world.zoom)
    if (Math.hypot(dx, dy) < 26) look = world.callX > swimmer.x ? 1 : -1
  } else if (swimmer.mood === 'dart') {
    speed = cruise * 4.2 * Math.max(0.2, 1 - swimmer.moodFor / swimmer.moodLength)
  }

  // The window moved on: those who come along swim after it, faster the further behind they are. Anyone else swims home in peace.
  const before = roomFor(world, swimmer)
  const behind = Math.max(before.left - swimmer.x, swimmer.x - before.right, before.top - swimmer.y, swimmer.y - before.bottom)
  if (swimmer.along && behind <= 0.5) swimmer.inside = true
  if (behind > 0.5) {
    if (swimmer.mood !== 'roam' && swimmer.mood !== 'visit') become(swimmer, 'roam', 4)
    look = 0
    // Each has its own way in, so they don't all end up in the middle.
    const inward = (0.2 + 0.6 * ((swimmer.seed * 0.618) % 1)) * (before.right - before.left)
    aim(world, swimmer, swimmer.x < before.left ? before.left + inward : swimmer.x > before.right ? before.right - inward : swimmer.x, swimmer.y)
    speed = cruise * 1.1 + (swimmer.inside ? behind * 3.4 : swimmer.along ? Math.min(behind * 2.2, 5200) : 0)
  }

  const distance = Math.hypot(swimmer.targetX - swimmer.x, swimmer.targetY - swimmer.y)
  const arriving = Math.min(1, distance / (cruise * 0.7))
  const wantX = distance > 1 ? (swimmer.targetX - swimmer.x) / distance * speed * arriving : 0
  const wantY = distance > 1 ? (swimmer.targetY - swimmer.y) / distance * speed * arriving : 0
  const grip = swimmer.mood === 'dart' || (swimmer.along && behind > 60) ? 7 : 2.2
  swimmer.vx = ease(swimmer.vx, wantX, grip, dt)
  swimmer.vy = ease(swimmer.vy, wantY, grip, dt)

  // Friends give each other, and a bubble coming in, room. Not when saying hello.
  if (other && swimmer.mood !== 'visit' && swimmer.mood !== 'dart') {
    const apartX = swimmer.x - other.x
    const apartY = swimmer.y - other.y
    // Before they touch, so a crowd spreads out.
    const overlap = 1.4 - Math.max(Math.abs(apartX) / (swimmer.halfWidth + other.halfWidth), Math.abs(apartY) / (swimmer.halfHeight + other.halfHeight))
    if (overlap > 0) {
      swimmer.vy += (apartY > 0 || (apartY === 0 && slot > swimmer.friend) ? 1 : -1) * overlap * cruise * 9 * dt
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
    const x = swimmer.inside ? clamp(swumX, world.left + sideX, world.left + width - sideX) : swumX
    // Swept along, it swims that way.
    if (x !== swumX && dt > 0) swimmer.vx = clamp((x - swimmer.x) / dt, -cruise * 4, cruise * 4)
    swimmer.x = x
    const reachUp = surfaceAt + halfHeight + 18
    const swumY = swimmer.y + swimmer.vy * dt
    const y = swimmer.inside ? clamp(swumY, world.top + sideY, world.top + height - sideY) : swumY
    swimmer.y = clamp(y, reachUp, Math.max(reachUp, groundUnder(x, halfWidth) + 14 - halfHeight))
  } else {
    swimmer.x = clamp(swimmer.x + swimmer.vx * dt, before.left, before.right)
    const room = roomFor(world, swimmer)
    swimmer.y = clamp(swimmer.y + swimmer.vy * dt, room.top, room.bottom)
  }

  const pace = Math.min(2.4, Math.hypot(swimmer.vx, swimmer.vy) / cruise)
  if (look !== 0) swimmer.heading = look
  else {
    // It faces where it wants to go, so a nudge from a friend never turns it around. Swept along, it faces that way.
    const toward = behind > 0.5 ? swimmer.vx : wantX
    if (Math.abs(toward) > cruise * 0.16) swimmer.heading = toward > 0 ? 1 : -1
  }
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
  world.frame += 1
  stepWindow(world, world.time, dt)
  if (world.time >= world.nextLook) {
    choose(world)
    world.nextLook = world.time + 0.4
  }
  if (world.time > world.nextPlay && world.swimmers.length > 1) play(world)
  for (let slot = 0; slot < world.swimmers.length; slot += 1) {
    const swimmer = world.swimmers[slot]
    // Looking for the nearest friend takes longer the more there are, so they take turns.
    if (swimmer.mood !== 'visit' && (world.frame + slot) % 10 === 0) swimmer.friend = nearestTo(world, slot)
    swimmer.owed += dt
    const isSeen = swimmer.along || fromWindow(world, swimmer) < world.width / 2 + swimmer.halfWidth + 160
    if (!isSeen && (world.frame + slot) % 4 !== 0) continue
    stepSwimmer(world, slot, Math.min(swimmer.owed, 0.1))
    swimmer.owed = 0
  }
}
