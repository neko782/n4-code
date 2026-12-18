// Shared's markdownLinks.ts, reached through client-runtime, compares mdast nodes against
// "inlineMath", a type that only remark-math's augmentation of mdast adds. Upstream's packages pull
// that augmentation in through other files; this package's program needs it too.
import "@t3tools/shared/markdownMath";
