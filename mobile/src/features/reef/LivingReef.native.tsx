import { Canvas, Circle, Fill, FilterMode, Group, ImageShader, MipmapMode, Oval, Path, RadialGradient, Rect, Shader, Skia, vec } from '@shopify/react-native-skia'
import type { SkPathBuilder } from '@shopify/react-native-skia'
import { useIsFocused } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState, Pressable, StyleSheet, View } from 'react-native'
import type { GestureResponderEvent } from 'react-native'
import { makeMutable, useDerivedValue, useFrameCallback, useSharedValue } from 'react-native-reanimated'
import type { FrameInfo, SharedValue } from 'react-native-reanimated'
import { scheduleOnUI } from 'react-native-worklets'

import { keepsakeStamps } from '../../../../shared/finishFind'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { artSprite, cutoutSprite, drawingSprite } from './creatureSprite.native'
import type { CreatureSprite } from './creatureSprite.native'
import { ReefArtwork } from './ReefArtwork'
import { creatureFor } from './reefCreature'
import type { Creature } from './reefCreature'
import { turtleArt } from './ReefIllustration'
import { callOver, copyWorld, createSwimmer, createWorld, isBubbled, placeSwimmer, resizeWorld, stepWorld, swimmerAt, tickle } from './reefLife'
import type { Start, World } from './reefLife'
import type { LivingReefProps, ReefResident } from './reefResident'
import { bendShader, waterShader } from './reefShaders'
import { usePostcardPixels } from './usePostcardPixels'

const water = Skia.RuntimeEffect.Make(waterShader)!
const bending = Skia.RuntimeEffect.Make(bendShader)!
const smooth = { filter: FilterMode.Linear, mipmap: MipmapMode.None }
/** A small drawing grows to be seen, but a dot stays a dot. */
const mostGrowth = 2.2

/** The reef as it was last left. The screen reloads after every send, and the swimmers carry on from here. */
const lastWorld = makeMutable<World | null>(null)

/** A path drawn from the world. Skia's own usePathValue also listens to its result, so it never stops drawing. */
function useScenePath(world: SharedValue<World>, draw: (path: SkPathBuilder, now: World) => void) {
  return useDerivedValue(() => {
    const path = Skia.PathBuilder.Make()
    // Read here, not in `draw`: a derived value only follows shared values it names itself.
    draw(path, world.get())
    return path.detach()
  })
}

type Cast = { sprite: CreatureSprite; creature: Creature; stamp?: string }

function sizeOf(sprite: CreatureSprite, side: number) {
  const scale = Math.min(side / Math.max(sprite.width, sprite.height), side / 1000 * mostGrowth)
  return { width: sprite.width * scale, height: sprite.height * scale }
}

/** Puts a drawing together once. A drawing that can't be painted leaves its place empty instead of closing the reef. */
function paint(make: () => CreatureSprite | null) {
  try { return make() } catch { return null }
}

function useCast(resident: ReefResident | undefined): { cast: Cast | null; failed: boolean } {
  const card = resident?.kind === 'cutout' ? resident.card : undefined
  const pixels = usePostcardPixels(card)
  const appearance = resident?.kind === 'drawing' ? resident.appearance : undefined
  const drawn = useMemo<Cast | null>(() => {
    if (!appearance) return null
    const sprite = paint(() => drawingSprite(appearance))
    return sprite ? {
      sprite, creature: creatureFor(appearance.pictureId),
      stamp: keepsakeStamps.find(({ id }) => id === appearance.document.stamp)?.path,
    } : null
  }, [appearance])

  const uri = pixels?.uri
  const [cutout, setCutout] = useState<{ uri: string; cast: Cast | null }>()
  useEffect(() => {
    if (!uri) return
    let active = true
    void Skia.Data.fromURI(uri).then((data) => {
      if (!active) return
      const image = Skia.Image.MakeImageFromEncoded(data)
      const sprite = image && paint(() => cutoutSprite(image))
      image?.dispose()
      setCutout({ uri, cast: sprite ? { sprite, creature: creatureFor(undefined) } : null })
    }).catch(() => { if (active) setCutout({ uri, cast: null }) })
    return () => { active = false }
  }, [uri])

  if (appearance) return { cast: drawn, failed: !drawn }
  const current = cutout && cutout.uri === uri ? cutout : undefined
  return { cast: current?.cast ?? null, failed: Boolean(card) && (uri === null || current?.cast === null) }
}

