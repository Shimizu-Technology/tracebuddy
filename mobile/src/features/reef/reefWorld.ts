/**
 * The shape of the sea, and the window a child looks through. Distances are sea units, the same on every device: a window
 * shows about 900 of them up close, and up to `farthestFor` times as many. Every function here can run on the UI thread, and only knows the functions above it.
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
  /** The size up close, and how many times that the window shows now. */
  nearWidth: number; nearHeight: number; zoom: number
  /** The zoom a button asked for, or 0 for none. */
  zoomTo: number
  /** How far a pinch has pulled a window taller than the sea from its resting height, so the sea stays under the fingers. */
  lean: number
  /** Where the window's top is when it rests on the ground. The hills far away stand on this. */
  floor: number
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

/** Past here the window looks at the sea from afar, and the button offers to come close. */
const farFrom = 1.6

/** Seconds of peace after a touch before the window drifts on by itself, and how long it stays at each stop. */
export const tourAfter = 12
const tourStay = 9
const tourSpeed = 62
const restingLevel = 0.94

function between(value: number, low: number, high: number) {
  'worklet'
  return Math.min(Math.max(value, low), Math.max(low, high))
}

/**
 * How far the window goes. A tall window stops sooner, because it fills with sky and sand before it shows much more water. From
 * the farthest a child's drawing is still about as big as a button. No window is wider than the sea.
 */
