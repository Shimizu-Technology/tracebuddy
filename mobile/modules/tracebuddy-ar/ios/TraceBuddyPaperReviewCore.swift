import Foundation

/// What TraceBuddyPaperReviewStore does, without UIKit, so tests/PaperReviewChecks.swift can drive it (#128): the
/// vault, the app lifecycle calls, the crop made off the main thread, the views told to redraw and JavaScript told
/// which request ended by itself. The store only connects UIKit's notifications, the camera permission and the views.
/// Main thread only; the crop runs wherever `crop` sends it and comes back through `cropped`.
@MainActor
final class TraceBuddyPaperReviewCore<Frame: TraceBuddyWipeable> {
  private(set) var vault: TraceBuddyPaperVault<Frame>
  /// Makes the page off the main thread and hands it to the job's ticket, then calls back on the main thread.
  private let crop: (TraceBuddyPaperCropJob<Frame>, @escaping @MainActor () -> Void) -> Void
  private let newID: () -> String
  private var approvedPostcard: (reference: TraceBuddyPostcardFile.Reference, revision: Int, version: String)?
  /// Every review view redraws from the vault.
  var refresh: @MainActor () -> Void = {}
  /// A request ended without JavaScript asking: replaced, interrupted or backgrounded.
  var onEnded: (@MainActor (String, TraceBuddyPaperEnd) -> Void)?

  init(appActive: Bool, newID: @escaping () -> String = { UUID().uuidString },
       crop: @escaping (TraceBuddyPaperCropJob<Frame>, @escaping @MainActor () -> Void) -> Void) {
    vault = TraceBuddyPaperVault(appActive: appActive)
    self.newID = newID
    self.crop = crop
  }

  var appActive: Bool { vault.appActive }
  func isCurrent(_ id: String) -> Bool { vault.isCurrent(id) }
  func mayCapture(_ id: String, from source: TraceBuddyPaperSource) -> Bool { vault.mayCapture(id, from: source) }
  func frame(_ id: String) -> Frame? { vault.frame(id) }
  func confirmed(_ id: String) -> Int? { vault.confirmed(id) }
  func postcard(_ id: String, revision: Int, version: String) -> Frame? {
    vault.postcard(id, revision: revision, version: version)
  }

  func selectResult(_ id: String, revision: Int, cropVersion: String, result: Int, moving: Bool) -> Bool {
    guard vault.selectResult(id, revision: revision, cropVersion: cropVersion, result: result, moving: moving) else { return false }
    approvedPostcard = nil
    refresh()
    return true
  }

  func pageForInspection(_ id: String, revision: Int, version: String) -> Frame? {
    guard vault.appActive, let page = vault.preview, page.id == id, page.revision == revision,
          page.version == version, page.shown[.page] != nil else { return nil }
    return page.pixels
  }

  func cutoutJob() -> TraceBuddyCutoutJob<Frame>? { vault.cutoutJob() }

  func extracted(_ job: TraceBuddyCutoutJob<Frame>, issue: TraceBuddyCutoutIssue, origin: CGPoint = .zero) {
    if vault.extracted(job, version: newID(), issue: issue, origin: origin) { refresh() }
  }

  func editCutout(_ id: String, revision: Int, previous: Int, result: Int) -> TraceBuddyCutoutEditJob<Frame>? {
    guard let job = vault.editCutout(id, revision: revision, previous: previous, result: result) else { return nil }
    approvedPostcard = nil
    refresh()
    return job
  }

  func edited(_ job: TraceBuddyCutoutEditJob<Frame>, issue: TraceBuddyCutoutIssue, origin: CGPoint, useBase: Bool) {
    if vault.edited(job, version: newID(), issue: issue, origin: origin, useBase: useBase) { refresh() }
  }

  func cutoutPixels(_ id: String, revision: Int, version: String) -> Frame? {
    vault.cutoutPixels(id, revision: revision, version: version)
  }

