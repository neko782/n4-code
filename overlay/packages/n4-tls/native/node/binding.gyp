{
  "variables": { "openssl_dir%": "<!(node -p \"process.env.N4_OPENSSL_DIR\")" },
  "targets": [
    {
      "target_name": "n4tls",
      "sources": ["../n4tls.c", "addon.c"],
      "include_dirs": ["<(openssl_dir)/include"],
      "defines": ["NAPI_VERSION=8"],
      "cflags": [
        "-fvisibility=hidden",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-fstack-protector-strong",
        "-D_FORTIFY_SOURCE=2"
      ],
      "conditions": [
        ["OS=='linux'", {
          "libraries": ["<(openssl_dir)/lib/libssl.a", "<(openssl_dir)/lib/libcrypto.a"],
          "ldflags": [
            "-Wl,-z,relro,-z,now",
            "-Wl,-Bsymbolic",
            "-Wl,--exclude-libs,ALL",
            "-Wl,--version-script=<(module_root_dir)/exports.map"
          ]
        }],
        ["OS=='mac'", {
          "libraries": ["<(openssl_dir)/lib/libssl.a", "<(openssl_dir)/lib/libcrypto.a"],
          "xcode_settings": {
            "GCC_SYMBOLS_PRIVATE_EXTERN": "YES",
            "GCC_TREAT_WARNINGS_AS_ERRORS": "YES",
            "WARNING_CFLAGS": ["-Wall", "-Wextra"],
            "OTHER_CFLAGS": ["-fstack-protector-strong", "-D_FORTIFY_SOURCE=2"],
            "MACOSX_DEPLOYMENT_TARGET": "11.0",
            "OTHER_LDFLAGS": [
              "-Wl,-exported_symbol,_napi_register_module_v1",
              "-Wl,-exported_symbol,_node_api_module_get_api_version_v1"
            ]
          }
        }],
        ["OS=='win'", {
          "msvs_settings": {
            "VCCLCompilerTool": {
              "WarningLevel": "3",
              "WarnAsError": "true",
              "AdditionalOptions": ["/guard:cf", "/Qspectre"]
            },
            "VCLinkerTool": { "AdditionalOptions": ["/guard:cf"] }
          },
          "libraries": [
            "<(openssl_dir)/lib/libssl.lib",
            "<(openssl_dir)/lib/libcrypto.lib",
            "ws2_32.lib", "crypt32.lib", "advapi32.lib", "user32.lib"
          ]
        }]
      ]
    }
  ]
}
