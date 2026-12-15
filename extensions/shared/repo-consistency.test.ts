import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG as antiLoop } from "../anti-loop/config";
import { DEFAULT_CONFIG as autopilot } from "../autopilot/config";
import { DEFAULT_CONFIG as browser } from "../browser-console/config";
import { DEFAULT_CONFIG as expand } from "../expand/config";
import { DEFAULT_CONFIG as guard } from "../guard/config";
import { DEFAULT_CONFIG as plan } from "../plan/config";
import { DEFAULT_CONFIG as polish } from "../polish/config";
import { DEFAULT_CONFIG as release } from "../release/config";
import { DEFAULT_CONFIG as research } from "../research/config";
import { DEFAULT_CONFIG as scenarios } from "../scenarios/config";
import { DEFAULT_CONFIG as verify } from "../verify/config";
import { DEFAULT_CONFIG as vision } from "./vision-relay";
import { DEFAULT_VIDEO_CONFIG as video } from "./video";
import { renderScaffoldContent } from "../scenarios/scaffold-content";

/**
 * Things that drift apart silently: an example config naming a setting its extension never
 * reads, a tool script that lists some of the extensions, a starter spec that cannot pass.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");

describe("example configs", () => {
  // Settings an extension reads that have no default (optional), per example file.
  const examples: Record<string, { defaults: object; optional?: string[] }> = {
    "anti-loop": { defaults: antiLoop },
    autopilot: { defaults: autopilot },
    "browser-console": { defaults: browser, optional: ["launchUrl", "browserExecutable", "debugUserDataDir"] },
    expand: { defaults: expand },
    guard: { defaults: guard },
    plan: { defaults: plan },
    polish: { defaults: polish },
    release: { defaults: release, optional: ["signing", "flutterCommand"] },
    research: { defaults: research, optional: ["apiKey"] },
    scenarios: { defaults: scenarios },
    verify: { defaults: verify },
    vision: { defaults: vision },
    video: { defaults: video },
  };

  for (const [name, { defaults, optional = [] }] of Object.entries(examples)) {
    it(`${name}.config.example.json names only settings its extension reads`, () => {
      const example = JSON.parse(read(`${name}.config.example.json`)) as Record<string, unknown>;
      const known = new Set([...Object.keys(defaults), ...optional]);
      const unknown = Object.keys(example).filter((k) => !k.startsWith("_") && !known.has(k));
      assert.deepEqual(unknown, [], `not read by ${name}: ${unknown.join(", ")}`);
    });
  }
});

describe("the prompt-size script", () => {
  it("loads every extension package.json lists", () => {
    const listed = (JSON.parse(read("package.json")) as { pi: { extensions: string[] } }).pi.extensions.map((e) => e.replace("./extensions/", ""));
    const script = read("test/measure-prompt.ts");
    const missing = listed.filter((name) => !script.includes(`"../extensions/${name}/index"`));
    assert.deepEqual(missing, []);
  });
});

describe("starter specs", () => {
  it("assert on one element: a locator matching two (canvas and body) fails on every canvas page", () => {
    for (const template of ["symptom-repro", "visual-before-after"] as const) {
      const spec = renderScaffoldContent({ template, id: "x", title: "x", steps: "x" });
      assert.doesNotMatch(spec, /locator\(\s*["'][^"']*,[^"']*["']\s*\)\)\.toBeVisible/);
    }
    assert.doesNotMatch(read("templates/scenarios/example-symptom-repro.spec.ts"), /locator\(\s*["'][^"']*,[^"']*["']\s*\)\)\.toBeVisible/);
  });

  it("api specs are named *.test.py, which pytest only imports in importlib mode", () => {
    assert.match(scenarios.api.command, /--import-mode=importlib/);
    assert.match(JSON.parse(read("scenarios.config.example.json")).api.command, /--import-mode=importlib/);
  });
});

describe("installer", () => {
  it("is plain ASCII: Windows PowerShell 5 reads a script without a byte-order mark as ANSI", () => {
    for (const file of ["scripts/pi-client-install-lib.ps1", "install-on-client.ps1", "install-on-client.bat"]) {
      const bad = [...read(file)].filter((c) => c.charCodeAt(0) > 127);
      assert.deepEqual(bad, [], file);
    }
  });
});
