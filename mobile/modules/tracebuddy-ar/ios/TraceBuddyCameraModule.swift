import ExpoModulesCore

/// NativeUpright in TraceBuddyCamera.types.ts.
struct TraceBuddyUprightRecord: Record {
  @Field var x: Double = 0
  @Field var y: Double = 0
  @Field var width: Double = 0
  @Field var height: Double = 0
  @Field var transform: [Double] = []
  @Field var turn: String = ""

  var page: TraceBuddyUprightPage? {
    TraceBuddyUprightPage(rect: CGRect(x: x, y: y, width: width, height: height), rowMajor: transform)
  }
}

/// NativeFollow in TraceBuddyCamera.types.ts (#119): numbers only.
struct TraceBuddyFollowRecord: Record {
  @Field var session: Int = 0
  /// x0, y0 … x3, y3: the confirmed fit, clockwise from the page's top left, 0 to 1 down the picture as it is shown.
  @Field var corners: [Double] = []
  /// The sheet's width and height in millimetres.
  @Field var page: [Double] = []
  /// The Fish's outlines on the page, 0 to 1 (TraceBuddyGuideShape).
  @Field var guide: [[Double]] = []
  @Field var fade: Double = 1
  /// Red, green and blue, 0 to 1.
  @Field var ink: [Double] = []

  /// Nil for anything that can't be followed, so nothing is drawn from it.
  var request: TraceBuddyFollowRequest? {
    guard corners.count == 8, page.count == 2, ink.count == 3, fade.isFinite, let shape = TraceBuddyGuideShape(encoded: guide) else { return nil }
    let points = stride(from: 0, to: 8, by: 2).map { CGPoint(x: corners[$0], y: corners[$0 + 1]) }
    return TraceBuddyFollowRequest(session: session, corners: points, page: CGSize(width: page[0], height: page[1]), guide: shape, fade: fade,
                                   ink: SIMD3(Float(ink[0]), Float(ink[1]), Float(ink[2])))
  }
}

/// The ordinary camera preview and Snap, owned by TraceBuddyCameraCoordinator together with the AR view.
public final class TraceBuddyCameraModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TraceBuddyCamera")

    // Lets JavaScript tell this build from one made before the camera coordinator existed.
    Function("hasCameraCoordinator") { true }

    // This build's preview can show its whole picture and say where it lies: the private side fit (#114).
    Function("hasSideFit") { true }

    // And it can lay the fitted page upright, and pause the picture (#115).
    Function("hasUprightPage") { true }

    // And it can look for the sheet and say where its corners are, as numbers only (#117).
    Function("hasPageFinder") { true }

    // And it can follow the sheet as it moves, drawing the Fish in each frame's own pass (#119).
    Function("hasPageFollower") { true }

    // A switch to Stick to paper (TraceBuddyHandoffAuthority). These run on the JavaScript thread under a short
    // lock and never wait for the main thread. Start and Try again open an intent, 0 while the app isn't active;
    // right before navigating, depart is true once for the intent whose verified stop the preview certified,
    // and never after the app resigned active since; end drops it (cancel, Back, leaving Stick to paper).
    Function("beginCameraHandoff") { () -> Int in TraceBuddyHandoffAuthority.shared.begin() ?? 0 }
    Function("departCameraHandoff") { (intent: Int) -> Bool in TraceBuddyHandoffAuthority.shared.depart(intent) }
    Function("endCameraHandoff") { (intent: Int) in TraceBuddyHandoffAuthority.shared.end(intent) }

    View(TraceBuddyCameraView.self) {
      Events("onCameraState", "onCameraFrame", "onUprightState", "onPageSighting", "onFollowState")

      Prop("active") { (view, active: Bool?) in view.setActive(active ?? false) }
      Prop("releaseKey") { (view, key: Int?) in view.setReleaseKey(key ?? 0) }
      Prop("framing") { (view, framing: String?) in view.setFraming(fit: framing == "fit") }
      Prop("holdFocus") { (view, hold: Bool?) in view.setHoldFocus(hold ?? false) }
      Prop("loupe") { (view, loupe: [String: Double]?) in view.setLoupe(TraceBuddyLoupeSpot(loupe)) }

      Prop("upright") { (view, upright: TraceBuddyUprightRecord?) in view.setUpright(upright) }
      Prop("frozen") { (view, frozen: Bool?) in view.setFrozen(frozen ?? false) }
      Prop("findPage") { (view, request: Int?) in view.setFindPage(request) }
      Prop("follow") { (view, follow: TraceBuddyFollowRecord?) in view.setFollow(follow) }

      // The grown-up paper review (#128): a still kept in native memory under its request, never a file.
      AsyncFunction("capturePaper") { (view: TraceBuddyCameraView, requestId: String, promise: Promise) in
        Task { @MainActor in view.capturePaper(requestId: requestId, promise: promise) }
      }

      AsyncFunction("takePhoto") { (view: TraceBuddyCameraView, quality: Double, promise: Promise) in
        Task { @MainActor in view.takePhoto(quality: quality, promise: promise) }
      }
    }
  }
}