/** Puts one drawing in its place in the world. With Reduce Motion (`still`) that is always its home place. */
function useSwimmer(world: SharedValue<World>, slot: number, who: string | undefined, cast: Cast | null, side: number, start: Start, still: boolean,
  width: number, height: number) {
  const placed = useRef<Start>(undefined)
  useEffect(() => {
    const next = who !== undefined && cast ? createSwimmer(who, cast.creature, sizeOf(cast.sprite, side), slot, { width, height }, start) : null
    const again = !still && placed.current === start
    placed.current = next && !still ? start : undefined
    scheduleOnUI(() => {
      'worklet'
      world.modify((now) => {
        'worklet'
        placeSwimmer(now as unknown as World, slot, next, again, still ? null : lastWorld.get())
        return now
      })
    })
  }, [cast, height, side, slot, start, still, who, width, world])
}

/** One bending drawing. `slot` picks its place in the world. */
function Swimming({ world, slot, cast, side }: { world: SharedValue<World>; slot: number; cast: Cast; side: number }) {
  const { sprite, creature, stamp } = cast
  const { width, height } = useMemo(() => sizeOf(sprite, side), [side, sprite])
  const [outerWidth, outerHeight] = [width * sprite.roomX, height * sprite.roomY]
  const floor = useDerivedValue(() => world.get().height * 0.935)

  const transform = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    if (!swimmer) return [{ translateX: -9999 }]
    // Edge-on, a drawing is as thin as paper. It is never nothing at all.
    const flip = Math.abs(swimmer.flip) < 0.07 ? (swimmer.flip < 0 ? -0.07 : 0.07) : swimmer.flip
    const bubbled = isBubbled(swimmer) ? 0.8 : 1
    return [
      { translateX: swimmer.x }, { translateY: swimmer.y }, { rotate: swimmer.tilt + swimmer.spin },
      { scaleX: flip * bubbled * (1 + swimmer.stretch) }, { scaleY: bubbled * (1 - swimmer.stretch * 0.8) },
      { translateX: -outerWidth / 2 }, { translateY: -outerHeight / 2 },
    ]
  })
  const uniforms = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    return {
      size: [outerWidth, outerHeight], inner: [width, height], beat: swimmer?.beat ?? 0, bend: swimmer?.bend ?? 0,
      head: creature.facing, along: creature.motion === 'swim' || creature.motion === 'paddle' ? 1 : 0,
    }
  })

  const shadow = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    const near = swimmer ? Math.max(0, Math.min(1, swimmer.y / floor.get())) : 0
    const half = width * 0.42 * (0.7 + 0.3 * near) * Math.max(0.35, Math.abs(swimmer?.flip ?? 1))
    return { x: (swimmer?.x ?? 0) - half, y: floor.get() - 5, width: half * 2, height: 10 }
  })
  const shadowOpacity = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    return swimmer && swimmer.y < floor.get() ? 0.08 + 0.2 * Math.max(0, swimmer.y / floor.get()) : 0
  })

  const radius = Math.hypot(width, height) * 0.8 / 2 + 12
  const bubble = useDerivedValue(() => {
    const now = world.get()
    const swimmer = now.swimmers[slot]
    if (!swimmer || !isBubbled(swimmer)) return [{ translateX: -9999 }]
    return [{ translateX: swimmer.x }, { translateY: swimmer.y },
      { scaleX: 1 + 0.025 * Math.sin(now.time * 4.1) }, { scaleY: 1 - 0.025 * Math.sin(now.time * 4.1) }]
  })

  const drops = useScenePath(world, (path, now) => {
    'worklet'
    const swimmer = now.swimmers[slot]
    const age = swimmer ? now.time - swimmer.burstAt : 9
    if (!swimmer || age > 1.3) return
    for (let index = 0; index < 13; index += 1) {
      const angle = index * 2.399
      const reach = radius * (0.5 + 0.75 * (1 - Math.exp(-4 * age)) * (0.7 + 0.3 * Math.sin(index * 5.1)))
      const size = (3 + (index % 4) * 2.2) * Math.min(1, (1.3 - age) * 2.4)
      path.addCircle(swimmer.burstX + Math.cos(angle) * reach, swimmer.burstY + Math.sin(angle) * reach - age * age * 46, Math.max(0.1, size))
    }
  })
  const ring = useDerivedValue(() => {
    const now = world.get()
    const age = now.time - (now.swimmers[slot]?.burstAt ?? -9)
    return age < 0.4 ? radius * (0.95 + age * 0.9) : 0
  })
  const ringOpacity = useDerivedValue(() => {
    const now = world.get()
    return Math.max(0, 0.8 - (now.time - (now.swimmers[slot]?.burstAt ?? -9)) * 2)
  })
  const ringX = useDerivedValue(() => world.get().swimmers[slot]?.burstX ?? 0)
  const ringY = useDerivedValue(() => world.get().swimmers[slot]?.burstY ?? 0)

  const tag = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    if (!swimmer || isBubbled(swimmer)) return [{ translateX: -9999 }]
    return [{ translateX: swimmer.tagX }, { translateY: swimmer.tagY }]
  })

  return (
    <>
      <Oval rect={shadow} color="#1B4A63" opacity={shadowOpacity} />
      {stamp && (
        <Group transform={tag}>
          <Circle cx={0} cy={0} r={14} color="#FFFFFFB0" />
          <Circle cx={0} cy={0} r={14} color={theme.colors.surface} style="stroke" strokeWidth={1.5} />
          <Group transform={[{ translateX: -10 }, { translateY: -10 }, { scale: 20 / 32 }]}>
            <Path path={stamp} color="#A44632" style="stroke" strokeWidth={2.4} strokeCap="round" strokeJoin="round" />
          </Group>
        </Group>
      )}
      <Group transform={transform}>
        <Rect x={0} y={0} width={outerWidth} height={outerHeight}>
          <Shader source={bending} uniforms={uniforms}>
            <ImageShader image={sprite.image} fit="fill" tx="decal" ty="decal" sampling={smooth} rect={{ x: 0, y: 0, width: outerWidth, height: outerHeight }} />
          </Shader>
        </Rect>
      </Group>
      <Group transform={bubble}>
        <Circle cx={0} cy={0} r={radius}>
          <RadialGradient c={vec(-radius * 0.25, -radius * 0.3)} r={radius * 1.25}
            colors={['#FFFFFF08', '#FFFFFF14', '#DDF6FF66', '#FFFFFFB0']} positions={[0, 0.55, 0.88, 1]} />
        </Circle>
        <Circle cx={0} cy={0} r={radius} color="#FFFFFFE0" style="stroke" strokeWidth={2} />
        <Path path={`M${-radius * 0.72} ${-radius * 0.36}A${radius * 0.82} ${radius * 0.82} 0 0 1 ${-radius * 0.3} ${-radius * 0.76}`}
          color="#FFFFFFE6" style="stroke" strokeWidth={radius * 0.07} strokeCap="round" />
      </Group>
      <Circle cx={ringX} cy={ringY} r={ring} opacity={ringOpacity} color="#FFFFFF" style="stroke" strokeWidth={3} />
      <Path path={drops} color="#FFFFFF66" />
      <Path path={drops} color="#FFFFFFE6" style="stroke" strokeWidth={1.6} />
    </>
  )
}

