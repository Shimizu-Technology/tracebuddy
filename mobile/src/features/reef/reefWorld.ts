/**
 * The shape of the sea, and the window a child looks through. Distances are sea units, the same on every device: a window
 * shows about 900 of them. Every function here can run on the UI thread, and only knows the functions above it.
 */
export const seaWidth = 6000
/** Above this is sky. */
export const surfaceAt = 210
/** Sand that shows below the ground when the window rests on it. */
export const sandBelow = 120

/** Where the ground is, from the beach down to the deep. Smooth in between. */
const groundX = [0, 165, 320, 620, 1000, 1350, 1900, 2250, 2800, 3200, 3500, 4250, 4620, 5050, 5500, 6000]
const groundY = [140, 158, 500, 700, 800, 905, 900, 1010, 1040, 1020, 1120, 1130, 1330, 1470, 1490, 1440]

/** The places, from the shore out. `at` is what the window rests on, and `from` is where the place begins. */
export const places = [
  { name: 'Lagoon', from: 0, at: 620 },
  { name: 'Coral garden', from: 1040, at: 1560 },
  { name: 'Kelp forest', from: 2120, at: 2690 },
  { name: 'Sunken ship', from: 3260, at: 3930 },
  { name: 'Glowing deep', from: 4560, at: 5290 },
] as const
/** A new reef opens in the coral garden. */
export const homePlace = 1
const placeCount = places.length
const placeFrom = places.map(({ from }) => from)
const placeAt = places.map(({ at }) => at)

/** What answers a tap, in the order LivingReef draws them. */
export const critters = ['crab', 'clam', 'anemone', 'seahorse', 'chest', 'octopus', 'jelly-1', 'jelly-2', 'jelly-3', 'lantern'] as const
const critterCount = critters.length

export type Window = {
  /** The window's corner in the sea, and its size there. */
  left: number; top: number; width: number; height: number
  /** How deep the window looks: 0 is up at the sky, 1 is resting on the ground. It stays the same as the ground slopes. */
  level: number
  /** What is left of a flick. */
  slide: number; lift: number
  held: boolean
  /** Where the window is going by itself: a place someone asked for, or the next stop of the slow tour. */
  going: 'nowhere' | 'asked' | 'touring'
  /** The middle it is going to, before the ends of the sea are allowed for. */
  goalX: number; goalLevel: number
  /** The tour waits until this time. */
  tourAt: number; tourStep: number
}

/** Seconds of peace after a touch before the window drifts on by itself, and how long it stays at each stop. */
export const tourAfter = 12
const tourStay = 9
const tourSpeed = 62
const restingLevel = 0.94

function between(value: number, low: number, high: number) {
  'worklet'
  return Math.min(Math.max(value, low), Math.max(low, high))
}

/** Points on the screen for one sea unit. */
export function seaScale(width: number, height: number) {
  'worklet'
  return Math.max(Math.sqrt(Math.max(1, width * height)) / 900, height / 1120)
}

export function groundAt(x: number) {
  'worklet'
  const last = groundX.length - 1
  if (x <= groundX[0]) return groundY[0]
  if (x >= groundX[last]) return groundY[last]
  let index = 0
  while (x > groundX[index + 1]) index += 1
  const share = (x - groundX[index]) / (groundX[index + 1] - groundX[index])
  return groundY[index] + (groundY[index + 1] - groundY[index]) * share * share * (3 - 2 * share) + Math.sin(x * 0.021) * 5
}

/** The lowest the window goes: resting on the deepest ground it can see. */
function lowestTop(left: number, width: number, height: number) {
  'worklet'
  let deepest = 0
  for (let step = 0; step <= 8; step += 1) deepest = Math.max(deepest, groundAt(left + width * step / 8))
  return Math.max(0, deepest + sandBelow - height)
}

/** A narrow window stops where the water meets the beach, so it always shows water enough for two drawings. */
function firstLeft(width: number) {
  'worklet'
  return between(760 - width, 0, 190)
}

/** The window's left edge once its middle is as near `middle` as the ends of the sea allow. */
function leftFor(middle: number, width: number) {
  'worklet'
  return between(middle - width / 2, firstLeft(width), seaWidth - width)
}

/** Keeps the window in the sea and at its level. */
export function settleWindow(view: Window) {
  'worklet'
  view.left = between(view.left, firstLeft(view.width), seaWidth - view.width)
  view.level = between(view.level, 0, 1)
  view.top = view.level * lowestTop(view.left, view.width, view.height)
}

export function createWindow(width: number, height: number): Window {
  const view: Window = {
    left: placeAt[homePlace] - width / 2, top: 0, width, height, level: restingLevel, slide: 0, lift: 0, held: false,
    going: 'nowhere', goalX: 0, goalLevel: restingLevel, tourAt: tourAfter, tourStep: 1,
  }
  settleWindow(view)
  return view
}

/** Which place the middle of the window is in. */
export function placeIn(view: Pick<Window, 'left' | 'width'>) {
  'worklet'
  const middle = view.left + view.width / 2
  let place = 0
  while (place < placeCount - 1 && middle >= placeFrom[place + 1]) place += 1
  return place
}

/** Moves the window by a drag, in sea units. The sea follows the finger. */
export function dragWindow(view: Window, dx: number, dy: number) {
  'worklet'
  view.going = 'nowhere'
  view.slide = 0
  view.lift = 0
  view.left -= dx
  view.level -= dy / Math.max(120, lowestTop(between(view.left, firstLeft(view.width), seaWidth - view.width), view.width, view.height))
  settleWindow(view)
}

