import ExpoModulesCore
import UIKit

/// One part of a paper review, drawn from TraceBuddyPaperReviewStore's bitmaps in memory (#128): the whole photo with
/// a loupe while the corners move (`frame`), the page-only preview of a crop revision (`page`), or one of its edges
/// filling the view, which the screen lays out larger than the page so the edge is magnified (`top`, `right`,
/// `bottom`, `left`). Layer contents only: no image view, cache or file. It shows nothing while the app isn't active,
/// so the app switcher's snapshot never holds the photo, and nothing for a request or revision that isn't current.
@MainActor
final class TraceBuddyPaperReviewView: ExpoView, @unchecked Sendable {
  enum Part: String { case frame, page, top, right, bottom, left, postcard, cutout }

  let onReviewState = EventDispatcher()
  let onImageFrame = EventDispatcher()

  private let store = TraceBuddyPaperReviewStore.shared
  private let picture = CALayer()
  private let loupe = CALayer()
  private let loupePicture = CALayer()
  private var requestId = ""
  private var part = Part.frame
  private var revision = 0
  private var resultRevision = 0
  private var alignToPage = false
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
    // The vault moves this view's place from the part it drew before to the new one.
    part = next
    backgroundColor = next == .cutout ? .clear : .black
    refresh()
  }
  func setRevision(_ value: Int) { guard revision != value else { return }; revision = value; refresh() }
  func setResultRevision(_ value: Int) { guard resultRevision != value else { return }; resultRevision = value; refresh() }
  func setAlignToPage(_ value: Bool) { guard alignToPage != value else { return }; alignToPage = value; refresh() }
  func setLoupe(_ value: TraceBuddyLoupeSpot?) { guard spot != value else { return }; spot = value; refresh() }

  override func layoutSubviews() {
    super.layoutSubviews()
    refresh()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refresh()
  }

  /// Draw what the vault says is current now, or nothing, and report it (TraceBuddyPaperVault.present decides both:
  /// what this view draws, the revision and preview version it names, and the crop to start off the main thread).
  func refresh() {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    defer { CATransaction.commit() }
    // In a window at a non-zero size: mounted, not necessarily scrolled into view (the review scrolls). The store
    // hears willResignActive before applicationState changes.
    let visible = window != nil && bounds.width > 0 && bounds.height > 0
    let shown = store.present(self, id: requestId, part: part.rawValue, revision: revision, result: resultRevision, visible: visible)
    if part == .cutout, alignToPage, let page = shown.cutoutPage {
      let rect = TraceBuddyPaperLayout.fit(CGSize(width: page.width, height: page.height), in: bounds)
      emitFrame(rect)
      picture.contents = shown.pixels?.image
      picture.contentsRect = CGRect(x: 0, y: 0, width: 1, height: 1)
      if let origin = shown.cutoutOrigin, let pixels = shown.pixels {
        let scale = rect.width / CGFloat(page.width)
        picture.frame = CGRect(x: rect.minX + origin.x * scale, y: rect.minY + origin.y * scale,
                               width: CGFloat(pixels.width) * scale, height: CGFloat(pixels.height) * scale)
      }
    } else if let pixels = shown.pixels {
      let size = CGSize(width: pixels.width, height: pixels.height)
      picture.contents = pixels.image
      if part == .frame {
        let rect = TraceBuddyPaperLayout.fit(size, in: bounds)
        picture.contentsRect = CGRect(x: 0, y: 0, width: 1, height: 1)
        picture.frame = rect
        placeLoupe(pixels, picture: rect)
        emitFrame(rect)
      } else {
        loupe.isHidden = true
        loupePicture.contents = nil
        // The page, or one edge at the page's own proportions (tests/PaperReviewChecks.swift checks the geometry).
        let place = TraceBuddyPaperPart(rawValue: part.rawValue).map { TraceBuddyPaperLayout.place($0, page: size, in: bounds) }
        picture.contentsRect = place?.contents ?? CGRect(x: 0, y: 0, width: 1, height: 1)
        picture.frame = place?.frame ?? .zero
      }
    } else {
      picture.contents = nil
      loupePicture.contents = nil
      loupe.isHidden = true
    }
    if let report = shown.report, shown.key != lastState {
      lastState = shown.key
      onReviewState(report)
    }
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

  private func emitFrame(_ rect: CGRect) {
    guard rect.width > 0, rect.height > 0 else { return }
    let payload: [String: AnyHashable] = ["requestId": requestId, "x": rect.minX, "y": rect.minY, "width": rect.width, "height": rect.height]
    guard payload != lastFrame else { return }
    lastFrame = payload
    onImageFrame(TraceBuddyPaperBridge.imageFrame(id: requestId, rect: rect))
  }
}
