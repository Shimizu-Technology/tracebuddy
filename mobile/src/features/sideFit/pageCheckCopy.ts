import type { Deferral, PageProblem } from './pageCheck'

// What the page check (#117) says to the grown-up: what went wrong, and the next thing to do.

export const pageCheckTitle = 'Check the page'
export const pageLooking = 'Looking for the paper…'

export const pageProblemCopy: Record<PageProblem, { title: string; line: string }> = {
  blank: { title: 'No paper in the picture', line: 'Lay one sheet of Letter paper flat where the camera can see all of it.' },
  competing: { title: 'More than one rectangle', line: 'Move other paper, books and screens out of the picture.' },
  clipped: { title: 'Part of the page is cut off', line: 'Raise the phone a little, until you see the whole page.' },
  stale: { title: 'Looking again', line: 'Keep the paper and phone still for a moment.' },
  uncertain: { title: 'Not sure this is the page', line: 'Use one blank Letter sheet, standing tall, and keep it still.' },
}

const later = 'Mark the corners yourself instead.'

export const deferralCopy: Record<Deferral, string> = {
  finder: `This build can’t find the page. ${later}`,
  device: `Finding the page works on iPhone for now. ${later}`,
  size: `Finding the page works with Letter paper for now. ${later}`,
  orientation: `Finding the page works with the page standing tall for now. ${later}`,
  view: `Finding the page works with the upright page for now. ${later}`,
  picture: `Stand the phone upright, not on its side. Or mark the corners yourself.`,
}

export const pageFoundLine = 'The app found this page. Check each of these, then tap Use this page.'

export const tickLabels = {
  size: 'It’s Letter paper',
  tall: 'The page stands tall',
  near: 'Near is by your child’s edge',
  far: 'Far is by the far edge',
} as const
