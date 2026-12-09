import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { describe, expect, it } from "vite-plus/test";

import { HandshakeState } from "./handshake.ts";
import {
  DHLEN,
  generateKeyPair,
  KEM_CIPHERTEXT_LEN,
  KEM_PUBLIC_KEY_LEN,
  NoiseError,
  TAGLEN,
  type KeyPair,
  type RandomBytes,
} from "./primitives.ts";
import { NoiseTransport } from "./transport.ts";

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);
const prologue = bytes("n4code test");

function seededRandom(seed: string): RandomBytes {
  let counter = 0;
  return (length) => blake2b(bytes(`${seed}/${counter++}`), { dkLen: length });
}

function flipByte(message: Uint8Array, index: number): Uint8Array {
  const copy = message.slice();
  copy[index] = (copy[index] ?? 0) ^ 0x01;
  return copy;
}

interface SessionSetup {
  readonly server: KeyPair;
  readonly device: KeyPair;
  readonly psk: Uint8Array;
}

function setup(seed = "setup"): SessionSetup {
  const random = seededRandom(seed);
  return { server: generateKeyPair(random), device: generateKeyPair(random), psk: random(32) };
}

function sessionInitiator(
  { server, device, psk }: SessionSetup,
  random?: RandomBytes,
): HandshakeState {
  return new HandshakeState({
    pattern: "IKhfs+psk2",
    initiator: true,
    prologue,
    staticKeyPair: device,
    remoteStaticKey: server.publicKey,
    psk,
    random,
  });
}

function sessionResponder({ server }: SessionSetup, random?: RandomBytes): HandshakeState {
  return new HandshakeState({
    pattern: "IKhfs+psk2",
    initiator: false,
    prologue,
    staticKeyPair: server,
    random,
  });
}

function completeSession(keys: SessionSetup) {
  const initiator = sessionInitiator(keys);
  const responder = sessionResponder(keys);
  const message1 = initiator.writeMessage();
  responder.readMessage(message1);
  responder.setPsk(keys.psk);
  const message2 = responder.writeMessage();
  initiator.readMessage(message2);
  return {
    message1,
    message2,
    initiator: new NoiseTransport(initiator.split()),
    responder: new NoiseTransport(responder.split()),
  };
}

