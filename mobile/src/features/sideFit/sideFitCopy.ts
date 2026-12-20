import type { PaperSize } from './sideFitGeometry'
import type { DraftProblem, SideFitDraft } from './sideFitModel'

export const cornerNames = ['top left', 'top right', 'bottom right', 'bottom left'] as const
export const paperNames: Record<PaperSize, string> = { letter: 'Letter', a4: 'A4' }

/** A short reason and the next thing to do. */
export function problemCopy(problem: DraftProblem, { size, orientation }: Pick<SideFitDraft, 'size' | 'orientation'>): { title: string; line: string } {
  switch (problem.reason) {
    case 'clipped': return {
      title: `Corner ${problem.corner + 1} is outside the picture`,
      line: 'Raise the phone a little, until you see the whole page. Then mark all four corners again.',
    }
    case 'dragged': return { title: `Corner ${problem.corner + 1} went off the picture`, line: `Drag corner ${problem.corner + 1} onto the paper’s corner.` }
    case 'crossed': return { title: 'The corners are out of order', line: 'Drag them so 1, 2, 3 and 4 go around the page, or tap Refit.' }
    case 'dented': return { title: `Corner ${problem.corner + 1} looks off`, line: `Drag corner ${problem.corner + 1} onto the paper’s corner.` }
    case 'backwards': return { title: 'The corners go the other way around', line: 'Tap Refit and follow the numbers in the little picture.' }
    case 'small': return { title: 'The page looks too small', line: 'Move the phone closer. Then tap Refit and mark all four corners again.' }
    case 'steep': return { title: 'The phone is too low', line: 'Raise it and tip it down at the page. Then tap Refit and mark all four corners again.' }
    case 'wrongShape': return {
      title: `This doesn’t look like a ${orientation === 'portrait' ? 'tall' : 'wide'} ${paperNames[size]} page`,
      line: 'Drag any corner that is off the paper’s corner, or choose the other paper size.',
    }
    case 'turned': return { title: 'The phone turned', line: 'Turn it back the way it was, or tap Refit to mark the corners again.' }
  }
}
