@preconcurrency import AVFoundation
import Foundation
import ImageIO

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
    // A generation asked to release can no longer start the session, even with its grant or start still queued.
    for case .release(let generation, _) in effects { engine.cancelStart(generation) }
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

/// The ordinary camera's AVCaptureSession. One serial queue handles configuration, start,
/// stop, still capture and sampling the session for its notifications. Starting follows TraceBuddySessionCore,
/// which this engine drives. Stopping bumps the capture epoch, so a still that finishes afterwards is deleted
/// instead of returned, and the stop is reported only after every outstanding still has drained.
final class TraceBuddyCaptureEngine: NSObject, TraceBuddySessionDriver, @unchecked Sendable {
  let session = AVCaptureSession()
  private let core = TraceBuddySessionCore(queue: DispatchQueue(label: "com.shimizutechnology.tracebuddy.camera"), deliver: .main)
  private var queue: DispatchQueue { core.queue }
  /// Bumped on the queue at every start and stop; session snapshots carry it.
  var runs: TraceBuddyRunCounter { core.runs }
  private let photoOutput = AVCapturePhotoOutput()
  private let drain = DispatchGroup()
  // Queue-confined.
  private var configured = false
  private var hasDevice = true
  private var liveGeneration: Int?
  private var captures: [Int64: TraceBuddyPhotoCapture] = [:]
  private var paperCaptures: [Int64: TraceBuddyPaperPhotoCapture] = [:]
  // Side fitting's frames, for its loupe (#114) and upright page (#115): attached to this same session only for a run
  // that asked for them.
  private var frames: TraceBuddySideFitFrames?
  private var frameOutput: AVCaptureVideoDataOutput?
  private let frameQueue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.camera.frames")
  private var focusHeld = false

  private static var shotDirectory: URL {
    FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("TraceBuddyCamera", isDirectory: true)
  }

  /// On the main thread, under a current grant. `completion` runs on the main queue, before any snapshot of the
  /// run it started.
  func start(generation: Int, completion: @escaping @Sendable (TraceBuddyCaptureStart) -> Void) {
    core.start(generation: generation, driver: self, completion: completion)
  }

  /// On the main thread, when the grant is given back or asked for: a start still queued never runs.
  func cancelStart(_ generation: Int) {
    core.gate.revoke(generation)
  }

  /// From any thread: an AVFoundation notification. `handler` runs on the main queue in order with start results.
  func observe(_ kind: TraceBuddySessionSnapshot.Kind, handler: @escaping @Sendable (TraceBuddySessionSnapshot) -> Void) {
    core.observe(kind, driver: self, handler: handler)
  }

  /// On the main thread, right before `start`: what that run feeds frames to, or nil for none.
  func prepareFrames(_ frames: TraceBuddySideFitFrames?) {
    queue.async { self.frames = frames }
  }

  /// The frames turn with the preview.
  func orientFrames(_ orientation: AVCaptureVideoOrientation) {
    queue.async {
      guard let connection = self.frameOutput?.connection(with: .video), connection.isVideoOrientationSupported else { return }
      connection.videoOrientation = orientation
    }
  }

  /// Keep the focus where it is, or go back to following. Refocusing changes how wide the lens sees a little, which
  /// would shift the paper under a guide that stays put. `scan` focuses once on the middle of the picture first, for
  /// a run that has just started; a hold that begins under a finger must not move the picture.
  func holdFocus(_ hold: Bool, scan: Bool, generation: Int) {
    queue.async {
      guard self.liveGeneration == generation else { return }
      self.setFocus(held: hold, scan: scan)
    }
  }

  private func setFocus(held: Bool, scan: Bool = false) {
    guard focusHeld != held, let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
          (try? device.lockForConfiguration()) != nil else { return }
    defer { device.unlockForConfiguration() }
    // .autoFocus scans once and then locks by itself. Besides a new run, only a lens that is still hunting gets one:
    // locked halfway, it would stay blurred.
    let scans = held && (scan || device.isAdjustingFocus)
    let mode: AVCaptureDevice.FocusMode = !held ? .continuousAutoFocus : scans ? .autoFocus : .locked
    guard device.isFocusModeSupported(mode) else { return }
    if scans, device.isFocusPointOfInterestSupported { device.focusPointOfInterest = CGPoint(x: 0.5, y: 0.5) }
    device.focusMode = mode
    focusHeld = held
  }