describe("IKhfs+psk2 session handshake", () => {
  it("authenticates both sides and agrees on keys", () => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    const responder = sessionResponder(keys);
    expect(initiator.protocolName).toBe("Noise_IKhfs+psk2_448+MLKEM1024_ChaChaPoly_BLAKE2b");

    const message1 = initiator.writeMessage(bytes("hello"));
    expect(message1.length).toBe(DHLEN + KEM_PUBLIC_KEY_LEN + TAGLEN + DHLEN + TAGLEN + 5 + TAGLEN);
    expect(bytesToHex(message1)).not.toContain(bytesToHex(keys.device.publicKey));
    expect(responder.readMessage(message1)).toEqual(bytes("hello"));
    expect(responder.remoteStaticKey).toEqual(keys.device.publicKey);
    responder.setPsk(keys.psk);

    const message2 = responder.writeMessage(bytes("welcome"));
    expect(message2.length).toBe(DHLEN + KEM_CIPHERTEXT_LEN + TAGLEN + 7 + TAGLEN);
    expect(initiator.readMessage(message2)).toEqual(bytes("welcome"));

    const device = new NoiseTransport(initiator.split());
    const server = new NoiseTransport(responder.split());
    expect(device.handshakeHash).toEqual(server.handshakeHash);
    expect(server.remoteStaticKey).toEqual(keys.device.publicKey);
    expect(server.decrypt(device.encrypt(bytes("ping")))).toEqual(bytes("ping"));
    expect(device.decrypt(server.encrypt(bytes("pong")))).toEqual(bytes("pong"));
  });

  it("keeps a fixed wire format for fixed randomness", () => {
    const keys = setup("wire-format");
    const initiator = sessionInitiator(keys, seededRandom("initiator"));
    const responder = sessionResponder(keys, seededRandom("responder"));
    responder.readMessage(initiator.writeMessage(bytes("m1")));
    responder.setPsk(keys.psk);
    initiator.readMessage(responder.writeMessage(bytes("m2")));
    expect(bytesToHex(initiator.handshakeHash)).toMatchInlineSnapshot(
      `"55afead5ed0198104136f3d42b20e915c72594486d23e717922b31d2ca2626f373fea9f37f429d8a0b2942a1cffeca5d146d71eaa23583df03863130eaf1be03"`,
    );
  });

  it("fails when the PSKs differ, and the handshake stays failed", () => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    const responder = sessionResponder(keys);
    responder.readMessage(initiator.writeMessage());
    responder.setPsk(new Uint8Array(32).fill(9));
    const message2 = responder.writeMessage();
    expect(() => initiator.readMessage(message2)).toThrow(NoiseError);
    expect(() => initiator.split()).toThrow(NoiseError);
    expect(() => initiator.readMessage(message2)).toThrow(/already failed/);
  });

  it("needs the PSK before answering", () => {
    const keys = setup();
    const responder = sessionResponder(keys);
    responder.readMessage(sessionInitiator(keys).writeMessage());
    expect(() => responder.writeMessage()).toThrow(/PSK not set/);
  });

  it("rejects an initiator that claims a static key it does not hold", () => {
    const keys = setup();
    const forged = { publicKey: keys.device.publicKey, secretKey: generateKeyPair().secretKey };
    const initiator = sessionInitiator({ ...keys, device: forged });
    expect(() => sessionResponder(keys).readMessage(initiator.writeMessage())).toThrow(NoiseError);
  });

  it("rejects an initiator that targets a different server key", () => {
    const keys = setup();
    const initiator = sessionInitiator({ ...keys, server: generateKeyPair() });
    expect(() => sessionResponder(keys).readMessage(initiator.writeMessage())).toThrow(NoiseError);
  });

  it("rejects a different prologue", () => {
    const keys = setup();
    const responder = new HandshakeState({
      pattern: "IKhfs+psk2",
      initiator: false,
      prologue: bytes("other"),
      staticKeyPair: keys.server,
    });
    expect(() => responder.readMessage(sessionInitiator(keys).writeMessage())).toThrow(NoiseError);
  });

  it.each([
    ["ephemeral", 0],
    ["KEM public key", DHLEN + 10],
    ["static key", DHLEN + KEM_PUBLIC_KEY_LEN + TAGLEN + 3],
    ["payload tag", -1],
  ])("rejects message 1 with a tampered %s", (_part, offset) => {
    const keys = setup();
    const message1 = sessionInitiator(keys).writeMessage();
    const index = offset < 0 ? message1.length + offset : offset;
    expect(() => sessionResponder(keys).readMessage(flipByte(message1, index))).toThrow(NoiseError);
  });

  it.each([
    ["ephemeral", 0],
    ["KEM ciphertext", DHLEN + 100],
    ["payload tag", -1],
  ])("rejects message 2 with a tampered %s", (_part, offset) => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    const responder = sessionResponder(keys);
    responder.readMessage(initiator.writeMessage());
    responder.setPsk(keys.psk);
    const message2 = responder.writeMessage();
    const index = offset < 0 ? message2.length + offset : offset;
    expect(() => initiator.readMessage(flipByte(message2, index))).toThrow(NoiseError);
  });

  it("rejects truncated and oversized handshake messages", () => {
    const keys = setup();
    const message1 = sessionInitiator(keys).writeMessage();
    expect(() => sessionResponder(keys).readMessage(message1.subarray(0, 100))).toThrow(
      /too short/,
    );
    expect(() => sessionResponder(keys).readMessage(new Uint8Array(65536))).toThrow(/too long/);
  });

  it("enforces turn order", () => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    expect(() => initiator.readMessage(new Uint8Array(64))).toThrow(/turn/);
    expect(() => sessionResponder(keys).writeMessage()).toThrow(/turn/);
  });

  it("a replayed message 1 yields a session the original initiator cannot use", () => {
    const keys = setup();
    const original = completeSession(keys);
    const replayed = sessionResponder(keys);
    replayed.readMessage(original.message1);
    replayed.setPsk(keys.psk);
    replayed.writeMessage();
    const replayedTransport = new NoiseTransport(replayed.split());
    expect(() => replayedTransport.decrypt(original.initiator.encrypt(bytes("x")))).toThrow(
      NoiseError,
    );
  });
});

