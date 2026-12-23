import { catalogPictures } from '../../data/catalog'
import type { PictureCategory } from '../../data/catalog'

/**
 * How a drawing moves. `swim` bends hard from the tail, `paddle` bends a little and bobs, and both turn to face where they
 * go. `float` never turns around, so a name, a letter, a map or a drawing we know nothing about is never shown mirrored.
 * `pulse` is a float that pushes itself up like a jellyfish.
 */
export type CreatureMotion = 'swim' | 'paddle' | 'float' | 'pulse'
/** `facing`: which side of the picture the head is on, 1 for right and -1 for left. */
export type Creature = { motion: CreatureMotion; facing: 1 | -1 }

/** Pictures of someone, whose solid parts are eyes and noses. In a kite or a letter they would be pieces of its lines. */
const faceCategories = new Set<PictureCategory>(['animals', 'bugs', 'dinosaurs', 'ocean', 'people'])
const faces = new Set(['alien', 'astronaut', 'cactus', 'carabao', 'coconut-crab', 'dragon', 'easter-bunny', 'fairy', 'gingerbread', 'gnome', 'knight',
  'koko-bird', 'mermaid', 'pegasus', 'phoenix', 'princess', 'reindeer', 'rubber-duck', 'santa', 'snowman', 'sun', 'sunflower', 'teddy-bear', 'turkey',
  'unicorn', 'wizard'])
const faceless = new Set(['seashell'])

const swimmers = new Set(['clownfish', 'dolphin', 'fish', 'mermaid', 'narwhal', 'pufferfish', 'sea-turtle', 'seal', 'shark', 'shrimp', 'stingray', 'whale'])
const pulsers = new Set(['jellyfish', 'octopus'])
const paddleCategories = new Set<PictureCategory>(['animals', 'bugs', 'ocean', 'dinosaurs', 'go'])
const paddlers = new Set(['dragon', 'fairy', 'pegasus', 'phoenix', 'unicorn', 'reindeer'])
// Pictures in those categories with words, lights or no front, which look wrong or odd turned around.
const floaters = new Set(['ambulance', 'fire-truck', 'hot-air-balloon', 'police-car', 'sea-star', 'seashell'])
const facesLeft = new Set(['whale'])

const unknown: Creature = { motion: 'float', facing: 1 }

function categoryOf(drawingId: string | undefined) {
  const id = /^tb2-(?:simple|detailed)-(.+)$/.exec(drawingId ?? '')?.[1]
  const category = id && (catalogPictures('simple').find((picture) => picture.id === id)
    ?? catalogPictures('detailed').find((picture) => picture.id === id))?.category
  return category ? { id, category } : undefined
}

export function hasFace(drawingId: string | undefined) {
  const picture = categoryOf(drawingId)
  return Boolean(picture && !faceless.has(picture.id) && (faceCategories.has(picture.category) || faces.has(picture.id)))
}

/** `drawingId`: the saved picture the child drew over, such as `tb2-simple-fish`. */
export function creatureFor(drawingId: string | undefined): Creature {
  const picture = categoryOf(drawingId)
  if (!picture || floaters.has(picture.id)) return unknown
  const { id, category } = picture
  const motion = swimmers.has(id) ? 'swim' : pulsers.has(id) ? 'pulse'
    : paddlers.has(id) || paddleCategories.has(category) ? 'paddle' : 'float'
  return { motion, facing: facesLeft.has(id) ? -1 : 1 }
}
