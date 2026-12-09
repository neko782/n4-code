import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";
import { describe, expect, it } from "vite-plus/test";

import mlkemFixture from "./fixtures/fips203-mlkem1024.json" with { type: "json" };
import noiseFixture from "./fixtures/noise-448.json" with { type: "json" };
import { HandshakeState } from "./handshake.ts";
import type { PatternName } from "./patterns.ts";
import { dh, kemDecapsulate, kemEncapsulate, keyPairFromSecret, NoiseError } from "./primitives.ts";
import { NoiseTransport } from "./transport.ts";

interface NoiseVector {
  readonly protocol_name: string;
  readonly init_prologue: string;
  readonly init_psks?: ReadonlyArray<string>;
  readonly init_static?: string;
  readonly init_ephemeral: string;
  readonly init_remote_static?: string;
  readonly resp_prologue: string;
  readonly resp_psks?: ReadonlyArray<string>;
  readonly resp_static?: string;
  readonly resp_ephemeral: string;
  readonly handshake_hash: string;
  readonly messages: ReadonlyArray<{ readonly payload: string; readonly ciphertext: string }>;
}

const noiseVectors: ReadonlyArray<NoiseVector> = noiseFixture.vectors;
const optionalKeyPair = (hex?: string) => (hex ? keyPairFromSecret(hexToBytes(hex)) : undefined);
const optionalBytes = (hex?: string) => (hex ? hexToBytes(hex) : undefined);

describe("Noise test vectors (cacophony, 448/ChaChaPoly/BLAKE2b)", () => {
  it.each(noiseVectors.map((vector) => [vector.protocol_name, vector] as const))(
    "%s",
    (_name, vector) => {
      const pattern = vector.protocol_name.split("_")[1] as PatternName;
      const initiator = new HandshakeState({
        pattern,
        initiator: true,
        prologue: hexToBytes(vector.init_prologue),
        staticKeyPair: optionalKeyPair(vector.init_static),
        remoteStaticKey: optionalBytes(vector.init_remote_static),
        psk: optionalBytes(vector.init_psks?.[0]),
        ephemeralKeyPair: optionalKeyPair(vector.init_ephemeral),
      });
      const responder = new HandshakeState({
        pattern,
        initiator: false,
        prologue: hexToBytes(vector.resp_prologue),
        staticKeyPair: optionalKeyPair(vector.resp_static),
        psk: optionalBytes(vector.resp_psks?.[0]),
        ephemeralKeyPair: optionalKeyPair(vector.resp_ephemeral),
      });

      const [first, second, ...transportMessages] = vector.messages;
      if (!first || !second) throw new Error("vector needs two handshake messages");
      const message1 = initiator.writeMessage(hexToBytes(first.payload));
      expect(bytesToHex(message1)).toBe(first.ciphertext);
      expect(bytesToHex(responder.readMessage(message1))).toBe(first.payload);
      const message2 = responder.writeMessage(hexToBytes(second.payload));
      expect(bytesToHex(message2)).toBe(second.ciphertext);
      expect(bytesToHex(initiator.readMessage(message2))).toBe(second.payload);

      const initiatorTransport = new NoiseTransport(initiator.split());
      const responderTransport = new NoiseTransport(responder.split());
      expect(bytesToHex(initiatorTransport.handshakeHash)).toBe(vector.handshake_hash);
      expect(bytesToHex(responderTransport.handshakeHash)).toBe(vector.handshake_hash);

      transportMessages.forEach((message, index) => {
        const [sender, receiver] =
          index % 2 === 0
            ? [initiatorTransport, responderTransport]
            : [responderTransport, initiatorTransport];
        const ciphertext = sender.encrypt(hexToBytes(message.payload));
        expect(bytesToHex(ciphertext)).toBe(message.ciphertext);
        expect(bytesToHex(receiver.decrypt(ciphertext))).toBe(message.payload);
      });
    },
  );
});

describe("X448 (RFC 7748 §6.2)", () => {
  it("derives the published public keys and shared secret", () => {
    const alice = keyPairFromSecret(
      hexToBytes(
        "9a8f4925d1519f5775cf46b04b5800d4ee9ee8bae8bc5565d498c28dd9c9baf574a9419744897391006382a6f127ab1d9ac2d8c0a598726b",
      ),
    );
    const bob = keyPairFromSecret(
      hexToBytes(
        "1c306a7ac2a0e2e0990b294470cba339e6453772b075811d8fad0d1d6927c120bb5ee8972b0d3e21374c9c921b09d1b0366f10b65173992d",
      ),
    );
    expect(bytesToHex(alice.publicKey)).toBe(
      "9b08f7cc31b7e3e67d22d5aea121074a273bd2b83de09c63faa73d2c22c5d9bbc836647241d953d40c5b12da88120d53177f80e532c41fa0",
    );
    expect(bytesToHex(bob.publicKey)).toBe(
      "3eb7a829b0cd20f5bcfc0b599b6feccf6da4627107bdb0d4f345b43027d8b972fc3e34fb4232a13ca706dcb57aec3dae07bdc1c67bf33609",
    );
    const shared =
      "07fff4181ac6cc95ec1c16a94a0f74d12da232ce40a77552281d282bb60c0b56fd2464c335543936521c24403085d59a449a5037514a879d";
    expect(bytesToHex(dh(alice, bob.publicKey))).toBe(shared);
    expect(bytesToHex(dh(bob, alice.publicKey))).toBe(shared);
  });

  it("rejects a low-order peer key", () => {
    expect(() => dh(keyPairFromSecret(new Uint8Array(56).fill(7)), new Uint8Array(56))).toThrow(
      NoiseError,
    );
  });
});

describe("ML-KEM-1024 (FIPS 203 ACVP vectors)", () => {
  it.each(mlkemFixture.keyGen.map((test) => [test.tcId, test] as const))(
    "keyGen tcId %i",
    (_id, test) => {
      const { publicKey, secretKey } = ml_kem1024.keygen(hexToBytes(test.d + test.z));
      expect(bytesToHex(sha256(publicKey))).toBe(test.ekSha256);
      expect(bytesToHex(sha256(secretKey))).toBe(test.dkSha256);
    },
  );

  it.each(mlkemFixture.encapsulation.map((test) => [test.tcId, test] as const))(
    "encapsulation tcId %i",
    (_id, test) => {
      const { cipherText, sharedSecret } = kemEncapsulate(hexToBytes(test.ek), () =>
        hexToBytes(test.m),
      );
      expect(bytesToHex(sha256(cipherText))).toBe(test.cSha256);
      expect(bytesToHex(sharedSecret)).toBe(test.k.toLowerCase());
    },
  );

  it.each(mlkemFixture.decapsulation.map((test) => [test.tcId, test] as const))(
    "decapsulation tcId %i (including implicit rejection)",
    (_id, test) => {
      expect(bytesToHex(kemDecapsulate(hexToBytes(test.c), hexToBytes(test.dk)))).toBe(
        test.k.toLowerCase(),
      );
    },
  );

  it.each(mlkemFixture.invalidEncapsulationKeys.map((test) => [test.tcId, test] as const))(
    "rejects invalid encapsulation key tcId %i",
    (_id, test) => {
      expect(() => kemEncapsulate(hexToBytes(test.ek))).toThrow(NoiseError);
    },
  );
});
