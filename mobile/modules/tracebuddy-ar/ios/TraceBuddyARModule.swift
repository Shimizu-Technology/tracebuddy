import ARKit
import ExpoModulesCore

public final class TraceBuddyARModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TraceBuddyAR")

    Function("isSupported") {
      ARWorldTrackingConfiguration.isSupported
    }

    // Synchronous on the JS thread, never waiting for the main thread: whether that mounted view still holds exactly
    // this placement, checked before child mode starts on a placement answer (#94).
    Function("holdsPlacement") { (view: Int, session: Int, attempt: Int) -> Bool in
      TraceBuddyPlacementHolds.shared.holds(view: view, session: session, attempt: attempt)
    }

    View(TraceBuddyARView.self) {
      Events("onStateChange")

      Prop("active") { (view, active: Bool?) in view.setActive(active ?? true) }
      Prop("guideImageUri") { (view, uri: String?) in view.setGuideImageUri(uri) }
      Prop("placementMode") { (view, mode: String?) in view.setPlacementMode(mode == "marker" ? .marker : .surface) }
      Prop("opacity") { (view, opacity: Double?) in view.setGuideOpacity(opacity ?? 0.72) }
      Prop("scale") { (view, scale: Double?) in view.setGuideScale(scale ?? 0.88) }
      Prop("rotationDegrees") { (view, rotation: Double?) in view.setGuideRotation(rotation ?? 0) }
      Prop("offsetXmeters") { (view, offset: Double?) in view.setGuideOffsetX(offset ?? 0) }
      Prop("offsetYmeters") { (view, offset: Double?) in view.setGuideOffsetY(offset ?? 0) }
      Prop("paperWidthMeters") { (view, width: Double?) in view.setPaperWidth(width ?? 0.2159) }
      Prop("paperHeightMeters") { (view, height: Double?) in view.setPaperHeight(height ?? 0.2794) }
      Prop("viewKey") { (view, key: Int?) in view.setViewKey(key ?? 0) }
      // Attempt, view, AR session and any relock in one object, from Stick to paper and the private dev kit.
      Prop("placeRequest") { (view, request: [String: Any]?) in view.placeIfNeeded(TraceBuddyPlaceRequest(request)) }
      Prop("resetRevision") { (view, revision: Int?) in view.resetIfNeeded(revision ?? 0) }
      Prop("cancelRevision") { (view, revision: Int?) in view.cancelIfNeeded(revision ?? 0) }
      Prop("handoffIntent") { (view, intent: Int?) in view.setHandoffIntent(intent ?? 0) }
    }
  }
}
