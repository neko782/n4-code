import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { DESKTOP_DOWNLOAD_URL } from "~/branding";

import { AddN4ServerFields } from "./AddN4ServerFields";

function Step(props: { readonly number: number; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="w-2 shrink-0 text-muted-foreground">{props.number}</span>
      <div className="min-w-0 flex-1">{props.children}</div>
    </li>
  );
}

/** The empty web app's steps: make a code on the computer, then spend it here. */
export function N4PairingSteps() {
  const gt = useGT();
  return (
    <>
      <Step number={1}>
        <p>
          <T>
            In N4 Code on your computer, open Settings → Sharing & access, turn on remote access and
            choose Pair a device.
          </T>
        </p>
        <a
          className="mt-2 inline-block text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          href={DESKTOP_DOWNLOAD_URL}
          target="_blank"
          rel="noreferrer noopener"
        >
          <T>Or download the desktop app</T>
        </a>
      </Step>
      <Step number={2}>
        {/* The new environment replaces this whole screen. */}
        <AddN4ServerFields addLabel={gt`Pair this browser`} onPaired={() => undefined} />
      </Step>
    </>
  );
}
