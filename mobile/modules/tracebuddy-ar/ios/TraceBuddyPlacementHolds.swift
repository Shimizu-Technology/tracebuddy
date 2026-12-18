import Foundation

/// The placement each mounted AR view holds right now, readable from any thread (#94, timing recheck of #140 at
/// c563c21). A placement answer can still be queued for JS after the phone has lost that hold, so JS asks here,
/// synchronously, before child mode starts on one. Each view publishes its hold as its ledger changes, before the
/// change is reported, and its entry goes with the view. Reading never waits for the main thread.
final class TraceBuddyPlacementHolds: @unchecked Sendable {
  static let shared = TraceBuddyPlacementHolds()

  private struct Entry {
    let owner: ObjectIdentifier
    let isCurrent: @Sendable () -> Bool
    let hold: TraceBuddyPlacementLedger.Hold?
  }

  private let lock = NSLock()
  private var entries: [Int: Entry] = [:]

  /// Whether the view with key `view` holds exactly `attempt`, placed in its AR session `session`, now.
  func holds(view: Int, session: Int, attempt: Int) -> Bool {
    lock.lock(); defer { lock.unlock() }
    // Compared field by field: no entry, or an entry without a hold, is never a match.
    guard let entry = entries[view], let hold = entry.hold else { return false }
    return hold.attempt == attempt && hold.session == session && entry.isCurrent()
  }

  fileprivate func publish(_ hold: TraceBuddyPlacementLedger.Hold?, view: Int, replacing previous: Int?,
                           owner: ObjectIdentifier, isCurrent: @escaping @Sendable () -> Bool) {
    lock.lock(); defer { lock.unlock() }
    if let previous, previous != view, entries[previous]?.owner == owner { entries[previous] = nil }
    entries[view] = Entry(owner: owner, isCurrent: isCurrent, hold: hold)
  }

  fileprivate func withdraw(owner: ObjectIdentifier) {
    lock.lock(); defer { lock.unlock() }
    entries = entries.filter { $0.value.owner != owner }
  }
}

/// One AR view's entry in TraceBuddyPlacementHolds: its ledger's current hold under its current key, withdrawn when
/// the view (which owns this) goes away. Published from the main actor only.
final class TraceBuddyPlacementHoldPublisher {
  private let registry: TraceBuddyPlacementHolds
  private let isCurrent: @Sendable () -> Bool
  private var view: Int?

  /// The registry checks evidence under its lock. Capture just the monitor, never the view.
  /// The monitor must release its own lock before publishing a ledger change.
  init(registry: TraceBuddyPlacementHolds = .shared, isCurrent: @escaping @Sendable () -> Bool) {
    self.registry = registry
    self.isCurrent = isCurrent
  }

  func publish(_ ledger: TraceBuddyPlacementLedger) {
    registry.publish(ledger.holdsLock ? ledger.locked : nil, view: ledger.view, replacing: view,
                     owner: ObjectIdentifier(self), isCurrent: isCurrent)
    view = ledger.view
  }

  deinit { registry.withdraw(owner: ObjectIdentifier(self)) }
}
