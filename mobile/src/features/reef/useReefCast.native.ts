import { Skia } from '@shopify/react-native-skia'
import { useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'

import { keepsakeStamps } from '../../../../shared/finishFind'
import { digestReplayPayload } from '../../data/libraryReplay'
import { cutoutSprite, drawingSprite } from './creatureSprite.native'
import type { CreatureSprite } from './creatureSprite.native'
import { forgetGone, readyToSwim } from './cutOuts'
import type { CutOut } from './cutOuts'
import { creatureFor } from './reefCreature'
import type { Creature } from './reefCreature'
import type { ReefAppearance } from './reefModel'
import type { ReefResident } from './reefResident'
import { usePostcardPixels } from './usePostcardPixels'

/** A resident whose drawing is ready to swim. */
export type CastMember = { who: string; entrance: boolean; sprite: CreatureSprite; creature: Creature; stamp?: string }

/** Drawings that are already cut out, by who they are, so coming back to the reef doesn't cut them all out again. */
const cutOuts = new Map<string, CutOut<CreatureSprite>>()
/** Each time more drawings join, everyone in the sea is looked at again. So after the first one they join a few at a time. */
const joinEvery = 300

/** A drawing that can't be painted stays out of the water instead of closing the reef. */
function paint(make: () => CreatureSprite | null) {
  try { return make() } catch { return null }
}

const looks = new WeakMap<ReefAppearance, string>()
function lookOf(appearance: ReefAppearance, longestSide: number) {
  let look = looks.get(appearance)
  if (look === undefined) {
    const { document: { strokes, stickers }, guideSvg, pictureId } = appearance
    look = digestReplayPayload(JSON.stringify([strokes, stickers, guideSvg, pictureId]))
    looks.set(appearance, look)
  }
  return `${look} ${longestSide}`
}

function isSameMember(one: CastMember, other: CastMember) {
  return one.who === other.who && one.entrance === other.entrance && one.sprite === other.sprite && one.stamp === other.stamp
    && one.creature.motion === other.creature.motion && one.creature.facing === other.creature.facing
}

const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

type Cutout = Extract<ReefResident, { kind: 'cutout' }>

const idsOf = (residents: readonly ReefResident[]) => residents.map(({ id }) => id)

function useCutout(resident: Cutout | undefined) {
  const uri = usePostcardPixels(resident?.card)?.uri
  const [made, setMade] = useState<{ uri: string; sprite: CreatureSprite | null }>()
  useEffect(() => {
    if (!uri) return
    let active = true
    void Skia.Data.fromURI(uri).then((data) => {
      if (!active) return
      const image = Skia.Image.MakeImageFromEncoded(data)
      const sprite = image && paint(() => cutoutSprite(image))
      image?.dispose()
      setMade({ uri, sprite })
    }).catch(() => { if (active) setMade({ uri, sprite: null }) })
    return () => { active = false }
  }, [uri])
  const current = made && made.uri === uri ? made : undefined
  return { id: resident?.id, sprite: current?.sprite ?? null, failed: Boolean(resident) && (uri === null || current?.sprite === null) }
}

/**
 * Cuts out everyone who lives in the reef, a drawing at a time so the sea never waits, the newest first. `longestSide`: how many
 * pixels a drawing needs on this screen. `failed`: the paper cutouts that couldn't open.
 */
export function useReefCast(residents: readonly ReefResident[], longestSide: number) {
  const [drawn, setDrawn] = useState<ReadonlyMap<string, CreatureSprite>>(() => readyToSwim(idsOf(residents), cutOuts, new Map()))
  const joinedAt = useRef(0)
  useEffect(() => {
    let active = true
    let waiting: ReturnType<typeof setTimeout> | undefined
    const here = idsOf(residents)
    const join = () => {
      joinedAt.current = Date.now()
      setDrawn((before) => readyToSwim(here, cutOuts, before))
    }
    // The list grows while it is being read, and that starts this anew. The time since the last ones joined still counts.
    const joinSoon = () => {
      clearTimeout(waiting)
      const wait = joinedAt.current + joinEvery - Date.now()
      if (wait > 0) waiting = setTimeout(join, wait)
      else join()
    }
    async function cutAll() {
      for (const resident of [...residents].reverse()) {
        if (resident.kind !== 'drawing') continue
        const look = lookOf(resident.appearance, longestSide)
        if (cutOuts.get(resident.id)?.look === look) continue
        cutOuts.set(resident.id, { look, sprite: paint(() => drawingSprite(resident.appearance, longestSide)) })
        joinSoon()
        await nextTurn()
        if (!active) return
      }
      joinSoon()
    }
    void cutAll()
    // Not while the list is still being read.
    const forget = setTimeout(() => forgetGone(cutOuts, here), 8000)
    const subscription = AppState.addEventListener('memoryWarning', () => forgetGone(cutOuts, here))
    return () => {
      active = false
      clearTimeout(waiting)
      clearTimeout(forget)
      subscription.remove()
    }
  }, [longestSide, residents])
  // One that couldn't be painted, for example when memory was low, gets another try at the next visit.
  useEffect(() => () => {
    for (const [who, { sprite }] of cutOuts) if (!sprite) cutOuts.delete(who)
  }, [])

  const cutouts = residents.filter((resident) => resident.kind === 'cutout')
  const first = useCutout(cutouts[0])
  const second = useCutout(cutouts[1])
  const ready = residents.map((resident) => resident.kind === 'drawing' ? drawn.get(resident.id)
    : [first, second].find(({ id }) => id === resident.id)?.sprite)
  const cast = residents.flatMap((resident, index): CastMember[] => {
    const sprite = ready[index]
    if (!sprite) return []
    const appearance = resident.kind === 'drawing' ? resident.appearance : undefined
    return [{
      who: resident.id, entrance: resident.entrance, sprite, creature: creatureFor(appearance?.pictureId),
      stamp: keepsakeStamps.find(({ id }) => id === appearance?.document.stamp)?.path,
    }]
  })
  // The same drawings are the same cast, so nobody in the water starts again.
  const [kept, setKept] = useState(cast)
  const isSame = kept.length === cast.length && cast.every((member, index) => isSameMember(member, kept[index]))
  if (!isSame) setKept(cast)
  return { cast: isSame ? kept : cast, failed: [first, second].flatMap(({ id, failed }) => failed && id !== undefined ? [id] : []) }
}
