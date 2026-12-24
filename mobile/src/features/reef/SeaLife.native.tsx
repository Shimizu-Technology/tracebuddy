import { Circle, FilterMode, Group, ImageShader, MipmapMode, Path, Picture, RadialGradient, Rect, Shader, Skia, vec } from '@shopify/react-native-skia'
import type { SkPicture } from '@shopify/react-native-skia'
import { useDerivedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import { theme } from '../../ui/theme'
import { artSprite } from './creatureSprite.native'
import type { CreatureSprite } from './creatureSprite.native'
import { turtleArt } from './ReefIllustration'
import type { World } from './reefLife'
import { bendShader, sandShader } from './reefShaders'
import { critterAt, critters, groundAt, seaWidth, surfaceAt } from './reefWorld'
import { artHeight, movers, placePictures, skyHeight, skyPicture } from './seaArt'
import { useScenePath } from './useScenePath.native'

/** Everything in the sea that isn't a child's drawing. All of it is in sea units, and it all moves with `world.time` alone, so it stops when that does. */
const bending = Skia.RuntimeEffect.Make(bendShader)!
const sandy = Skia.RuntimeEffect.Make(sandShader)!
const smooth = { filter: FilterMode.Linear, mipmap: MipmapMode.Linear }
const away = [{ translateX: -99999 }]
const { ink } = theme.colors
type InWorld = { world: SharedValue<World> }

/** Made once and kept while the app runs. Art that can't be drawn is left out instead of closing the reef. */
function once<T>(make: () => T): () => T | null {
  let made: T | null | undefined
  return () => {
    if (made === undefined) try { made = make() } catch { made = null }
    return made
  }
}

function pictureOf(svg: string, width: number, height: number, left = 0, top = 0): SkPicture | null {
  const art = Skia.SVG.MakeFromString(svg)
  if (!art) return null
  const recorder = Skia.PictureRecorder()
  const canvas = recorder.beginRecording(Skia.XYWHRect(left, top, width, height))
  canvas.translate(left, top)
  canvas.drawSvg(art, width, height)
  return recorder.finishRecordingAsPicture()
}

/** A piece drawn around 0,0. */
function pieceOf(art: string) {
  return once(() => pictureOf(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400" viewBox="-200 -200 400 400">${art}</svg>`, 400, 400, -200, -200))
}

const scenery = once(() => placePictures.map(({ left, width, behind, front }) => ({
  behind: pictureOf(behind, width, artHeight, left), front: pictureOf(front, width, artHeight, left),
})))
const sky = once(() => pictureOf(skyPicture, seaWidth, skyHeight + surfaceAt, 0, -skyHeight))
const ground = once(() => {
  const shape = (down: number) => {
    const path = Skia.PathBuilder.Make()
    path.moveTo(-40, artHeight + 1400)
    for (let x = -40; x <= seaWidth + 40; x += 20) path.lineTo(x, groundAt(x) + down + (down ? Math.sin(x * 0.011) * 16 : 0))
    path.lineTo(seaWidth + 40, artHeight + 1400)
    path.close()
    return path.detach()
  }
  return { near: shape(0), low: shape(74) }
})

export function SceneryBehind() {
  const above = sky()
  return (
    <>
      {above && <Picture picture={above} />}
      {scenery()?.map(({ behind }, index) => behind && <Picture key={index} picture={behind} />)}
    </>
  )
}

export function Sand({ world }: InWorld) {
  const uniforms = useDerivedValue(() => ({ t: world.get().time + 7 }))
  const shapes = ground()
  return shapes && (
    <>
      <Path path={shapes.near}><Shader source={sandy} uniforms={uniforms} /></Path>
      <Path path={shapes.near} color="#FFFFFF" opacity={0.45} style="stroke" strokeWidth={5} />
      <Path path={shapes.low} color="#7A5A86" opacity={0.1} />
    </>
  )
}

/** How fast the far hills and the nearer ones pass. */
const hillPaces = [0.32, 0.6]
/** Hills far away in the blue. They pass more slowly than the sea in front of them, and stand on the same ground. */
const hills = once(() => hillPaces.map((pace, layer) => {
  const path = Skia.PathBuilder.Make()
  // Wide enough for the widest window at either end of the sea.
  const [start, end] = [-2400, seaWidth * pace + 2400]
  path.moveTo(start, 6000)
  for (let x = start; x <= end; x += 18) {
    const rise = layer === 0 ? 250 + 70 * Math.sin(x * 0.0052 + 1) + 34 * Math.sin(x * 0.0171) : 118 + 60 * Math.sin(x * 0.0063 + 4) + 26 * Math.sin(x * 0.0222 + 1)
    path.lineTo(x, Math.max(groundAt(x / pace) - rise, surfaceAt + 150))
  }
  path.lineTo(end, 6000)
  path.close()
  return path.detach()
}))

/** A layer that moves at `pace`: the middle of the window is over the same ground in every layer. */
function layerAt({ left, top, width, floor }: World, pace: number, unit: number) {
  'worklet'
  return [{ scale: unit }, { translateX: width / 2 - (left + width / 2) * pace }, { translateY: -floor - (top - floor) * pace }]
}

/** `across`: the window's width on the screen. */
export function FarSea({ world, across }: InWorld & { across: number }) {
  const far = useDerivedValue(() => {
    const now = world.get()
    return layerAt(now, hillPaces[0], across / now.width)
  })
  const near = useDerivedValue(() => {
    const now = world.get()
    return layerAt(now, hillPaces[1], across / now.width)
  })
  const whale = useDerivedValue(() => {
    // Now and then a whale goes by, out where the sea is deep.
    const { time } = world.get()
    return { x: 3600 - (time * 26 + 500) % 3300, y: 560 + 40 * Math.sin(time * 0.3), flip: -1, tilt: 0.05 * Math.sin(time * 0.3 + 1), size: 1, beat: time * 1.5 }
  })
  const shapes = hills()
  return (
    <>
      {shapes && <Group transform={far}><Path path={shapes[0]} color="#17608C" opacity={0.2} /></Group>}
      <Group transform={near} opacity={0.5}><Bending sprite={art.whale()} width={430} pose={whale} along /></Group>
      {shapes && <Group transform={near}><Path path={shapes[1]} color="#134F7C" opacity={0.27} /></Group>}
    </>
  )
}

const art = {
  turtle: once(() => artSprite(turtleArt, 120, 84)),
  whale: once(() => artSprite(movers.whale, 420, 170)),
  crab: once(() => artSprite(movers.crab, 120, 84)),
  seahorse: once(() => artSprite(movers.seahorse, 100, 170)),
  octopus: once(() => artSprite(movers.octopus, 140, 150)),
  clown: once(() => artSprite(movers.clown, 100, 64)),
  lantern: once(() => artSprite(movers.lantern, 190, 130)),
  jellies: [['#B79CEB', '#E5D4FF'], ['#F58FB0', '#FFD3E2'], ['#7BD8E8', '#D5F6FA']].map(([color, light]) => once(() => artSprite(movers.jelly(color, light), 120, 190))),
}
const pieces = {
  chest: pieceOf(movers.chest), lid: pieceOf(movers.chestLid), gold: pieceOf(movers.gold), clamBase: pieceOf(movers.clamBase), clamInside: pieceOf(movers.clamInside),
  clamTop: pieceOf(movers.clamTop), pearl: pieceOf(movers.pearl), pot: pieceOf(movers.pot), potInside: pieceOf(movers.potInside),
}

type Pose = { x: number; y: number; flip: number; tilt: number; size: number; beat: number }

/** One of the sea's own creatures, bending as the children's drawings do. `along`: it swims, instead of floating. */
function Bending({ sprite, width, pose, along = false, bend = 0.6 }: {
  sprite: CreatureSprite | null; width: number; pose: SharedValue<Pose>; along?: boolean; bend?: number
}) {
  const height = sprite ? width * sprite.height / sprite.width : 0
  const [wide, high] = sprite ? [width * sprite.roomX, height * sprite.roomY] : [0, 0]
  const transform = useDerivedValue(() => {
    const { x, y, flip, tilt, size } = pose.get()
    const across = Math.abs(flip) < 0.07 ? (flip < 0 ? -0.07 : 0.07) : flip
    return [{ translateX: x }, { translateY: y }, { rotate: tilt }, { scaleX: across * size }, { scaleY: size }, { translateX: -wide / 2 }, { translateY: -high / 2 }]
  })
  const uniforms = useDerivedValue(() => ({ size: [wide, high], inner: [width, height], beat: pose.get().beat, bend, head: 1, along: along ? 1 : 0 }))
  if (!sprite) return null
  const rect = { x: 0, y: 0, width: wide, height: high }
  return (
    <Group transform={transform}>
      <Rect rect={rect}>
        <Shader source={bending} uniforms={uniforms}><ImageShader image={sprite.image} fit="fill" tx="decal" ty="decal" sampling={smooth} rect={rect} /></Shader>
      </Rect>
    </Group>
  )
}

/** The reef's own turtle travels between the gardens. In an empty reef it is big, and always where the child looks. */
export function Turtle({ world, alone }: InWorld & { alone: boolean }) {
  const pose = useDerivedValue(() => {
    const { time, left, top, width, height } = world.get()
    const around = time * (alone ? 0.2 : 0.055)
    const sway = Math.sin(time * 0.6)
    const x = alone ? left + width * (0.5 + 0.3 * Math.sin(around)) : 1900 + 1000 * Math.sin(around - 0.5)
    const y = alone ? Math.min(top + height * 0.48, groundAt(x) - 120) + sway * 24 : 510 + 90 * Math.sin(time * 0.11) + sway * 14
    return { x, y, flip: Math.max(-1, Math.min(1, Math.cos(around - (alone ? 0 : 0.5)) * 5)), tilt: Math.sin(time * 0.6 + 1.2) * 0.1, size: 1, beat: time * 2.6 }
  })
  return <Bending sprite={art.turtle()} width={alone ? 220 : 150} pose={pose} along />
}

/** Kelp from the ground nearly to the light, with leaves that lift as it sways. */
function KelpRow({ world, stems, color, leaf }: InWorld & { stems: readonly (readonly [number, number])[]; color: string; leaf: string }) {
  const stalks = useScenePath(world, (path, { time, left, width }) => {
    'worklet'
    for (let index = 0; index < stems.length; index += 1) {
      const [x, tall] = stems[index]
      if (x < left - 160 || x > left + width + 160) continue
      const base = groundAt(x) + 14
      path.moveTo(x, base)
      for (let part = 1; part <= 6; part += 1) {
        const up = part / 6
        path.lineTo(x + Math.sin(time * 0.8 + index * 1.3 - up * 2.2) * 46 * up * up, base - tall * up)
      }
    }
  })
  const leaves = useScenePath(world, (path, { time, left, width }) => {
    'worklet'
    for (let index = 0; index < stems.length; index += 1) {
      const [x, tall] = stems[index]
      if (x < left - 160 || x > left + width + 160) continue
      const base = groundAt(x) + 14
      const count = Math.floor(tall / 52)
      for (let part = 1; part <= count; part += 1) {
        const up = part / count
        const atX = x + Math.sin(time * 0.8 + index * 1.3 - up * 2.2) * 46 * up * up
        const atY = base - tall * up
        const side = part % 2 === 0 ? 1 : -1
        const reach = (62 - 22 * up) * side
        const lift = -16 + Math.sin(time * 1.1 + index + part * 0.8) * 11
        path.moveTo(atX, atY)
        path.quadTo(atX + reach * 0.45, atY + lift - 17, atX + reach, atY + lift)
        path.quadTo(atX + reach * 0.5, atY + lift + 15, atX, atY)
      }
    }
  })
  return (
    <>
      <Path path={stalks} color={ink} style="stroke" strokeWidth={13} strokeCap="round" strokeJoin="round" />
      <Path path={leaves} color={ink} style="stroke" strokeWidth={6} strokeJoin="round" />
      <Path path={stalks} color={color} style="stroke" strokeWidth={8} strokeCap="round" strokeJoin="round" />
      <Path path={leaves} color={leaf} />
    </>
  )
}

/** Tufts of grass. */
function Grass({ world, tufts, color }: InWorld & { tufts: readonly (readonly [number, number])[]; color: string }) {
  const path = useScenePath(world, (builder, { time, left, width }) => {
    'worklet'
    for (const [at, tall] of tufts) {
      if (at < left - 80 || at > left + width + 80) continue
      for (let blade = 0; blade < 5; blade += 1) {
        const x = at + (blade - 2) * 13
        const base = groundAt(x) + 14
        const reach = tall * (0.7 + 0.3 * Math.sin(blade * 2.7 + at))
        const lean = Math.sin(time * 1.05 + blade * 0.7 + at) * reach * 0.13
        const tip = Math.sin(time * 1.05 + blade * 0.7 + at - 0.9) * reach * 0.24
        builder.moveTo(x, base)
        builder.cubicTo(x - 5, base - reach * 0.35, x + lean + 6, base - reach * 0.65, x + tip, base - reach)
      }
    }
  })
  return (
    <>
      <Path path={path} color={ink} style="stroke" strokeWidth={11} strokeCap="round" />
      <Path path={path} color={color} style="stroke" strokeWidth={6.5} strokeCap="round" />
    </>
  )
}

const backKelp = [[2180, 470], [2300, 620], [2430, 560], [2590, 700], [2710, 600], [2850, 690], [2960, 520], [3080, 610], [3190, 430]] as const
const frontKelp = [[2240, 330], [2370, 440], [2530, 250], [2660, 470], [2925, 380], [3030, 450], [3140, 290]] as const
const greenGrass = [[600, 74], [790, 92], [1040, 100], [1215, 84], [1445, 96], [1735, 92], [1880, 104], [2110, 116], [3390, 88], [3610, 96]] as const
const blueGrass = [[4150, 92], [4400, 104], [4590, 92], [4990, 84], [5270, 96], [5580, 88], [5880, 104]] as const

export function Kelp({ world }: InWorld) {
  return (
    <>
      <KelpRow world={world} stems={backKelp} color="#3E9A84" leaf="#4FAF93" />
      <KelpRow world={world} stems={frontKelp} color="#58B887" leaf="#7DD0A0" />
      <Grass world={world} tufts={greenGrass} color="#6CC5A1" />
      <Grass world={world} tufts={blueGrass} color="#7F8BE0" />
    </>
  )
}

/** Little fish that keep together, turn together, and scatter from a tap on the water near them. */
function School({ world, at, count, size, color, glow = false }: InWorld & {
  at: { x: number; y: number; far: number; pace: number; phase: number }; count: number; size: number; color: string; glow?: boolean
}) {
  const place = (now: World, index: number) => {
    'worklet'
    const { time, callAt, callX, callY } = now
    const lag = time - (index % 5) * 0.16
    const around = lag * at.pace + at.phase
    const ring = index * 2.4
    const spread = size * (0.9 + Math.sqrt(index) * 1.05)
    let x = at.x + at.far * Math.sin(around) + Math.cos(ring) * spread * 1.6
    let y = at.y + 60 * Math.sin(around * 1.7) + Math.sin(ring) * spread + Math.sin(time * 2.2 + index) * 4
    const since = time - callAt
    if (since < 3) {
      const [dx, dy] = [x - callX, y - callY]
      const near = Math.hypot(dx, dy) + 1
      const push = Math.max(0, 1 - near / 330) * 210 * (since < 0.25 ? since * 4 : Math.exp(-(since - 0.25) * 1.5))
      x += dx / near * push
      // Not into the sky, and not into the sand.
      y = Math.max(surfaceAt + size * 1.5, Math.min(groundAt(x) - size, y + dy / near * push))
    }
    return { x, y, flip: Math.max(-1, Math.min(1, Math.cos(around) * 4)), wag: Math.sin(time * 9 + index * 1.7) }
  }
  const bodies = useScenePath(world, (path, now) => {
    'worklet'
    if (at.x + at.far + 300 < now.left || at.x - at.far - 300 > now.left + now.width) return
    for (let index = 0; index < count; index += 1) {
      const { x, y, flip, wag } = place(now, index)
      const long = size * (Math.abs(flip) < 0.15 ? (flip < 0 ? -0.15 : 0.15) : flip)
      path.moveTo(x + long, y)
      path.quadTo(x + long * 0.35, y - size * 0.72, x - long * 0.55, y - size * 0.08)
      path.lineTo(x - long * 1.15, y - size * (0.46 - wag * 0.12))
      path.lineTo(x - long * 1.15, y + size * (0.46 + wag * 0.12))
      path.lineTo(x - long * 0.55, y + size * 0.08)
      path.quadTo(x + long * 0.35, y + size * 0.72, x + long, y)
      path.close()
    }
  })
  const eyes = useScenePath(world, (path, now) => {
    'worklet'
    if (at.x + at.far + 300 < now.left || at.x - at.far - 300 > now.left + now.width) return
    for (let index = 0; index < count; index += 1) {
      const { x, y, flip } = place(now, index)
      path.addCircle(x + size * 0.5 * flip, y - size * 0.08, size * 0.1)
    }
  })
  return (
    <>
      {glow && <Path path={bodies} color={color} opacity={0.3} style="stroke" strokeWidth={14} strokeJoin="round" />}
      <Path path={bodies} color={ink} style="stroke" strokeWidth={4} strokeJoin="round" />
      <Path path={bodies} color={color} />
      <Path path={eyes} color={ink} />
    </>
  )
}

export function Schools({ world }: InWorld) {
  return (
    <>
      <School world={world} at={{ x: 1000, y: 430, far: 330, pace: 0.16, phase: 0 }} count={9} size={19} color="#8FD8F2" />
      <School world={world} at={{ x: 1640, y: 560, far: 420, pace: 0.13, phase: 2 }} count={13} size={22} color="#FFD66B" />
      <School world={world} at={{ x: 2700, y: 500, far: 430, pace: 0.12, phase: 4 }} count={14} size={21} color="#FF9F87" />
      <School world={world} at={{ x: 3900, y: 520, far: 560, pace: 0.1, phase: 1 }} count={16} size={20} color="#D8E6F7" />
      <School world={world} at={{ x: 5300, y: 850, far: 430, pace: 0.09, phase: 3 }} count={11} size={19} color="#8CF5E0" glow />
    </>
  )
}

const [crab, clam, anemone, seahorse, chest, octopus, jelly, , , lantern] = critters.map((_, index) => index)
const clamX = 1835
const anemoneX = 1265
const chestX = 4205
const potX = 3335

/** How far something is open: quickly after a tap, then slowly shut again. */
function opened(time: number, poked: number, length: number) {
  'worklet'
  const since = time - poked
  if (since > length) return 0
  return Math.min(1, since * 5) * Math.min(1, (length - since) * 1.6)
}

function Clam({ world }: InWorld) {
  const y = groundAt(clamX) + 10
  const lid = useDerivedValue(() => {
    const { time, pokes } = world.get()
    // It also takes a breath by itself.
    const open = Math.max(opened(time, pokes[clam], 4.2), 0.16 * Math.max(0, Math.sin(time * 0.5)))
    return [{ translateX: clamX }, { translateY: y - 14 - open * 30 }, { scaleY: 1 - open * 0.35 }]
  })
  const pearl = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const open = opened(time, pokes[clam], 4.2)
    return [{ translateX: clamX }, { translateY: y - 16 - open * 12 }, { scale: 0.4 + open * 0.8 }]
  })
  const [base, inside, top, ball] = [pieces.clamBase(), pieces.clamInside(), pieces.clamTop(), pieces.pearl()]
  return base && inside && top && ball && (
    <>
      <Group transform={[{ translateX: clamX }, { translateY: y }]}><Picture picture={inside} /></Group>
      <Group transform={pearl}><Picture picture={ball} /></Group>
      <Group transform={lid}><Picture picture={top} /></Group>
      <Group transform={[{ translateX: clamX }, { translateY: y }]}><Picture picture={base} /></Group>
    </>
  )
}

/** Soft arms, and a clownfish that lives in them and hides from a tap. */
function Anemone({ world }: InWorld) {
  const y = groundAt(anemoneX) + 12
  const arms = (from: number) => (path: ReturnType<typeof Skia.PathBuilder.Make>, { time, pokes }: World) => {
    'worklet'
    const shy = opened(time, pokes[anemone], 2.6)
    for (let arm = from; arm < 11; arm += 2) {
      const lean = (arm - 5) / 5
      const reach = (92 - Math.abs(lean) * 24) * (1 - shy * 0.45)
      const sway = Math.sin(time * 1.3 + arm * 0.9) * 13
      path.moveTo(anemoneX + lean * 32, y)
      path.cubicTo(anemoneX + lean * 44, y - reach * 0.4, anemoneX + lean * 72 + sway * 0.4, y - reach * 0.6, anemoneX + lean * 78 + sway, y - reach)
    }
  }
  const back = useScenePath(world, arms(0))
  const front = useScenePath(world, arms(1))
  const pose = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const shy = opened(time, pokes[anemone], 2.6)
    const around = time * 0.7
    return {
      x: anemoneX + 46 * Math.sin(around) * (1 - shy), y: y - 74 - 12 * Math.sin(time * 1.6) + shy * 46, flip: Math.max(-1, Math.min(1, Math.cos(around) * 4)),
      tilt: 0.08 * Math.sin(time * 1.6), size: 1 - shy * 0.25, beat: time * 6,
    }
  })
  return (
    <>
      <Path path={back} color={ink} style="stroke" strokeWidth={21} strokeCap="round" />
      <Path path={back} color="#E67FB0" style="stroke" strokeWidth={15} strokeCap="round" />
      <Bending sprite={art.clown()} width={66} pose={pose} along />
      <Path path={front} color={ink} style="stroke" strokeWidth={21} strokeCap="round" />
      <Path path={front} color="#FFA6CB" style="stroke" strokeWidth={15} strokeCap="round" />
    </>
  )
}

