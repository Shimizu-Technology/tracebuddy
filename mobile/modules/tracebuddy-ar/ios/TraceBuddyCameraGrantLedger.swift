import Foundation

// Who may run a camera session. Kept line for line in step with src/cameraGrantLedger.ts, whose check
// (scripts/camera-grant-check.ts) fault-injects the orderings. One client holds the camera at a time. A new
// request asks the holder to release it, and nobody is granted until that exact generation acknowledges that
// its session stopped. Late, repeated or unrelated acknowledgements change nothing. A failed stop blocks every
// grant until a retry succeeds; no timer stands in for the acknowledgement.

enum TraceBuddyGrantPhase: Equatable, Sendable {
  case granted
  case releasing
  case stuck
}

enum TraceBuddyGrantEffect: Equatable, Sendable {
  case grant(generation: Int, client: ObjectIdentifier)
  case release(generation: Int, client: ObjectIdentifier)
  case stuck(generation: Int, client: ObjectIdentifier)
}

struct TraceBuddyCameraGrantLedger {
  struct Holder: Equatable {
    let generation: Int
    let client: ObjectIdentifier
    var phase: TraceBuddyGrantPhase
  }

  private struct Request {
    let generation: Int
    let client: ObjectIdentifier
  }

  private var nextGeneration = 0
  private(set) var holder: Holder?
  // Oldest first. At most one request per client.
  private var waiting: [Request] = []

  var waitingGenerations: [Int] { waiting.map(\.generation) }
  var waitingClients: [ObjectIdentifier] { waiting.map(\.client) }

  func isWaiting(_ generation: Int) -> Bool { waiting.contains { $0.generation == generation } }

  private mutating func grantNext() -> [TraceBuddyGrantEffect] {
    guard holder == nil, let next = waiting.popLast() else { return [] }
    holder = Holder(generation: next.generation, client: next.client, phase: .granted)
    return [.grant(generation: next.generation, client: next.client)]
  }

  private mutating func beginRelease() -> [TraceBuddyGrantEffect] {
    guard var current = holder, current.phase == .granted else { return [] }
    current.phase = .releasing
    holder = current
    return [.release(generation: current.generation, client: current.client)]
  }

  private mutating func retryRelease() -> [TraceBuddyGrantEffect] {
    guard var current = holder, current.phase == .stuck else { return [] }
    current.phase = .releasing
    holder = current
    return [.release(generation: current.generation, client: current.client)]
  }

  /// The client wants the camera. Its older request, waiting or held, is superseded. A holder that failed to
  /// stop is asked to stop again.
  mutating func request(_ client: ObjectIdentifier) -> (generation: Int, effects: [TraceBuddyGrantEffect]) {
    nextGeneration += 1
    let generation = nextGeneration
    waiting.removeAll { $0.client == client }
    waiting.append(Request(generation: generation, client: client))
    guard let current = holder else { return (generation, grantNext()) }
    return (generation, current.phase == .stuck ? retryRelease() : beginRelease())
  }

  /// The client no longer wants this generation: a waiting request is dropped, a held one is released.
  mutating func relinquish(_ generation: Int) -> [TraceBuddyGrantEffect] {
    if waiting.contains(where: { $0.generation == generation }) {
      waiting.removeAll { $0.generation == generation }
      return []
    }
    guard holder?.generation == generation else { return [] }
    return beginRelease()
  }

  /// The holder's session stopped (or failed to). Only the generation being released counts.
  mutating func acknowledge(_ generation: Int, stopped: Bool) -> [TraceBuddyGrantEffect] {
    guard var current = holder, current.generation == generation, current.phase == .releasing else { return [] }
    if !stopped {
      current.phase = .stuck
      holder = current
      return [.stuck(generation: generation, client: current.client)]
    }
    holder = nil
    return grantNext()
  }

  mutating func retry() -> [TraceBuddyGrantEffect] { retryRelease() }

  /// Whether a queued effect still describes the ledger when it is delivered: a grant only while that exact
  /// generation and client hold an unreleased grant, a release only while it is being released, stuck only
  /// while stuck. Anything else is stale and delivered to nobody.
  func isCurrent(_ effect: TraceBuddyGrantEffect) -> Bool {
    switch effect {
    case .grant(let generation, let client):
      return holder == Holder(generation: generation, client: client, phase: .granted)
    case .release(let generation, let client):
      return holder == Holder(generation: generation, client: client, phase: .releasing)
    case .stuck(let generation, let client):
      return holder == Holder(generation: generation, client: client, phase: .stuck)
    }
  }
}
