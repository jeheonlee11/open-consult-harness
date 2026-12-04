// The harness must load its data files from a checkout whose path has a space in it
// (e.g. ~/Documents/Claude Code/...), with no CATALOG_PATH or LABELS_DIR set.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

test("catalog and labels load from a path with a space, without env overrides", () => {
  const root = join(mkdtempSync(join(tmpdir(), "harness-")), "Claude Code", "repo");
  try {
    mkdirSync(join(root, "submissions/jeheon"), { recursive: true });
    cpSync(join(repo, "submissions/jeheon/harness/src"), join(root, "submissions/jeheon/harness/src"), { recursive: true });
    cpSync(join(repo, "arena/catalog.json"), join(root, "arena/catalog.json"));
    cpSync(join(repo, "arena/labels"), join(root, "arena/labels"), { recursive: true });
    cpSync(join(repo, "node_modules/zod"), join(root, "node_modules/zod"), { recursive: true });
    const script = [
      `const c = await import(${JSON.stringify(new URL(`file://${join(root, "submissions/jeheon/harness/src/catalog.ts")}`).href)});`,
      `const l = await import(${JSON.stringify(new URL(`file://${join(root, "submissions/jeheon/harness/src/label-check.ts")}`).href)});`,
      "console.log(c.products.length, l.labelsFor('zepbound').length);",
    ].join("\n");
    const env = { ...process.env };
    delete env.CATALOG_PATH;
    delete env.LABELS_DIR;
    const out = execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script], { env, encoding: "utf8" }).trim();
    const [nProducts, nLabels] = out.split(" ").map(Number);
    assert.ok(nProducts! > 0, out);
    assert.equal(nLabels, 1);
  } finally {
    rmSync(dirname(dirname(root)), { recursive: true, force: true });
  }
});
