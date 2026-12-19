import Foundation

/// Whether the AR view's ARKit session runs, and whether the run an ARKit interruption stopped is still owed a
/// restart when the interruption ends (#94). Any run that starts settles that debt, so an end-of-interruption task
/// still queued behind a Reset (or any other restart) starts nothing: one start per Reset (#159). Kept apart from
/// ARKit so the checks run it.
struct TraceBuddyARRunState {
  private(set) var running = false
  private var resumeOwed = false

  /// session.run was called: this run is current, and no earlier interruption is owed a restart any more.
  mutating func started() {
    running = true
    resumeOwed = false
  }

  /// An interruption stopped the run: its end restarts it.
  mutating func interrupted() {
    running = false
    resumeOwed = true
  }

  /// The app went to the background. An interruption's debt stays as it was.
  mutating func paused() { running = false }

  /// ARKit failed the run: an interruption's end must not restart it, so nothing is owed (#165).
  mutating func failed() {
    running = false
    resumeOwed = false
  }

  /// The camera was released: nothing runs and nothing is owed.
  mutating func released() {
    running = false
    resumeOwed = false
  }

  /// No interruption is active: whether a run is still owed a restart. Reported once.
  mutating func takeResume() -> Bool {
    defer { resumeOwed = false }
    return resumeOwed
  }
}
