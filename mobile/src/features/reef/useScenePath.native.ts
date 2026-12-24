import { Skia } from '@shopify/react-native-skia'
import type { SkPathBuilder } from '@shopify/react-native-skia'
import { useDerivedValue } from 'react-native-reanimated'
import type { SharedValue } from 'react-native-reanimated'

import type { World } from './reefLife'

/** A path drawn from the world. Skia's own usePathValue also listens to its result, so it never stops drawing. */
export function useScenePath(world: SharedValue<World>, draw: (path: SkPathBuilder, now: World) => void) {
  return useDerivedValue(() => {
    const path = Skia.PathBuilder.Make()
    // Read here, not in `draw`: a derived value only follows shared values it names itself.
    draw(path, world.get())
    return path.detach()
  })
}
