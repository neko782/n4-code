import { createN4EnvironmentAtoms } from "@t3tools/n4-client";

import { connectionAtomRuntime } from "../connection/runtime";
import { authEnvironment } from "../state/auth";

export const n4Environment = createN4EnvironmentAtoms(connectionAtomRuntime, {
  refreshOn: (environmentId) => authEnvironment.accessChanges({ environmentId, input: null }),
});
