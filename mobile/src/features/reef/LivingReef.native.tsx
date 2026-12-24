import { Canvas, Circle, Fill, FilterMode, Group, ImageShader, MipmapMode, Oval, Path, RadialGradient, Rect, Shader, Skia, vec } from '@shopify/react-native-skia'
import { useIsFocused } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState, StyleSheet, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { makeMutable, useAnimatedReaction, useDerivedValue, useFrameCallback, useSharedValue } from 'react-native-reanimated'
import type { FrameInfo, SharedValue } from 'react-native-reanimated'
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets'

import { keepsakeStamps } from '../../../../shared/finishFind'
import { theme } from '../../ui/theme'
import { useReduceMotion } from '../../ui/useReduceMotion'
import { cutoutSprite, drawingSprite } from './creatureSprite.native'
import type { CreatureSprite } from './creatureSprite.native'
import { ReefArtwork } from './ReefArtwork'
import { creatureFor } from './reefCreature'
import type { Creature } from './reefCreature'
import { bubbleRadius, callOver, copyWorld, createSwimmer, createWorld, gather, grownBy, isBubbled, placeSwimmer, poke, resizeWorld, resumeWorld, shapeOf, stepWorld, swimmerAt, tickle } from './reefLife'
import type { Start, World } from './reefLife'
import type { LivingReefProps, ReefResident } from './reefResident'
import { bendShader, waterShader } from './reefShaders'
import { critterUnder, dragWindow, goToward, groundAt, headedFor, holdWindow, jumpToward, placeIn, releaseWindow, seaScale } from './reefWorld'
import { Critters, FarSea, Kelp, Sand, SceneryBehind, SceneryInFront, Schools, Turtle } from './SeaLife.native'
import { useScenePath } from './useScenePath.native'
import { usePostcardPixels } from './usePostcardPixels'

const water = Skia.RuntimeEffect.Make(waterShader)!
const bending = Skia.RuntimeEffect.Make(bendShader)!
const smooth = { filter: FilterMode.Linear, mipmap: MipmapMode.None }
/** A small drawing grows to be seen, but a dot stays a dot. */
const mostGrowth = 2.2

