@preconcurrency import AVFoundation
import Foundation

/// Something that runs a camera session: the ordinary preview (TraceBuddyCameraView) or the private AR view.
@MainActor
protocol TraceBuddyCameraClient: AnyObject, Sendable {
  /// This generation may start now. Recheck permission and start, or give the grant back with `relinquish`.
  func cameraGranted(_ generation: Int)
  /// Hide output, stop and detach everything this generation started, discard its pending frames and stills,
  /// then call `done` exactly once with whether the session really stopped.
  func cameraReleaseRequested(_ generation: Int, done: @escaping @MainActor (Bool) -> Void)
  /// The previous holder couldn't stop. Nobody starts until a retry succeeds.
  func cameraBlocked()
}

/// The process-wide camera owner. It grants one session at a time to the ordinary preview and Snap or the
/// private AR view, and alone owns the AVCaptureSession for the ordinary preview. Grants follow
/// TraceBuddyCameraGrantLedger; every notification is delivered on the main queue in order, after the call
/// that caused it has returned.
@MainActor
final class TraceBuddyCameraCoordinator {
  static let shared = TraceBuddyCameraCoordinator()

  let engine = TraceBuddyCaptureEngine()
  private var ledger = TraceBuddyCameraGrantLedger()
  // Strong while the client has a request or the grant, so a view that leaves still finishes its release.
  private var clients: [ObjectIdentifier: TraceBuddyCameraClient] = [:]

  private init() {}

  func request(_ client: TraceBuddyCameraClient) -> Int {
    let id = ObjectIdentifier(client)
    clients[id] = client
    let (generation, effects) = ledger.request(id)
    deliver(effects)
    return generation
  }

  func relinquish(_ generation: Int) {
    deliver(ledger.relinquish(generation))
  }

  /// Ask a holder that failed to stop to try again.
  func retry() {
    deliver(ledger.retry())
  }

  func isWaiting(_ generation: Int) -> Bool { ledger.isWaiting(generation) }

  func isHolder(_ generation: Int) -> Bool { ledger.holder?.generation == generation }

  /// The client holds the camera under any generation: granted, still releasing, or stuck after a failed stop.
  func holdsCamera(_ client: TraceBuddyCameraClient) -> Bool { ledger.holder?.client == ObjectIdentifier(client) }

  private func acknowledge(_ generation: Int, stopped: Bool) {
    deliver(ledger.acknowledge(generation, stopped: stopped))
  }

  private func deliver(_ effects: [TraceBuddyGrantEffect]) {
    prune()
    guard !effects.isEmpty else { return }
    DispatchQueue.main.async { [weak self] in
      MainActor.assumeIsolated { self?.apply(effects) }
    }
  }

  // A client is still retained here when its notification arrives: a holder until its release is
  // acknowledged, a waiting client until it relinquishes. Effects are delivered a main-queue turn after the
  // call that made them, so each is checked against the ledger again first: a grant superseded meanwhile
  // (another request already asked its holder to release) starts nothing, and a release or stuck notice for a
  // generation that has moved on reaches nobody. The holder still hears its own release and acknowledges it.
  private func apply(_ effects: [TraceBuddyGrantEffect]) {
    for effect in effects where ledger.isCurrent(effect) {
      switch effect {
      case .grant(let generation, let client):
        clients[client]?.cameraGranted(generation)
      case .release(let generation, let client):
        guard let holder = clients[client] else {
          acknowledge(generation, stopped: false)
          continue
        }
        var answered = false
        holder.cameraReleaseRequested(generation) { [weak self] stopped in
          guard !answered else { return }
          answered = true
          self?.acknowledge(generation, stopped: stopped)
        }
      case .stuck(_, let stuckClient):
        for (id, client) in clients where id != stuckClient { client.cameraBlocked() }
      }
    }
  }

  private func prune() {
    let keep = Set(ledger.waitingClients + (ledger.holder.map { [$0.client] } ?? []))
    clients = clients.filter { keep.contains($0.key) }
  }
}

enum TraceBuddyCaptureStart: Sendable {
  /// The session runs as `run` (TraceBuddyRunCounter); `interrupted` if it was already interrupted at start.
  case running(run: Int, interrupted: Bool)
  case noDevice
  case denied
  case failed
}

enum TraceBuddyCaptureError: Error {
  case notRunning
  case stale
  case failed
}

struct TraceBuddyShot: Sendable {
  let uri: String
  let width: Int
  let height: Int
}

/// The ordinary camera's AVCaptureSession. Everything here runs on one serial queue: configuration, start,
/// stop and still capture. Stopping bumps the capture epoch, so a still that finishes afterwards is deleted
/// instead of returned, and the stop is reported only after every outstanding still has drained.
final class TraceBuddyCaptureEngine: NSObject, @unchecked Sendable {
  let session = AVCaptureSession()
  /// Bumped on the queue at every start and stop; session notifications read it on arrival.
  let runs = TraceBuddyRunCounter()
  private let queue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.camera")
  private let photoOutput = AVCapturePhotoOutput()
  private let drain = DispatchGroup()
  // Queue-confined.
  private var configured = false
  private var hasDevice = true
  private var liveGeneration: Int?
  private var epoch = 0
  private var captures: [Int64: TraceBuddyPhotoCapture] = [:]

