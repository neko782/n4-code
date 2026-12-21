import { msg, type M } from "gt-react-native";

/**
 * A standalone phrase: "just now", "5m ago", "3h ago", "2d ago"; "" for an unparseable date.
 * Upstream moved its own to `@t3tools/client-runtime/relative-time` after the stable pin. Use that
 * instead of this file once stable has it.
 */
export function n4RelativeTime(isoDate: string, resolve: M, nowMs: number = Date.now()): string {
  const timestamp = Date.parse(isoDate);
  if (Number.isNaN(timestamp)) return "";
  const minutes = Math.floor(Math.max(0, nowMs - timestamp) / 60_000);
  if (minutes < 1) return resolve(msg("just now"));
  if (minutes < 60) return resolve(msg`${{ count: minutes }}m ago`);
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg`${{ count: hours }}h ago`);
  return resolve(msg`${{ count: Math.floor(hours / 24) }}d ago`);
}
