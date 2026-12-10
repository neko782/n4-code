// Spawned by electron.test.ts as Electron-as-Node (the desktop backend) or as Electron's main process.
import { runHarness } from "./electron.harness.ts";

if (process.env.ELECTRON_RUN_AS_NODE) {
  runHarness().then((line) => process.stdout.write(`${line}\n`));
} else {
  import("electron").then(({ app }) => {
    app.whenReady().then(async () => {
      process.stdout.write(`${await runHarness()}\n`);
      app.quit();
    });
  });
}
