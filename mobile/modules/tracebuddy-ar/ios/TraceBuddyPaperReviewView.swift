import ExpoModulesCore
import UIKit

/// One part of a paper review, drawn from TraceBuddyPaperReviewStore's bitmaps in memory (#128): the whole photo with
/// a loupe while the corners move (`frame`), the page-only preview of a crop revision (`page`), or one of its edges
/// filling the view, which the screen lays out larger than the page so the edge is magnified (`top`, `right`,
/// `bottom`, `left`). Layer contents only: no image view, cache or file. It shows nothing while the app isn't active,
/// so the app switcher's snapshot never holds the photo, and nothing for a request or revision that isn't current.
@MainActor
final class TraceBuddyPaperReviewView: ExpoView, @unchecked Sendable {
  enum Part: String { case frame, page, top, right, bottom, left }

  let onReviewState = EventDispatcher()
  let onImageFrame = EventDispatcher()

  private let store = TraceBuddyPaperReviewStore.shared
  private let picture = CALayer()
  private let loupe = CALayer()
  private let loupePicture = CALayer()
  private var requestId = ""
  private var part = Part.frame
  private var revision = 0
  private var spot: TraceBuddyLoupeSpot?
  private var lastState = ""
  private var lastFrame: [String: AnyHashable] = [:]

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    backgroundColor = .black
    isAccessibilityElement = false
    picture.contentsGravity = .resize
    picture.magnificationFilter = .linear
    layer.addSublayer(picture)
    loupe.masksToBounds = true
    loupe.backgroundColor = UIColor.black.cgColor
    loupe.isHidden = true
    loupePicture.contentsGravity = .resize
    loupe.addSublayer(loupePicture)
    layer.addSublayer(loupe)
    store.register(self)
  }

  func setRequestId(_ id: String) { guard requestId != id else { return }; requestId = id; refresh() }
  func setPart(_ name: String) {
    let next = Part(rawValue: name) ?? .frame
    guard next != part else { return }
    // The part this view drew before is no longer on screen.
    if !requestId.isEmpty, let shown = TraceBuddyPaperPart(rawValue: part.rawValue) { store.hidden(requestId, part: shown) }
    part = next
    refresh()
  }
  func setRevision(_ value: Int) { guard revision != value else { return }; revision = value; refresh() }
  func setLoupe(_ value: TraceBuddyLoupeSpot?) { guard spot != value else { return }; spot = value; refresh() }

  override func layoutSubviews() {
    super.layoutSubviews()
    refresh()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refresh()
  }

  /// Draw what is current now, or nothing. A page or edge needs its crop revision (revision 0 is "not set yet": props
  /// arrive one at a time) and reports the preview version it drew, so a confirmation can name what was seen.
  func refresh() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    // The store hears willResignActive before applicationState changes.
    guard window != nil, store.appActive, bounds.width > 0, bounds.height > 0 else { return clear("concealed") }
    guard !requestId.isEmpty, store.isCurrent(requestId) else { return clear("missing") }
    if part == .frame {
      guard let pixels = store.frame(requestId) else { return clear("missing") }
      let rect = Self.fit(CGSize(width: pixels.width, height: pixels.height), in: bounds)
      picture.contents = pixels.image
      picture.contentsRect = CGRect(x: 0, y: 0, width: 1, height: 1)
      picture.frame = rect
      placeLoupe(pixels, picture: rect)
      emitFrame(rect)
      return emitState("showing", preview: nil)
    }
    guard revision > 0 else { return clear("waiting") }
    guard let (pixels, version) = store.page(requestId, revision: revision), let shown = TraceBuddyPaperPart(rawValue: part.rawValue) else {
      return clear("failed")
    }
    let size = CGSize(width: pixels.width, height: pixels.height)
    picture.contents = pixels.image
    loupe.isHidden = true
    if part == .page {
      picture.contentsRect = CGRect(x: 0, y: 0, width: 1, height: 1)
      picture.frame = Self.fit(size, in: bounds)
    } else {
      picture.contentsRect = Self.band(part, page: size, view: bounds.size)
      picture.frame = bounds
    }
    store.displayed(requestId, revision: revision, version: version, part: shown)
    emitState("showing", preview: version)
  }

  private func clear(_ state: String) {
    picture.contents = nil
    loupePicture.contents = nil
    loupe.isHidden = true
    if !requestId.isEmpty, let shown = TraceBuddyPaperPart(rawValue: part.rawValue) { store.hidden(requestId, part: shown) }
    emitState(state, preview: nil)
  }

  private func placeLoupe(_ pixels: TraceBuddyPaperPixels, picture rect: CGRect) {
    guard let spot else {
      loupe.isHidden = true
      loupePicture.contents = nil
      return
    }
    loupe.frame = CGRect(x: spot.center.x - spot.radius, y: spot.center.y - spot.radius, width: spot.radius * 2, height: spot.radius * 2)
    loupe.cornerRadius = spot.radius
    loupePicture.contents = pixels.image
    loupePicture.frame = spot.enlarged(rect)
    loupe.isHidden = false
  }

  /// The whole picture, as large as fits, centred.
  static func fit(_ size: CGSize, in bounds: CGRect) -> CGRect {
    guard size.width > 0, size.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
    let scale = min(bounds.width / size.width, bounds.height / size.height)
    let width = size.width * scale, height = size.height * scale
    return CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
  }

  /// The strip along one edge of the page that fills a view of this shape without stretching, at most half the page.
  static func band(_ part: Part, page: CGSize, view: CGSize) -> CGRect {
    guard page.width > 0, page.height > 0, view.width > 0, view.height > 0 else { return .zero }
    switch part {
    case .top, .bottom:
      let depth = min(0.5, (view.height / view.width) * (page.width / page.height))
      return CGRect(x: 0, y: part == .top ? 0 : 1 - depth, width: 1, height: depth)
    case .left, .right:
      let depth = min(0.5, (view.width / view.height) * (page.height / page.width))
      return CGRect(x: part == .left ? 0 : 1 - depth, y: 0, width: depth, height: 1)
    default:
      return CGRect(x: 0, y: 0, width: 1, height: 1)
    }
  }

  private func emitState(_ state: String, preview: String?) {
    guard !requestId.isEmpty else { return }
    let key = "\(requestId)|\(part.rawValue)|\(revision)|\(state)|\(preview ?? "")"
    guard key != lastState else { return }
    lastState = key
    onReviewState(TraceBuddyPaperBridge.viewState(id: requestId, part: part.rawValue, revision: revision, state: state, preview: preview))
  }

  private func emitFrame(_ rect: CGRect) {
    guard rect.width > 0, rect.height > 0 else { return }
    let payload: [String: AnyHashable] = ["requestId": requestId, "x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
    guard payload != lastFrame else { return }
    lastFrame = payload
    onImageFrame(TraceBuddyPaperBridge.imageFrame(id: requestId, rect: rect))
  }
}
