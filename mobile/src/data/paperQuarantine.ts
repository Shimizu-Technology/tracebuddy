import type { ReefPostcard } from './reefPostcardRecord'

// Paper art quarantine (#248). A build lists the paper art versions it knows to be defective. The list is compiled into
// the build and never saved with the reef, so it applies from the very first launch, offline, after a device restore and
// after a rollback to this build. Blocked art shows no pixels anywhere; a grown-up can still remove it, and screen play
// keeps working. How to use it: docs/PAPER_PRIVACY_CHECK.md, "Quarantine".

/** Kinds of approved paper art the reef can hold. Cutouts (#132) join here with their own versions. */
export type PaperArtKind = 'postcard' | 'cutout'
export type PaperArtVersion = { kind: PaperArtKind; version: number }

/** Ship this empty. Add an entry only for a known crop or encoding defect, and turn EXPO_PUBLIC_REEF_PAPER off too. */
export const quarantinedPaperArt: readonly PaperArtVersion[] = []

/**
 * Postcard records carry no version field: every postcard saved so far uses the v1 crop and encoding
 * (reefPostcardRecord.ts, TraceBuddyPostcardPixels.swift). A later crop change must record its own version with each
 * postcard before this list can tell old and new apart; until then, quarantining v1 blocks every postcard.
 */
export const postcardArtVersion = 1

export function postcardVersion(card: ReefPostcard): PaperArtVersion {
  return card.kind === 'cutout' ? { kind: 'cutout', version: 1 } : { kind: 'postcard', version: postcardArtVersion }
}

export function isQuarantined(art: PaperArtVersion, list: readonly PaperArtVersion[] = quarantinedPaperArt) {
  return list.some(({ kind, version }) => kind === art.kind && version === art.version)
}

/** A postcard shows its pixels only when paper is on in this build and its version is not quarantined. */
export function postcardBlocked(card: ReefPostcard, paperEnabled: boolean, list: readonly PaperArtVersion[] = quarantinedPaperArt) {
  return !paperEnabled || isQuarantined(postcardVersion(card), list)
}
