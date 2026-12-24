import { FilterMode, MipmapMode, PaintStyle, Picture, Skia, StrokeCap, StrokeJoin, TileMode } from '@shopify/react-native-skia'
import type { SkImage, SkPath, SkShader } from '@shopify/react-native-skia'
import { useDerivedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import { theme } from '../../ui/theme'
import type { CreatureSprite } from './creatureSprite.native'
import type { Creature } from './reefCreature'
import { bubbleRadius, grownBy, isBubbled, shapeOf } from './reefLife'
import type { World } from './reefLife'
import { bendShader } from './reefShaders'
import { groundAt } from './reefWorld'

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

const bending = Skia.RuntimeEffect.Make(bendShader)!
/** A small drawing grows to be seen, but a dot stays a dot. */
const mostGrowth = 2.2
const color = Object.fromEntries(Object.entries({
  shadow: '#1B4A63', tag: '#FFFFFFB0', tagEdge: theme.colors.surface, stamp: '#A44632', rim: '#FFFFFFE0', glint: '#FFFFFFE6', white: '#FFFFFF',
  drop: '#FFFFFF66', dropEdge: '#FFFFFFE6',
}).map(([name, value]) => [name, Skia.Color(value)])) as Record<'shadow' | 'tag' | 'tagEdge' | 'stamp' | 'rim' | 'glint' | 'white' | 'drop' | 'dropEdge', Float32Array>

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

export function swimmerArt({ sprite, creature, stamp }: { sprite: CreatureSprite; creature: Creature; stamp?: string }, side: number): SwimmerArt {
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

/**
 * Every drawing in the sea, painted as one picture each frame. Only those in the window are painted, so a sea with many drawings
 * costs what the child sees of it. `art`: by who the drawing is.
 */
export function Swimmers({ world, art }: { world: SharedValue<World>; art: Readonly<Record<string, SwimmerArt>> }) {
  const picture = useDerivedValue(() => {
    const now = world.get()
    const { time, left, top, width, height, zoom, swimmers } = now
    const recorder = Skia.PictureRecorder()
    const canvas = recorder.beginRecording(Skia.XYWHRect(left, top, width, height))
    const fill = Skia.Paint()
    fill.setAntiAlias(true)
    const line = Skia.Paint()
    line.setAntiAlias(true)
    line.setStyle(PaintStyle.Stroke)
    line.setStrokeCap(StrokeCap.Round)
    line.setStrokeJoin(StrokeJoin.Round)
    const body = Skia.Paint()
    for (const swimmer of swimmers) {
      const look = art[swimmer.who]
      if (!look) continue
      const { x, y } = swimmer
      const reach = Math.max(look.outerWidth, look.outerHeight, look.radius * 2)
      if (x < left - reach || x > left + width + reach || y > top + height + reach) continue
      const grown = grownBy(swimmer)
      const bubbled = isBubbled(swimmer)

      const floor = groundAt(x) + 20
      const dark = 0.26 * Math.max(0, 1 - (groundAt(x) - y) / 620)
      if (dark > 0.01) {
        const half = look.width * 0.42 * grown * (0.7 + 0.3 * Math.max(0, 1 - (floor - y) / 700)) * Math.max(0.35, Math.abs(swimmer.flip))
        fill.setColor(color.shadow)
        fill.setAlphaf(dark)
        canvas.drawOval(Skia.XYWHRect(x - half, floor - 6, half * 2, 12), fill)
      }

      // From afar the stamp is only a speck.
      if (look.stamp && !bubbled && zoom < 2) {
        canvas.save()
        canvas.translate(swimmer.tagX, swimmer.tagY)
        fill.setColor(color.tag)
        canvas.drawCircle(0, 0, 14, fill)
        line.setColor(color.tagEdge)
        line.setStrokeWidth(1.5)
        canvas.drawCircle(0, 0, 14, line)
        canvas.translate(-10, -10)
        canvas.scale(20 / 32, 20 / 32)
        line.setColor(color.stamp)
        line.setStrokeWidth(2.4)
        canvas.drawPath(look.stamp, line)
        canvas.restore()
      }

      // Edge-on, a drawing is as thin as paper. It is never nothing at all.
      const flip = Math.abs(swimmer.flip) < 0.07 ? (swimmer.flip < 0 ? -0.07 : 0.07) : swimmer.flip
      const inBubble = bubbled ? 0.8 * grown : 1
      const shape = shapeOf(swimmer)
      const bent = bending.makeShaderWithChildren(
        [look.outerWidth, look.outerHeight, look.width, look.height, swimmer.beat, swimmer.bend, look.facing, look.along], [look.picture])
      body.setShader(bent)
      canvas.save()
      canvas.translate(x, y)
      canvas.rotate((swimmer.tilt + swimmer.spin) * 180 / Math.PI, 0, 0)
      canvas.scale(flip * inBubble * shape.across, inBubble * shape.down)
      canvas.translate(-look.outerWidth / 2, -look.outerHeight / 2)
      canvas.drawRect(Skia.XYWHRect(0, 0, look.outerWidth, look.outerHeight), body)
      canvas.restore()
      bent.dispose()

      if (bubbled) {
        const wobble = 0.025 * Math.sin(time * 4.1)
        canvas.save()
        canvas.translate(x, y)
        canvas.scale(grown * (1 + wobble), grown * (1 - wobble))
        body.setShader(look.glass)
        canvas.drawCircle(0, 0, look.radius, body)
        line.setColor(color.rim)
        line.setStrokeWidth(2)
        canvas.drawCircle(0, 0, look.radius, line)
        if (look.glint) {
          line.setColor(color.glint)
          line.setStrokeWidth(look.radius * 0.07)
          canvas.drawPath(look.glint, line)
        }
        canvas.restore()
      }

      const age = time - swimmer.burstAt
      if (age < 0 || age > 1.3) continue
      const { burstX, burstY } = swimmer
      if (age < 0.4) {
        line.setColor(color.white)
        line.setAlphaf(Math.max(0, 0.8 - age * 2))
        line.setStrokeWidth(3)
        canvas.drawCircle(burstX, burstY, look.radius * (0.95 + age * 0.9), line)
      }
      fill.setColor(color.drop)
      line.setColor(color.dropEdge)
      line.setStrokeWidth(1.6)
      for (let index = 0; index < 13; index += 1) {
        const angle = index * 2.399
        const far = look.radius * (0.5 + 0.75 * (1 - Math.exp(-4 * age)) * (0.7 + 0.3 * Math.sin(index * 5.1)))
        const size = Math.max(0.1, (3 + (index % 4) * 2.2) * Math.min(1, (1.3 - age) * 2.4))
        const [atX, atY] = [burstX + Math.cos(angle) * far, burstY + Math.sin(angle) * far - age * age * 46]
        canvas.drawCircle(atX, atY, size, fill)
        canvas.drawCircle(atX, atY, size, line)
      }
    }
    const painted = recorder.finishRecordingAsPicture()
    recorder.dispose()
    return painted
  })
  return <Picture picture={picture} />
}