/** A clump of plants that leans with the water. Drawn twice, dark then light, for the same inked edge as the other art. */
function Plants({ world, at, blades, tall, color }: { world: SharedValue<World>; at: number; blades: number; tall: number; color: string }) {
  const path = useScenePath(world, (builder, { time, width, height }) => {
    'worklet'
    const base = height * 0.965
    for (let blade = 0; blade < blades; blade += 1) {
      const x = width * at + (blade - (blades - 1) / 2) * 15
      const reach = height * tall * (0.72 + 0.28 * Math.sin(blade * 2.7 + 1))
      const lean = Math.sin(time * 1.05 + blade * 0.7 + at * 9) * reach * 0.13
      const tip = Math.sin(time * 1.05 + blade * 0.7 + at * 9 - 0.9) * reach * 0.24
      builder.moveTo(x, base)
      builder.cubicTo(x - 5, base - reach * 0.35, x + lean + 7, base - reach * 0.65, x + tip, base - reach)
    }
  })
  return (
    <>
      <Path path={path} color={theme.colors.ink} style="stroke" strokeWidth={11} strokeCap="round" />
      <Path path={path} color={color} style="stroke" strokeWidth={7} strokeCap="round" />
    </>
  )
}

const coralPath = 'M0 0V-42M0 -14Q-20 -16 -20 -36M0 -22Q18 -24 19 -46M-20 -28Q-31 -30 -32 -42M19 -36Q30 -38 31 -52M0 -42Q-3 -52 -8 -58'
const rockPath = 'M-74 6-60-22-32-34-12-29 14-46 42-38 66-14 78 8Q0 22-74 6Z'

