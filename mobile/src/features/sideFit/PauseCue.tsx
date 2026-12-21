import { ScrollView, StyleSheet, View } from 'react-native'
import Svg, { Circle, Path, Rect } from 'react-native-svg'

import { Text } from '../../ui/Text'
import { theme } from '../../ui/theme'
import type { Size } from '../paper/paperModel'
import { paperTheme } from '../paper/paperTheme'
import { pauseCueLayout, pauseCueSpace } from './pauseCueLayout'
import { pauseCue } from './traceGuardCopy'

const { pad, gap } = pauseCueSpace
const line = { stroke: theme.colors.ink, strokeWidth: 3.2, strokeLinecap: 'round', strokeLinejoin: 'round' } as const

/**
 * The protected pause (#118), over the whole camera picture so nothing placed by the fit shows. One picture a pre-reader
 * can read: the pause sign and a grown-up. VoiceOver reads it as `pauseCue`, the same words the panel says aloud. The
 * picture shrinks to leave the words room at any text size, and the whole cue scrolls if it must.
 */
export function PauseCue({ view, fontScale, topInset }: { view: Size; fontScale: number; topInset: number }) {
  const { picture } = pauseCueLayout(view, fontScale, topInset)
  return (
    <View style={styles.cover} accessible accessibilityRole="image" accessibilityLabel={pauseCue}>
      <ScrollView contentContainerStyle={[styles.content, { paddingTop: pad + topInset }]} alwaysBounceVertical={false}>
        {picture.width > 0 ? (
          <Svg width={picture.width} height={picture.height} viewBox="0 0 200 140">
            <Circle {...line} cx={66} cy={70} r={56} fill={theme.pastels.butter} />
            <Rect {...line} x={44} y={42} width={14} height={56} rx={4} fill={theme.colors.ink} />
            <Rect {...line} x={74} y={42} width={14} height={56} rx={4} fill={theme.colors.ink} />
            {/* A grown-up. */}
            <Circle {...line} cx={158} cy={38} r={16} fill={theme.pastels.peach} />
            <Path {...line} d="M130 128v-34q0-28 28-28t28 28v34z" fill={theme.pastels.sky} />
          </Svg>
        ) : null}
        <Text style={styles.words} accessible={false}>{pauseCue}</Text>
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  cover: { ...StyleSheet.absoluteFill, backgroundColor: paperTheme.colors.backdrop },
  content: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap, paddingHorizontal: pad, paddingBottom: pad },
  words: { color: paperTheme.colors.onCamera, textAlign: 'center' },
})
