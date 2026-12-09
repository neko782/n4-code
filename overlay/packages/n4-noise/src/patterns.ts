export type Token = "e" | "s" | "ee" | "es" | "se" | "ss" | "psk" | "e1" | "ekem1";

export interface HandshakePattern {
  readonly name: string;
  readonly hfs: boolean;
  readonly responderPreMessage: ReadonlyArray<"s">;
  // Messages alternate initiator → responder → initiator…, starting with the initiator.
  readonly messages: ReadonlyArray<ReadonlyArray<Token>>;
}

export const PATTERNS = {
  NN: { name: "NN", hfs: false, responderPreMessage: [], messages: [["e"], ["e", "ee"]] },
  NNpsk0: {
    name: "NNpsk0",
    hfs: false,
    responderPreMessage: [],
    messages: [
      ["psk", "e"],
      ["e", "ee"],
    ],
  },
  IK: {
    name: "IK",
    hfs: false,
    responderPreMessage: ["s"],
    messages: [
      ["e", "es", "s", "ss"],
      ["e", "ee", "se"],
    ],
  },
  IKpsk2: {
    name: "IKpsk2",
    hfs: false,
    responderPreMessage: ["s"],
    messages: [
      ["e", "es", "s", "ss"],
      ["e", "ee", "se", "psk"],
    ],
  },
  "IKhfs+psk2": {
    name: "IKhfs+psk2",
    hfs: true,
    responderPreMessage: ["s"],
    messages: [
      ["e", "es", "e1", "s", "ss"],
      ["e", "ee", "ekem1", "se", "psk"],
    ],
  },
  "NNhfs+psk0": {
    name: "NNhfs+psk0",
    hfs: true,
    responderPreMessage: [],
    messages: [
      ["psk", "e", "e1"],
      ["e", "ee", "ekem1"],
    ],
  },
} as const satisfies Record<string, HandshakePattern>;

export type PatternName = keyof typeof PATTERNS;

export function protocolName(pattern: HandshakePattern): string {
  const dh = pattern.hfs ? "448+MLKEM1024" : "448";
  return `Noise_${pattern.name}_${dh}_ChaChaPoly_BLAKE2b`;
}

export function hasPsk(pattern: HandshakePattern): boolean {
  return pattern.messages.some((message) => message.includes("psk"));
}
