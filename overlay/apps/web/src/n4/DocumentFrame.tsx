import { webRemoteDeviceId } from "@t3tools/n4-gateway/web";
import { type ComponentProps, useEffect, useRef, useState } from "react";

import { inlineResources } from "./inlineResources";

type FrameProps = ComponentProps<"iframe">;

async function load(url: string, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.blob();
}

/**
 * An iframe for a server's document. In the hosted web app a server's address resolves only through
 * its TLS channel, which a frame's own navigation can't use (a sandboxed frame bypasses the service
 * worker). There the app fetches the document: a PDF is shown from a blob URL, and HTML by
 * n4-frame.html, because a blob or srcdoc page would inherit the app's CSP and run no scripts.
 */
export function DocumentFrame(props: FrameProps) {
  return props.src !== undefined && webRemoteDeviceId(props.src) !== undefined ? (
    <RemoteDocumentFrame {...props} src={props.src} />
  ) : (
    // oxlint-disable-next-line react/iframe-missing-sandbox -- the caller's sandbox is in props
    <iframe {...props} />
  );
}

function RemoteDocumentFrame({ src, onLoad, ...props }: FrameProps & { readonly src: string }) {
  const sandboxed = props.sandbox !== undefined;
  const [shown, setShown] = useState<{ readonly src: string; readonly html?: string }>();
  // The document n4-frame.html was last given.
  const posted = useRef<unknown>(undefined);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the document the frame can't load itself
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const url = new URL(src);
    let blobUrl: string | undefined;
    void (async () => {
      const file = await load(src, signal);
      if (!sandboxed) {
        // Unsandboxed, it has this app's origin, so it must never be read as HTML.
        blobUrl = URL.createObjectURL(new Blob([file], { type: "application/pdf" }));
        return { src: blobUrl + url.hash };
      }
      const html = await inlineResources(await file.text(), src, (part) => load(part, signal));
      // Only the fragment: the signed path would reach this site's host.
      return { src: `/n4-frame.html${url.hash}`, html };
    })().then(
      (next) => {
        if (!signal.aborted) setShown(next);
        else if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
      },
      (cause: unknown) => {
        if (!signal.aborted) console.error("[n4] could not load a document", cause);
      },
    );
    return () => {
      controller.abort();
      if (blobUrl !== undefined) URL.revokeObjectURL(blobUrl);
    };
  }, [src, sandboxed]);
  return (
    // Mounted before the document arrives: callers listen to the frame from its first commit.
    // oxlint-disable-next-line react/iframe-missing-sandbox -- the caller's sandbox is in props
    <iframe
      {...props}
      src={shown?.src}
      onLoad={(event) => {
        // The empty frame loads too.
        if (shown === undefined) return;
        if (shown.html !== undefined && posted.current !== shown) {
          posted.current = shown;
          event.currentTarget.contentWindow?.postMessage(
            { type: "n4-document", html: shown.html },
            "*",
          );
          return;
        }
        onLoad?.(event);
      }}
    />
  );
}
