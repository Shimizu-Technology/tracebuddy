import { theme } from '../../ui/theme'
import { groundAt, places, seaWidth, surfaceAt } from './reefWorld'

/**
 * The sea's own art, as SVG. Each piece stands on 0,0 and is as big as it is in the sea. Pieces that never move are put
 * together into one picture for each place; pieces that move are drawn by LivingReef.
 */
const { ink, coral, surface } = theme.colors
const line = `stroke="${ink}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"`
const detail = `fill="none" stroke="${ink}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" opacity="0.4"`

function branches(path: string, color: string, width: number) {
  return `<g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${path}" stroke="${ink}" stroke-width="${width + 6}"/>`
    + `<path d="${path}" stroke="${color}" stroke-width="${width}"/></g>`
}

const branching = 'M0 4V-62M0 -20Q-30 -24 -30 -56M0 -34Q27 -36 29 -70M-30 -42Q-47 -45 -49 -66M29 -54Q46 -57 48 -80M0 -62Q-4 -80 -13 -90M0 -62Q8 -76 14 -98'
const finger = 'M-40 4Q-44 -30 -36 -52M-18 4Q-22 -50 -16 -84M4 4Q6 -44 4 -104M26 4Q30 -40 28 -72M46 4Q52 -22 50 -44'

export const pieces = {
  branch: (color: string) => branches(branching, color, 11),
  fingers: (color: string) => branches(finger, color, 15),
  brain: (color: string) => `<path d="M-66 6C-74-52-34-78 0-78S74-52 66 6Q0 18-66 6Z" fill="${color}" ${line}/>`
    + `<path d="M-46-14q8-24 24-16t18-18 22-6 10 20 16 18M-34-46q14-6 22-14m24 4q12 6 22 20M-22 0q10-16 22-10t22-14 18 20" ${detail}/>`,
  table: (color: string) => `<path d="M-12 6-8-44h18l5 50Z" fill="${color}" ${line}/><path d="M-92-52Q-60-74 0-72T94-54Q70-34 0-38T-92-52Z" fill="${color}" ${line}/><path d="M-60-56q30-8 56-6m22 2q22 0 40 6" ${detail}/>`,
  tubes: (color: string) => [[-34, 62, 15], [30, 74, 16], [0, 102, 18]].map(([x, tall, half]) =>
    `<path d="M${x - half * 0.7} 6 ${x - half}-${tall}h${half * 2}L${x + half * 0.7} 6Z" fill="${color}" ${line}/>`
    + `<ellipse cx="${x}" cy="-${tall}" rx="${half}" ry="${half * 0.42}" fill="${ink}" fill-opacity="0.55" ${line}/>`).join(''),
  fan: (color: string) => `<path d="M0 6V-24C-52-20-82-58-68-104-46-138-14-120 0-128 20-140 58-134 70-98 78-54 46-20 0-24" fill="${color}" ${line}/>`
    + `<path d="M0-24V-112M0-40-46-92M0-40 46-94M0-62-22-108M0-62 22-112M-28-70-58-72M28-72 58-70" ${detail}/>`,
  rock: (color: string) => `<path d="M-96 10-80-32-44-54-14-46 22-74 62-60 92-20 104 12Q0 30-96 10Z" fill="${color}" ${line}/>`
    + `<path d="M-80-32-36-40-14-46M22-74 42-44 82-32M-50 2-32-14 0-10" ${detail}/>`,
  boulder: (color: string) => `<path d="M-60 8Q-72-34-36-52T34-48 62 8Q0 22-60 8Z" fill="${color}" ${line}/><path d="M-36-28q10-12 26-12M20-4q14-2 20-12" ${detail}/>`,
  spire: (color: string) => `<path d="M-86 14-62-70-70-120-34-196-22-262 4-318 26-248 22-190 58-132 52-76 90 14Q0 34-86 14Z" fill="${color}" ${line}/>`
    + `<path d="M-34-196-14-150-30-92M4-318 8-250 22-190M58-132 24-104 30-48M-62-70-40-44" ${detail}/>`,
  arch: (color: string) => `<path d="M-246 16C-262-96-252-206-186-272-122-330 66-344 152-286 232-232 254-104 250 16Q202 30 158 14C168-92 150-166 92-200 34-228-68-222-112-186-160-144-158-70-148 14Q-198 32-246 16Z" fill="${color}" ${line}/>`
    + `<path d="M-214-120q14 20 8 60M-170-228q24-30 60-38M20-306q48 0 84 26M206-150q18 40 16 92M-120-250q10 14 32 16M184-40q14-8 30-4" ${detail}/>`,
  star: (color: string) => `<path d="M0-30C6-10 12-8 32-8 18 6 16 10 22 30 6 18-4 18-20 30-14 10-16 4-32-8-10-8-6-12 0-30Z" fill="${color}" ${line}/>`
    + `<g fill="${ink}" opacity="0.5"><circle cx="0" cy="-8" r="2.4"/><circle cx="9" cy="4" r="2.4"/><circle cx="-9" cy="4" r="2.4"/></g>`,
  shell: (color: string) => `<path d="M0 8C-34 6-34-26-20-34-12-44 12-44 20-34 34-26 34 6 0 8Z" fill="${color}" ${line}/><path d="M0 6-14-32M0 6V-38M0 6 14-32M0 6-25-18M0 6 25-18" ${detail}/>`,
  pebbles: (color: string) => `<g fill="${color}" ${line}><ellipse cx="-18" cy="0" rx="17" ry="10"/><ellipse cx="14" cy="3" rx="12" ry="7"/><ellipse cx="0" cy="-9" rx="10" ry="7"/></g>`,
  urchin: () => `<path d="M0-4-40-20M0-4-30-42M0-4-10-52M0-4 12-52M0-4 32-40M0-4 41-18M0-4-38 4M0-4 38 4" stroke="${ink}" stroke-width="4" stroke-linecap="round"/><path d="M-25 6Q-28-28 0-29T25 6Q0 13-25 6Z" fill="#8E6BC9" ${line}/><g fill="${ink}"><circle cx="-8" cy="-10" r="3"/><circle cx="8" cy="-10" r="3"/></g><path d="M-5-2q5 4 10 0" fill="none" ${line}/>`,
  palm: () => `<path d="M-9 6Q4-40-8-86L4-88Q20-40 12 6Z" fill="#C98F5C" ${line}/><path d="M-3-20h14M0-42h12M-1-62h11" ${detail}/>`
    + `<path d="M-2-88C-22-106-50-102-64-82-44-90-26-86-2-88ZM-2-88C-32-122-62-124-76-108-50-110-26-98-2-88ZM-2-88C-14-118-4-130 12-134 8-116 8-102-2-88ZM-2-88C20-118 48-120 64-104 40-106 20-96-2-88ZM-2-88C24-102 50-94 58-72 40-84 22-84-2-88Z" fill="#5CB98B" ${line}/><g fill="#9A6238" ${line}><circle cx="-7" cy="-80" r="6"/><circle cx="6" cy="-80" r="6"/></g>`,
  castle: () => `<path d="M-46 8V-30h12v8h10v-8h12v-20h14v8h8v-8h14v20h12v8h10v-8h12V8Z" fill="#F7D48F" ${line}/><path d="M-8 8v-18q8-10 16 0V8Z" fill="${ink}" fill-opacity="0.45" ${line}/><path d="M2-50v-30l22 9-22 9" fill="${coral}" ${line}/>`,
  // An outrigger canoe, seen from the side. Its hull sits in the water.
  canoe: () => `<path d="M-10-16 22-172Q104-116 120-26Q60-34-10-16Z" fill="${surface}" ${line}/><path d="M14-134 62-128M2-76 96-72" stroke="${coral}" stroke-width="9" opacity="0.85"/><path d="M22-172-14-10" fill="none" ${line}/>`
    + `<path d="M-128-24Q-96 4-20 4H52Q110 2 134-28 104-10 50-12H-30Q-92-10-128-24Z" fill="#E39A5B" ${line}/><path d="M-70 24H80Q92 16 80 12H-70Q-84 18-70 24Z" fill="#C98F5C" ${line}/><path d="M-44 0V14M54 0V14" fill="none" ${line}/>`,
  cloud: () => `<path d="M-64 14Q-86 10-78-8T-42-20Q-30-44 0-38T36-20Q62-28 72-8T56 14Z" fill="${surface}" opacity="0.92"/>`,
  islet: () => `<path d="M-190 0Q-150-22-112-40T-44-70 22-46 86-34 190 0Z" fill="#9BD3BC"/><path d="M-60-60q14-14 32-4" stroke="${surface}" stroke-width="4" opacity="0.5" fill="none" stroke-linecap="round"/>`,
  ship: () => `<g transform="rotate(-7)"><path d="M-52-196-44-470h16L-18-196Z" fill="#A9794F" ${line}/><path d="M-154-392H78v14H-154Z" fill="#A9794F" ${line}/>`
    + `<path d="M-140-378C-128-340-142-300-126-262L-92-276-70-250-34-268-2-246 30-266 56-254C70-300 52-340 66-378Z" fill="#F6EBD2" ${line}/><path d="M-92-318q22-26 52-20 14 4 22 20-10 18-28 20-26 4-46-20l-18 16v-32Z" fill="${coral}" ${line}/><circle cx="-38" cy="-322" r="4" fill="${ink}"/>`
    + `<path d="M-28-470 34-452-28-434Z" fill="${coral}" ${line}/>`
    + `<path d="M170-196V-300h104l14 104Z" fill="#B98455" ${line}/><path d="M160-300h138v-18H160Z" fill="#D6A271" ${line}/><g fill="#BFE6F0" ${line}><rect x="194" y="-276" width="26" height="34" rx="6"/><rect x="236" y="-276" width="26" height="34" rx="6"/></g>`
    + `<path d="M-330-228Q-276-196-176-196H300Q312-90 238 40H-190Q-292-40-330-228Z" fill="#C08A5A" ${line}/>`
    + `<path d="M-306-158Q-220-140-120-140H298M-272-92H-60M130-92H288M-236-40H-90M120-40H268M-206 6H252" ${detail}/>`
    + `<path d="M-330-228Q-276-196-176-196H300l2 24H-176Q-280-172-322-202Z" fill="#D6A271" ${line}/>`
    + `<path d="M-52-120-14-138 22-124 62-140 96-104 84-62 106-26 62 6 20-10-22 8-58-22-42-68Z" fill="#1E3350" ${line}/>`
    + `<g fill="#1E3350" ${line}><circle cx="-214" cy="-116" r="19"/><circle cx="-140" cy="-116" r="19"/><circle cx="176" cy="-116" r="19"/><circle cx="238" cy="-116" r="19"/></g>`
    + `<g fill="none" stroke="#F2C879" stroke-width="5"><circle cx="-214" cy="-116" r="19"/><circle cx="-140" cy="-116" r="19"/><circle cx="176" cy="-116" r="19"/><circle cx="238" cy="-116" r="19"/></g></g>`,
  anchor: () => `<path d="M0-104V-8M-26-78H26M-46-34Q-42 2 0 4T46-34M-46-34l-12 14M-46-34l14 10M46-34l12 14M46-34 32-24" fill="none" stroke="${ink}" stroke-width="16" stroke-linecap="round" stroke-linejoin="round"/>`
    + `<path d="M0-104V-8M-26-78H26M-46-34Q-42 2 0 4T46-34M-46-34l-12 14M-46-34l14 10M46-34l12 14M46-34 32-24" fill="none" stroke="#7C93AB" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/><circle cx="0" cy="-116" r="12" fill="none" stroke="${ink}" stroke-width="8"/>`,
  barrel: () => `<path d="M-30 8Q-42-30-30-68H30Q42-30 30 8Z" fill="#C08A5A" ${line}/><path d="M-36-48H36M-37-14H37" fill="none" stroke="#7C93AB" stroke-width="8"/><path d="M-10-66Q-16-30-10 8M12-66Q18-30 12 8" ${detail}/><ellipse cx="0" cy="-68" rx="30" ry="8" fill="#A9794F" ${line}/>`,
  crystals: (color: string) => `<path d="M-52 8-66-46-46-74-28-48-22 8ZM-26 8-22-86 2-126 24-84 22 8ZM20 8 34-52 58-66 66-34 52 8Z" fill="${color}" ${line}/><path d="M-46-74-42 4M2-126 0 4M58-66 40 4" fill="none" stroke="${surface}" stroke-width="3" opacity="0.7"/>`,
  // Little lamps on stems.
  lamps: (color: string) => [[-44, 58, 17], [-6, 96, 23], [38, 70, 19]].map(([x, tall, size]) =>
    `<path d="M${x * 0.5} 6Q${x}-${tall * 0.4} ${x}-${tall}" fill="none" stroke="${ink}" stroke-width="11" stroke-linecap="round"/><path d="M${x * 0.5} 6Q${x}-${tall * 0.4} ${x}-${tall}" fill="none" stroke="#8FA9D8" stroke-width="5" stroke-linecap="round"/>`
    + `<circle cx="${x}" cy="-${tall}" r="${size * 2.3}" fill="${color}" opacity="0.2"/><path d="M${x - size}-${tall - 5}Q${x - size}-${tall + size} ${x}-${tall + size}T${x + size}-${tall - 5}Q${x}-${tall - 14} ${x - size}-${tall - 5}Z" fill="${color}" ${line}/>`).join(''),
  vent: () => `<path d="M-64 12-34-90-42-130H-6L0-92 10-70 14-104H44L40-66 74 12Q0 28-64 12Z" fill="#4C4F86" ${line}/><path d="M-24-88-30-20M22-56 34-6" ${detail}/>`,
}

