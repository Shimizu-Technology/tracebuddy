// Grown-ups: where drawings are kept, in plain words (#112). docs/PRIVACY.md says the same at more length.
// scripts/transfer-approval-check.ts pins these lines. Change both together.

export const privacyNotesHeading = 'Where drawings are kept'

export function grownUpPrivacyNotes({ reef, paper }: { reef: boolean; paper: boolean }): string[] {
  return [
    'Drawings, photos you pick, and lesson progress stay on this device. TraceBuddy has no accounts and sends nothing to us.',
    'Delete, Start over and Clear drawing move a drawing to Recently Deleted. It stays there until a grown-up brings it back or removes it for good.',
    'Draw again keeps the finished picture in My drawings and starts the lesson at the first step. If a lesson has started again, an older drawing from it comes back as a separate picture.',
    'A backup, a copy saved to Photos, and anything you share or print leave TraceBuddy. Removing a drawing or using Clear all doesn’t change those copies. Restoring an older backup can bring back a drawing you removed.',
    'Clear all removes everything TraceBuddy keeps on this device. If some photo previews can’t be cleared, deleting the app removes them.',
    ...(reef ? ['The reef shows drawings already saved here. Clear all empties it too.'] : []),
    ...(reef && paper ? ['A paper drawing photo for the reef stays in memory and is erased when the review ends.'] : []),
  ]
}