function Chest({ world }: InWorld) {
  const y = groundAt(chestX) + 14
  const lid = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const open = Math.max(opened(time, pokes[chest], 4.6), 0.1 * Math.max(0, Math.sin(time * 0.9)))
    return [{ translateX: chestX - 62 }, { translateY: y - 44 }, { rotate: -open * 1.05 }]
  })
  const treasure = useDerivedValue(() => {
    const { time, pokes } = world.get()
    return [{ translateX: chestX }, { translateY: y - 34 - opened(time, pokes[chest], 4.6) * 12 }]
  })
  const shine = useDerivedValue(() => {
    const { time, pokes } = world.get()
    return opened(time, pokes[chest], 4.6) * 0.75
  })
  const [box, top, gold] = [pieces.chest(), pieces.lid(), pieces.gold()]
  return box && top && gold && (
    <>
      <Circle cx={chestX} cy={y - 60} r={150} opacity={shine}><RadialGradient c={vec(chestX, y - 60)} r={150} colors={['#FFF2A8', '#FFE66D00']} /></Circle>
      <Group transform={treasure}><Picture picture={gold} /></Group>
      <Group transform={lid}><Picture picture={top} /></Group>
      <Group transform={[{ translateX: chestX }, { translateY: y }]}><Picture picture={box} /></Group>
    </>
  )
}

