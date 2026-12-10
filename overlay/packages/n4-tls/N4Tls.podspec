openssl = File.join(__dir__, 'out', 'openssl', 'OpenSSL.xcframework')
unless File.exist?(openssl)
  raise "N4Tls: #{openssl} is missing; run `node packages/n4-tls/scripts/build-openssl.ts ios-xcframework` on macOS first"
end

Pod::Spec.new do |s|
  s.name = 'N4Tls'
  s.version = '1.0.0'
  s.summary = 'TLS 1.3 external-PSK connections for N4 Code over OpenSSL.'
  s.description = 'Drives OpenSSL (built from the pinned official source) through memory buffers for the N4 gateway channel.'
  s.author = 'N4 Code'
  s.homepage = 'https://github.com/neko782/n4-code'
  s.license = { :type => 'MIT' }
  s.platform = :ios, '15.1'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = 'ios/*.swift', 'native/n4tls.{c,h}'
  s.public_header_files = 'native/n4tls.h'
  s.vendored_frameworks = 'out/openssl/OpenSSL.xcframework'
  s.pod_target_xcconfig = {
    'HEADER_SEARCH_PATHS' => '"${PODS_TARGET_SRCROOT}/out/openssl/ios-arm64/include"',
    'GCC_SYMBOLS_PRIVATE_EXTERN' => 'YES',
  }
end
