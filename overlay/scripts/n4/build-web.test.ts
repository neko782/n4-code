import { expect, it } from "vite-plus/test";

import { contentSecurityPolicy, withContentSecurityPolicy } from "./build-web.ts";

const html =
  '<html><head><meta charset="UTF-8" /><script>go()</script><script src="/a.js"></script>';

it("allows the page's inline scripts by hash and no others", () => {
  const policy = contentSecurityPolicy(html);
  expect(policy.match(/'sha256-[^']+'/g)).toEqual([
    "'sha256-5KYv+PUboo5h+0+YAtGRPbwv5d/QxzHslP4YGnUaxRw='",
  ]);
  expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
});

it("puts the policy before any script", () => {
  const patched = withContentSecurityPolicy(html);
  expect(patched.indexOf("Content-Security-Policy")).toBeLessThan(patched.indexOf("<script"));
  expect(() => withContentSecurityPolicy("<html>")).toThrow(/charset/);
});
