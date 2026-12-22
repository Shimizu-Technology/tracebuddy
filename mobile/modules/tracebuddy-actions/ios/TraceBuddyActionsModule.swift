import ExpoModulesCore
import Photos
import UIKit

private final class PrintPresenter: NSObject, UIPrintInteractionControllerDelegate {
  let top: () -> UIViewController?

  init(top: @escaping () -> UIViewController?) {
    self.top = top
  }

  func printInteractionControllerParentViewController(_ controller: UIPrintInteractionController) -> UIViewController? {
    top()
  }
}

// Grown-up approved actions that leave TraceBuddy. Today: one picture saved to Photos.
//
// The JavaScript flow (src/features/photos/photoSaveFlow.ts) asks for a one-use approval after a grown-up
// answers the question, and spends it only after the explicit decision. This module is the final gate:
//
// - Approvals live only in memory, behind one lock that is held only for in-memory checks and the non-blocking
//   PHPhotoLibrary.performChanges submission. Neither the main queue nor the staging queue ever waits on the other.
// - Each approval is bound to one item, revision, destination, action, generation and flow. Every call must
//   present the same binding: a changed or different picture is refused, and the approval it named is invalidated.
// - revoke is synchronous: it records the revocation under the lock before returning to JavaScript, so a final
//   block already queued on the main queue can't overtake a Cancel. It reports which happened first: "revoked"
//   (nothing will be written) or "dispatched" (Photos was already called).
// - The final gate validates, consumes and calls Photos under that lock, only while the app is active.
// - Becoming inactive revokes everything except an approval waiting on the Photos prompt this module showed, and that
//   exemption covers the prompt's one interruption only: after didBecomeActive, a second one revokes it even if the
//   answer hasn't arrived yet. If the prompt answers before the app is active again, the grant waits for
//   didBecomeActive. Entering the background
//   revokes everything, including a waiting prompt.
// - Files are copied into a folder this module owns on a background queue, only after checking the approval is
//   still live, and deleted after every outcome. A copy already handed to Photos can't be recalled.
public final class TraceBuddyActionsModule: Module {
  private enum Stage { case issued, decided, awaitingAccess, returning }

  private final class Approval {
    let id: String
    let binding: Binding
    var stage: Stage = .issued
    /** The pending requestAccess promise while the prompt shows or the grant waits for the app to be active. */
    var access: Promise?
    /** The prompt took the app away once (kept through that), and the app has since come back from it. */
    var promptAway = false
    var promptReturned = false
    init(id: String, binding: Binding) {
      self.id = id
      self.binding = binding
    }
  }

  fileprivate struct Binding: Equatable {
    let itemId: String
    let revision: String
    let destination: String
    let action: String
    let generation: Int
    let flowId: String

    init?(_ raw: [String: Any]) {
      guard let itemId = raw["itemId"] as? String, !itemId.isEmpty,
            let revision = raw["revision"] as? String, !revision.isEmpty,
            let destination = raw["destination"] as? String, destination == "photos",
            let action = raw["action"] as? String, action == "save-picture",
            let generation = (raw["generation"] as? NSNumber)?.intValue,
            let flowId = raw["flowId"] as? String, !flowId.isEmpty
      else { return nil }
      self.itemId = itemId
      self.revision = revision
      self.destination = destination
      self.action = action
      self.generation = generation
      self.flowId = flowId
    }
  }

  // Guarded by lock.
  private let lock = NSRecursiveLock()
  private var approvals: [String: Approval] = [:]
  private var dispatched: Set<String> = []
  private var appActive = false
  private var transferGeneration = 0

  private var observers: [NSObjectProtocol] = []
  private let prepareQueue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.actions.prepare", qos: .userInitiated)
  private lazy var printPresenter = PrintPresenter { [weak self] in
    self?.appContext?.utilities?.currentViewController()
  }

