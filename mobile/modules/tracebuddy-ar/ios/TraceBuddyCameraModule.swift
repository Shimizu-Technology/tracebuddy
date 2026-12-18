import ExpoModulesCore

/// The ordinary camera preview and Snap, owned by TraceBuddyCameraCoordinator together with the AR view.
public final class TraceBuddyCameraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TraceBuddyCamera")

    // Lets JavaScript tell this build from one made before the camera coordinator existed.
    Function("hasCameraCoordinator") { true }

    View(TraceBuddyCameraView.self) {
      Events("onCameraState")

      Prop("active") { (view, active: Bool?) in view.setActive(active ?? false) }
      Prop("releaseKey") { (view, key: Int?) in view.setReleaseKey(key ?? 0) }

      AsyncFunction("takePhoto") { (view: TraceBuddyCameraView, quality: Double, promise: Promise) in
        Task { @MainActor in view.takePhoto(quality: quality, promise: promise) }
      }
    }
  }
}
