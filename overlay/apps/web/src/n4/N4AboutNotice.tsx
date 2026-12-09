import { isN4Build, N4_BRAND, N4_UNOFFICIAL_NOTICE } from "@t3tools/n4-build";

import { SettingsRow } from "~/components/settings/settingsLayout";

/** The unofficial-fork notice N4.md requires on the About screen. */
export function N4AboutNotice() {
  return isN4Build() ? (
    <SettingsRow title={N4_BRAND.displayName} description={N4_UNOFFICIAL_NOTICE} />
  ) : null;
}
