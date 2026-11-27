import cron from "node-cron";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { jobLocksTable } from "@workspace/db";
import { logger } from "./logger";

interface JobDefinition {
  name: string;
  cronExpr: string;
  /** Tempo máximo esperado de execução — usado só como lock, não aborta o job. */
  lockTtlMs: number;
  run: () => Promise<void>;
}

const jobs: JobDefinition[] = [];

export function registerJob(def: JobDefinition): void {
  jobs.push(def);
}

/**
 * Lock por job via upsert condicional: só adquire se não houver lock válido
 * (locked_until no passado). Processo único — suficiente pra uma instância;
 * não é uma fila distribuída.
 */
async function acquireLock(jobName: string, ttlMs: number): Promise<boolean> {
  const result = await db.execute(sql`
    INSERT INTO job_locks (job_name, locked_until, run_count)
    VALUES (${jobName}, now() + (${ttlMs}::text || ' milliseconds')::interval, 1)
    ON CONFLICT (job_name) DO UPDATE
      SET locked_until = now() + (${ttlMs}::text || ' milliseconds')::interval,
          run_count = job_locks.run_count + 1
      WHERE job_locks.locked_until < now()
    RETURNING job_name
  `);
  return result.rows.length > 0;
}

async function releaseLock(jobName: string, error?: string): Promise<void> {
  await db.execute(sql`
    UPDATE job_locks SET locked_until = now(), last_error = ${error ?? null}
    WHERE job_name = ${jobName}
  `);
}

async function runJob(def: JobDefinition): Promise<void> {
  const acquired = await acquireLock(def.name, def.lockTtlMs);
  if (!acquired) {
    logger.debug({ job: def.name }, "Job pulado — lock ativo (execução anterior ainda em andamento)");
    return;
  }
  const startedAt = Date.now();
  try {
    await def.run();
    await releaseLock(def.name);
    logger.info({ job: def.name, durationMs: Date.now() - startedAt }, "Job concluído");
  } catch (err) {
    await releaseLock(def.name, err instanceof Error ? err.message : String(err));
    logger.error({ job: def.name, err }, "Job falhou");
  }
}

let started = false;

/** Inicia os crons registrados. Chamar uma única vez, no boot do servidor. */
export function startScheduler(): void {
  if (started) return;
  started = true;
  for (const def of jobs) {
    cron.schedule(def.cronExpr, () => {
      void runJob(def);
    });
    logger.info({ job: def.name, cron: def.cronExpr }, "Job agendado");
  }
}
