import Foundation

/// The placement each mounted AR view holds right now, readable from any thread (#94, timing recheck of #140 at
/// c563c21). A placement answer can still be queued for JS after the phone has lost that hold, so JS asks here,
/// synchronously, before child mode starts on one. Each view publishes its hold as its ledger changes, before the
/// change is reported, and its entry goes with the view. Reading never waits for the main thread.
final class TraceBuddyPlacementHolds: @unchecked Sendable {
  static let shared = TraceBuddyPlacementHolds()

  private struct Entry {
    let owner: ObjectIdentifier
    let hold: TraceBuddyPlacementLedger.Hold?
  }

  private let lock = NSLock()
  private var entries: [Int: Entry] = [:]

  /// Whether the view with key `view` holds exactly `attempt`, placed in its AR session `session`, now.
  func holds(view: Int, session: Int, attempt: Int) -> Bool {
    lock.lock(); defer { lock.unlock() }
    // Compared field by field: no entry, or an entry without a hold, is never a match.
    guard let hold = entries[view]?.hold else { return false }
    return hold.attempt == attempt && hold.session == session
  }

  fileprivate func publish(_ hold: TraceBuddyPlacementLedger.Hold?, view: Int, replacing previous: Int?, owner: ObjectIdentifier) {
    lock.lock(); defer { lock.unlock() }
    if let previous, previous != view, entries[previous]?.owner == owner { entries[previous] = nil }
    entries[view] = Entry(owner: owner, hold: hold)
  }

  fileprivate func revoke(owner: ObjectIdentifier) {
    lock.lock(); defer { lock.unlock() }
    for (key, entry) in entries where entry.owner == owner { entries[key] = Entry(owner: owner, hold: nil) }
  }

  fileprivate func withdraw(owner: ObjectIdentifier) {
    lock.lock(); defer { lock.unlock() }
    entries = entries.filter { $0.value.owner != owner }
  }
}

/// One AR view's entry in TraceBuddyPlacementHolds: its ledger's current hold under its current key, withdrawn when
/// the view (which owns this) goes away. Published from the main actor only.
final class TraceBuddyPlacementHoldPublisher: @unchecked Sendable {
  private let registry: TraceBuddyPlacementHolds
  private let lock = NSLock()
  private var view: Int?
  private var failed = false

  init(registry: TraceBuddyPlacementHolds = .shared) { self.registry = registry }

  /// Only a hold in the ledger's current session counts; a new key replaces this view's old one. Nothing is held
  /// while the run has failed.
  func publish(_ ledger: TraceBuddyPlacementLedger) {
    lock.lock(); defer { lock.unlock() }
    registry.publish(failed || !ledger.holdsLock ? nil : ledger.locked, view: ledger.view, replacing: view, owner: ObjectIdentifier(self))
    view = ledger.view
  }

  /// ARKit failed the run (from the delegate queue, before any hop): every hold of this view is void at once.
  func fail() {
    lock.lock(); defer { lock.unlock() }
    failed = true
    registry.revoke(owner: ObjectIdentifier(self))
  }

  /// A new run starts: holds publish again as the ledger makes them.
  func resume() {
    lock.lock(); defer { lock.unlock() }
    failed = false
  }

  deinit { registry.withdraw(owner: ObjectIdentifier(self)) }
}
