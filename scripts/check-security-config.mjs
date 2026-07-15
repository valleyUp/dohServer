import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const devVarsExample = readFileSync(new URL("../.dev.vars.example", import.meta.url), "utf8");
const tokenLine = devVarsExample
  .split(/\r?\n/u)
  .find((line) => line.startsWith("ACCESS_TOKEN="));

if (tokenLine === undefined) {
  throw new Error(".dev.vars.example must declare ACCESS_TOKEN");
}

const exampleToken = tokenLine.slice("ACCESS_TOKEN=".length).trim();
if (tokenPattern.test(exampleToken)) {
  throw new Error("The example ACCESS_TOKEN must not pass production token validation");
}

for (const candidate of [
  ".dev.vars.production",
  ".dev.vars.local",
  ".env.production",
  ".env.local",
]) {
  const result = spawnSync("git", ["check-ignore", "--quiet", "--no-index", "--", candidate]);
  if (result.status !== 0) {
    throw new Error(`${candidate} is not protected by .gitignore`);
  }
}

console.log("Security configuration checks passed");
