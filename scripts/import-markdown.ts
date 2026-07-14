/**
 * Bootstraps or extends a campaign from hand-authored markdown files. No LLM
 * involved — this only validates frontmatter against the schema and copies
 * content in. See scripts/templates/ for the expected frontmatter shape.
 *
 * Usage:
 *   npm run import -- <campaign-id> <file-or-dir...> [--name "Campaign Name"]
 *
 * A file with `type: campaign` frontmatter creates the campaign (name from
 * frontmatter, description from the file body). Otherwise pass --name to
 * create a fresh campaign with defaults. Every other .md file is treated as
 * an entity (its `type` must be character/item/location/faction/concept).
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { campaignSchema, entitySchema, nowIso, type Campaign, type Entity } from "../src/lib/schema";
import { createCampaign, readCampaign } from "../src/lib/store/campaign-store";
import { writeEntity } from "../src/lib/store/entity-store";

interface ParsedArgs {
  campaignId: string;
  campaignName?: string;
  inputs: string[];
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = [...argv];
  let campaignName: string | undefined;
  const positional: string[] = [];
  while (args.length) {
    const arg = args.shift()!;
    if (arg === "--name") {
      campaignName = args.shift();
    } else {
      positional.push(arg);
    }
  }
  const [campaignId, ...inputs] = positional;
  if (!campaignId || inputs.length === 0) {
    throw new Error('Usage: npm run import -- <campaign-id> <file-or-dir...> [--name "Campaign Name"]');
  }
  return { campaignId, campaignName, inputs };
}

async function collectMarkdownFiles(inputs: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const input of inputs) {
    const stat = await fs.stat(input);
    if (stat.isDirectory()) {
      const entries = await fs.readdir(input, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          files.push(path.join(input, entry.name));
        }
      }
    } else if (input.endsWith(".md")) {
      files.push(input);
    } else {
      throw new Error(`Not a markdown file or directory: ${input}`);
    }
  }
  return files;
}

function slugFromFilename(filePath: string): string {
  return path
    .basename(filePath, ".md")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function coerceEntity(raw: Record<string, unknown>, body: string, fallbackId: string): Entity {
  return entitySchema.parse({
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...raw,
    id: (raw.id as string | undefined) ?? fallbackId,
  });
}

async function ensureCampaign(
  campaignId: string,
  campaignFile: { data: Record<string, unknown>; content: string } | undefined,
  campaignName: string | undefined
): Promise<Campaign> {
  const existing = await readCampaign(campaignId);
  if (existing) return existing;

  if (campaignFile) {
    const created = await createCampaign(
      campaignSchema.parse({
        ...campaignFile.data,
        id: campaignId,
        name: (campaignFile.data.name as string | undefined) ?? campaignId,
        description: campaignFile.content.trim() || (campaignFile.data.description as string | undefined) || "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      })
    );
    console.log(`Created campaign "${created.name}" (${created.id}).`);
    return created;
  }

  if (campaignName) {
    const created = await createCampaign(
      campaignSchema.parse({
        id: campaignId,
        name: campaignName,
        description: "",
        createdAt: nowIso(),
        updatedAt: nowIso(),
      })
    );
    console.log(`Created campaign "${created.name}" (${created.id}).`);
    return created;
  }

  throw new Error(
    `Campaign "${campaignId}" doesn't exist yet. Include a file with "type: campaign" frontmatter, ` +
      `or pass --name "Campaign Name".`
  );
}

async function main() {
  const { campaignId, campaignName, inputs } = parseArgs(process.argv.slice(2));
  const files = await collectMarkdownFiles(inputs);
  if (files.length === 0) throw new Error("No .md files found in the given inputs.");

  const parsed = await Promise.all(
    files.map(async (file) => {
      const { data, content } = matter(await fs.readFile(file, "utf8"));
      return { file, data: data as Record<string, unknown>, content };
    })
  );

  const campaignFile = parsed.find((f) => f.data.type === "campaign");
  const entityFiles = parsed.filter((f) => f.data.type !== "campaign");

  await ensureCampaign(campaignId, campaignFile, campaignName);

  let succeeded = 0;
  const failures: { file: string; error: string }[] = [];
  for (const { file, data, content } of entityFiles) {
    try {
      const entity = coerceEntity(data, content, slugFromFilename(file));
      await writeEntity(campaignId, entity, content.trim());
      succeeded++;
      console.log(`  imported ${entity.type} "${entity.name}" -> entities/${entity.id}.md`);
    } catch (err) {
      failures.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }

  console.log(`\n${succeeded}/${entityFiles.length} entities imported into "${campaignId}".`);
  if (failures.length > 0) {
    console.log(`\n${failures.length} file(s) failed validation:`);
    for (const f of failures) console.log(`  ${f.file}: ${f.error}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
