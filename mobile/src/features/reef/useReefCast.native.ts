import { Skia } from '@shopify/react-native-skia'
import { useEffect, useState } from 'react'
import { AppState } from 'react-native'

import { keepsakeStamps } from '../../../../shared/finishFind'
import { digestReplayPayload } from '../../data/libraryReplay'
import { cutoutSprite, drawingSprite } from './creatureSprite.native'
import type { CreatureSprite } from './creatureSprite.native'
import { creatureFor } from './reefCreature'
import type { Creature } from './reefCreature'
import type { ReefAppearance } from './reefModel'
import type { ReefResident } from './reefResident'
import { usePostcardPixels } from './usePostcardPixels'

/** A resident whose drawing is ready to swim. */
export type CastMember = { who: string; entrance: boolean; sprite: CreatureSprite; creature: Creature; stamp?: string }

/**
 * Drawings that are already cut out, by who they are, so coming back to the reef doesn't cut them all out again. `look` tells a
 * drawing that changed since. Null for one that can't be cut out.
 */
const cutOut = new Map<string, { look: string; sprite: CreatureSprite | null }>()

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
  const [, setCount] = useState(0)
  useEffect(() => {
    let active = true
    async function cutAll() {
      for (const resident of [...residents].reverse()) {
        if (resident.kind !== 'drawing') continue
        const look = lookOf(resident.appearance, longestSide)
        if (cutOut.get(resident.id)?.look === look) continue
        const sprite = paint(() => drawingSprite(resident.appearance, longestSide))
        cutOut.set(resident.id, { look, sprite })
        setCount((count) => count + 1)
        await nextTurn()
        if (!active) return
      }
    }
    void cutAll()
    // Whoever has left is forgotten, but not while the list is still being read.
    const forget = setTimeout(() => {
      const here = new Set(residents.map(({ id }) => id))
      for (const who of cutOut.keys()) if (!here.has(who)) cutOut.delete(who)
    }, 8000)
    return () => {
      active = false
      clearTimeout(forget)
    }
  }, [longestSide, residents])
  useEffect(() => {
    const subscription = AppState.addEventListener('memoryWarning', () => cutOut.clear())
    return () => subscription.remove()
  }, [])

  const cutouts = residents.filter((resident) => resident.kind === 'cutout')
  const first = useCutout(cutouts[0])
  const second = useCutout(cutouts[1])
  const ready = residents.map((resident) => resident.kind === 'drawing' ? cutOut.get(resident.id)?.sprite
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
