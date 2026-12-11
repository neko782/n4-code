import { isN4Build, N4_BRAND } from "@t3tools/n4-build";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { pinnedRuntimePaths } from "../cloud/pinnedRuntime.ts";
import { resolveBaseDir } from "../os-jank.ts";

export class N4InstallCopyError extends Schema.TaggedError<N4InstallCopyError>()(
  "N4InstallCopyError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not copy this release into the N4 Code data directory.";
  }
}

/**
 * N4 has no install script to unpack a release into `<home>/runtime/versions/<version>`, so
 * `n4 install` run from an unpacked release archive copies that folder there first. Keeps
 * `runtime` when it is already in place, outside N4 builds, and for any other executable.
 */
export const n4InstalledRuntime = Effect.fn("cli.install.n4InstalledRuntime")(
  function* <A>(runtime: Option.Option<A>) {
    if (Option.isSome(runtime) || !isN4Build() || !(yield* HostProcess.IsExecutable))
      return runtime;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const version = packageJson.version;
    const source = path.dirname(yield* fs.realPath(yield* HostProcess.ExecutablePath));
    // The whole folder is copied, so it must be the archive's own, never one that holds other files.
    if (!path.basename(source).startsWith(`${N4_BRAND.cliName}-${version}-`)) return runtime;

    const baseDir = yield* resolveBaseDir((yield* HostProcess.Environment).T3CODE_HOME);
    const target = pinnedRuntimePaths(path, baseDir, version, yield* HostProcess.Platform);
    const versionsDir = path.dirname(target.versionDir);
    const installed = Option.some({
      executable: target.entryPath,
      versionsDir,
      runtimeDir: path.dirname(versionsDir),
    });
    const isComplete = Effect.all([
      fs.exists(target.entryPath),
      fs.readFileString(target.sentinelPath).pipe(Effect.orElseSucceed(() => "")),
    ]).pipe(Effect.map(([entry, sentinel]) => entry && sentinel.trim() === version));
    if (yield* isComplete) return installed;

    yield* fs.makeDirectory(versionsDir, { recursive: true });
    // Staged and renamed, so an interrupted copy is never taken for an install.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const staging = path.join(
          yield* fs.makeTempDirectoryScoped({ directory: versionsDir, prefix: ".staging-" }),
          version,
        );
        yield* fs.copy(source, staging);
        yield* fs.writeFileString(path.join(staging, ".install-complete"), `${version}\n`);
        yield* fs.remove(target.versionDir, { recursive: true, force: true });
        yield* (
          fs
            .rename(staging, target.versionDir)
            // Another install may have published the same version first.
            .pipe(
              Effect.catch((cause) =>
                isComplete.pipe(
                  Effect.flatMap((done) => (done ? Effect.void : Effect.fail(cause))),
                ),
              ),
            )
        );
      }),
    );
    return installed;
  },
  Effect.mapError((cause) => new N4InstallCopyError({ cause })),
);
