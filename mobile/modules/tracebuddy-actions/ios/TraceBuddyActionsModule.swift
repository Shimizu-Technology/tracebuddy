import ExpoModulesCore
import Photos
import UIKit

// Grown-up approved actions that leave TraceBuddy. Today: one picture saved to Photos.
//
// The JavaScript flow (src/features/photos/photoSaveFlow.ts) asks for a one-use approval after a grown-up
// answers the question, and spends it only after the explicit decision. This module is the final gate:
//
// - Approvals live only in memory and are read and changed only on the main queue.
// - Each approval is bound to one item, revision, destination, action, generation and flow. Every call must
//   present the same binding, so a changed or different picture is refused.
// - Saving validates and consumes the approval and then calls Photos in the same main-queue block, with no
//   suspension between them, so no cancellation can arrive in between.
// - Leaving the app (background) revokes everything. Becoming inactive revokes everything except an approval
//   that is waiting for the Photos permission prompt this module showed for it.
// - Files are copied into a folder this module owns on a background queue and deleted after every outcome.
//   A copy already handed to Photos can't be recalled.
public final class TraceBuddyActionsModule: Module {
  private enum Stage { case issued, decided, awaitingAccess }

  private final class Approval {
    let id: String
    let binding: Binding
    var stage: Stage = .issued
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
            let revision = raw["revision"] as? String,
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

  // Main queue only.
  private var approvals: [String: Approval] = [:]
  private var observers: [NSObjectProtocol] = []
  private let prepareQueue = DispatchQueue(label: "com.shimizutechnology.tracebuddy.actions.prepare", qos: .userInitiated)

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
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.observers.forEach(NotificationCenter.default.removeObserver)
        self.observers.removeAll()
        self.approvals.removeAll()
      }
    }

    Function("isAvailable") { true }

    // Issued after the right answer. Only one flow can hold an approval at a time.
    AsyncFunction("open") { (raw: [String: Any]) -> String? in
      guard let binding = Binding(raw) else { return nil }
      self.approvals.removeAll()
      let approval = Approval(id: UUID().uuidString, binding: binding)
      self.approvals[approval.id] = approval
      return approval.id
    }.runOnQueue(.main)

    // The explicit decision. It succeeds once.
    AsyncFunction("decide") { (id: String, raw: [String: Any]) -> Bool in
      guard let approval = self.valid(id, raw, in: [.issued]) else { return false }
      approval.stage = .decided
      return true
    }.runOnQueue(.main)

    // Earlier Photos access never stands in for the decision: this needs a decided approval first.
    AsyncFunction("requestAccess") { (id: String, raw: [String: Any], promise: Promise) in
      guard let approval = self.valid(id, raw, in: [.decided]) else {
        promise.resolve("revoked")
        return
      }
      switch PHPhotoLibrary.authorizationStatus(for: .addOnly) {
      case .authorized, .limited:
        promise.resolve("granted")
      case .notDetermined:
        // Only this prompt may make the app inactive without revoking the approval.
        approval.stage = .awaitingAccess
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { status in
          DispatchQueue.main.async { [weak self] in
            guard let self, let current = self.approvals[id], current === approval, current.stage == .awaitingAccess else {
              promise.resolve("revoked")
              return
            }
            if status == .authorized || status == .limited {
              current.stage = .decided
              promise.resolve("granted")
            } else {
              self.approvals.removeValue(forKey: id)
              promise.resolve("denied")
            }
          }
        }
      default:
        self.approvals.removeValue(forKey: id)
        promise.resolve("denied")
      }
    }.runOnQueue(.main)

    // Checked before any private export is staged.
    AsyncFunction("check") { (id: String, raw: [String: Any]) -> Bool in
      self.valid(id, raw, in: [.decided]) != nil
    }.runOnQueue(.main)

    AsyncFunction("save") { (id: String, raw: [String: Any], fileUri: String, promise: Promise) in
      guard let approval = self.valid(id, raw, in: [.decided]) else {
        promise.resolve("revoked")
        return
      }
      guard let source = URL(string: fileUri), source.isFileURL else {
        self.approvals.removeValue(forKey: id)
        promise.resolve("failed")
        return
      }
      // Copy away from the main queue into a file this module owns.
      self.prepareQueue.async { [weak self] in
        let staged = Self.stageCopy(of: source)
        DispatchQueue.main.async {
          guard let self else {
            if let staged { Self.remove(staged) }
            promise.resolve("revoked")
            return
          }
          guard let staged else {
            self.approvals.removeValue(forKey: id)
            promise.resolve("failed")
            return
          }
          // Final gate: validate, consume and hand off in this one main-queue block.
          guard let current = self.approvals[id], current === approval, current.stage == .decided,
                let binding = Binding(raw), binding == current.binding else {
            self.prepareQueue.async { Self.remove(staged) }
            promise.resolve("revoked")
            return
          }
          let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
          guard status == .authorized || status == .limited else {
            self.approvals.removeValue(forKey: id)
            self.prepareQueue.async { Self.remove(staged) }
            promise.resolve("denied")
            return
          }
          self.approvals.removeValue(forKey: id)
          PHPhotoLibrary.shared().performChanges({
            let options = PHAssetResourceCreationOptions()
            options.shouldMoveFile = false
            PHAssetCreationRequest.forAsset().addResource(with: .photo, fileURL: staged, options: options)
          }, completionHandler: { success, _ in
            Self.remove(staged)
            promise.resolve(success ? "saved" : "failed")
          })
        }
      }
    }.runOnQueue(.main)

    // Revokes one approval. A copy already handed to Photos stays there.
    AsyncFunction("revoke") { (id: String) in
      _ = self.approvals.removeValue(forKey: id)
    }.runOnQueue(.main)
  }

  private func valid(_ id: String, _ raw: [String: Any], in stages: [Stage]) -> Approval? {
    guard let approval = approvals[id], stages.contains(approval.stage),
          let binding = Binding(raw), binding == approval.binding else { return nil }
    return approval
  }

  private func observeLifecycle() {
    guard observers.isEmpty else { return }
    let center = NotificationCenter.default
    observers.append(center.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self else { return }
      self.approvals = self.approvals.filter { $0.value.stage == .awaitingAccess }
    })
    observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.approvals.removeAll()
    })
  }

  private static func stageCopy(of source: URL) -> URL? {
    let manager = FileManager.default
    let ext = source.pathExtension.isEmpty ? "png" : source.pathExtension.lowercased()
    let target = stagingFolder.appendingPathComponent("\(UUID().uuidString).\(ext)")
    do {
      try manager.createDirectory(at: stagingFolder, withIntermediateDirectories: true)
      try manager.copyItem(at: source, to: target)
      return target
    } catch {
      remove(target)
      return nil
    }
  }

  private static func remove(_ url: URL) {
    try? FileManager.default.removeItem(at: url)
  }
}
