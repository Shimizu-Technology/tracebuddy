import Svg, { Circle, Ellipse, G, Path, Rect, SvgXml } from 'react-native-svg'

import { theme } from '../../ui/theme'

const { ink, coral, surface } = theme.colors
const { butter, lilac, mint, sky } = theme.pastels

export function ReefWater() {
  return (
    <Svg width="100%" height="100%" viewBox="0 0 360 250" preserveAspectRatio="none">
      <Rect width={360} height={250} fill={sky} />
      <Path d="M0 26Q44 6 90 29T180 28T270 29T360 26V0H0Z" fill={surface} opacity={0.64} />
      <Path d="M0 223Q69 198 137 225T270 226T360 218V250H0Z" fill={mint} />
      <Path d="M307 236Q295 219 307 200M307 224Q324 220 325 204M307 232Q291 231 287 216M50 237Q40 226 45 210M45 229Q57 227 59 217"
        stroke={ink} opacity={0.49} strokeWidth={4} strokeLinecap="round" fill="none" />
      <Path d="M330 243V226M330 233q9-1 12-11M330 237q-11-2-12-10"
        stroke={coral} strokeWidth={4} strokeLinecap="round" fill="none" />
      <Ellipse cx={67} cy={241} rx={13} ry={5} fill={lilac} />
      <Ellipse cx={85} cy={235} rx={6} ry={3} fill={lilac} />
      <G fill="none" stroke={surface} strokeWidth={2}>
        <Circle cx={30} cy={74} r={5} /><Circle cx={43} cy={59} r={8} />
        <Circle cx={326} cy={82} r={7} /><Circle cx={312} cy={65} r={4} /><Circle cx={334} cy={52} r={3} />
      </G>
    </Svg>
  )
}

/** Drawn once: the gallery tile shows it still, and it swims in the reef itself (#261). */
export const turtleArt = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 84"><g stroke="${ink}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">`
  + `<path d="M25 48q-12 3-18-5 3 13 18 12m34-6q15 5 20 17 6 10-3 9-11 0-22-14" fill="${mint}"/>`
  + `<path d="M77 38q1-18 15-19c15-2 23 10 20 20-2 8-9 13-21 13l-17 1" fill="${mint}"/>`
  + `<path d="M21 50q2-23 28-26 24-3 34 20 5 17-29 22-31 4-33-16Z" fill="${butter}"/>`
  + `<path d="M22 48q16 2 25-23m-10 19q11 12 31 16M57 25q-1 17 16 27" fill="none" opacity="0.53"/>`
  + `<path d="M40 57q-10 10-5 22c3 7 13-1 17-12l3-6" fill="${mint}"/><path d="M104 40q4 1 7-2" fill="none"/></g>`
  + `<circle cx="101" cy="31" r="2.4" fill="${ink}"/><circle cx="97" cy="39" r="3" fill="${coral}" opacity="0.62"/></svg>`

export function ReefTurtle({ width, height }: { width: number; height: number }) {
  return <SvgXml xml={turtleArt} width={width} height={height} />
}

export function ReefFishPrompt() {
  return (
    <Svg width={62} height={38} viewBox="0 0 92 58">
      <Path d="M18 29 4 15v28l14-14c12-18 28-25 44-21 11 3 19 10 25 21-6 11-14 18-25 21-16 4-32-3-44-21Z"
        fill={butter} stroke={ink} strokeWidth={3} strokeLinejoin="round" />
      <Path d="M56 11q-8 16 0 36" fill="none" stroke={ink} strokeWidth={2.5} opacity={0.6} />
      <Circle cx={69} cy={24} r={2.6} fill={ink} />
    </Svg>
  )
}

export function ReefRipple() {
  return (
    <Svg width={60} height={44} viewBox="0 0 60 44">
      <Ellipse cx={30} cy={24} rx={27} ry={16} fill={surface} stroke={ink} strokeWidth={2} />
      <Ellipse cx={30} cy={24} rx={17} ry={9} fill="none" stroke={ink} strokeWidth={2} />
      <Path d="M30 20v8m-4-4h8" stroke={ink} strokeWidth={2} strokeLinecap="round" />
    </Svg>
  )
}

export function ReefRock() {
  return (
    <Svg width="100%" height={38} viewBox="0 0 160 38" preserveAspectRatio="none">
      <Path d="M4 30 19 13 43 7 59 10 89 3 123 9 153 22 157 31Q84 43 4 30Z"
        fill={lilac} stroke={ink} strokeWidth={2} strokeLinejoin="round" />
      <Path d="m19 26 21-5 9 2m54-9 21 5" fill="none" stroke={ink} strokeWidth={2} strokeLinecap="round" opacity={0.45} />
    </Svg>
  )
}