describe("NNhfs+psk0 pairing handshake", () => {
  const pairing = (initiatorSecret: Uint8Array, responderSecret: Uint8Array) => ({
    initiator: new HandshakeState({
      pattern: "NNhfs+psk0",
      initiator: true,
      prologue,
      psk: initiatorSecret,
    }),
    responder: new HandshakeState({
      pattern: "NNhfs+psk0",
      initiator: false,
      prologue,
      psk: responderSecret,
    }),
  });

  it("completes with the shared pairing secret", () => {
    const secret = new Uint8Array(32).fill(4);
    const { initiator, responder } = pairing(secret, secret);
    expect(initiator.protocolName).toBe("Noise_NNhfs+psk0_448+MLKEM1024_ChaChaPoly_BLAKE2b");
    expect(responder.readMessage(initiator.writeMessage(bytes("device")))).toEqual(bytes("device"));
    expect(initiator.readMessage(responder.writeMessage(bytes("server")))).toEqual(bytes("server"));
    const device = new NoiseTransport(initiator.split());
    const server = new NoiseTransport(responder.split());
    expect(server.decrypt(device.encrypt(bytes("static key")))).toEqual(bytes("static key"));
  });

  it("rejects the first message under a wrong pairing secret", () => {
    const { initiator, responder } = pairing(
      new Uint8Array(32).fill(4),
      new Uint8Array(32).fill(5),
    );
    expect(() => responder.readMessage(initiator.writeMessage())).toThrow(NoiseError);
  });
});

describe("transport", () => {
  it("rejects a replayed frame and stays closed", () => {
    const { initiator, responder } = completeSession(setup());
    const frame = initiator.encrypt(bytes("once"));
    responder.decrypt(frame);
    expect(() => responder.decrypt(frame)).toThrow(NoiseError);
    expect(responder.isClosed).toBe(true);
    expect(() => responder.decrypt(initiator.encrypt(bytes("next")))).toThrow(/closed/);
  });

  it("rejects reordered, dropped, tampered, and reflected frames", () => {
    const reordered = completeSession(setup());
    reordered.initiator.encrypt(bytes("first"));
    expect(() => reordered.responder.decrypt(reordered.initiator.encrypt(bytes("second")))).toThrow(
      NoiseError,
    );

    const tampered = completeSession(setup());
    expect(() =>
      tampered.responder.decrypt(flipByte(tampered.initiator.encrypt(bytes("data")), 0)),
    ).toThrow(NoiseError);

    const reflected = completeSession(setup());
    expect(() => reflected.initiator.decrypt(reflected.initiator.encrypt(bytes("me")))).toThrow(
      NoiseError,
    );
  });

  it("rekeys both directions in lockstep", () => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    const responder = sessionResponder(keys);
    responder.readMessage(initiator.writeMessage());
    responder.setPsk(keys.psk);
    initiator.readMessage(responder.writeMessage());
    const device = new NoiseTransport(initiator.split(), { rekeyInterval: 3 });
    const server = new NoiseTransport(responder.split(), { rekeyInterval: 3 });
    const frames: string[] = [];
    for (let index = 0; index < 10; index++) {
      const frame = device.encrypt(bytes(`frame ${index}`));
      frames.push(bytesToHex(frame));
      expect(server.decrypt(frame)).toEqual(bytes(`frame ${index}`));
      expect(device.decrypt(server.encrypt(bytes(`reply ${index}`)))).toEqual(
        bytes(`reply ${index}`),
      );
    }
    expect(new Set(frames).size).toBe(frames.length);
  });

  it("fails once the peers disagree on the rekey interval", () => {
    const keys = setup();
    const initiator = sessionInitiator(keys);
    const responder = sessionResponder(keys);
    responder.readMessage(initiator.writeMessage());
    responder.setPsk(keys.psk);
    initiator.readMessage(responder.writeMessage());
    const device = new NoiseTransport(initiator.split(), { rekeyInterval: 2 });
    const server = new NoiseTransport(responder.split(), { rekeyInterval: 4 });
    server.decrypt(device.encrypt(bytes("1")));
    server.decrypt(device.encrypt(bytes("2")));
    expect(() => server.decrypt(device.encrypt(bytes("3")))).toThrow(NoiseError);
  });

  it("refuses frames over the Noise message limit", () => {
    const { initiator } = completeSession(setup());
    expect(() => initiator.encrypt(new Uint8Array(65535 - 16 + 1))).toThrow(/too long/);
    expect(initiator.encrypt(new Uint8Array(65535 - 16)).length).toBe(65535);
  });
});
