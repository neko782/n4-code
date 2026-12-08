const { withEntitlementsPlist } = require("expo/config-plugins");

// N4 builds have no relay push or Clerk sign-in, and sideloaded builds cannot sign these.
module.exports = function withoutIosPushEntitlements(config) {
  return withEntitlementsPlist(config, (modConfig) => {
    delete modConfig.modResults["aps-environment"];
    delete modConfig.modResults["com.apple.developer.applesignin"];
    return modConfig;
  });
};