/** The pieces that move, each drawn around the point it moves about. */
export const movers = {
  crab: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 84"><g ${line}><path d="M30 58 12 66M32 66 18 78M90 58l18 8M88 66l14 12M44 34V20M76 34V20" fill="none"/>`
    + `<path d="M26 46Q8 44 8 24q0-14 12-16l-2 14 14-8q4 18-8 26M94 46q18-2 18-22 0-14-12-16l2 14-14-8q-4 18 8 26" fill="${coral}"/><path d="M22 52q2-22 38-22t38 22q-4 24-38 24T22 52Z" fill="${coral}"/><path d="M48 58q12 10 24 0" fill="none"/></g>`
    + `<g fill="${surface}" ${line}><circle cx="44" cy="17" r="9"/><circle cx="76" cy="17" r="9"/></g><g fill="${ink}"><circle cx="45" cy="18" r="4"/><circle cx="75" cy="18" r="4"/></g></svg>`,
  seahorse: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 170"><g ${line}><path d="M42 66Q16 62 12 84q12 14 26 6" fill="#FFD9A0"/>`
    + `<path d="M92 38Q80 32 72 30 70 12 50 12 26 12 26 36q0 12 6 20-8 28 8 50 10 14 0 26-10 8-14-2-2-8 6-8-10-6-16 4-4 18 14 24 24 2 30-22 4-16-2-32 14-14 8-40 4-6 6-10 12-2 20-8Z" fill="#FFB653"/><path d="M38 14 34 2l10 6 6-8 4 10 10-4-2 12" fill="#FFD9A0"/><path d="M42 66q12 6 22 0M40 82q14 6 24-2M44 98q10 4 18-4" fill="none" opacity="0.4"/></g><circle cx="56" cy="32" r="5" fill="${ink}"/><circle cx="50" cy="44" r="5" fill="${coral}" opacity="0.6"/></svg>`,
  octopus: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 150"><g ${line}><path d="M20 96Q2 100 6 120q10 8 16-4M120 96q18 4 14 24-10 8-16-4M34 104Q22 130 34 144q14 4 14-12M106 104q12 26 0 40-14 4-14-12M56 108q-6 24 4 38 12 2 12-14M84 108q6 24-4 38" fill="#C99BEF"/>`
    + `<path d="M14 62Q14 8 70 8t56 54q0 26-14 40-8 12-42 12T28 102Q14 88 14 62Z" fill="#C99BEF"/><path d="M56 84q14 12 28 0" fill="none"/></g><g fill="${surface}" ${line}><circle cx="48" cy="60" r="13"/><circle cx="92" cy="60" r="13"/></g><g fill="${ink}"><circle cx="50" cy="61" r="6"/><circle cx="90" cy="61" r="6"/></g><g fill="${coral}" opacity="0.55"><circle cx="32" cy="80" r="7"/><circle cx="108" cy="80" r="7"/></g></svg>`,
  jelly: (color: string, light: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 190"><g fill="none" stroke-linecap="round"><path d="M28 70Q16 104 30 128T22 184M46 74Q38 112 48 138T42 188M74 74Q82 112 72 138T78 188M92 70Q104 104 90 128T98 184" stroke="${light}" stroke-width="6"/><path d="M60 74V170" stroke="${color}" stroke-width="10" opacity="0.8"/></g>`
    + `<path d="M8 66Q6 8 60 8t52 58q-9 12-18 0-8 12-17 0-8 12-17 0-9 12-17 0-8 12-17 0-9 12-18 0Z" fill="${color}" ${line}/><path d="M28 40Q34 22 54 20" fill="none" stroke="${surface}" stroke-width="6" stroke-linecap="round" opacity="0.8"/><g fill="${ink}"><circle cx="46" cy="46" r="4.5"/><circle cx="74" cy="46" r="4.5"/></g><path d="M54 53q6 5 12 0" fill="none" ${line}/></svg>`,
  lantern: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 190 130"><g ${line}><path d="M34 74 6 48v56Z" fill="#6C7FD8"/><path d="M28 76Q44 32 98 32t62 44q-14 44-66 44T28 76Z" fill="#5667C4"/><path d="M84 34Q92 14 112 18q-2 10-4 16" fill="#6C7FD8"/><path d="M126 38Q132 8 160 10q14 2 14 14" fill="none"/><path d="M118 92q20 6 36-6l-6 14q-18 6-30-8Z" fill="${surface}"/></g><circle cx="174" cy="32" r="18" fill="#FFF2A8" opacity="0.4"/><circle cx="174" cy="32" r="9" fill="#FFE66D" ${line}/><circle cx="128" cy="62" r="13" fill="${surface}" ${line}/><circle cx="131" cy="63" r="6" fill="${ink}"/></svg>`,
  whale: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 170"><path d="M52 78Q30 70 6 34q34-6 52 18Q66 26 92 14q6 32-20 60 90-54 206-50 104 6 134 66-20 50-124 60Q160 156 52 78Z" fill="#3D8FB0"/><path d="M412 92q-22 48-124 58-60 2-110-18 70 6 130-6 60-14 104-34Z" fill="#7DBDD3"/><path d="M250 124q-6 30-46 40 2-30 16-44Z" fill="#357F9D"/><circle cx="352" cy="84" r="5" fill="#17415A"/></svg>`,
  // A chest's lid and a clam's upper shell turn about 0,0, which is their hinge.
  chest: `<path d="M-62 6V-44H62V6Z" fill="#C08A5A" ${line}/><path d="M-62-30H62M-40-44V6M40-44V6" fill="none" stroke="#F2C879" stroke-width="8"/><path d="M-62 6V-44H62V6Z" fill="none" ${line}/>`,
  chestLid: `<path d="M0 0V-10Q0-46 62-46T124-10V0Z" fill="#D6A271" ${line}/><path d="M22-3V-32M102-3V-32" fill="none" stroke="#F2C879" stroke-width="8"/><path d="M52-10h20v20H52Z" fill="#F2C879" ${line}/>`,
  gold: `<path d="M-52 2Q-40-24-18-20-6-36 12-24 34-30 52 2Z" fill="#FFD75E" ${line}/><g fill="#FFE99A" ${line}><circle cx="-22" cy="-12" r="9"/><circle cx="6" cy="-18" r="10"/><circle cx="30" cy="-10" r="9"/></g><path d="M-2-32l8-10 8 10-8 10Z" fill="#7BD8E8" ${line}/>`,
  clamBase: `<path d="M-72-14Q-60 12 0 14T72-14Q50-2 36-14 18 0 0-14-18 0-36-14-50-2-72-14Z" fill="#E88FB4" ${line}/>`,
  clamInside: `<path d="M-64-16Q0-34 64-16 40 4 0 4T-64-16Z" fill="#FFD9E6" ${line}/>`,
  clamTop: `<path d="M-72 0Q-66-54 0-58T72 0Q54 12 36 0 18 14 0 0-18 14-36 0-54 12-72 0Z" fill="#F5A8C6" ${line}/><path d="M-36-2-28-44M0-2V-56M36-2 28-44" ${detail}/>`,
  clown: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 64"><g ${line}><path d="M26 34 6 16q-4 16 0 34Z" fill="#FF9A4D"/><path d="M22 34Q36 8 62 10t32 24q-10 22-34 22T22 34Z" fill="#FF9A4D"/><path d="M66 10q-8 24 0 45l-14 1q-8-22 0-46Z" fill="${surface}"/><path d="M34 18q-4 16 0 30l-8-8v-12Z" fill="${surface}"/></g><circle cx="79" cy="29" r="4.5" fill="${ink}"/></svg>`,
  pearl: `<circle r="15" fill="${surface}" ${line}/><circle cx="-5" cy="-5" r="4" fill="#FFD9E6"/>`,
  pot: `<path d="M-52 10Q-70-40-40-62L-46-84H46L40-62Q70-40 52 10Q0 24-52 10Z" fill="#E39A5B" ${line}/><path d="M-56-26Q0-12 56-26M-52-6Q0 8 52-6" fill="none" stroke="#F6D6A8" stroke-width="7"/>`,
  potInside: `<ellipse cx="0" cy="-84" rx="46" ry="13" fill="#1E3350" ${line}/>`,
}

type Placed = [art: string, x: number, scale?: number, sink?: number]

/** Puts a piece on the ground at `x`. `sink` pushes it into the sand; below 0 it is up in the water or the sky. */
function place([art, x, scale = 1, sink = 16]: Placed) {
  return `<g transform="translate(${x} ${Math.round(groundAt(x) + sink)}) scale(${scale} ${Math.abs(scale)})">${art}</g>`
}
const at = (art: string, x: number, y: number, scale = 1) => `<g transform="translate(${x} ${y}) scale(${scale} ${Math.abs(scale)})">${art}</g>`

const { branch, fingers, brain, table, tubes, fan, rock, boulder, spire, arch, star, shell, pebbles, urchin, palm, castle, canoe, cloud, islet, ship, anchor, barrel, crystals, lamps, vent } = pieces
const [stone, lilacStone, tealStone, deepStone, darkStone] = ['#CDB9EA', '#B7A2DC', '#8FC7BF', '#6F73B8', '#5A5C9E']
const [pink, butter, mint, orange] = ['#F58FB0', '#FFD66B', '#6CC5A1', '#FFA95E']

/** What stands still, back to front. The sand is drawn over the foot of these, so they stand in it. */
const behindSand: string[] = [
  // The sky and the surface.
  at(islet(), 1180, surfaceAt + 6, 1.1), at(islet(), 2480, surfaceAt + 6, -0.7), at(islet(), 4700, surfaceAt + 6, 0.95),
  ...[[420, 60, 0.9], [980, 84, 0.6], [1660, 50, 1], [2200, 92, 0.6], [2960, 62, 0.95], [3560, 90, 0.65], [4280, 56, 1], [4980, 84, 0.7], [5560, 56, 0.95]].map(([x, y, scale]) => at(cloud(), x, y, scale)),
  at(canoe(), 1900, surfaceAt - 2, 0.62), at(canoe(), 4060, surfaceAt - 2, -0.62),
  // Lagoon
  place([palm(), 46, 1]), place([palm(), 108, -0.72]), 
  place([rock(tealStone), 905, 0.95]), place([branch(orange), 830, 0.8]), place([tubes(butter), 985, 0.8]), place([boulder(stone), 452, 0.62]),
  place([fingers(pink), 725, 0.7]), 
  // Coral garden
  place([arch('#9DB4E0'), 1585, 1, 22]), place([fan(pink), 1085, 1.1]), place([table(orange), 1150, 1.05]), place([brain(butter), 1345, 0.95]), place([branch(coral), 1400, 1.25]),
  place([tubes('#B79CEB'), 1470, 0.95]), place([fingers(mint), 1700, 0.9]), place([branch(pink), 1772, 1.15]), place([rock(lilacStone), 1985, 1.15]), place([fan('#B79CEB'), 1932, 1]),
  place([brain(coral), 2062, 0.85]), 
  // Kelp forest
  place([rock(tealStone), 2230, 1.2]), place([boulder(tealStone), 2470, 1.35]), place([rock(tealStone), 2880, -1.35]), place([boulder(tealStone), 3090, 1.1]), place([tubes(mint), 2395, 0.8]),
  place([fan(butter), 2790, 0.8]),
  // Sunken ship
  place([rock(deepStone), 3545, 1.3]), place([ship(), 3850, 1.02, 12]), place([rock(deepStone), 4395, -1.25]), place([anchor(), 4305, 1.05]),
  place([branch('#E8839B'), 3660, 0.95]), place([boulder(deepStone), 4085, 0.8]), place([fingers('#8E8BD8'), 4470, 0.95]), 
  // Glowing deep
  place([spire(darkStone), 4700, 1.15]), place([spire(darkStone), 4830, 0.72]), place([crystals('#7BE3E8'), 4935, 1.05]), place([lamps('#FFE66D'), 5045, 1.05]), place([vent(), 5190, 1]),
  place([lamps('#FF9FD0'), 5330, 1.2]), place([crystals('#D6A6FF'), 5420, 0.85]), place([boulder(darkStone), 5530, 1.3]), place([lamps('#8CF5C6'), 5625, 1]), place([spire(darkStone), 5830, -1.35]), place([crystals('#7BE3E8'), 5925, 0.9]),
]

/** What lies on the sand. */
const onSand: string[] = [
  place([castle(), 150, 0.55, 12]), place([shell('#FFD9E6'), 400, 0.7, 40]), place([pebbles('#E9D9C2'), 585, 1, 40]), place([star(coral), 735, 0.8, 52]), place([shell(butter), 905, 0.7, 60]),
  place([star(orange), 1530, 0.8, 52]), place([pebbles('#CFE9E3'), 1660, 1, 40]), place([shell('#FFD9E6'), 1240, 0.75, 56]), place([pebbles('#E9D9C2'), 2010, 0.9, 62]),
  place([star(pink), 2985, 0.8, 50]), place([shell(butter), 2330, 0.8, 44]), place([urchin(), 2620, 0.95, 26]), place([urchin(), 3150, 0.75, 34]), place([pebbles('#BFE0D8'), 2800, 1, 54]),
  place([barrel(), 3478, 0.95, 30]), place([star(butter), 3740, 0.8, 58]), place([pebbles('#C9C6E6'), 4010, 1, 46]), place([shell('#E5D4FF'), 4350, 0.8, 50]),
  place([pebbles('#7F83C6'), 5110, 1.1, 50]), place([star('#B9A6FF'), 5470, 0.85, 54]), place([shell('#9FD8E8'), 4760, 0.8, 58]), place([pebbles('#7F83C6'), 5740, 1, 52]),
]

const sun = `<circle r="150" fill="#FFF6C9" opacity="0.45"/><circle r="104" fill="#FFF0A8" opacity="0.6"/><circle r="72" fill="${butter}" ${line}/>`
  + `<circle cx="-22" cy="-8" r="6" fill="${ink}"/><circle cx="22" cy="-8" r="6" fill="${ink}"/><path d="M-20 14q20 20 40 0" ${line} fill="none"/>`
const rainbow = [[coral, 0], [orange, 22], [butter, 44], [mint, 66], ['#6FB7F0', 88]].map(([color, inside]) =>
  `<path d="M${-420 + Number(inside)} 0A${420 - Number(inside)} ${420 - Number(inside)} 0 0 1 ${420 - Number(inside)} 0" fill="none" stroke="${color}" stroke-width="23" opacity="0.55"/>`).join('')
const gull = `<path d="M-34 0Q-18-20 0 0 18-20 34 0" fill="none" ${line}/>`

/** The sky down to the water. Most of it only shows from afar. */
export const skyHeight = 1100
export const skyPicture = `<svg xmlns="http://www.w3.org/2000/svg" width="${seaWidth}" height="${skyHeight + surfaceAt}" viewBox="0 ${-skyHeight} ${seaWidth} ${skyHeight + surfaceAt}">${[
  at(rainbow, 2560, surfaceAt, 1.15), at(sun, 860, -420), at(sun, 4720, -430, 0.8),
  ...[[260, -160, 1.7], [1420, -250, 2.1], [1990, -560, 1.5], [3240, -190, 1.9], [3760, -470, 2.2], [4320, -200, 1.5], [5240, -300, 2.2], [5760, -620, 1.6], [700, -760, 1.8], [2700, -780, 2]].map(([x, y, scale]) => at(cloud(), x, y, scale)),
  ...[[1130, -120], [1210, -160], [1050, -170], [3500, -120], [3590, -90], [5010, -140]].map(([x, y]) => at(gull, x, y)),
].join('')}</svg>`

/** Deep enough for the lowest piece. */
export const artHeight = 1700
/** One picture for each place, `margin` wider than the place on both sides so nothing is cut where two places meet. */
export const placeMargin = 460
export const placePictures = places.map(({ from }, index) => {
  const left = Math.max(0, from - placeMargin)
  const right = Math.min(seaWidth, (places[index + 1]?.from ?? seaWidth) + placeMargin)
  const draw = (pieces: string[]) => `<svg xmlns="http://www.w3.org/2000/svg" width="${right - left}" height="${artHeight}" viewBox="${left} 0 ${right - left} ${artHeight}">${pieces.filter((piece) => {
    const x = Number(/translate\((-?\d+)/.exec(piece)![1])
    return x >= from && x < (places[index + 1]?.from ?? seaWidth + 1)
  }).join('')}</svg>`
  return { left, width: right - left, behind: draw(behindSand), front: draw(onSand) }
})
