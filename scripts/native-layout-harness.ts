// Lays out a small React Native element tree in Node, for checks that need sizes without a device. It covers the part of
// Yoga our toolbars use (rows, columns, wrapping, gaps, padding, grow, shrink, minimum sizes) and measures words with the
// real Nunito files. It is not a renderer: see the PR's browser or device evidence for how a screen really looks.
import { readFileSync } from 'node:fs'
import opentype from 'opentype.js'

import { theme } from '../mobile/src/ui/theme'

type Element = { type: unknown; props: Record<string, unknown> }
type Style = Record<string, number | string | undefined>
export type Box = { element: Element; x: number; y: number; width: number; height: number; children: Box[]; lines?: number; truncated?: boolean }

const font = (weight: string) => {
  const file = readFileSync(new URL(`../mobile/node_modules/@expo-google-fonts/nunito/${weight}/Nunito_${weight}.ttf`, import.meta.url))
  return opentype.parse(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength))
}
const fonts: Record<string, ReturnType<typeof font>> = { 600: font('600SemiBold'), 700: font('700Bold'), 800: font('800ExtraBold') }

/** Plain advance widths: opentype.js can't read all of Nunito's kerning and ligature rules, and these words use none that matter. */
const wordWidth = (word: string, weight: string, size: number) =>
  total([...word].map((letter) => fonts[weight].charToGlyph(letter).advanceWidth ?? 0)) * size / fonts[weight].unitsPerEm

export const flattenStyle = (style: unknown): Style => Array.isArray(style) ? Object.assign({}, ...style.map(flattenStyle)) : (style || {}) as Style
const number = (value: unknown, fallback = 0) => typeof value === 'number' ? value : fallback
const total = (values: number[]) => values.reduce((sum, value) => sum + value, 0)

