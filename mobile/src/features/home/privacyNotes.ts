// Grown-ups: where drawings are kept, in plain words (#112). docs/PRIVACY.md says the same at more length.
// These describe the 2.0 interface on iPhone, iPad and Android, the only place Grown-ups shows them.
// scripts/transfer-approval-check.ts pins every line, word for word. Change both together.

export const privacyNotesHeading = 'Where drawings are kept'

export const privacyNotes = {
  device: 'Drawings, photos you pick, and lesson progress stay on this device. TraceBuddy has no accounts and sends nothing to us.',
  recentlyDeleted: 'Delete and Start over move a drawing to Recently Deleted. It stays there with no time limit until a grown-up brings it back or removes it for good, or until Clear all.',
  photos: 'Photos work a little differently. Photos you pick from now on are stored without location data or camera details. Earlier photos are cleaned on this device, and anything backed up or saved to Photos from TraceBuddy is cleaned first. Start over on a page with only a chosen photo, and nothing drawn, keeps the photo on the page, so nothing goes to Recently Deleted. If a drawing’s photo goes missing, the drawing may come back with only its marks, or not at all.',
  removeForGood: 'Remove for good takes a drawing out of Recently Deleted. A copy already brought back stays in My drawings, and a photo another drawing uses stays with that drawing. Unused photos can take longer to clear; TraceBuddy tries again later.',
  lessons: 'Draw it again keeps the finished picture in My drawings and starts the lesson at the first step. Bringing back an older lesson drawing puts it back in the lesson, at its own step, if nothing new is drawn there and the lesson is still at that step or the first step. Otherwise it comes back as a separate picture in My drawings, or as a matching picture already there.',
  copies: 'A backup can hold your child’s drawings and the photos in them, and it isn’t encrypted. Once a backup, a copy saved to Photos, or anything you share or print leaves TraceBuddy, removing a drawing or using Clear all doesn’t change it. Restoring an older backup can bring back a drawing you removed.',
  clearAll: 'Clear all removes TraceBuddy’s drawings, photos, settings and Recently Deleted on this device, with two limits. If the device won’t erase some repair files (the files TraceBuddy uses to bring drawings back and finish interrupted changes), TraceBuddy moves them out of reach, tells you, and tries again each time it opens. If some photo previews can’t be cleared, TraceBuddy tells you; deleting the app removes them.',
  reef: 'The reef stays on this device. Approved paper pictures in the reef can be included in iCloud or computer backups. Clear all empties the reef too.',
  storedPostcards: 'Paper pictures from the reef are still on this device, and they can be included in iCloud or computer backups. A grown-up can find them in Recently Deleted, and Clear all removes them.',
  storedReefFiles: 'Reef files, which can include paper pictures, are still on this device, and they can be included in iCloud or computer backups. A grown-up can find them in Recently Deleted, and Clear all removes them.',
  paper: 'The reef keeps just the page a grown-up approves. Postcards made in the reef go to Recently Deleted when removed. Drawing backups leave reef postcards out.',
} as const

/**
 * `paper` means paper review can actually open on this device, not only that its flag is on. `postcards` says what the reef
 * folder holds, so a build with the reef off still says it can be in device backups (#248): 'pictures' when it is only PNGs,
 * 'files' when anything else is there too.
 */
export function grownUpPrivacyNotes({ reef, paper, postcards = false }: { reef: boolean; paper: boolean; postcards?: false | 'pictures' | 'files' }): string[] {
  return [
    privacyNotes.device,
    privacyNotes.recentlyDeleted,
    privacyNotes.photos,
    privacyNotes.removeForGood,
    privacyNotes.lessons,
    privacyNotes.copies,
    privacyNotes.clearAll,
    ...(reef ? [privacyNotes.reef] : postcards === 'files' ? [privacyNotes.storedReefFiles] : postcards ? [privacyNotes.storedPostcards] : []),
    ...(reef && paper ? [privacyNotes.paper] : []),
  ]
}