/** The reef as it was last left. The screen reloads after every send, and the swimmers carry on from here. */
const lastWorld = makeMutable<World | null>(null)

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

  const transform = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    if (!swimmer) return [{ translateX: -9999 }]
    // Edge-on, a drawing is as thin as paper. It is never nothing at all.
    const flip = Math.abs(swimmer.flip) < 0.07 ? (swimmer.flip < 0 ? -0.07 : 0.07) : swimmer.flip
    const bubbled = isBubbled(swimmer) ? 0.8 * grownBy(swimmer) : 1
    const shape = shapeOf(swimmer)
    return [
      { translateX: swimmer.x }, { translateY: swimmer.y }, { rotate: swimmer.tilt + swimmer.spin },
      { scaleX: flip * bubbled * shape.across }, { scaleY: bubbled * shape.down },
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
    if (!swimmer) return { x: 0, y: 0, width: 0, height: 0 }
    const floor = groundAt(swimmer.x) + 20
    const half = width * 0.42 * grownBy(swimmer) * (0.7 + 0.3 * Math.max(0, 1 - (floor - swimmer.y) / 700)) * Math.max(0.35, Math.abs(swimmer.flip))
    return { x: swimmer.x - half, y: floor - 6, width: half * 2, height: 12 }
  })
  const shadowOpacity = useDerivedValue(() => {
    const swimmer = world.get().swimmers[slot]
    return swimmer ? 0.26 * Math.max(0, 1 - (groundAt(swimmer.x) - swimmer.y) / 620) : 0
  })

  const radius = bubbleRadius({ halfWidth: width / 2, halfHeight: height / 2 })
  const bubble = useDerivedValue(() => {
    const now = world.get()
    const swimmer = now.swimmers[slot]
    if (!swimmer || !isBubbled(swimmer)) return [{ translateX: -9999 }]
    const grown = grownBy(swimmer)
    return [{ translateX: swimmer.x }, { translateY: swimmer.y },
      { scaleX: grown * (1 + 0.025 * Math.sin(now.time * 4.1)) }, { scaleY: grown * (1 - 0.025 * Math.sin(now.time * 4.1)) }]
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

export function LivingReef({ width: across, height: down, side: sideOnScreen, residents, greet, go, onPage = false, preview = false, onCutoutFailed, onPlace, onGo }: LivingReefProps) {
  // Everything below is in sea units, and the camera turns them into points on the screen.
  const unit = seaScale(across, down)
  const [width, height, side] = [across / unit, down / unit, sideOnScreen / unit]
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
  const [seed] = useState(() => Date.now() % 100000 + 1)
  const [opening] = useState(() => {
    const start = createWorld(width, height, [null, null], seed)
    // A preview stays put, in open water.
    return preview ? { ...start, level: 0.8, tourAt: Infinity } : start
  })
  const world = useSharedValue<World>(opening)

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
        resumeWorld(now as unknown as World, last)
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
        callOver(reef, reef.left + reef.width * (greet === 0 ? 0.25 : 0.75), reef.top + reef.height * 0.5)
        return now
      })
    })
  }, [greet, reduceMotion, world])

  // A press on one of the arrows.
  // Each press counts once: not again when Reduce Motion changes, nor when the reef is drawn anew.
  const answered = useRef(go)
  useEffect(() => {
    if (!go || go === answered.current) return
    answered.current = go
    const { direction } = go
    scheduleOnUI(() => {
      'worklet'
      world.modify((now) => {
        'worklet'
        const reef = now as unknown as World
        if (reduceMotion) {
          jumpToward(reef, reef.time, direction)
          gather(reef)
        } else goToward(reef, reef.time, direction)
        return now
      })
      if (onGo) scheduleOnRN(onGo, headedFor(world.get()))
    })
  }, [go, onGo, reduceMotion, world])
  useAnimatedReaction(() => placeIn(world.get()), (place, before) => {
    if (onPlace && place !== before) scheduleOnRN(onPlace, place)
  }, [onPlace])

  const uniforms = useDerivedValue(() => {
    const { left, top, time } = world.get()
    return { size: [across, down], corner: [left, top], unit, t: time + 7 }
  })
  const camera = useDerivedValue(() => {
    const { left, top } = world.get()
    return [{ scale: unit }, { translateX: -left }, { translateY: -top }]
  })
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

  const gesture = useMemo(() => {
    const change = (run: (reef: World) => void) => {
      'worklet'
      world.modify((now) => {
        'worklet'
        run(now as unknown as World)
        return now
      })
    }
    // A child's tap may slip this far. Any further is a drag, and never both.
    const slip = 12
    // A finger on the water holds the window still. Dragging moves it, and a flick sends it gliding.
    const look = Gesture.Pan().minDistance(slip).averageTouches(true).enabled(!preview && !onPage)
      .onBegin(() => change((reef) => {
        'worklet'
        holdWindow(reef)
      }))
      .onChange(({ changeX, changeY }) => change((reef) => {
        'worklet'
        dragWindow(reef, changeX / unit, changeY / unit)
        if (reduceMotion) gather(reef)
      }))
      .onFinalize(({ velocityX, velocityY }, moved) => change((reef) => {
        'worklet'
        const flick = moved && !reduceMotion ? 1 / unit : 0
        releaseWindow(reef, reef.time, velocityX * flick, velocityY * flick)
      }))
    const touch = Gesture.Tap().maxDuration(400).maxDistance(slip).enabled(!preview && moving)
      .onEnd(({ x, y }) => change((reef) => {
        'worklet'
        const [atX, atY] = [reef.left + x / unit, reef.top + y / unit]
        const slot = swimmerAt(reef, atX, atY)
        const critter = slot < 0 ? critterUnder(reef.pokes, reef.time, atX, atY) : -1
        if (slot >= 0) tickle(reef, slot)
        else if (critter >= 0) poke(reef, critter)
        else callOver(reef, atX, atY)
      }))
    return Gesture.Simultaneous(look, touch)
  }, [moving, onPage, preview, reduceMotion, unit, world])

  return (
    // VoiceOver reads each drawing's own label, which the screen lays over this. Play by touch needs no words.
    <GestureDetector gesture={gesture}>
      <View accessible={false} style={{ width: across, height: down }}>
        <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Fill><Shader source={water} uniforms={uniforms} /></Fill>
          <FarSea world={world} unit={unit} width={width} height={height} />
          <Group transform={camera}>
            <SceneryBehind />
            {!preview && <Kelp world={world} />}
            {!preview && <Schools world={world} />}
            {!preview && <Turtle world={world} alone={!residents.length} />}
            {!preview && <Critters world={world} />}
            <Sand world={world} />
            <SceneryInFront world={world} />
            {casts.map(({ cast }, slot) => cast && <Swimming key={slot} world={world} slot={slot} cast={cast} side={side} />)}
            <Path path={calls} opacity={callOpacity} color="#FFFFFF" style="stroke" strokeWidth={3} />
          </Group>
        </Canvas>
        {/* A drawing that can't be lifted off its page is still here, just not swimming. */}
        {residents.map((resident) => resident.kind === 'drawing' && casts[resident.slot].failed && (
          <View key={resident.slot} pointerEvents="none" style={{
            position: 'absolute', top: (down - sideOnScreen) / 2, left: across * (preview ? 0.5 : resident.slot === 0 ? 0.28 : 0.72) - sideOnScreen / 2,
          }}>
            <ReefArtwork appearance={resident.appearance} side={sideOnScreen} />
          </View>
        ))}
      </View>
    </GestureDetector>
  )
}
