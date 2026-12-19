import Foundation

/// What the ordinary preview does with its frames at a reveal. Pure, so tests/CameraGrantLedgerCheck.swift can
/// run it without a camera.
enum TraceBuddyPreviewStep: Equatable, Sendable {
  /// Keep the frames hidden: not this view's live session, or the app or session isn't showing it.
  case hide
  /// Permission went away since the session started: hide, give the camera back and say so.
  case deny
  /// Everything allows frames except that the preview connection doesn't exist yet: keep them hidden and look
  /// again shortly (a bounded number of times), since the connection can appear without another layout pass.
  case waitForConnection
  /// Turn the preview connection to the current interface orientation, then show the frames.
  case orientThenShow
}

/// Every reveal reads permission and app activity afresh: a session that started before Settings, Control
/// Center or a lock screen doesn't show frames on that old evidence. The preview layer's connection exists only
/// once the session is configured, which can be after the first layout (a landscape first launch), so frames
/// stay hidden until there is a connection to turn, and the orientation is applied right before they show.
enum TraceBuddyPreviewGate {
  static func step(wanted: Bool, running: Bool, interrupted: Bool, concealed: Bool,
                   appActive: Bool, authorized: Bool, connected: Bool) -> TraceBuddyPreviewStep {
    guard wanted, running else { return .hide }
    guard authorized else { return .deny }
    guard appActive, !interrupted, !concealed else { return .hide }
    guard connected else { return .waitForConnection }
    return .orientThenShow
  }
}
