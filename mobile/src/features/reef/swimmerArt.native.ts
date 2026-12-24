import { FilterMode, MipmapMode, Skia, TileMode } from '@shopify/react-native-skia'
import type { SkImage, SkPath, SkShader } from '@shopify/react-native-skia'

import type { CreatureSprite } from './creatureSprite.native'
import type { Creature } from './reefCreature'
import { bubbleRadius } from './reefLife'

/** Everything the UI thread needs to paint one drawing. In sea units. */
export type SwimmerArt = {
  width: number; height: number
  outerWidth: number; outerHeight: number
  picture: SkShader
  facing: number
  /** 1 for a drawing that swims, 0 for one that floats. */
  along: number
  radius: number
  glass: SkShader
  glint: SkPath | null
  stamp: SkPath | null
}

/** A small drawing grows to be seen, but a dot stays a dot. */
const mostGrowth = 2.2

/** `side`: the longest side of a drawing in the sea. */
export function sizeOf(sprite: CreatureSprite, side: number) {
  const scale = Math.min(side / Math.max(sprite.width, sprite.height), side / 1000 * mostGrowth)
  return { width: sprite.width * scale, height: sprite.height * scale }
}

function pictureShader(image: SkImage, width: number, height: number) {
  // From afar a drawing is much smaller than its picture, and only smaller copies of it keep thin lines still.
  return image.makeShaderOptions(TileMode.Decal, TileMode.Decal, FilterMode.Linear, MipmapMode.Linear,
    Skia.Matrix().scale(width / image.width(), height / image.height()))
}

type Drawing = { sprite: CreatureSprite; creature: Creature; stamp?: string }

/** Kept by picture, so one more drawing in the sea is only one more to make. */
const made = new WeakMap<CreatureSprite, { side: number; stamp?: string; art: SwimmerArt }>()

export function swimmerArt(drawing: Drawing, side: number) {
  const known = made.get(drawing.sprite)
  if (known?.side === side && known.stamp === drawing.stamp) return known.art
  const art = makeArt(drawing, side)
  made.set(drawing.sprite, { side, stamp: drawing.stamp, art })
  return art
}

function makeArt({ sprite, creature, stamp }: Drawing, side: number): SwimmerArt {
  const { width, height } = sizeOf(sprite, side)
  const [outerWidth, outerHeight] = [width * sprite.roomX, height * sprite.roomY]
  const radius = bubbleRadius({ halfWidth: width / 2, halfHeight: height / 2 })
  return {
    width, height, outerWidth, outerHeight, picture: pictureShader(sprite.image, outerWidth, outerHeight), facing: creature.facing,
    along: creature.motion === 'swim' || creature.motion === 'paddle' ? 1 : 0, radius,
    glass: Skia.Shader.MakeRadialGradient({ x: -radius * 0.25, y: -radius * 0.3 }, radius * 1.25,
      ['#FFFFFF08', '#FFFFFF14', '#DDF6FF66', '#FFFFFFB0'].map((value) => Skia.Color(value)), [0, 0.55, 0.88, 1], TileMode.Clamp),
    glint: Skia.Path.MakeFromSVGString(`M${-radius * 0.72} ${-radius * 0.36}A${radius * 0.82} ${radius * 0.82} 0 0 1 ${-radius * 0.3} ${-radius * 0.76}`),
    stamp: stamp ? Skia.Path.MakeFromSVGString(stamp) : null,
  }
}