  /// On the queue before a run starts: the frame output is there exactly when this run asked for frames. If it
  /// can't be added, the run goes on without the loupe and the upright page.
  private func matchFrames() {
    if let frames {
      if frameOutput == nil {
        let output = AVCaptureVideoDataOutput()
        output.alwaysDiscardsLateVideoFrames = true
        // The GPU samples one BGRA texture; every device offers it.
        output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
        session.beginConfiguration()
        if session.canAddOutput(output) {
          session.addOutput(output)
          frameOutput = output
          if let connection = output.connection(with: .video) { Self.keepSteady(connection) }
        }
        session.commitConfiguration()
      }
      frameOutput?.setSampleBufferDelegate(frames, queue: frameQueue)
    } else if let output = frameOutput {
      session.beginConfiguration()
      session.removeOutput(output)
      session.commitConfiguration()
      frameOutput = nil
    }
  }

  /// Frames that cover exactly what the lens sees, the way the child sees it: stabilizing would shift the picture under
  /// a fit, and a mirrored one would swap left and right.
  private static func keepSteady(_ connection: AVCaptureConnection) {
    if connection.isVideoStabilizationSupported { connection.preferredVideoStabilizationMode = .off }
    if connection.isVideoMirroringSupported {
      connection.automaticallyAdjustsVideoMirroring = false
      connection.isVideoMirrored = false
    }
  }

  // TraceBuddySessionDriver, on the queue.
  var authorized: Bool { AVCaptureDevice.authorizationStatus(for: .video) == .authorized }
  var isRunning: Bool { session.isRunning }
  var isInterrupted: Bool { session.isInterrupted }
  func startRunning() { session.startRunning() }

  func configure() -> TraceBuddyConfigureResult {
    guard configureIfNeeded() else { return hasDevice ? .failed : .noDevice }
    matchFrames()
    return .ready
  }

  func beginRun(generation: Int) {
    liveGeneration = generation
    // Focus held for an earlier fit never carries over to another preview.
    setFocus(held: false)
  }

  /// Stops the session and waits for outstanding stills. `stopped` is false only if the session still runs.
  func stop(completion: @escaping @Sendable (Bool) -> Void) {
    queue.async {
      self.liveGeneration = nil
      self.runs.next()
      if self.session.isRunning { self.session.stopRunning() }
      // No frame is drawn after the stop: end the delivery, then wait for one already on its way.
      if let output = self.frameOutput {
        output.setSampleBufferDelegate(nil, queue: nil)
        self.frameQueue.sync {}
        // Gone with the run, so the next run that asks for frames adds a fresh one and keeps it steady again.
        self.session.beginConfiguration()
        self.session.removeOutput(output)
        self.session.commitConfiguration()
        self.frameOutput = nil
      }
      self.frames = nil
      self.drain.notify(queue: self.queue) { completion(!self.session.isRunning) }
    }
  }

  /// An interruption or loss of focus: a still in flight is no longer wanted. A paper still waiting between the
  /// camera's two callbacks is wiped as soon as the queue gets to it (the paper review's vault also wipes it at once).
  func revokeStills() {
    runs.revokeStills()
    queue.async {
      for capture in self.paperCaptures.values { capture.pending.revoke() }
    }
  }

