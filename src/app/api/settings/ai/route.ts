import { aiConfigSchema } from "@/lib/schema";
import { readOrSeedAiConfig, writeAiConfig } from "@/lib/store";

export async function GET() {
  const config = await readOrSeedAiConfig();
  return Response.json({ config: config ?? null });
}

export async function PUT(request: Request) {
  const body = await request.json();
  const parsed = aiConfigSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json({ error: parsed.error.flatten() }, { status: 400 });
  }
  const saved = await writeAiConfig(parsed.data);
  return Response.json({ config: saved });
}