  private static var shotDirectory: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("TraceBuddyCamera", isDirectory: true)
  }

  func start(generation: Int, completion: @escaping @Sendable (TraceBuddyCaptureStart) -> Void) {
    queue.async {
      guard AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return completion(.denied) }
      guard self.configureIfNeeded() else { return completion(self.hasDevice ? .failed : .noDevice) }
      self.epoch += 1
      self.liveGeneration = generation
      let run = self.runs.next()
      if !self.session.isRunning { self.session.startRunning() }
      completion(self.session.isRunning ? .running(run: run, interrupted: self.session.isInterrupted) : .failed)
    }
  }

  /// Stops the session and waits for outstanding stills. `stopped` is false only if the session still runs.
  func stop(completion: @escaping @Sendable (Bool) -> Void) {
    queue.async {
      self.liveGeneration = nil
      self.epoch += 1
      self.runs.next()
      if self.session.isRunning { self.session.stopRunning() }
      self.drain.notify(queue: self.queue) { completion(!self.session.isRunning) }
    }
  }

  /// An interruption or loss of focus: a still in flight is no longer wanted.
  func revokeStills() {
    queue.async { self.epoch += 1 }
  }

  func capture(generation: Int, quality: Double, orientation: AVCaptureVideoOrientation,
               completion: @escaping @Sendable (Result<TraceBuddyShot, TraceBuddyCaptureError>) -> Void) {
    queue.async {
      guard self.liveGeneration == generation, self.session.isRunning, !self.session.isInterrupted else {
        return completion(.failure(.notRunning))
      }
      let epoch = self.epoch
      if let connection = self.photoOutput.connection(with: .video), connection.isVideoOrientationSupported {
        connection.videoOrientation = orientation
      }
      let settings = AVCapturePhotoSettings(format: [
        AVVideoCodecKey: AVVideoCodecType.jpeg,
        AVVideoCompressionPropertiesKey: [AVVideoQualityKey: min(1, max(0.1, quality))],
      ])
      let id = settings.uniqueID
      // The engine lives as long as the app: the drain must always be left.
      let delegate = TraceBuddyPhotoCapture { data in
        self.queue.async {
          defer {
            self.captures[id] = nil
            self.drain.leave()
          }
          guard epoch == self.epoch, self.liveGeneration == generation else { return completion(.failure(.stale)) }
          guard let data, let shot = Self.write(data) else { return completion(.failure(.failed)) }
          completion(.success(shot))
        }
      }
      self.captures[id] = delegate
      self.drain.enter()
      self.photoOutput.capturePhoto(with: settings, delegate: delegate)
    }
  }

  static func discard(_ uri: String) {
    guard let url = URL(string: uri), url.isFileURL else { return }
    try? FileManager.default.removeItem(at: url)
  }

  private func configureIfNeeded() -> Bool {
    if configured { return true }
    // Nothing in the camera's own folder is ever kept: Keep copies the photo elsewhere. Clear what a previous
    // run left behind if it ended between taking and discarding a photo.
    try? FileManager.default.removeItem(at: Self.shotDirectory)
    guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else {
      hasDevice = false
      return false
    }
    session.beginConfiguration()
    defer { session.commitConfiguration() }
    session.sessionPreset = .photo
    guard let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input),
          session.canAddOutput(photoOutput) else { return false }
    session.addInput(input)
    session.addOutput(photoOutput)
    if device.isFocusModeSupported(.continuousAutoFocus), (try? device.lockForConfiguration()) != nil {
      device.focusMode = .continuousAutoFocus
      device.unlockForConfiguration()
    }
    configured = true
    return true
  }

  private static func write(_ data: Data) -> TraceBuddyShot? {
    let directory = shotDirectory
    let url = directory.appendingPathComponent("\(UUID().uuidString).jpg")
    do {
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try data.write(to: url, options: .atomic)
    } catch {
      try? FileManager.default.removeItem(at: url)
      return nil
    }
    guard let source = CGImageSourceCreateWithData(data as CFData, nil),
          let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = properties[kCGImagePropertyPixelWidth] as? Int,
          let height = properties[kCGImagePropertyPixelHeight] as? Int else {
      try? FileManager.default.removeItem(at: url)
      return nil
    }
    // EXIF orientations 5–8 turn the picture a quarter: the shown size swaps.
    let orientation = properties[kCGImagePropertyOrientation] as? Int ?? 1
    let turned = orientation >= 5
    return TraceBuddyShot(uri: url.absoluteString, width: turned ? height : width, height: turned ? width : height)
  }
}

private final class TraceBuddyPhotoCapture: NSObject, AVCapturePhotoCaptureDelegate, @unchecked Sendable {
  private var data: Data?
  private let finished: @Sendable (Data?) -> Void

  init(finished: @escaping @Sendable (Data?) -> Void) {
    self.finished = finished
  }

  func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
    if error == nil { data = photo.fileDataRepresentation() }
  }

  func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
    finished(error == nil ? data : nil)
  }
}
