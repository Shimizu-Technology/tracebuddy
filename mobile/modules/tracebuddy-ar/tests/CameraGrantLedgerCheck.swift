// The native camera ledger against the same orderings as scripts/camera-grant-check.ts, so the TypeScript
// model's fault-injected runs speak for the real Swift ledger. Also the ordinary preview's reveal gate. Not part
// of the pod (the podspec only compiles ios/). Run on a Mac:
//   xcrun swiftc -parse-as-library -o /tmp/camera-grant-check \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyCameraGrantLedger.swift \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyPreviewGate.swift \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyCameraLifecycle.swift \
//     mobile/modules/tracebuddy-ar/tests/CameraGrantLedgerCheck.swift && /tmp/camera-grant-check
import Foundation

private final class Client {}

@main
struct CameraGrantLedgerCheck {
  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      FileHandle.standardError.write(Data("FAILED: \(message)\n".utf8))
      exit(1)
    }
  }

  static func main() {
    let previewClient = Client(), arClient = Client(), calibrationClient = Client()
    let p = ObjectIdentifier(previewClient), a = ObjectIdentifier(arClient), c = ObjectIdentifier(calibrationClient)

    // 1. Switching tools waits for the holder's stop.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let first = ledger.request(p)
      expect(first.effects == [.grant(generation: first.generation, client: p)], "first request is granted")
      let ar = ledger.request(a)
      expect(ar.effects == [.release(generation: first.generation, client: p)], "holder asked to stop")
      expect(ledger.holder?.client == p, "holder kept until acknowledged")
      expect(ledger.acknowledge(first.generation, stopped: true) == [.grant(generation: ar.generation, client: a)], "AR after stop")
    }

    // 2. Late, repeated and unrelated acknowledgements authorize nobody.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let first = ledger.request(p)
      let ar = ledger.request(a)
      expect(ledger.relinquish(ar.generation).isEmpty, "cancel while waiting")
      expect(ledger.acknowledge(first.generation, stopped: true).isEmpty, "late stop starts nobody")
      expect(ledger.holder == nil, "free")
      expect(ledger.acknowledge(first.generation, stopped: true).isEmpty, "repeated stop ignored")
      let again = ledger.request(p)
      expect(ledger.acknowledge(again.generation, stopped: true).isEmpty, "unsolicited stop ignored")
      let ar2 = ledger.request(a)
      expect(ledger.acknowledge(ar2.generation, stopped: true).isEmpty, "waiting request can't acknowledge")
      expect(ledger.acknowledge(first.generation, stopped: true).isEmpty, "older generation can't acknowledge")
      expect(ledger.acknowledge(again.generation, stopped: true) == [.grant(generation: ar2.generation, client: a)], "current stop grants")
    }

    // 3. Rapid switching: one release, newest intent wins.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let held = ledger.request(p)
      let asks = [ledger.request(a), ledger.request(p), ledger.request(a), ledger.request(p)]
      let releaseCount = asks.flatMap(\.effects).filter { if case .release = $0 { return true } else { return false } }.count
      expect(releaseCount == 1, "one release however many taps")
      expect(ledger.waitingGenerations == [asks[2].generation, asks[3].generation], "one waiting request per client")
      expect(ledger.acknowledge(held.generation, stopped: true) == [.grant(generation: asks[3].generation, client: p)], "newest wins")
    }

    // 4. A failed stop blocks everyone until a retry succeeds; a fresh request retries.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let ar = ledger.request(a)
      let first = ledger.request(p)
      expect(ledger.acknowledge(ar.generation, stopped: false) == [.stuck(generation: ar.generation, client: a)], "stuck")
      expect(ledger.relinquish(ar.generation).isEmpty, "relinquish doesn't unblock")
      expect(ledger.acknowledge(ar.generation, stopped: true).isEmpty, "unrequested stop after failure ignored")
      expect(ledger.retry() == [.release(generation: ar.generation, client: a)], "retry asks again")
      expect(ledger.retry().isEmpty, "single flight")
      expect(ledger.acknowledge(ar.generation, stopped: false).count == 1, "fails again")
      let again = ledger.request(p)
      expect(again.effects == [.release(generation: ar.generation, client: a)], "fresh request retries")
      expect(ledger.acknowledge(ar.generation, stopped: true) == [.grant(generation: again.generation, client: p)], "granted after stop")
      expect(ledger.relinquish(first.generation).isEmpty, "replaced request never starts")
    }

    // 5. Permission lost: the granted client gives it back unstarted; the older waiting client is next.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let ar = ledger.request(a)
      let waitingPreview = ledger.request(p)
      let calibration = ledger.request(c)
      expect(ledger.acknowledge(ar.generation, stopped: true) == [.grant(generation: calibration.generation, client: c)], "newest first")
      expect(ledger.relinquish(calibration.generation) == [.release(generation: calibration.generation, client: c)], "gives it back")
      expect(ledger.acknowledge(calibration.generation, stopped: true) == [.grant(generation: waitingPreview.generation, client: p)], "next waiting")
    }

    // 7. Queued delivery: the coordinator checks each effect with isCurrent when it is delivered. A is granted,
    //    B asks before A hears: A never starts, and B still waits for A's stop acknowledgement.
    do {
      var ledger = TraceBuddyCameraGrantLedger()
      let first = ledger.request(a)
      let second = ledger.request(p)
      let queued = first.effects + second.effects
      expect(queued == [.grant(generation: first.generation, client: a), .release(generation: first.generation, client: a)], "grant then release queued")
      expect(!ledger.isCurrent(queued[0]), "A's queued grant is stale: A never starts")
      expect(ledger.isCurrent(queued[1]), "A is still asked to stop")
      expect(ledger.holder == .init(generation: first.generation, client: a, phase: .releasing), "B waits for A")
      let granted = ledger.acknowledge(first.generation, stopped: true)
      expect(granted == [.grant(generation: second.generation, client: p)], "B after A's stop")
      expect(ledger.isCurrent(granted[0]), "B's grant is current")
      expect(!ledger.isCurrent(queued[1]), "a repeated release for A names nobody")
      expect(!ledger.isCurrent(.release(generation: second.generation, client: p)), "a premature release for B is ignored")
      expect(!ledger.isCurrent(.grant(generation: second.generation, client: a)), "a grant naming the wrong client is ignored")
      let third = ledger.request(a)
      let stuck = ledger.acknowledge(second.generation, stopped: false)
      let retried = ledger.retry()
      expect(!ledger.isCurrent(stuck[0]), "a stuck notice is stale once Try again is under way")
      expect(ledger.isCurrent(third.effects[0]) && retried == third.effects, "the retried release is the same request")
    }

    // 8. The preview's reveal reads permission and activity afresh and turns the connection before showing.
    do {
      let ready = TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: false,
                                             appActive: true, authorized: true, connected: true)
      expect(ready == .orientThenShow, "a live session turns, then shows")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: false,
                                        appActive: true, authorized: true, connected: false) == .waitForConnection,
             "landscape first launch: no connection yet, frames stay hidden and the view looks again")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: false,
                                        appActive: false, authorized: true, connected: true) == .hide,
             "inactive app: hidden")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: false,
                                        appActive: true, authorized: false, connected: true) == .deny,
             "permission lost since start: give it back")
      expect(TraceBuddyPreviewGate.step(wanted: false, running: true, interrupted: false, concealed: false,
                                        appActive: true, authorized: true, connected: true) == .hide,
             "not this view's grant any more")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: false, interrupted: false, concealed: false,
                                        appActive: true, authorized: false, connected: false) == .hide,
             "still starting: nothing to show or deny yet")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: true, concealed: false,
                                        appActive: true, authorized: true, connected: true) == .hide, "interrupted")
      expect(TraceBuddyPreviewGate.step(wanted: true, running: true, interrupted: false, concealed: true,
                                        appActive: true, authorized: true, connected: true) == .hide, "concealed")
    }

    // 9. The reported state (#93 recheck). A failed stop, then Try again: before the release is under way the
    //    view has no verified stop, so a new release key alone reports "stopping", never "stopped". Only the
    //    release's own success does. Frames that the gate kept hidden are never "live".
    do {
      var facts = TraceBuddyCameraFacts()
      facts.active = false
      facts.latch = .failed
      expect(TraceBuddyCameraReport.state(facts) == "failed", "a failed stop says so")
      facts.latch = nil // Try again clears the failure; the retried release hasn't reached the view yet
      expect(TraceBuddyCameraReport.state(facts) == "stopping", "Try again alone doesn't certify a stop")
      facts.releasing = true
      expect(TraceBuddyCameraReport.state(facts) == "stopping", "the retried release in flight")
      facts.releasing = false
      facts.verifiedStopped = true
      expect(TraceBuddyCameraReport.state(facts) == "stopped", "only the release's success reports stopped")
      facts.active = true
      facts.verifiedStopped = false
      facts.requested = true
      facts.holding = true
      facts.running = true
      expect(TraceBuddyCameraReport.state(facts) == "starting", "running but frames hidden (no connection yet) is not live")
      facts.revealed = true
      expect(TraceBuddyCameraReport.state(facts) == "live", "frames showing")
      facts.concealed = true
      expect(TraceBuddyCameraReport.state(facts) == "interrupted", "the app resigned active")
      facts.concealed = false
      facts.requested = false
      facts.latch = .inactive
      expect(TraceBuddyCameraReport.state(facts) == "interrupted", "a grant given back on resign")
      var stopping = TraceBuddyCameraFacts()
      stopping.verifiedStopped = true
      stopping.latch = .preempted
      expect(TraceBuddyCameraReport.state(stopping) == "blocked", "a preempted view never reports a handoff stop")
    }

    // 9b. The stop witness: a stop belongs to one uninterrupted attempt.
    do {
      var witness = TraceBuddyStopWitness()
      witness.newAttempt()
      witness.released(stopped: true, appActive: true)
      expect(witness.verified, "the session's own stop for this attempt")
      witness.resignActive()
      expect(!witness.verified, "resigning active forgets it")
      witness.idle(appActive: true)
      expect(!witness.verified, "coming back with the same attempt doesn't re-verify an idle view")
      witness.released(stopped: true, appActive: true)
      expect(!witness.verified, "nor a release that finishes after coming back")
      witness.newAttempt()
      witness.idle(appActive: true)
      expect(witness.verified, "a new attempt (Try again) in this active period verifies the idle view")
      witness.cameraWanted()
      expect(!witness.verified, "asking for the camera again ends it")
      witness.released(stopped: false, appActive: true)
      expect(!witness.verified, "a failed stop is never a stop")
      witness.released(stopped: true, appActive: false)
      expect(!witness.verified, "nor one finishing while the app is inactive")
    }

    // 10. The release authority: one valid token, used once, revoked by resigning active even if the app
    //     becomes active again before JavaScript asks, and a newer stop replaces an older one.
    do {
      let authority = TraceBuddyReleaseAuthority()
      let first = authority.certify()
      authority.revokeAll() // willResignActive, delivered before JavaScript hears of it
      expect(!authority.consume(first), "a stop before an interruption opens nothing, even after coming back")
      let second = authority.certify()
      let third = authority.certify()
      expect(!authority.consume(second), "an older stop is superseded")
      expect(authority.consume(third), "the current stop opens Stick to paper")
      expect(!authority.consume(third), "once")
      let fourth = authority.certify()
      authority.revoke(third)
      expect(authority.consume(fourth), "revoking a spent token leaves the current one")
      let fifth = authority.certify()
      authority.revoke(fifth)
      expect(!authority.consume(fifth), "a new attempt or a camera request revokes it")
      // Consumed from another thread while the main thread revokes: exactly one side wins, never both.
      for _ in 0..<200 {
        let token = authority.certify()
        let group = DispatchGroup()
        let won = NSLock()
        var consumed = false
        DispatchQueue.global().async(group: group) {
          if authority.consume(token) { won.lock(); consumed = true; won.unlock() }
        }
        authority.revokeAll()
        group.wait()
        _ = consumed
        expect(!authority.consume(token), "a token never survives a consume or a revoke")
      }
    }

    // 11. Session notifications carry the run they arrived for. An interruption, its end or a runtime error from
    //     an earlier run (or one posted after the stop) changes nothing in the newer session.
    do {
      let runs = TraceBuddyRunCounter()
      let first = runs.next() // start
      expect(TraceBuddyRunCounter.applies(runs.current, to: first), "a notification for the live run applies")
      runs.next() // stop
      let late = runs.current
      let second = runs.next() // a new start
      expect(!TraceBuddyRunCounter.applies(first, to: second), "a stale interruption doesn't touch the new session")
      expect(!TraceBuddyRunCounter.applies(late, to: second), "nor one posted between the stop and the new start")
      expect(!TraceBuddyRunCounter.applies(second, to: nil), "nor any after the view let go")
      // Notifications arriving on several threads read a consistent run.
      let group = DispatchGroup()
      for _ in 0..<8 { DispatchQueue.global().async(group: group) { for _ in 0..<500 { _ = runs.current } } }
      for _ in 0..<500 { runs.next() }
      group.wait()
      expect(runs.current == second + 500, "the counter is consistent across threads")
    }

    print("native camera grant checks passed")
  }
}
