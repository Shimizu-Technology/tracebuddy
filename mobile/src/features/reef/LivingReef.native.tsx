import { Canvas, Fill, Group, Path, Shader, Skia } from '@shopify/react-native-skia'
import { useIsFocused } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AppState, PixelRatio, StyleSheet, View } from 'react-native'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import { makeMutable, useAnimatedReaction, useDerivedValue, useFrameCallback, useSharedValue } from 'react-native-reanimated'
import type { FrameInfo } from 'react-native-reanimated'
import { scheduleOnRN, scheduleOnUI } from 'react-native-worklets'

import { useReduceMotion } from '../../ui/useReduceMotion'
import { room } from './creatureSprite.native'
import { callOver, castWorld, copyWorld, createSwimmer, createWorld, gather, poke, resizeWorld, resumeWorld, stepWorld, swimmerAt, tickle } from './reefLife'
import type { World } from './reefLife'
import { pixelsFor } from './reefResident'
import type { LivingReefProps } from './reefResident'
import { waterShader } from './reefShaders'
import { critterUnder, dragWindow, goToward, headedFor, holdWindow, isFar, jumpToward, lookFrom, pinchWindow, placeIn, placeToward, releaseWindow, seaScale, zoomWindow } from './reefWorld'
import { Critters, FarSea, Kelp, Sand, SceneryBehind, SceneryInFront, Schools, Turtle } from './SeaLife.native'
import { sizeOf, swimmerArt } from './swimmerArt.native'
import { Swimmers } from './Swimmers.native'
import { useReefCast } from './useReefCast.native'
import { useScenePath } from './useScenePath.native'

const water = Skia.RuntimeEffect.Make(waterShader)!

/** The reef as it was last left. The screen reloads after every send, and the swimmers carry on from here. */
const lastWorld = makeMutable<World | null>(null)