export function holdWindow(view: Window) {
  'worklet'
  view.held = true
  view.going = 'nowhere'
  view.slide = 0
  view.lift = 0
}

/** Lets go, with the finger's speed in sea units a second. */
export function releaseWindow(view: Window, time: number, vx: number, vy: number) {
  'worklet'
  view.held = false
  view.slide = between(-vx, -5200, 5200)
  view.lift = between(-vy / Math.max(120, lowestTop(view.left, view.width, view.height)), -4, 4)
  view.tourAt = time + tourAfter
}

/** The place an arrow is taking the window to, or else the one it is in. */
export function headedFor(view: Pick<Window, 'left' | 'width' | 'going' | 'goalX'>) {
  'worklet'
  return placeIn(view.going === 'asked' ? { left: view.goalX, width: 0 } : view)
}

/** Goes to the next place that way. It returns the place, which is the same one at either end of the sea. */
export function goToward(view: Window, time: number, direction: number) {
  'worklet'
  const place = between(headedFor(view) + direction, 0, placeCount - 1)
  view.going = 'asked'
  view.goalX = placeAt[place]
  view.goalLevel = restingLevel
  view.slide = 0
  view.lift = 0
  view.tourAt = time + tourAfter
  return place
}

/** The same, at once: for Reduce Motion. */
export function jumpToward(view: Window, time: number, direction: number) {
  'worklet'
  const place = goToward(view, time, direction)
  view.going = 'nowhere'
  view.left = leftFor(view.goalX, view.width)
  view.level = view.goalLevel
  settleWindow(view)
  return place
}

export function stepWindow(view: Window, time: number, dt: number) {
  'worklet'
  if (view.held) {
    view.tourAt = time + tourAfter
    return
  }
  if (view.going === 'nowhere' && time >= view.tourAt) {
    // The slow tour runs from place to place, and turns around at either end.
    const next = placeIn(view) + view.tourStep
    if (next < 0 || next >= placeCount) view.tourStep = -view.tourStep
    view.goalX = placeAt[between(placeIn(view) + view.tourStep, 0, placeCount - 1)]
    view.goalLevel = restingLevel
    view.going = 'touring'
    view.slide = 0
  }
  if (view.going !== 'nowhere') {
    const asked = view.going === 'asked'
    // Worked out each time, because turning the device changes how far the window can go.
    const away = leftFor(view.goalX, view.width) - view.left
    // A glide starts and ends gently, and a long way takes little longer than a short one.
    const want = asked ? away * 2.4 : between(away * 0.6, -tourSpeed, tourSpeed)
    view.slide = want + (view.slide - want) * Math.exp(-(asked ? 9 : 0.9) * dt)
    view.level = view.goalLevel + (view.level - view.goalLevel) * Math.exp(-(asked ? 1.6 : 0.12) * dt)
    view.left += view.slide * dt
    if (Math.abs(away) < 3 && Math.abs(view.slide) < 12) {
      view.slide = 0
      view.going = 'nowhere'
      view.tourAt = Math.max(view.tourAt, time + tourStay)
    }
  } else {
    view.slide *= Math.exp(-2.1 * dt)
    view.lift *= Math.exp(-3 * dt)
    if (Math.abs(view.slide) < 2) view.slide = 0
    view.left += view.slide * dt
    view.level += view.lift * dt
  }
  settleWindow(view)
}

/** Where a critter is. Some stay put and some wander, always in the same way, so the drawing and the tap agree. */
export function critterAt(index: number, time: number, poked: number) {
  'worklet'
  const since = time - poked
  if (index === 0) {
    // A tapped crab hops, and scuttles on.
    const x = 640 + 150 * Math.sin(time * 0.16)
    const hop = since < 0.7 ? Math.sin(since / 0.7 * Math.PI) * 54 : 0
    return { x, y: groundAt(x) - 20 - hop, reach: 56 }
  }
  if (index === 1) return { x: 1835, y: groundAt(1835) - 24, reach: 74 }
  if (index === 2) return { x: 1265, y: groundAt(1265) - 44, reach: 84 }
  if (index === 3) return { x: 2560 + 34 * Math.sin(time * 0.31), y: 740 + 26 * Math.sin(time * 0.83), reach: 70 }
  if (index === 4) return { x: 4205, y: groundAt(4205) - 40, reach: 84 }
  if (index === 5) return { x: 3335, y: groundAt(3335) - 66, reach: 76 }
  if (index === 9) return { x: 5480 + 230 * Math.sin(time * 0.11), y: 1240 + 34 * Math.sin(time * 0.5), reach: 78 }
  const jelly = index - 6
  return {
    x: [4880, 5180, 5700][jelly] + 60 * Math.sin(time * 0.13 + jelly * 2),
    y: [980, 1130, 960][jelly] + 90 * Math.sin(time * 0.21 + jelly * 1.7),
    reach: [80, 104, 70][jelly],
  }
}

/** The critter under a tap, or -1. Where two meet, the one whose middle is nearer for its size. */
export function critterUnder(pokes: number[], time: number, x: number, y: number) {
  'worklet'
  let found = -1
  let nearest = 1
  for (let index = 0; index < critterCount; index += 1) {
    const { x: atX, y: atY, reach } = critterAt(index, time, pokes[index])
    const distance = Math.hypot(x - atX, y - atY) / reach
    if (distance > nearest) continue
    nearest = distance
    found = index
  }
  return found
}
