import { isN4Build, N4_UNOFFICIAL_NOTICE } from "@t3tools/n4-build";

import { AppText as Text } from "../components/ui/AppText";
import { N4UpdatesSection } from "./N4UpdatesSection";

/** N4's update controls and the unofficial-fork notice N4.md requires on the About screen. */
export function N4AboutNotice() {
  return isN4Build() ? (
    <>
      <N4UpdatesSection />
      <Text className="px-1 text-sm text-foreground-muted">{N4_UNOFFICIAL_NOTICE}</Text>
    </>
  ) : null;
}
