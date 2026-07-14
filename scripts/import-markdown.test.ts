import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as StoreModule from "../src/lib/store";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "..");

let tmpRoot: string;
let store: typeof StoreModule;

beforeAll(async () => {
  tmpRoot = await mkdtemp(path.join(tmpdir(), "aethelgard-import-cli-"));
  process.env.AETHELGARD_CAMPAIGNS_ROOT = tmpRoot;
  store = await import("../src/lib/store");
});

afterAll(async () => {
  delete process.env.AETHELGARD_CAMPAIGNS_ROOT;
  await rm(tmpRoot, { recursive: true, force: true });
});

function runCli(args: string[]) {
  return execFileAsync("npx", ["tsx", "scripts/import-markdown.ts", ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, AETHELGARD_CAMPAIGNS_ROOT: tmpRoot },
  });
}

describe("import-markdown CLI (subprocess)", () => {
  it("imports the bundled sample campaign end-to-end", async () => {
    const { stdout } = await runCli(["cli-test-hollow-wick", "scripts/templates/sample-campaign"]);
    expect(stdout).toContain('Created campaign "The Hollow Wick"');
    expect(stdout).toContain("4/4 entities imported");

    const campaign = await store.readCampaign("cli-test-hollow-wick");
    expect(campaign?.name).toBe("The Hollow Wick");

    const entities = await store.listEntities("cli-test-hollow-wick");
    expect(entities.map((e) => e.name).sort()).toEqual(["Faelen", "The Mourning Blade", "The Wick Tower", "You"]);

    const blade = entities.find((e) => e.id === "mourning-blade");
    expect(blade?.locked).toContain("canonicalDescription");
    expect(blade?.fields.canonicalDescription).toMatch(/dull grey steel/);
  });

  it("reports per-file validation failures without crashing the whole batch", async () => {
    const badDir = await mkdtemp(path.join(tmpdir(), "aethelgard-import-bad-"));
    await writeFile(
      path.join(badDir, "good.md"),
      "---\ntype: character\nname: Aldric\nsummary: A blade for hire.\n---\nSome notes.\n"
    );
    await writeFile(
      path.join(badDir, "bad.md"),
      "---\ntype: not-a-real-entity-type\nname: Broken\nsummary: This should fail validation.\n---\nBroken.\n"
    );

    try {
      await expect(runCli(["cli-test-bad-batch", badDir, "--name", "Bad Batch"])).rejects.toMatchObject({
        code: 1,
      });

      const entities = await store.listEntities("cli-test-bad-batch");
      expect(entities.map((e) => e.name)).toEqual(["Aldric"]);
    } finally {
      await rm(badDir, { recursive: true, force: true });
    }
  });

  it("refuses to import without an existing campaign, a campaign.md, or --name", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aethelgard-import-noname-"));
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "someone.md"),
      "---\ntype: character\nname: Someone\nsummary: Someone.\n---\nNotes.\n"
    );
    try {
      await expect(runCli(["cli-test-no-campaign", dir])).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
