@preconcurrency import ARKit
import UIKit

/// The private legacy marker comparison's reference image: the 50 mm Paper Lock marker from the pod's
/// resource bundle (or the app bundle), for ARWorldTrackingConfiguration.detectionImages.
@MainActor
func traceBuddyPaperLockMarkerImage() -> ARReferenceImage? {
  for bundle in [Bundle(for: TraceBuddyARView.self), Bundle.main] {
    let resourceBundle = bundle.url(forResource: "TraceBuddyARResources", withExtension: "bundle").flatMap(Bundle.init(url:))
    for candidate in [resourceBundle, bundle].compactMap({ $0 }) {
      if let url = candidate.url(forResource: "tracebuddy-paper-lock-marker", withExtension: "png"),
         let image = UIImage(contentsOfFile: url.path), let cgImage = image.cgImage {
        let reference = ARReferenceImage(cgImage, orientation: .up, physicalWidth: 0.05)
        reference.name = "TraceBuddy Paper Lock"
        return reference
      }
    }
  }
  return nil
}
