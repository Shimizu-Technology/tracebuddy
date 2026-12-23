import CoreGraphics

/// Where TraceBuddyPaperReviewView puts the page-only preview and its edges (#128), as plain geometry so
/// tests/PaperReviewChecks.swift can check it. Nothing is ever stretched: the picture keeps the page's proportions.
enum TraceBuddyPaperLayout {
  /// The whole picture, as large as fits, centred.
  static func fit(_ size: CGSize, in bounds: CGRect) -> CGRect {
    guard size.width > 0, size.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
    let scale = min(bounds.width / size.width, bounds.height / size.height)
    let width = size.width * scale, height = size.height * scale
    return CGRect(x: bounds.midX - width / 2, y: bounds.midY - height / 2, width: width, height: height)
  }

  /// One part of the page in a view: which part of the bitmap to draw (`contents`, in unit coordinates, for the
  /// layer's contentsRect) and where (`frame`). The page is the whole bitmap, fitted. An edge is the strip along that
  /// side, as deep as fills the view at the page's own scale, but at most half the page; a strip held to half the page
  /// is shorter than the view's shape, so it is fitted inside the view at its own proportions, centred (#203).
  static func place(_ part: TraceBuddyPaperPart, page: CGSize, in bounds: CGRect) -> (contents: CGRect, frame: CGRect) {
    let whole = CGRect(x: 0, y: 0, width: 1, height: 1)
    guard page.width > 0, page.height > 0, bounds.width > 0, bounds.height > 0 else { return (whole, .zero) }
    let contents: CGRect
    switch part {
    case .page, .postcard, .cutout:
      return (whole, fit(page, in: bounds))
    case .top, .bottom:
      let depth = min(0.5, (bounds.height / bounds.width) * (page.width / page.height))
      contents = CGRect(x: 0, y: part == .top ? 0 : 1 - depth, width: 1, height: depth)
    case .left, .right:
      let depth = min(0.5, (bounds.width / bounds.height) * (page.height / page.width))
      contents = CGRect(x: part == .left ? 0 : 1 - depth, y: 0, width: depth, height: 1)
    }
    let strip = CGSize(width: contents.width * page.width, height: contents.height * page.height)
    return (contents, fit(strip, in: bounds))
  }
}