/** `open` names the components to render; any other element is a plain view. Text is an element of type 'Text'. */
export function layout(root: unknown, width: number, { fontScale, open }: { fontScale: number; open: readonly unknown[] }): Box {
  function hosts(node: unknown): Element[] {
    if (Array.isArray(node)) return node.flatMap(hosts)
    if (!node || typeof node !== 'object' || !('props' in node)) return []
    const element = node as Element
    return open.includes(element.type) ? hosts((element.type as (props: unknown) => unknown)(element.props)) : [element]
  }

  function text(element: Element, available: number, exact?: number): Box {
    const { variant = 'body', children, maxFontSizeMultiplier, numberOfLines, adjustsFontSizeToFit, minimumFontScale, style } = element.props
    const type = theme.type[variant as keyof typeof theme.type]
    const weight = String(flattenStyle(style).fontFamily ?? '').match(/\d+/)?.[0] ?? type.fontWeight
    const size = type.fontSize * Math.min(fontScale, number(maxFontSizeMultiplier, Infinity))
    const natural = wordWidth(String(children), weight, size)
    const scale = adjustsFontSizeToFit ? Math.max(number(minimumFontScale, 0.01), Math.min(1, available / natural)) : 1
    const fits = natural * scale <= available + 0.01
    const lines = fits ? 1 : numberOfLines ? 1 : Math.ceil(natural * scale / available)
    const { ascender, descender, unitsPerEm } = fonts[weight]
    return { element, x: 0, y: 0, width: exact ?? Math.min(natural * scale, available), height: lines * size * (ascender - descender) / unitsPerEm, children: [], lines, truncated: !fits }
  }

  function view(element: Element, available: number, exact?: number): Box {
    if (element.type === 'Text') return text(element, available, exact)
    if (element.type === 'Icon') return { element, x: 0, y: 0, width: theme.icon.size, height: theme.icon.size, children: [] }
    const style = flattenStyle(element.props.style)
    const fixed = exact ?? (typeof style.width === 'number' ? style.width : undefined)
    const padLeft = number(style.paddingLeft, number(style.paddingHorizontal, number(style.padding)))
    const padRight = number(style.paddingRight, number(style.paddingHorizontal, number(style.padding)))
    const padY = number(style.paddingVertical, number(style.padding))
    const inner = (fixed ?? available) - padLeft - padRight
    const gap = number(style.gap)
    const kids = hosts(element.props.children)
    const row = style.flexDirection === 'row'
    const stretch = !style.alignItems || style.alignItems === 'stretch'
    const children: Box[] = []
    let used = 0
    let y = padY
    if (row) {
      const items = kids.map((kid) => {
        const own = flattenStyle(kid.props.style)
        const least = number(own.minWidth)
        const base = typeof own.flexBasis === 'number' ? own.flexBasis : number(own.width, view(kid, inner).width)
        return { kid, own, least, width: Math.max(base, least) }
      })
      const lines: (typeof items)[] = [[]]
      for (const item of items) {
        const line = lines[lines.length - 1]
        if (style.flexWrap === 'wrap' && line.length && total(line.map(({ width: taken }) => taken + gap)) + item.width > inner) lines.push([item])
        else line.push(item)
      }
      for (const line of lines) {
        const taken = total(line.map((item) => item.width)) + gap * (line.length - 1)
        const free = inner - taken
        const grow = fixed === undefined ? 0 : total(line.map(({ own }) => number(own.flexGrow)))
        const shrink = total(line.map(({ own, width: base }) => number(own.flexShrink) * base))
        const boxes = line.map(({ kid, own, least, width: base }) => {
          const share = free > 0 && grow ? free * number(own.flexGrow) / grow
            : free < 0 && shrink ? free * number(own.flexShrink) * base / shrink : 0
          return view(kid, inner, Math.max(least, base + share))
        })
        const lineWidth = total(boxes.map((box) => box.width)) + gap * (boxes.length - 1)
        const lineHeight = Math.max(0, ...boxes.map((box) => box.height))
        let x = padLeft + (style.justifyContent === 'center' ? (inner - lineWidth) / 2 : 0)
        for (const box of boxes) {
          children.push({ ...box, x, y: y + (style.alignItems === 'center' ? (lineHeight - box.height) / 2 : 0) })
          x += box.width + gap
        }
        used = Math.max(used, lineWidth)
        y += lineHeight + gap
      }
      y -= gap
    } else {
      const boxes = kids.map((kid) => {
        const own = flattenStyle(kid.props.style)
        const fills = own.alignSelf ? own.alignSelf === 'stretch' : stretch
        // A child that fills a content-sized parent is as wide as its content for now; see the stretch below.
        return { fills, kid, box: view(kid, inner, fills && fixed !== undefined && own.width === undefined ? inner : undefined) }
      })
      used = Math.max(0, ...boxes.map(({ box }) => box.width))
      const span = fixed === undefined ? used : inner
      const height = total(boxes.map(({ box }) => box.height)) + gap * Math.max(0, boxes.length - 1)
      const least = number(style.height, number(style.minHeight)) - 2 * padY
      if (style.justifyContent === 'center') y += Math.max(0, (least - height) / 2)
      for (const { box } of boxes) {
        const own = flattenStyle(box.element.props.style)
        const centered = own.alignSelf === 'center' || (!own.alignSelf && style.alignItems === 'center')
        children.push({ ...box, x: padLeft + (centered ? (span - box.width) / 2 : 0), y })
        y += box.height + gap
      }
      if (boxes.length) y -= gap
      if (style.justifyContent === 'center') y = padY + Math.max(0, height)
    }
    const content = Math.max(number(style.minHeight), y + padY)
    return {
      element, x: 0, y: 0, width: fixed ?? Math.max(number(style.minWidth), used + padLeft + padRight),
      height: number(style.height, content), children,
    }
  }

  return view(hosts(root)[0], width, width)
}

/** Every press target in a laid-out tree, with its position from the top left corner of the tree. */
export function targets(box: Box, x = 0, y = 0): { label: string; x: number; y: number; width: number; height: number; words: string[]; truncated: boolean }[] {
  const left = x + box.x
  const top = y + box.y
  if (box.element.props.accessibilityRole) {
    const words: Box[] = []
    const collect = (inside: Box) => { if (inside.element.type === 'Text') words.push(inside); inside.children.forEach(collect) }
    collect(box)
    return [{
      label: String(box.element.props.accessibilityLabel), x: left, y: top, width: box.width, height: box.height,
      words: words.map(({ element }) => String(element.props.children)), truncated: words.some(({ truncated }) => truncated),
    }]
  }
  return box.children.flatMap((child) => targets(child, left, top))
}
