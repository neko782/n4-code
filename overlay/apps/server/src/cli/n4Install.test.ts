import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { afterEach, beforeEach, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import { installCli } from "./install.ts";

const VERSION = packageJson.version;

beforeEach(() => void vi.stubEnv("N4_BUILD", "1"));
afterEach(() => void vi.unstubAllEnvs());

const setup = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "n4-install-" }));
  const source = path.join(root, "Downloads", folder);
  yield* fs.makeDirectory(path.join(source, "client"), { recursive: true });
  yield* fs.writeFileString(path.join(source, "t3"), "binary", { mode: 0o755 });
  yield* fs.writeFileString(path.join(source, "client/index.html"), "page");
  const install = installCli().pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.HomeDirectory, root),
    Effect.provideService(HostProcess.IsExecutable, true),
    Effect.provideService(HostProcess.ExecutablePath, path.join(source, "t3")),
    Effect.provideService(HostProcess.Environment, {
      PATH: "/usr/bin",
      T3CODE_HOME: path.join(root, "data"),
    }),
  );
  return {
    install,
    source,
    versions: path.join(root, "data/runtime/versions"),
    link: path.join(root, ".local/bin/t3"),
  };
});

it.layer(NodeServices.layer)("n4 install", (it) => {
  it.effect("copies an unpacked release into place and points the command at the copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { install, source, versions, link } = yield* setup(`n4-${VERSION}-linux-x64`);
      // Left by an interrupted install: no completion marker.
      yield* fs.makeDirectory(path.join(versions, VERSION, "stale"), { recursive: true });

      yield* install;
      const copy = path.join(versions, VERSION);
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(path.join(copy, "t3")));
      assert.equal(yield* fs.readFileString(path.join(copy, "client/index.html")), "page");
      assert.equal((yield* fs.stat(path.join(copy, "t3"))).mode & 0o777, 0o755);
      assert.equal(yield* fs.readFileString(path.join(copy, ".install-complete")), `${VERSION}\n`);
      assert.isFalse(yield* fs.exists(path.join(copy, "stale")));
      assert.deepEqual(yield* fs.readDirectory(versions), [VERSION]);
      assert.isTrue(yield* fs.exists(path.join(source, "t3")));

      // A complete copy, which the service may be running, is kept as it is.
      yield* fs.writeFileString(path.join(copy, "client/index.html"), "kept");
      yield* install;
      assert.equal(yield* fs.readFileString(path.join(copy, "client/index.html")), "kept");
    }),
  );

  it.effect("refuses a folder that is not the release's own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { install, versions } = yield* setup("things");
      yield* Effect.flip(install);
      assert.isFalse(yield* fs.exists(versions));
    }),
  );
});
