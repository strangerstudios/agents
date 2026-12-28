import { z } from "zod";
import type { DbScheduledJob } from "@/lib/db";
import { getSchedulerJobType } from "@/lib/scheduler/registry";
import { humanSchedule } from "@/lib/scheduler/schedule";

export function parseJobConfig(id: string, config: unknown): object {
  const type = getSchedulerJobType(id);
  if (!type) throw new Error("job type unavailable");
  const supplied =
    config && typeof config === "object" && !Array.isArray(config) ? config : {};
  return type.configSchema.parse({ ...type.defaults, ...supplied }) as object;
}

export function serializeJob(job: DbScheduledJob) {
  let config: unknown = {};
  try {
    config = JSON.parse(job.config);
  } catch {}
  let scheduleHuman = job.schedule_expr || "";
  try {
    scheduleHuman = humanSchedule(job);
  } catch {}
  return {
    ...job,
    enabled: job.enabled === 1,
    config,
    schedule_human: scheduleHuman,
    ai_description: job.ai_description,
    ai_described_at: job.ai_described_at,
  };
}

export function serializeJobType(id: string) {
  const type = getSchedulerJobType(id);
  if (!type) return null;
  return {
    id: type.id,
    label: type.label,
    description: type.description,
    defaults: type.defaults,
    configSchema: z.toJSONSchema(type.configSchema),
  };
}

export function errorResponse(error: unknown) {
  if (error instanceof z.ZodError) {
    return Response.json(
      { error: "validation failed", issues: error.issues },
      { status: 400 },
    );
  }
  return Response.json(
    { error: error instanceof Error ? error.message : String(error) },
    { status: 400 },
  );
}
