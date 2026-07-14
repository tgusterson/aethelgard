import { promises as fs } from "node:fs";
import path from "node:path";
import { dump, load } from "js-yaml";
import type { ZodType } from "zod";

/** Unlocked. Callers are responsible for holding the campaign lock around writes. */
export async function readYamlFile<T>(filePath: string, schema: ZodType<T>): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return schema.parse(load(raw));
}

/** Unlocked. Callers are responsible for holding the campaign lock around writes. */
export async function writeYamlFile<T>(filePath: string, schema: ZodType<T>, data: T): Promise<void> {
  const validated = schema.parse(data);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, dump(validated, { noRefs: true, lineWidth: 100 }), "utf8");
}