/** The octopus peeks out of its pot now and then, and pops right up for a tap. */
function Octopus({ world }: InWorld) {
  const y = groundAt(potX) + 14
  const pose = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const peek = Math.max(0, Math.min(1, Math.sin(time * 0.42) * 2.4)) * 0.52
    const up = Math.max(peek, opened(time, pokes[octopus], 3.4))
    return { x: potX, y: y - 38 - up * 92, flip: 1, tilt: 0.09 * Math.sin(time * 2.1) * up, size: 0.72 + 0.28 * up, beat: time * 3 }
  })
  const [inside, pot] = [pieces.potInside(), pieces.pot()]
  return inside && pot && (
    <>
      <Group transform={[{ translateX: potX }, { translateY: y }]}><Picture picture={inside} /></Group>
      <Bending sprite={art.octopus()} width={88} pose={pose} />
      <Group transform={[{ translateX: potX }, { translateY: y }]}><Picture picture={pot} /></Group>
    </>
  )
}

function Glow({ world, index, size, color }: InWorld & { index: number; size: number; color: string }) {
  const transform = useDerivedValue(() => {
    const { time, pokes, left, width } = world.get()
    const { x, y } = critterAt(index, time, pokes[index])
    if (x < left - size || x > left + width + size) return away
    return [{ translateX: x }, { translateY: y }, { scale: 0.85 + 0.1 * Math.sin(time * 1.3 + index) + opened(time, pokes[index], 3) * 0.7 }]
  })
  return (
    <Group transform={transform}>
      <Circle cx={0} cy={0} r={size}><RadialGradient c={vec(0, 0)} r={size} colors={[color + '88', color + '33', color + '00']} positions={[0, 0.45, 1]} /></Circle>
    </Group>
  )
}