  private static var stagingFolder: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("TraceBuddyActions", isDirectory: true)
  }

  public func definition() -> ModuleDefinition {
    Name("TraceBuddyActions")

    OnCreate {
      DispatchQueue.main.async { [weak self] in self?.observeLifecycle() }
      // Remove anything a previous run left behind (for example after a crash mid-save).
      prepareQueue.async { try? FileManager.default.removeItem(at: Self.stagingFolder) }
    }

    OnDestroy {
      let pending = self.revokeAll(keepAwaitingAccess: false, cancelTransfers: true)
      pending.forEach { $0.resolve("revoked") }
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.observers.forEach(NotificationCenter.default.removeObserver)
        self.observers.removeAll()
      }
    }

    Function("isAvailable") { true }

    Function("transferEpoch") { self.locked { self.transferGeneration } }

    // On the JS thread, before any await at final Clear all confirmation. Shares the Photos publication lock.
    Function("cancelTransfers") {
      self.revokeAll(keepAwaitingAccess: false, cancelTransfers: true).forEach { $0.resolve("revoked") }
    }

    // Expo's file-system API cannot see NSTemporaryDirectory on iOS. This runs after any queued Photos staging.
    AsyncFunction("clearTemporaryFiles") {
      try Self.clearTemporaryFiles(in: FileManager.default.temporaryDirectory)
    }.runOnQueue(prepareQueue)

    AsyncFunction("shareFile") { (epoch: Int, source: URL, _: String, title: String, promise: Promise) in
      guard source.isFileURL, FileSystemUtilities.isReadableFile(self.appContext, source),
            let presenter = self.appContext?.utilities?.currentViewController() else {
        promise.reject("ERR_SHARE_FILE", "Could not open the share sheet")
        return
      }
      let activity = UIActivityViewController(activityItems: [source], applicationActivities: nil)
      activity.title = title
      activity.completionWithItemsHandler = { _, _, _, _ in promise.resolve(true) }
      activity.popoverPresentationController?.sourceView = presenter.view
      activity.popoverPresentationController?.sourceRect = CGRect(
        x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
      let started = self.locked {
        guard self.appActive, epoch == self.transferGeneration else { return false }
        presenter.present(activity, animated: true)
        return true
      }
      if !started { promise.resolve(false) }
    }.runOnQueue(.main)

    AsyncFunction("printFile") { (epoch: Int, source: URL, promise: Promise) in
      guard source.isFileURL, FileSystemUtilities.isReadableFile(self.appContext, source),
            let data = try? Data(contentsOf: source) else {
        promise.reject("ERR_PRINT_FILE", "Could not read the worksheet PDF")
        return
      }
      DispatchQueue.main.async {
        guard let view = self.appContext?.utilities?.currentViewController()?.view else {
          promise.reject("ERR_PRINT_FILE", "Could not open print options")
          return
        }
        let complete: UIPrintInteractionController.CompletionHandler = { _, _, error in
          if let error { promise.reject("ERR_PRINT_FILE", error.localizedDescription) }
          else { promise.resolve(true) }
        }
        let started = self.locked { () -> Bool? in
          guard self.appActive, epoch == self.transferGeneration else { return nil }
          let controller = UIPrintInteractionController.shared
          controller.delegate = self.printPresenter
          let info = UIPrintInfo(dictionary: nil)
          info.jobName = source.lastPathComponent
          info.duplex = .longEdge
          controller.printInfo = info
          controller.printingItem = data
          if UIDevice.current.userInterfaceIdiom == .pad {
            let anchor = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
            return controller.present(from: anchor, in: view, animated: true, completionHandler: complete)
          }
          return controller.present(animated: true, completionHandler: complete)
        }
        if started == nil { promise.resolve(false) }
        else if started == false { promise.reject("ERR_PRINT_FILE", "Could not open print options") }
      }
    }.runOnQueue(prepareQueue)

    // Issued after the right answer. Only one flow can hold an approval at a time. The surface tag is for Android,
    // which watches the decision window's focus; on iOS, resigning active covers the same interruptions.
    AsyncFunction("open") { (raw: [String: Any], _: Int?) -> String? in
      guard let binding = Binding(raw) else { return nil }
      let pending = self.revokeAll(keepAwaitingAccess: false)
      pending.forEach { $0.resolve("revoked") }
      let approval = Approval(id: UUID().uuidString, binding: binding)
      // Never issued while the app is inactive (the shade or Control Center over the question).
      let issued: Bool = self.locked {
        guard self.appActive else { return false }
        self.dispatched.removeAll()
        self.approvals[approval.id] = approval
        return true
      }
      return issued ? approval.id : nil
    }.runOnQueue(.main)

    // The explicit decision. It succeeds once.
    AsyncFunction("decide") { (id: String, raw: [String: Any]) -> Bool in
      self.locked {
        guard let approval = self.valid(id, raw, in: [.issued]) else { return false }
        // A decision while inactive counts for nothing, and the approval is spent.
        guard self.appActive else {
          self.approvals.removeValue(forKey: id)
          return false
        }
        approval.stage = .decided
        return true
      }
    }.runOnQueue(.main)

    // Earlier Photos access never stands in for the decision: this needs a decided approval first.
    AsyncFunction("requestAccess") { (id: String, raw: [String: Any], promise: Promise) in
      let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
      let answer: String? = self.locked {
        guard let approval = self.valid(id, raw, in: [.decided]), self.appActive else {
          self.approvals.removeValue(forKey: id)
          return "revoked"
        }
        switch status {
        case .authorized, .limited:
          return "granted"
        case .notDetermined:
          // Only this prompt may make the app inactive without revoking the approval.
          approval.stage = .awaitingAccess
          approval.access = promise
          return nil
        default:
          self.approvals.removeValue(forKey: id)
          return "denied"
        }
      }
      if let answer {
        promise.resolve(answer)
        return
      }
      PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
        DispatchQueue.main.async { [weak self] in self?.accessAnswered(id, granted: status == .authorized || status == .limited) }
      }
    }.runOnQueue(.main)

    // Checked before any private export is staged.
    AsyncFunction("check") { (id: String, raw: [String: Any]) -> Bool in
      self.locked { self.appActive && self.valid(id, raw, in: [.decided]) != nil }
    }.runOnQueue(.main)

    AsyncFunction("save") { (id: String, raw: [String: Any], fileUri: String, promise: Promise) in
      let approval: Approval? = self.locked { self.valid(id, raw, in: [.decided]) }
      guard let approval else {
        promise.resolve("revoked")
        return
      }
      guard let source = URL(string: fileUri), source.isFileURL else {
        self.locked { _ = self.approvals.removeValue(forKey: id) }
        promise.resolve("failed")
        return
      }
      self.prepareQueue.async { [weak self] in
        guard let self else {
          promise.resolve("revoked")
          return
        }
        // A Cancel recorded while this block waited in the queue stops it before any copy exists.
        guard self.locked({ self.approvals[id] === approval }) else {
          promise.resolve("revoked")
          return
        }
        guard let staged = Self.stageCopy(of: source) else {
          self.locked { _ = self.approvals.removeValue(forKey: id) }
          promise.resolve("failed")
          return
        }
        DispatchQueue.main.async { [weak self] in
          guard let self else {
            Self.remove(staged)
            promise.resolve("revoked")
            return
          }
          let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
          // Final gate: validate, consume and call Photos under the lock that revoke takes, with nothing in between.
          let outcome: String? = self.locked {
            _ = self.valid(id, raw, in: []) // invalidates the approval if this binding differs
            guard let current = self.approvals[id], current === approval, current.stage == .decided,
                  let binding = Binding(raw), binding == current.binding, self.appActive else { return "revoked" }
            guard status == .authorized || status == .limited else {
              self.approvals.removeValue(forKey: id)
              return "denied"
            }
            self.approvals.removeValue(forKey: id)
            self.dispatched.insert(id)
            PHPhotoLibrary.shared().performChanges({
              let options = PHAssetResourceCreationOptions()
              options.shouldMoveFile = false
              PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: staged, options: options)
            }, completionHandler: { success, _ in
              Self.remove(staged)
              promise.resolve(success ? "saved" : "failed")
            })
            return nil
          }
          // End final gate.
          if let outcome {
            self.prepareQueue.async { Self.remove(staged) }
            promise.resolve(outcome)
          }
        }
      }
    }.runOnQueue(.main)

    // Re-encodes a local photo on the background prepareQueue, stripping all camera metadata and baking EXIF
    // orientation into upright pixels. If destinationUri ends with ".auto", replaces it with ".jpg" or ".png".
    AsyncFunction("sanitizeImage") { (sourceUri: String, destinationUri: String, maxSide: Int, quality: Double, promise: Promise) in
      guard let source = URL(string: sourceUri), source.isFileURL,
            let destination = URL(string: destinationUri), destination.isFileURL,
            Self.isWritableDestination(destination) else {
        promise.resolve(nil)
        return
      }
      self.prepareQueue.async {
        guard let raw = try? Data(contentsOf: source),
              let clean = PhotoSanitizer.sanitize(raw, maxSide: maxSide, quality: quality) else {
          promise.resolve(nil)
          return
        }
        let target = destination.pathExtension.lowercased() == "auto"
          ? destination.deletingPathExtension().appendingPathExtension(clean.ext)
          : destination
        guard Self.isWritableDestination(target), PhotoSanitizer.writeVerified(clean, to: target) else {
          promise.resolve(nil)
          return
        }
        promise.resolve([
          "uri": target.absoluteString,
          "width": clean.width,
          "height": clean.height,
          "ext": clean.ext,
        ])
      }
    }

    AsyncFunction("sanitizeImageToBase64") { (sourceUri: String, maxSide: Int, quality: Double, promise: Promise) in
      guard let source = URL(string: sourceUri), source.isFileURL else {
        promise.resolve(nil)
        return
      }
      self.prepareQueue.async {
        guard let raw = try? Data(contentsOf: source),
              let clean = PhotoSanitizer.sanitize(raw, maxSide: maxSide, quality: quality) else {
          promise.resolve(nil)
          return
        }
        promise.resolve([
          "base64": clean.data.base64EncodedString(),
          "width": clean.width,
          "height": clean.height,
          "ext": clean.ext,
        ])
      }
    }

    AsyncFunction("isCleanImageFile") { (sourceUri: String, promise: Promise) in
      guard let source = URL(string: sourceUri), source.isFileURL else {
        promise.resolve(false)
        return
      }
      self.prepareQueue.async {
        guard let raw = try? Data(contentsOf: source) else {
          promise.resolve(false)
          return
        }
        promise.resolve(PhotoSanitizer.isCleanImageData(raw))
      }
    }

    AsyncFunction("replaceImageAtomically") { (tempUri: String, destinationUri: String, promise: Promise) in
      guard let temp = URL(string: tempUri), temp.isFileURL,
            let destination = URL(string: destinationUri), destination.isFileURL,
            Self.isWritableDestination(temp),
            Self.isWritableDestination(destination) else {
        promise.resolve(false)
        return
      }
      self.prepareQueue.async {
        promise.resolve(PhotoSanitizer.replaceVerifiedFile(from: temp, to: destination))
      }
    }

    // Synchronous on the JavaScript thread: recorded before it returns, serialized with the final gate.
    Function("revoke") { (id: String) -> String in
      let (result, access): (String, Promise?) = self.locked {
        if let approval = self.approvals.removeValue(forKey: id) {
          let access = approval.access
          approval.access = nil
          return ("revoked", access)
        }
        return (self.dispatched.contains(id) ? "dispatched" : "unknown", nil)
      }
      access?.resolve("revoked")
      return result
    }
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }

  // Call with the lock held. A call naming this approval with another binding invalidates it, whatever its stage.
  private func valid(_ id: String, _ raw: [String: Any], in stages: [Stage]) -> Approval? {
    guard let approval = approvals[id] else { return nil }
    guard let binding = Binding(raw), binding == approval.binding else {
      approvals.removeValue(forKey: id)
      // Resolving only posts to JavaScript; it never calls back into this module.
      approval.access?.resolve("revoked")
      approval.access = nil
      return nil
    }
    return stages.contains(approval.stage) ? approval : nil
  }

  /** Removes approvals and returns their pending access promises, to resolve as revoked outside the lock. */
  private func revokeAll(keepAwaitingAccess: Bool, cancelTransfers: Bool = false) -> [Promise] {
    locked {
      if cancelTransfers { transferGeneration += 1 }
      var pending: [Promise] = []
      for (id, approval) in approvals {
        // The prompt's one interruption is exempt. Once the app is back from it, any later one revokes for good,
        // even while the answer is still on its way.
        if keepAwaitingAccess && approval.stage == .awaitingAccess && !approval.promptReturned {
          approval.promptAway = true
          continue
        }
        approvals.removeValue(forKey: id)
        if let access = approval.access { pending.append(access) }
        approval.access = nil
      }
      return pending
    }
  }

  // Main queue. The Photos prompt answered: a grant waits until the app is active again.
  private func accessAnswered(_ id: String, granted: Bool) {
    let (promise, answer): (Promise?, String?) = locked {
      guard let approval = approvals[id], approval.stage == .awaitingAccess, let access = approval.access else { return (nil, nil) }
      if !granted {
        approvals.removeValue(forKey: id)
        approval.access = nil
        return (access, "denied")
      }
      if appActive {
        approval.stage = .decided
        approval.access = nil
        return (access, "granted")
      }
      approval.stage = .returning
      return (nil, nil)
    }
    if let promise, let answer { promise.resolve(answer) }
  }

  private func observeLifecycle() {
    guard observers.isEmpty else { return }
    let active = UIApplication.shared.applicationState == .active
    locked { appActive = active }
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.locked { self.appActive = false }
      self.revokeAll(keepAwaitingAccess: true, cancelTransfers: true).forEach { $0.resolve("revoked") }
    })
    observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      let granted: [Promise] = self.locked {
        self.appActive = true
        var ready: [Promise] = []
        for approval in self.approvals.values where approval.stage == .returning {
          approval.stage = .decided
          if let access = approval.access { ready.append(access) }
          approval.access = nil
        }
        // An approval still awaiting its prompt answer stays: the answer can arrive after didBecomeActive, and then
        // accessAnswered grants at once because the app is active. Its exemption is used up now.
        for approval in self.approvals.values where approval.stage == .awaitingAccess && approval.promptAway {
          approval.promptReturned = true
        }
        return ready
      }
      granted.forEach { $0.resolve("granted") }
    })
    observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.locked { self.appActive = false }
      self.revokeAll(keepAwaitingAccess: false).forEach { $0.resolve("revoked") }
    })
  }

  private static func clearTemporaryFiles(in directory: URL) throws {
    let manager = FileManager.default
    for name in ["TraceBuddyActions", "ReactNative"] {
      let url = directory.appendingPathComponent(name, isDirectory: true)
      do {
        try manager.removeItem(at: url)
      } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
        // Already absent.
      }
    }
    let remaining = try manager.contentsOfDirectory(atPath: directory.path)
    if remaining.contains("TraceBuddyActions") || remaining.contains("ReactNative") {
      throw CocoaError(.fileWriteUnknown)
    }
  }

  private static func isWritableDestination(_ url: URL) -> Bool {
    guard url.isFileURL else { return false }
    let resolved = url.standardizedFileURL.resolvingSymlinksInPath().path
    let manager = FileManager.default
    let roots = [
      manager.urls(for: .documentDirectory, in: .userDomainMask).first,
      manager.urls(for: .cachesDirectory, in: .userDomainMask).first,
      manager.temporaryDirectory,
    ].compactMap { $0?.standardizedFileURL.resolvingSymlinksInPath().path }
    return roots.contains { root in
      let prefix = root.hasSuffix("/") ? root : root + "/"
      return resolved.hasPrefix(prefix)
    }
  }

  private static func stageCopy(of source: URL) -> URL? {
    let manager = FileManager.default
    do {
      try manager.createDirectory(at: stagingFolder, withIntermediateDirectories: true)
      let raw = try Data(contentsOf: source)
      if let ext = PhotoSanitizer.detectedCleanExtension(raw) {
        let target = stagingFolder.appendingPathComponent("\(UUID().uuidString).\(ext)")
        try raw.write(to: target, options: .atomic)
        return target
      }
      guard let clean = PhotoSanitizer.sanitize(raw) else { return nil }
      let target = stagingFolder.appendingPathComponent("\(UUID().uuidString).\(clean.ext)")
      try clean.data.write(to: target, options: .atomic)
      return target
    } catch {
      return nil
    }
  }

  private static func remove(_ url: URL) {
    try? FileManager.default.removeItem(at: url)
  }
}
