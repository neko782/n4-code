# @t3tools/n4-noise

Noise handshakes and transport for N4 Code's gateway. Everything here follows the
[Noise Protocol Framework](https://noiseprotocol.org/noise.html) (revision 34) and the
[KEM-based hybrid forward secrecy extension](https://github.com/noiseprotocol/noise_hfs_spec)
(`hfs`, revision 1). This README is the protocol spec; the code mirrors it token by token.

Primitives come only from audited libraries: `@noble/curves` (X448), `@noble/hashes` (BLAKE2b,
HMAC), `@noble/ciphers` (ChaCha20-Poly1305), and `@noble/post-quantum` (ML-KEM-1024, FIPS 203).

## Protocols

| Use                     | Protocol name                                       |
| ----------------------- | --------------------------------------------------- |
| Device ↔ server session | `Noise_IKhfs+psk2_448+MLKEM1024_ChaChaPoly_BLAKE2b` |
| Device pairing          | `Noise_NNhfs+psk0_448+MLKEM1024_ChaChaPoly_BLAKE2b` |

Modifiers are joined with `+` as the Noise spec requires (§10.1), `hfs` first because the `psk`
position counts messages, not tokens.

### Suite constants

| Name               | Value                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `DH`               | X448 (RFC 7748). `DHLEN = 56`. All-zero or low-order results are rejected.                          |
| `KEM`              | ML-KEM-1024 (FIPS 203). Public key 1568 bytes, ciphertext 1568, output 32.                          |
| `CIPHER`           | ChaCha20-Poly1305 (RFC 8439). Nonce = 4 zero bytes ‖ 64-bit LE counter.                             |
| `HASH`             | BLAKE2b-512. `HASHLEN = 64`, `BLOCKLEN = 128`. HMAC is RFC 2104 over it.                            |
| `HKDF(ck, ikm, n)` | Noise §4.3: `temp = HMAC(ck, ikm)`, `out1 = HMAC(temp, 0x01)`, `out_i = HMAC(temp, out_{i-1} ‖ i)`. |

`ENCAPS` draws its 32-byte message and `GENERATE_KEM_KEYPAIR` its 64-byte seed (`d ‖ z`) from the
same random source as X448 keys, so mobile can supply `expo-crypto`.

## Token processing

`h`, `ck`, `k` are the SymmetricState. "psk handshake" means the pattern contains a `psk` token.

| Token   | Writer                                                                                          | Reader                                                                    |
| ------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `e`     | Generate `e`; send `e.pub` in clear; `MixHash(e.pub)`; in a psk handshake also `MixKey(e.pub)`. | Read 56 bytes into `re`; `MixHash(re)`; psk handshake: `MixKey(re)`.      |
| `s`     | Send `EncryptAndHash(s.pub)`.                                                                   | `rs = DecryptAndHash(56 [+16 if k set])`.                                 |
| `ee`    | `MixKey(DH(e, re))`                                                                             | same                                                                      |
| `es`    | Initiator `MixKey(DH(e, rs))`; responder `MixKey(DH(s, re))`.                                   | same                                                                      |
| `se`    | Initiator `MixKey(DH(s, re))`; responder `MixKey(DH(e, rs))`.                                   | same                                                                      |
| `ss`    | `MixKey(DH(s, rs))`                                                                             | same                                                                      |
| `psk`   | `MixKeyAndHash(psk)`                                                                            | same                                                                      |
| `e1`    | `e1 = GENERATE_KEM_KEYPAIR()`; send `EncryptAndHash(e1.pub)`.                                   | `re1 = DecryptAndHash(1568 [+16 if k set])`.                              |
| `ekem1` | `(ct, out) = ENCAPS(re1)`; send `EncryptAndHash(ct)`; `MixKey(out)`.                            | `ct = DecryptAndHash(1568 [+16])`; `out = DECAPS(ct, e1)`; `MixKey(out)`. |

Every message ends with `EncryptAndHash(payload)`. `e1` does not trigger the psk-mode `MixKey`;
only `e` does (the hfs spec leaves psk handling unchanged).

## Session handshake: `IKhfs+psk2`

Pre-message: `<- s` (the device already holds the server's static key from pairing).

```
Initialize: h = ck = HASH(protocol name) (the 49-byte name is zero-padded to 64, not hashed)
            MixHash(prologue)
            MixHash(server static public key)          # pre-message <- s

-> e, es, e1, s, ss                                    # message 1, device → server
   e    : MixHash(e.pub); MixKey(e.pub)                # psk handshake → k is now set
   es   : MixKey(DH(e, rs))
   e1   : EncryptAndHash(e1.pub)                       # 1568 + 16 bytes
   s    : EncryptAndHash(device static)                # 56 + 16 bytes
   ss   : MixKey(DH(s, rs))
   payload: EncryptAndHash(payload)

<- e, ee, ekem1, se, psk                               # message 2, server → device
   e    : MixHash(e.pub); MixKey(e.pub)
   ee   : MixKey(DH(e, re))
   ekem1: EncryptAndHash(ct); MixKey(kem_output)       # 1568 + 16 bytes
   se   : MixKey(DH(e, rs))                            # responder side of se
   psk  : MixKeyAndHash(device PSK)
   payload: EncryptAndHash(payload)

Split(): (c1, c2) = HKDF(ck, "", 2); device sends with c1, server with c2.
```

Message 1 is 56 + 1584 + 72 + 16 + payload bytes (1728 + payload). Message 2 is 56 + 1584 + 16 +
payload (1656 + payload).

The server reads message 1, which authenticates the device static key through `es` and `ss`. It
then looks that key up in its allowlist and either calls `setPsk` with that device's PSK or drops
the connection without replying. The PSK only enters at `psk2`, so a wrong PSK surfaces as the
device failing to decrypt message 2.

**Key confirmation.** The server's view of the handshake completes after it writes message 2, but
that only proves the device knew its static key. Anyone who recorded message 1 can replay it and
get a fresh message 2, though they can't read it or produce a valid transport frame. The gateway
must treat a session as established only once it decrypts the first transport frame from the
device.

## Pairing handshake: `NNhfs+psk0`

The PSK is the one-time 32-byte pairing secret from the QR or paste code.

```
Initialize: h = ck = HASH(protocol name); MixHash(prologue)

-> psk, e, e1                                          # device → server
   psk  : MixKeyAndHash(pairing secret)                # k is set from here on
   e    : MixHash(e.pub); MixKey(e.pub)
   e1   : EncryptAndHash(e1.pub)
   payload: EncryptAndHash(payload)

<- e, ee, ekem1                                        # server → device
   e    : MixHash(e.pub); MixKey(e.pub)
   ee   : MixKey(DH(e, re))
   ekem1: EncryptAndHash(ct); MixKey(kem_output)
   payload: EncryptAndHash(payload)
```

The server rejects message 1 under a wrong secret (its payload tag fails), so a wrong code never
gets a reply. The static keys, device name, per-device PSK, and n4-meet directory key travel
afterwards as transport frames. Message 1 has no DH, so `e1` sits right after `e`. It is still
encrypted because `psk0` has already set `k`.

## Transport

- One Noise transport message per carrier frame (one WebSocket binary message). Frames carry no
  nonce. Each direction has its own CipherState counting from 0, so a replayed, reordered,
  dropped, or reflected frame fails authentication.
- Associated data is empty. A frame is at most 65535 bytes: 65519 of plaintext plus the 16-byte
  tag. Larger payloads are chunked by the gateway.
- Any decryption failure closes the transport for good: no resynchronisation and no retry under
  the same keys.
- **Rekey.** After every `rekeyInterval` messages in a direction (default 2^16), both peers call
  Noise `Rekey()` on that direction's CipherState: `k = ENCRYPT(k, 2^64−1, "", zeros(32))[0..32]`.
  The counter is not reset. Both ends must use the same interval; that is a protocol constant, not
  negotiated.
- Counters stop at 2^53 − 1 rather than 2^64 − 1 so they stay exact JS numbers. That is never
  reached in practice.
- `handshakeHash` is exposed for channel binding.

## Tests

- `src/vectors.test.ts` checks the following:
  - The cacophony vectors (via snow) for `NN`, `NNpsk0`, `IK`, and `IKpsk2` with
    `448_ChaChaPoly_BLAKE2b`, compared byte for byte. These cover every DH, psk, payload, and
    transport code path above.
  - RFC 7748 §6.2 for X448.
  - NIST ACVP ML-KEM-1024 keyGen, encapsulation, decapsulation (including implicit rejection),
    and encapsulation-key checks (`src/fixtures/`).
- `src/noise.test.ts` covers the following:
  - Round trips for both N4 protocols, with exact message sizes.
  - A fixed-randomness wire-format snapshot.
  - Wrong PSK and wrong pairing secret.
  - A forged or unknown static key, a wrong server key, and a wrong prologue.
  - Tampering in every field.
  - Truncation, oversize messages, and turn order.
  - Replay of handshake message 1 and of transport frames.
  - Reordered, dropped, and reflected frames.
  - Rekey lockstep, and failure when rekey intervals disagree.

  The hfs extension has no published vectors for ML-KEM. Its token processing reuses the tested
  `EncryptAndHash` and `MixKey` paths, and the snapshot pins the result.
