export function isTraceBuddyARSupported() {
  return false;
}

/** No native AR view on the web: nothing is ever held. */
export function holdsARPlacement(): boolean {
  return false;
}

export function hasTraceBuddyCamera() {
  return false;
}

export function canAuthorizeCameraRelease() {
  return false;
}

/** The web has no native camera to hand off: Stick to paper never opens from it. */
export function beginCameraHandoff(): number {
  return 0;
}

export function departCameraHandoff(): boolean {
  return false;
}

export function endCameraHandoff() {}

export function hasTraceBuddySideFit() {
  return false;
}

export function hasTraceBuddyPageFinder() {
  return false;
}