export function farthestFor({ nearWidth, nearHeight }: Pick<Window, 'nearWidth' | 'nearHeight'>) {
  'worklet'
  return Math.min(between(2600 / nearHeight, 2.3, 2.8), Math.max(1, seaWidth / nearWidth))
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

/** The lowest the window goes: resting on the deepest ground it can see. Below 0 when it is taller than the sea there. */
function lowestTop(left: number, width: number, height: number) {
  'worklet'
  let deepest = 0
  for (let step = 0; step <= 12; step += 1) deepest = Math.max(deepest, groundAt(left + width * step / 12))
  return deepest + sandBelow - height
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

/** Keeps the window in the sea and at its level. A window taller than the sea shows as much more sky as it shows sand. */
export function settleWindow(view: Window) {
  'worklet'
  // Turning the device changes how far the window goes.
  view.zoom = between(view.zoom, 1, farthestFor(view))
  view.zoomTo = Math.min(view.zoomTo, farthestFor(view))
  view.width = view.nearWidth * view.zoom
  view.height = view.nearHeight * view.zoom
  view.left = between(view.left, firstLeft(view.width), seaWidth - view.width)
  view.level = between(view.level, 0, 1)
  const lowest = lowestTop(view.left, view.width, view.height)
  view.floor = lowest > 0 ? lowest : lowest / 2
  // However it leans, all the water stays in the window.
  view.lean = lowest > 0 ? 0 : between(view.lean, lowest / 2, -lowest / 2)
  view.top = lowest > 0 ? view.level * lowest : view.floor + view.lean
}

/** `width` and `height`: the window's size up close. */
export function createWindow(width: number, height: number): Window {
  const view: Window = {
    left: placeAt[homePlace] - width / 2, top: 0, width, height, nearWidth: width, nearHeight: height, zoom: 1, zoomTo: 0, lean: 0, floor: 0,
    level: restingLevel, slide: 0, lift: 0, held: false, going: 'nowhere', goalX: 0, goalLevel: restingLevel, tourAt: tourAfter, tourStep: 1,
  }
  settleWindow(view)
  return view
}

/** Shows `zoom` times as much as up close. What is at `shareX, shareY` of the window stays there. */
export function zoomWindow(view: Window, zoom: number, shareX: number, shareY: number) {
  'worklet'
  const x = view.left + view.width * shareX
  const y = view.top + view.height * shareY
  view.zoom = between(zoom, 1, farthestFor(view))
  view.width = view.nearWidth * view.zoom
  view.height = view.nearHeight * view.zoom
  view.left = between(x - view.width * shareX, firstLeft(view.width), seaWidth - view.width)
  const lowest = lowestTop(view.left, view.width, view.height)
  if (lowest > 0) view.level = (y - view.height * shareY) / lowest
  settleWindow(view)
}

/**
 * Two fingers bring the sea closer or send it away. What is between them stays there. Once they let go the window settles, or with
 * Reduce Motion it stays as they left it.
 */
export function pinchWindow(view: Window, zoom: number, shareX: number, shareY: number) {
  'worklet'
  const y = view.top + view.height * shareY
  view.zoomTo = 0
  zoomWindow(view, zoom, shareX, shareY)
  view.lean = y - view.height * shareY - view.floor
  settleWindow(view)
}

/** Whether the window shows the sea from afar, or is on its way there. */
export function isFar(view: Pick<Window, 'zoom' | 'zoomTo'>) {
  'worklet'
  return (view.zoomTo || view.zoom) > farFrom
}

/** Goes far away or comes close, slowly, or `atOnce` for Reduce Motion. */
export function lookFrom(view: Window, time: number, far: boolean, atOnce: boolean) {
  'worklet'
  const zoom = far ? farthestFor(view) : 1
  view.slide = 0
  view.lift = 0
  view.tourAt = time + tourAfter
  if (atOnce) {
    view.lean = 0
    zoomWindow(view, zoom, 0.5, 0.5)
  }
  view.zoomTo = atOnce ? 0 : zoom
}

/** What the window shows once it is as far as a button asked for. */
function lookingAt(view: Pick<Window, 'left' | 'width' | 'nearWidth' | 'zoom' | 'zoomTo' | 'going' | 'goalX'>) {
  'worklet'
  const width = view.nearWidth * (view.zoomTo || view.zoom)
  return { left: leftFor(view.going === 'asked' ? view.goalX : view.left + view.width / 2, width), width }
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
  view.left = between(view.left - dx, firstLeft(view.width), seaWidth - view.width)
  const lowest = lowestTop(view.left, view.width, view.height)
  if (lowest > 0) view.level -= dy / Math.max(120, lowest)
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
  const lowest = lowestTop(view.left, view.width, view.height)
  view.lift = lowest > 0 ? between(-vy / Math.max(120, lowest), -4, 4) : 0
  view.tourAt = time + tourAfter
}

/** The place an arrow is taking the window to, or else the one it is in. */
export function headedFor(view: Parameters<typeof lookingAt>[0]) {
  'worklet'
  return placeIn(lookingAt(view))
}

/** The next place that way the window can still move toward, or -1 at that end of the sea. From afar one stop shows two places. */
export function placeToward(view: Parameters<typeof lookingAt>[0], direction: number) {
  'worklet'
  const { left, width } = lookingAt(view)
  let place = placeIn({ left, width }) + direction
  while (place >= 0 && place < placeCount && (leftFor(placeAt[place], width) - left) * direction < 40) place += direction
  return place >= 0 && place < placeCount ? place : -1
}

/** Goes to the next place that way, and stays in this one at either end of the sea. It returns where the window will be. */
export function goToward(view: Window, time: number, direction: number) {
  'worklet'
  const next = placeToward(view, direction)
  view.goalX = placeAt[next < 0 ? headedFor(view) : next]
  view.going = 'asked'
  view.goalLevel = restingLevel
  view.slide = 0
  view.lift = 0
  view.tourAt = time + tourAfter
  return headedFor(view)
}

/** The same, at once: for Reduce Motion. */
export function jumpToward(view: Window, time: number, direction: number) {
  'worklet'
  const place = goToward(view, time, direction)
  view.going = 'nowhere'
  view.left = leftFor(view.goalX, view.width)
  view.level = view.goalLevel
  view.lean = 0
  settleWindow(view)
  return place
}

/** Ends what the window was in the middle of, at once: for Reduce Motion. */
export function stopWindow(view: Window) {
  'worklet'
  if (view.zoomTo) zoomWindow(view, view.zoomTo, 0.5, 0.5)
  if (view.going === 'asked') {
    view.left = leftFor(view.goalX, view.width)
    view.level = view.goalLevel
  }
  view.zoomTo = 0
  view.going = 'nowhere'
  view.slide = 0
  view.lift = 0
  settleWindow(view)
}

export function stepWindow(view: Window, time: number, dt: number) {
  'worklet'
  if (view.held) {
    view.tourAt = time + tourAfter
    return
  }
  view.lean *= Math.exp(-3.4 * dt)
  if (view.zoomTo) {
    // The same share each second, so it looks as fast far away as it does up close.
    const zoom = view.zoomTo * Math.pow(view.zoom / view.zoomTo, Math.exp(-3.4 * dt))
    const isThere = Math.abs(zoom / view.zoomTo - 1) < 0.002
    zoomWindow(view, isThere ? view.zoomTo : zoom, 0.5, 0.5)
    if (isThere) view.zoomTo = 0
  }
  if (view.going === 'nowhere' && time >= view.tourAt) {
    // The slow tour runs from place to place, and turns around at either end.
    if (placeToward(view, view.tourStep) < 0) view.tourStep = -view.tourStep
    const next = placeToward(view, view.tourStep)
    view.goalX = placeAt[next < 0 ? placeIn(view) : next]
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

/** The critter under a tap, or -1. Where two meet, the one whose middle is nearer for its size. `least`: how far any of them reaches. */
export function critterUnder(pokes: number[], time: number, x: number, y: number, least = 0) {
  'worklet'
  let found = -1
  let nearest = 1
  for (let index = 0; index < critterCount; index += 1) {
    const { x: atX, y: atY, reach } = critterAt(index, time, pokes[index])
    const distance = Math.hypot(x - atX, y - atY) / Math.max(reach, least)
    if (distance > nearest) continue
    nearest = distance
    found = index
  }
  return found
}