function Scenery({ width, height }: { width: number; height: number }) {
  const scale = Math.max(0.62, Math.min(1.25, height / 420))
  return (
    <>
      <Group transform={[{ translateX: width * 0.79 }, { translateY: height * 0.955 }, { scale }]}>
        <Path path={rockPath} color="#CDB9EA" />
        <Path path="M-60-22-26-26-12-29M14-46 30-26 58-20" color={theme.colors.ink} style="stroke" strokeWidth={2} opacity={0.35} strokeCap="round" strokeJoin="round" />
        <Path path={rockPath} color={theme.colors.ink} style="stroke" strokeWidth={2.5} strokeJoin="round" />
      </Group>
      <Group transform={[{ translateX: width * 0.2 }, { translateY: height * 0.965 }, { scale: scale * 1.15 }]}>
        <Path path={coralPath} color={theme.colors.ink} style="stroke" strokeWidth={12} strokeCap="round" />
        <Path path={coralPath} color={theme.colors.coral} style="stroke" strokeWidth={7.5} strokeCap="round" />
      </Group>
    </>
  )
}

/** The reef's own turtle, far away and small, so a new reef already has someone in it. */
function Turtle({ world, sprite, alone }: { world: SharedValue<World>; sprite: CreatureSprite; alone: boolean }) {
  const { width, height } = useMemo(() => sizeOf({ ...sprite, width: 1000, height: 1000 * sprite.height / sprite.width }, 1), [sprite])
  const share = useDerivedValue(() => Math.min(alone ? 190 : 104, world.get().width * (alone ? 0.42 : 0.2)) / Math.max(width, height))
  const transform = useDerivedValue(() => {
    const { time, width: wide, height: high } = world.get()
    const around = time * (alone ? 0.2 : 0.13)
    const size = share.get()
    const flip = Math.max(-1, Math.min(1, Math.cos(around) * 5))
    return [
      { translateX: wide * (0.5 + 0.34 * Math.sin(around)) }, { translateY: high * (alone ? 0.48 : 0.3) + Math.sin(time * 0.6) * high * 0.05 },
      { rotate: Math.sin(time * 0.6 + 1.2) * 0.1 }, { scaleX: size * (Math.abs(flip) < 0.07 ? 0.07 : flip) }, { scaleY: size },
      { translateX: -width * sprite.roomX / 2 }, { translateY: -height * sprite.roomY / 2 },
    ]
  })
  const uniforms = useDerivedValue(() => ({
    size: [width * sprite.roomX, height * sprite.roomY], inner: [width, height], beat: world.get().time * 2.6, bend: 0.55, head: 1, along: 1,
  }))
  const rect = { x: 0, y: 0, width: width * sprite.roomX, height: height * sprite.roomY }
  return (
    <Group transform={transform} opacity={alone ? 1 : 0.75}>
      <Rect rect={rect}>
        <Shader source={bending} uniforms={uniforms}><ImageShader image={sprite.image} fit="fill" tx="decal" ty="decal" sampling={smooth} rect={rect} /></Shader>
      </Rect>
    </Group>
  )
}