function Jelly({ world, which }: InWorld & { which: number }) {
  const index = jelly + which
  const pose = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const { x, y } = critterAt(index, time, pokes[index])
    const beat = Math.sin(time * 1.9 + which * 2)
    return { x, y: y - beat * 7, flip: 1 + beat * 0.08, tilt: 0.1 * Math.sin(time * 0.5 + which), size: 1 - beat * 0.04 + opened(time, pokes[index], 1.2) * 0.16, beat: time * 2.4 + which }
  })
  return <Bending sprite={art.jellies[which]()} width={[96, 128, 82][which]} pose={pose} bend={1} />
}

/** Everyone who answers a tap. Those that stand in the sand are drawn before it. */
export function Critters({ world }: InWorld) {
  const horse = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const { x, y } = critterAt(seahorse, time, pokes[seahorse])
    const since = time - pokes[seahorse]
    // A tapped seahorse twirls.
    return { x, y, flip: since < 1.4 ? Math.cos(since / 1.4 * Math.PI * 4) : 1, tilt: 0.1 * Math.sin(time * 0.83), size: 1, beat: time * 3 }
  })
  const lamp = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const { x, y } = critterAt(lantern, time, pokes[lantern])
    const since = time - pokes[lantern]
    return { x, y, flip: Math.max(-1, Math.min(1, Math.cos(time * 0.11) * 9)), tilt: 0.05 * Math.sin(time * 0.5) + (since < 0.8 ? 0.25 * Math.sin(since * 24) * (0.8 - since) : 0), size: 1, beat: time * 4 }
  })
  return (
    <>
      <Glow world={world} index={jelly} size={190} color="#C9B2FF" />
      <Glow world={world} index={jelly + 1} size={240} color="#FF9FC4" />
      <Glow world={world} index={jelly + 2} size={170} color="#8CEBFA" />
      <Glow world={world} index={lantern} size={210} color="#FFE98A" />
      <Jelly world={world} which={0} />
      <Jelly world={world} which={1} />
      <Jelly world={world} which={2} />
      <Bending sprite={art.lantern()} width={150} pose={lamp} along />
      <Bending sprite={art.seahorse()} width={82} pose={horse} />
      <Octopus world={world} />
      <Chest world={world} />
      <Clam world={world} />
      <Anemone world={world} />
    </>
  )
}

