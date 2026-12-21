import { expect, it } from "vite-plus/test";

import { browserDeviceName } from "./webApp";

it("names a browser for the server's device list", () => {
  const chrome = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  expect(browserDeviceName(`Mozilla/5.0 (X11; Linux x86_64) ${chrome}`)).toBe("Chrome on Linux");
  expect(browserDeviceName(`Mozilla/5.0 (Windows NT 10.0) ${chrome} Edg/140.0`)).toBe(
    "Edge on Windows",
  );
  expect(
    browserDeviceName(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1",
    ),
  ).toBe("Safari on iPhone");
  expect(browserDeviceName("curl")).toBe("Browser");
});
