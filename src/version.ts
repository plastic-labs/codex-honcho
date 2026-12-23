import pkg from "../package.json" with { type: "json" };

// Stamped into package.json by the release workflow; the bundle carries it.
export const PLUGIN_VERSION: string = pkg.version;