  func capture(generation: Int, revision: Int, quality: Double, orientation: AVCaptureVideoOrientation,
               completion: @escaping @Sendable (Result<TraceBuddyShot, TraceBuddyCaptureError>) -> Void) {
    queue.async {
      guard self.liveGeneration == generation, self.session.isRunning, !self.session.isInterrupted else {
        return completion(.failure(.notRunning))
      }
      guard revision == self.runs.stillRevision else { return completion(.failure(.stale)) }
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
          guard revision == self.runs.stillRevision, self.liveGeneration == generation else { return completion(.failure(.stale)) }
          guard let data, let shot = Self.write(data) else { return completion(.failure(.failed)) }
          guard revision == self.runs.stillRevision else {
            Self.discard(shot.uri)
            return completion(.failure(.stale))
          }
          completion(.success(shot))
        }
      }
      self.captures[id] = delegate
      self.drain.enter()
      self.photoOutput.capturePhoto(with: settings, delegate: delegate)
    }
  }

  /// A still for the grown-up paper review (#128), never encoded and never written anywhere: unlike `capture` there is
  /// no file and no codec. The photo arrives uncompressed and TraceBuddyPaperPhotoCapture copies it upright into a
  /// bitmap of our own and zeroes the framework's buffer at once. Same run and revision checks as `capture`; a still
  /// that loses them, or a capture that fails, is zeroed instead of returned. Between the camera's two callbacks the
  /// copy waits in `pending`, which the paper review's vault revokes (and so wipes) the moment its request ends.
  func captureFrame(generation: Int, revision: Int, orientation: AVCaptureVideoOrientation,
                    pending: TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>,
                    completion: @escaping @Sendable (Result<TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>, TraceBuddyCaptureError>) -> Void) {
    queue.async {
      guard self.liveGeneration == generation, self.session.isRunning, !self.session.isInterrupted else {
        return completion(.failure(.notRunning))
      }
      guard revision == self.runs.stillRevision else { return completion(.failure(.stale)) }
      // Without an uncompressed format there is no way to keep the still out of a codec: refuse.
      guard self.photoOutput.availablePhotoPixelFormatTypes.contains(kCVPixelFormatType_32BGRA) else {
        return completion(.failure(.failed))
      }
      if let connection = self.photoOutput.connection(with: .video), connection.isVideoOrientationSupported {
        connection.videoOrientation = orientation
      }
      let settings = AVCapturePhotoSettings(format: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
      let id = settings.uniqueID
      let delegate = TraceBuddyPaperPhotoCapture(pending: pending) { delivered in
        self.queue.async {
          defer {
            self.paperCaptures[id] = nil
            self.drain.leave()
          }
          guard delivered else { return completion(.failure(pending.isRevoked ? .stale : .failed)) }
          guard revision == self.runs.stillRevision, self.liveGeneration == generation else {
            pending.revoke()
            return completion(.failure(.stale))
          }
          // The photo stays in `pending`, revocable, until the vault takes it on the main thread.
          completion(.success(pending))
        }
      }
      self.paperCaptures[id] = delegate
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
    // A camera switch must also drop the upright page's queued and kept frames: two cameras can share a turn (#182).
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

/// The paper review's still (#128). The uncompressed buffer is copied into a TraceBuddyPaperPixels and zeroed the
/// moment it arrives, on every path. The copy is never kept here: it waits in the vault's `pending` still until the
/// vault takes it, and that wipes it if the request ends first, on an error, or if a second still arrives.
private final class TraceBuddyPaperPhotoCapture: NSObject, AVCapturePhotoCaptureDelegate, @unchecked Sendable {
  let pending: TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>
  private let finished: @Sendable (Bool) -> Void

  init(pending: TraceBuddyPaperPendingStill<TraceBuddyPaperPixels>, finished: @escaping @Sendable (Bool) -> Void) {
    self.pending = pending
    self.finished = finished
  }

  func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: Error?) {
    guard let buffer = photo.pixelBuffer else { return }
    let raw = photo.metadata[kCGImagePropertyOrientation as String] as? UInt32
    guard let taken = TraceBuddyPaperPixels.take(buffer, orientation: raw.flatMap(CGImagePropertyOrientation.init(rawValue:)) ?? .up) else { return }
    if error == nil {
      pending.hold(taken)
    } else {
      taken.wipe()
    }
  }

  func photoOutput(_ output: AVCapturePhotoOutput, didFinishCaptureFor resolvedSettings: AVCaptureResolvedPhotoSettings, error: Error?) {
    finished(pending.finish(failed: error != nil))
  }
}