/** What lies on the sand, the crab that walks there, and the bubbles a tapped critter lets out. */
export function SceneryInFront({ world }: InWorld) {
  const walk = useDerivedValue(() => {
    const { time, pokes } = world.get()
    const { x, y } = critterAt(crab, time, pokes[crab])
    return { x, y: y + Math.abs(Math.sin(time * 5)) * -3 + 10, flip: 1, tilt: Math.sin(time * 5) * 0.05, size: 1, beat: time * 5 }
  })
  const bubbles = useScenePath(world, (path, { time, pokes }) => {
    'worklet'
    for (let index = 0; index < pokes.length; index += 1) {
      const since = time - pokes[index]
      if (since > 2.4) continue
      const { x, y } = critterAt(index, pokes[index], pokes[index])
      for (let bubble = 0; bubble < 12; bubble += 1) {
        const age = since - bubble * 0.09
        if (age <= 0 || age > 1.4) continue
        const reach = (4 + (bubble % 4) * 3) * Math.min(1, age * 5) * Math.min(1, (1.4 - age) * 4)
        path.addCircle(x + Math.sin(bubble * 2.4) * 34 + Math.sin(age * 5 + bubble) * 8, y - 20 - age * 150, Math.max(0.1, reach))
      }
    }
  })
  return (
    <>
      {scenery()?.map(({ front }, index) => front && <Picture key={index} picture={front} />)}
      <Bending sprite={art.crab()} width={96} pose={walk} bend={0.2} />
      <Path path={bubbles} color="#FFFFFF66" />
      <Path path={bubbles} color="#FFFFFFE6" style="stroke" strokeWidth={2} />
    </>
  )
}
