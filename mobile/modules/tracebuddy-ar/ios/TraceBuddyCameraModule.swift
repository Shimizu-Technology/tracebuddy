import ExpoModulesCore

/// The ordinary camera preview and Snap, owned by TraceBuddyCameraCoordinator together with the AR view.
public final class TraceBuddyCameraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TraceBuddyCamera")

    // Lets JavaScript tell this build from one made before the camera coordinator existed.
    Function("hasCameraCoordinator") { true }

    // This build's preview can show its whole picture and say where it lies: the private side fit (#114).
    Function("hasSideFit") { true }

    // A switch to Stick to paper (TraceBuddyHandoffAuthority). These run on the JavaScript thread under a short
    // lock and never wait for the main thread. Start and Try again open an intent, 0 while the app isn't active;
    // right before navigating, depart is true once for the intent whose verified stop the preview certified,
    // and never after the app resigned active since; end drops it (cancel, Back, leaving Stick to paper).
    Function("beginCameraHandoff") { () -> Int in TraceBuddyHandoffAuthority.shared.begin() ?? 0 }
    Function("departCameraHandoff") { (intent: Int) -> Bool in TraceBuddyHandoffAuthority.shared.depart(intent) }
    Function("endCameraHandoff") { (intent: Int) in TraceBuddyHandoffAuthority.shared.end(intent) }

    View(TraceBuddyCameraView.self) {
      Events("onCameraState", "onCameraFrame")

      Prop("active") { (view, active: Bool?) in view.setActive(active ?? false) }
      Prop("releaseKey") { (view, key: Int?) in view.setReleaseKey(key ?? 0) }
      Prop("framing") { (view, framing: String?) in view.setFraming(fit: framing == "fit") }
      Prop("holdFocus") { (view, hold: Bool?) in view.setHoldFocus(hold ?? false) }
      Prop("loupe") { (view, loupe: [String: Double]?) in view.setLoupe(TraceBuddyLoupeSpot(loupe)) }

      AsyncFunction("takePhoto") { (view: TraceBuddyCameraView, quality: Double, promise: Promise) in
        Task { @MainActor in view.takePhoto(quality: quality, promise: promise) }
      }
    }
  }
}
