cmake_minimum_required(VERSION 3.22.1)
project(n4tls C)

set(OPENSSL_TARGETS_arm64-v8a android-arm64)
set(OPENSSL_TARGETS_armeabi-v7a android-arm)
set(OPENSSL_TARGETS_x86_64 android-x64)
set(OPENSSL_TARGETS_x86 android-x86)
set(OPENSSL_DIR "${N4_OPENSSL_ROOT}/${OPENSSL_TARGETS_${ANDROID_ABI}}")
if(NOT EXISTS "${OPENSSL_DIR}/lib/libssl.a")
  message(FATAL_ERROR "OpenSSL for ${ANDROID_ABI} missing at ${OPENSSL_DIR}; run scripts/build-openssl.ts")
endif()

add_library(n4tls SHARED ../../../../native/n4tls.c n4tls_jni.c)
target_include_directories(n4tls PRIVATE ../../../../native "${OPENSSL_DIR}/include")
target_compile_options(n4tls PRIVATE -Wall -Wextra -Werror -fvisibility=hidden
  -fstack-protector-strong -D_FORTIFY_SOURCE=2)
target_link_libraries(n4tls PRIVATE "${OPENSSL_DIR}/lib/libssl.a" "${OPENSSL_DIR}/lib/libcrypto.a")
# Only the JNI entry points leave the library; OpenSSL's symbols stay private.
target_link_options(n4tls PRIVATE -Wl,--exclude-libs,ALL -Wl,-z,max-page-size=16384
  -Wl,-z,relro,-z,now)
