Pod::Spec.new do |s|
  s.name = 'TraceBuddyActions'
  s.version = '1.0.0'
  s.summary = 'Grown-up approved actions that leave TraceBuddy'
  s.description = 'One-use, item-bound approvals checked on the main queue before a picture is handed to Photos.'
  s.author = 'Shimizu Technology'
  s.homepage = 'https://tracebuddy-gu.netlify.app/'
  s.platforms = { :ios => '16.4' }
  s.source = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'UIKit', 'Photos', 'CoreGraphics', 'ImageIO'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES', 'SWIFT_COMPILATION_MODE' => 'wholemodule' }
  s.source_files = '**/*.{h,m,mm,swift,hpp,cpp}'
end