export function LivingReef({ width, height, side, residents, greet, preview = false, onCutoutFailed }: LivingReefProps) {
  const reduceMotion = useReduceMotion(true)
  const focused = useIsFocused()
  const [awake, setAwake] = useState(AppState.currentState !== 'background')
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setAwake(state === 'active'))
    return () => subscription.remove()
  }, [])

  const here = [0, 1].map((slot) => residents.find((resident) => resident.slot === slot))
  const first = useCast(here[0])
  const second = useCast(here[1])
  const casts = [first, second]
  const unopened = here.find((resident, slot) => resident?.kind === 'cutout' && casts[slot].failed)?.id
  useEffect(() => { if (unopened !== undefined) onCutoutFailed?.(unopened) }, [onCutoutFailed, unopened])
  const turtle = useMemo(() => preview ? null : paint(() => artSprite(turtleArt, 120, 84)), [preview])
  const [seed] = useState(() => Date.now() % 100000 + 1)
  const world = useSharedValue<World>(createWorld(width, height, [null, null], seed))

  const moving = focused && awake && !reduceMotion
  useEffect(() => {
    scheduleOnUI(() => {
      'worklet'
      world.modify((now) => {
        'worklet'
        resizeWorld(now as unknown as World, width, height)
        const last = lastWorld.get()
        if (last && !preview) resizeWorld(last, width, height)
        return now
      })
    })
  }, [height, preview, width, world])
  useEffect(() => {
    if (preview) return
    scheduleOnUI(() => {
      'worklet'
      const last = lastWorld.get()
      if (last) world.modify((now) => {
        'worklet'
        const reef = now as unknown as World
        reef.time = last.time
        reef.nextPlay = last.nextPlay
        return now
      })
    })
  }, [preview, world])
  // Kept when this reef stops being the one in front, by leaving or by closing. One that is behind another changes nothing.
  useEffect(() => {
    if (preview || !focused) return
    return () => {
      scheduleOnUI(() => {
        'worklet'
        lastWorld.set(copyWorld(world.get()))
      })
    }
  }, [focused, preview, world])
  const startOf = (slot: number): Start => preview ? 'held' : here[slot]?.entrance && !reduceMotion ? 'arrive' : 'roam'
  useSwimmer(world, 0, here[0]?.id, first.cast, side, startOf(0), reduceMotion, width, height)
  useSwimmer(world, 1, here[1]?.id, second.cast, side, startOf(1), reduceMotion, width, height)

  const onFrame = useCallback((frame: FrameInfo) => {
    'worklet'
    const elapsed = (frame.timeSincePreviousFrame ?? 0) / 1000
    world.modify((now) => {
      'worklet'
      stepWorld(now as unknown as World, elapsed)
      return now
    })
  }, [world])
  const frames = useFrameCallback(onFrame, false)
  useEffect(() => {
    frames.setActive(moving)
    return () => frames.setActive(false)
  }, [frames, moving])

  useEffect(() => {
    if (greet === undefined || reduceMotion) return
    scheduleOnUI(() => {
      'worklet'
      world.modify((now) => {
        'worklet'
        const reef = now as unknown as World
        callOver(reef, reef.width * (greet === 0 ? 0.25 : 0.75), reef.height * 0.5)
        return now
      })
    })
  }, [greet, reduceMotion, world])

  const uniforms = useDerivedValue(() => ({ size: [width, height], t: world.get().time + 7 }))
  const calls = useScenePath(world, (path, { time, callAt, callX, callY }) => {
    'worklet'
    for (let index = 0; index < 3; index += 1) {
      const age = time - callAt - index * 0.16
      if (age <= 0 || age > 0.9) continue
      const reach = 6 + age * 58
      path.addOval({ x: callX - reach, y: callY - reach * 0.62, width: reach * 2, height: reach * 1.24 })
    }
  })
  const callOpacity = useDerivedValue(() => {
    const { time, callAt } = world.get()
    return Math.max(0, 0.9 - (time - callAt) * 0.8)
  })

  const touch = (event: GestureResponderEvent) => {
    if (!moving) return
    const { locationX, locationY } = event.nativeEvent
    scheduleOnUI(() => {
      'worklet'
      world.modify((now) => {
        'worklet'
        const reef = now as unknown as World
        const slot = swimmerAt(reef, locationX, locationY)
        if (slot >= 0) tickle(reef, slot)
        else callOver(reef, locationX, locationY)
        return now
      })
    })
  }

  return (
    // VoiceOver reads each drawing's own label, which the screen lays over this. Play by touch needs no words.
    <Pressable accessible={false} disabled={preview} onPress={touch} style={{ width, height }}>
      <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
        <Fill><Shader source={water} uniforms={uniforms} /></Fill>
        {turtle && <Turtle world={world} sprite={turtle} alone={!residents.length} />}
        <Scenery width={width} height={height} />
        <Plants world={world} at={0.09} blades={4} tall={0.3} color="#6CC5A1" />
        <Plants world={world} at={0.93} blades={3} tall={0.24} color="#8FD3B6" />
        {casts.map(({ cast }, slot) => cast && <Swimming key={slot} world={world} slot={slot} cast={cast} side={side} />)}
        <Path path={calls} opacity={callOpacity} color="#FFFFFF" style="stroke" strokeWidth={2.5} />
        <Plants world={world} at={0.985} blades={3} tall={0.17} color="#4FB08A" />
      </Canvas>
      {/* A drawing that can't be lifted off its page is still here, just not swimming. */}
      {residents.map((resident) => resident.kind === 'drawing' && casts[resident.slot].failed && (
        <View key={resident.slot} pointerEvents="none" style={{
          position: 'absolute', top: (height - side) / 2, left: width * (preview ? 0.5 : resident.slot === 0 ? 0.28 : 0.72) - side / 2,
        }}>
          <ReefArtwork appearance={resident.appearance} side={side} />
        </View>
      ))}
    </Pressable>
  )
}
