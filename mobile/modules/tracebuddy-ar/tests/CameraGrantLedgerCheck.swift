// The native camera ledger against the same orderings as scripts/camera-grant-check.ts. Not part of the pod
// (the podspec only compiles ios/). Run on a Mac:
//   xcrun swiftc -parse-as-library -o /tmp/camera-grant-check \
//     mobile/modules/tracebuddy-ar/ios/TraceBuddyCameraGrantLedger.swift \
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

    print("native camera grant checks passed")
  }
}
