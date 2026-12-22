import { requireOptionalNativeModule } from "expo";
import { getMessages, msg } from "gt-react-native";

/** modules/n4-background; Android only. */
const native = requireOptionalNativeModule<{
  readonly hold: (title: string, channelName: string) => void;
  readonly release: () => void;
}>("N4Background");

let away = false;

/**
 * Keeps the app's network for about 3 minutes after it leaves the screen, so coming back finds the
 * connection open. Android otherwise destroys a background app's sockets within seconds.
 */
export async function holdConnection(): Promise<void> {
  if (native === null) return;
  away = true;
  const m = await getMessages();
  // Back already, while the catalog loaded.
  if (!away) return;
  native.hold(m(msg("Staying connected for a few minutes")), m(msg("Background connection")));
}

export function releaseConnection(): void {
  away = false;
  native?.release();
}
