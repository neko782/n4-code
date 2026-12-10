// Imported by index.ts before upstream's startup: N4 servers are reached through loopback proxies that
// should listen before saved environments dial, and nothing here may load the UI.
import { isN4Build } from "@t3tools/n4-build";

import {
  disposeOnFoundationReplace,
  type FoundationHotModule,
} from "../lib/foundation-fast-refresh";
import { installN4Proxies } from "./remotes";

declare const module: { readonly hot?: FoundationHotModule } | undefined;

if (isN4Build()) {
  disposeOnFoundationReplace(
    typeof module === "undefined" ? undefined : module.hot,
    installN4Proxies(),
  );
}