  func resultPixels(_ id: String, revision: Int, version: String, moving: Bool) -> Frame? {
    moving ? cutoutPixels(id, revision: revision, version: version) : postcard(id, revision: revision, version: version)
  }

  func approvePostcard(_ reference: TraceBuddyPostcardFile.Reference, revision: Int, version: String) -> Bool {
    guard resultPixels(reference.id, revision: revision, version: version, moving: reference.kind == .cutout) != nil else { return false }
    approvedPostcard = (reference, revision, version)
    return true
  }

  func canPublishPostcard(_ reference: TraceBuddyPostcardFile.Reference) -> Bool {
    guard let result = approvedPostcard, result.reference == reference else { return false }
    return resultPixels(reference.id, revision: result.revision, version: result.version, moving: reference.kind == .cutout) != nil
  }

  /// A new request, or nil while the app isn't active.
  func begin(_ source: TraceBuddyPaperSource) -> String? {
    let (id, ended) = vault.begin(id: newID(), source: source)
    if let ended { finishEnding(ended, reason: .replaced) }
    return id
  }

  /// Cancel, retake, source change, Finish and failure all end here: the photo and preview are zeroed.
  func end(_ id: String) {
    if approvedPostcard?.reference.id == id { approvedPostcard = nil }
    if vault.end(id) { refresh() }
  }

  func expectStill(_ id: String, from source: TraceBuddyPaperSource) -> TraceBuddyPaperPendingStill<Frame>? {
    vault.expectStill(id, from: source)
  }

  /// The camera's still, out of its pending holder now: the frame, or nil (revoked, too late; already zeroed).
  func deposit(_ id: String, from source: TraceBuddyPaperSource, still: TraceBuddyPaperPendingStill<Frame>) -> Frame? {
    guard let frame = vault.deposit(id, from: source, still: still) else { return nil }
    refresh()
    return frame
  }

  /// The still for this request. False: too late, and the pixels are already zeroed.
  func deposit(_ id: String, from source: TraceBuddyPaperSource, frame: Frame) -> Bool {
    guard vault.deposit(id, from: source, frame: frame) else { return false }
    refresh()
    return true
  }

  func setCrop(_ id: String, revision: Int, quad: TraceBuddyPaperQuad) -> Bool {
    guard vault.setCrop(id, revision: revision, quad: quad) else { return false }
    refresh()
    return true
  }

  func confirm(_ id: String, revision: Int, quad: TraceBuddyPaperQuad, preview: String) -> Bool {
    vault.confirm(id, revision: revision, quad: quad, version: preview)
  }

  func beginPrompt(_ id: String) -> Bool { vault.beginPrompt(id) }
  func promptAnswered(_ id: String) -> Bool { vault.promptAnswered(id) }

  /// What one view draws and reports now. A page that isn't made yet is started off the main thread.
  func present(_ viewer: ObjectIdentifier, id: String, part: String, revision: Int, result: Int = 0, visible: Bool) -> TraceBuddyPaperPresentation<Frame> {
    let shown = vault.present(viewer, id: id, part: part, revision: revision, result: result, visible: visible)
    if let job = shown.crop {
      crop(job) { [weak self] in
        guard let self else { return job.ticket.cancel() }
        if self.vault.cropped(job, version: self.newID()) { self.refresh() }
      }
    }
    return shown
  }

  func resignedActive() {
    // Hide every preview before the app switcher takes its snapshot, even during the camera prompt.
    let ended = vault.resignedActive()
    refresh()
    if let ended { onEnded?(ended, .interrupted) }
  }

  func becameActive() {
    vault.becameActive()
    refresh()
  }

  func enteredBackground() {
    let ended = vault.enteredBackground()
    refresh()
    if let ended { onEnded?(ended, .background) }
  }

  /// The vault has already zeroed the request's bitmaps. The views let go of them now.
  private func finishEnding(_ id: String, reason: TraceBuddyPaperEnd) {
    refresh()
    onEnded?(id, reason)
  }
}
