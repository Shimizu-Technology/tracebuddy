export function isTraceBuddyARSupported() {
  return false;
}

export function hasTraceBuddyCamera() {
  return false;
}

export function canAuthorizeCameraRelease() {
  return false;
}

/** The web has no native camera stop to certify: Stick to paper never opens from it. */
export function consumeCameraRelease(): boolean {
  return false;
}