export function LivingReef({ width: across, height: down, side: sideOnScreen, residents, crowd = residents.length, go, zoom, onPage = false, onCutoutFailed, onLook, onGo }: LivingReefProps) {
  // Everything below is in sea units, and the camera turns them into points on the screen. `unit` is for the window up close.
  const unit = seaScale(across, down)
  const [width, height, side] = [across / unit, down / unit, sideOnScreen / unit]
  const reduceMotion = useReduceMotion(true)
  const focused = useIsFocused()
  const [awake, setAwake] = useState(AppState.currentState !== 'background')
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => setAwake(state === 'active'))
    return () => subscription.remove()
  }, [])

  const { cast, failed } = useReefCast(residents, pixelsFor(crowd, sideOnScreen * PixelRatio.get() * (1 + 2 * room)))
  const unopened = failed[0]
  useEffect(() => { if (unopened !== undefined) onCutoutFailed?.(unopened) }, [onCutoutFailed, unopened])
  const art = useMemo(() => Object.fromEntries(cast.map((member) => [member.who, swimmerArt(member, side)])), [cast, side])

  const [seed] = useState(() => Date.now() % 100000 + 1)
  const [opening] = useState(() => createWorld(width, height, seed))
  const world = useSharedValue<World>(opening)
  /** Changes the world in place on the UI thread, which redraws the reef. */
  const change = useCallback((run: (reef: World) => void) => {
    'worklet'
    world.modify((now) => {
      'worklet'
      run(now as unknown as World)
      return now
    })
  }, [world])

  const moving = focused && awake && !reduceMotion
  useEffect(() => {
    scheduleOnUI(() => {
      'worklet'
      const last = lastWorld.get()
      if (last) resizeWorld(last, width, height)
      change((reef) => {
        'worklet'
        resizeWorld(reef, width, height)
        if (reduceMotion) gather(reef)
      })
    })
  }, [change, height, reduceMotion, width])
  useEffect(() => {
    scheduleOnUI(() => {
      'worklet'
      const last = lastWorld.get()
      if (last) change((reef) => {
        'worklet'
        resumeWorld(reef, last)
      })
    })
  }, [change])
  // Kept when this reef stops being the one in front, by leaving or by closing. One that is behind another changes nothing.
  useEffect(() => {
    if (!focused) return
    return () => {
      scheduleOnUI(() => {
        'worklet'
        lastWorld.set(copyWorld(world.get()))
      })
    }
  }, [focused, world])

  // Puts everyone in the sea. With Reduce Motion nobody arrives in a bubble: they are simply there.
  const placed = useRef<ReadonlyMap<string, boolean>>(new Map())
  useEffect(() => {
    const arrives = ({ entrance }: { entrance: boolean }) => entrance && !reduceMotion
    const swimmers = cast.map((member) => createSwimmer(member.who, member.creature, sizeOf(member.sprite, side), arrives(member) ? 'arrive' : 'roam'))
    const again = cast.map((member) => placed.current.get(member.who) === arrives(member))
    placed.current = new Map(cast.map((member) => [member.who, arrives(member)]))
    scheduleOnUI(() => {
      'worklet'
      change((reef) => {
        'worklet'
        castWorld(reef, swimmers, again, lastWorld.get())
        if (reduceMotion) gather(reef)
      })
    })
  }, [cast, change, reduceMotion, side])

  const onFrame = useCallback((frame: FrameInfo) => {
    'worklet'
    const elapsed = (frame.timeSincePreviousFrame ?? 0) / 1000
    change((reef) => {
      'worklet'
      stepWorld(reef, elapsed)
    })
  }, [change])
  const frames = useFrameCallback(onFrame, false)
  useEffect(() => {
    frames.setActive(moving)
    return () => frames.setActive(false)
  }, [frames, moving])

  // A press on one of the arrows, or on the glass that looks far and close.
  // Each press counts once: not again when Reduce Motion changes, nor when the reef is drawn anew.
  const answered = useRef(go)
  useEffect(() => {
    if (!go || go === answered.current) return
    answered.current = go
    const { direction } = go
    scheduleOnUI(() => {
      'worklet'
      change((reef) => {
        'worklet'
        if (reduceMotion) {
          jumpToward(reef, reef.time, direction)
          gather(reef)
        } else goToward(reef, reef.time, direction)
      })
      if (onGo) scheduleOnRN(onGo, headedFor(world.get()))
    })
  }, [change, go, onGo, reduceMotion, world])
  const zoomed = useRef(zoom)
  useEffect(() => {
    if (!zoom || zoom === zoomed.current) return
    zoomed.current = zoom
    const { far } = zoom
    scheduleOnUI(() => {
      'worklet'
      change((reef) => {
        'worklet'
        lookFrom(reef, reef.time, far, reduceMotion)
        if (reduceMotion) gather(reef)
      })
    })
  }, [change, reduceMotion, zoom])
  // One number, so the screen hears only of changes.
  useAnimatedReaction(() => {
    const now = world.get()
    return placeIn(now) * 1000 + (placeToward(now, -1) + 1) * 100 + (placeToward(now, 1) + 1) * 10 + (isFar(now) ? 1 : 0)
  }, (look, before) => {
    if (!onLook || look === before) return
    const [place, left, right] = [Math.floor(look / 1000), Math.floor(look / 100) % 10 - 1, Math.floor(look / 10) % 10 - 1]
    scheduleOnRN(onLook, { place, left, right, far: look % 10 === 1 })
  }, [onLook])

  const uniforms = useDerivedValue(() => {
    const { left, top, time, width: shown } = world.get()
    return { size: [across, down], corner: [left, top], unit: across / shown, t: time + 7 }
  })
  const camera = useDerivedValue(() => {
    const { left, top, width: shown } = world.get()
    return [{ scale: across / shown }, { translateX: -left }, { translateY: -top }]
  })
  const calls = useScenePath(world, (path, { time, callAt, callX, callY, zoom: far }) => {
    'worklet'
    for (let index = 0; index < 3; index += 1) {
      const age = time - callAt - index * 0.16
      if (age <= 0 || age > 0.9) continue
      const reach = (6 + age * 58) * Math.sqrt(far)
      path.addOval({ x: callX - reach, y: callY - reach * 0.62, width: reach * 2, height: reach * 1.24 })
    }
  })
  const callOpacity = useDerivedValue(() => {
    const { time, callAt } = world.get()
    return Math.max(0, 0.9 - (time - callAt) * 0.8)
  })

  const pinchFrom = useSharedValue(1)
  const gesture = useMemo(() => {
    // A child's tap may slip this far. Any further is a drag, and never both.
    const slip = 12
    // A finger on the water holds the window still. Dragging moves it, and a flick sends it gliding.
    const look = Gesture.Pan().minDistance(slip).averageTouches(true).enabled(!onPage)
      .onBegin(() => change((reef) => {
        'worklet'
        holdWindow(reef)
      }))
      .onChange(({ changeX, changeY }) => change((reef) => {
        'worklet'
        dragWindow(reef, changeX * reef.width / across, changeY * reef.width / across)
        if (reduceMotion) gather(reef)
      }))
      .onFinalize(({ velocityX, velocityY }, moved) => change((reef) => {
        'worklet'
        const flick = moved && !reduceMotion ? reef.width / across : 0
        releaseWindow(reef, reef.time, velocityX * flick, velocityY * flick)
      }))
    // Two fingers bring the sea closer or send it away, around the spot between them.
    const pinch = Gesture.Pinch().enabled(!onPage)
      .onStart(() => {
        'worklet'
        pinchFrom.set(world.get().zoom)
      })
      .onUpdate(({ scale, focalX, focalY }) => {
        'worklet'
        const zoomTo = pinchFrom.get() / Math.max(0.05, scale)
        change((reef) => {
          'worklet'
          if (reduceMotion) {
            zoomWindow(reef, zoomTo, focalX / across, focalY / down)
            gather(reef)
          } else pinchWindow(reef, zoomTo, focalX / across, focalY / down)
        })
      })
    const touch = Gesture.Tap().maxDuration(400).maxDistance(slip).enabled(moving)
      .onEnd(({ x, y }) => change((reef) => {
        'worklet'
        const [atX, atY] = [reef.left + x * reef.width / across, reef.top + y * reef.width / across]
        const slot = swimmerAt(reef, atX, atY)
        const critter = slot < 0 ? critterUnder(reef.pokes, reef.time, atX, atY, 24 * reef.zoom) : -1
        if (slot >= 0) tickle(reef, slot)
        else if (critter >= 0) poke(reef, critter)
        else callOver(reef, atX, atY)
      }))
    return Gesture.Simultaneous(look, pinch, touch)
  }, [across, change, down, moving, onPage, pinchFrom, reduceMotion, world])

  return (
    // VoiceOver reads each drawing's own label, which the screen lays over this. Play by touch needs no words.
    <GestureDetector gesture={gesture}>
      <View accessible={false} style={{ width: across, height: down }}>
        <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
          <Fill><Shader source={water} uniforms={uniforms} /></Fill>
          <FarSea world={world} across={across} />
          <Group transform={camera}>
            <SceneryBehind />
            <Kelp world={world} />
            <Schools world={world} />
            <Turtle world={world} alone={!residents.length} />
            <Critters world={world} />
            <Sand world={world} />
            <SceneryInFront world={world} />
            <Swimmers world={world} art={art} />
            <Path path={calls} opacity={callOpacity} color="#FFFFFF" style="stroke" strokeWidth={3} />
          </Group>
        </Canvas>
      </View>
    </GestureDetector>
  )
}
