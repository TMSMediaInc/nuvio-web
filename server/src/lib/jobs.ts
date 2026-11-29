// In-process background job queue backed by the `jobs` table. One job type so
// far: `convert` (probe + thumbnail + web MP4 for a library video). Jobs
// survive restarts: anything left `running` is re-queued on start-up.
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Db } from "../db.js";
import { Library, newId, type VideoRow } from "./library.js";
import { processVideo } from "./processing.js";
import { AbortedError } from "./transcode.js";

export type JobType = "convert";
export type JobStatus = "queued" | "running" | "done" | "failed";

export interface JobRow {
  id: string;
  video_id: string;
  type: JobType;
  status: JobStatus;
  progress: number;
  attempts: number;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface JobDto {
  id: string;
  videoId: string;
  type: JobType;
  status: JobStatus;
  progress: number;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export function jobDto(job: JobRow): JobDto {
  return {
    id: job.id,
    videoId: job.video_id,
    type: job.type,
    status: job.status,
    progress: job.progress,
    error: job.error,
    createdAt: job.created_at,
    startedAt: job.started_at,
    finishedAt: job.finished_at
  };
}

export interface JobContext {
  onProgress(percent: number): void;
  signal: AbortSignal;
}

export type JobRunner = (job: JobRow, ctx: JobContext) => Promise<void>;

interface RunningJob {
  job: JobRow;
  controller: AbortController;
  done: Promise<void>;
}

export interface JobQueueOptions {
  concurrency: number;
  runner: JobRunner;
  logger?: FastifyBaseLogger;
  /** How often the loop re-checks the table even when nothing woke it (ms). */
  pollMs?: number;
}

export class JobQueue {
  private readonly running = new Map<string, RunningJob>();
  private readonly progress = new Map<string, number>();
  private readonly idleWaiters: Array<() => void> = [];
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;

  constructor(
    private readonly db: Db,
    private readonly options: JobQueueOptions
  ) {}

  // ---- table ---------------------------------------------------------------

  get(id: string): JobRow | null {
    return (
      (this.db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined) ?? null
    );
  }

  list(limit = 50): JobRow[] {
    return this.db
      .prepare("SELECT * FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?")
      .all(limit) as JobRow[];
  }

  counts(): { queued: number; running: number } {
    const rows = this.db
      .prepare(
        "SELECT status, COUNT(*) AS n FROM jobs WHERE status IN ('queued','running') GROUP BY status"
      )
      .all() as Array<{ status: JobStatus; n: number }>;
    const out = { queued: 0, running: 0 };
    for (const row of rows) {
      if (row.status === "queued" || row.status === "running") out[row.status] = Number(row.n);
    }
    return out;
  }

  /** Active (queued or running) job for a video, if any. */
  activeFor(videoId: string, type: JobType = "convert"): JobRow | null {
    return (
      (this.db
        .prepare(
          "SELECT * FROM jobs WHERE video_id = ? AND type = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1"
        )
        .get(videoId, type) as JobRow | undefined) ?? null
    );
  }

  /** Live progress (0–100) of a video's running job; falls back to the stored value. */
  progressFor(videoId: string): number | null {
    const live = this.progress.get(videoId);
    if (live != null) return live;
    const active = this.activeFor(videoId);
    return active ? active.progress : null;
  }

  /** Adds a job unless the same one is already queued (returns the existing row then). */
  enqueue(videoId: string, type: JobType = "convert"): JobRow {
    const existing = this.activeFor(videoId, type);
    if (existing?.status === "queued") return existing;
    const job: JobRow = {
      id: newId(),
      video_id: videoId,
      type,
      status: "queued",
      progress: 0,
      attempts: 0,
      error: null,
      created_at: Date.now(),
      started_at: null,
      finished_at: null
    };
    this.db
      .prepare(
        `INSERT INTO jobs (id, video_id, type, status, progress, attempts, error, created_at, started_at, finished_at)
         VALUES (@id, @video_id, @type, @status, @progress, @attempts, @error, @created_at, @started_at, @finished_at)`
      )
      .run(job);
    this.wake();
    return job;
  }

  /** Aborts a running job for the video (if any), waits for it to settle and deletes its job rows. */
  async cancelForVideo(videoId: string): Promise<void> {
    const waits: Promise<void>[] = [];
    for (const entry of this.running.values()) {
      if (entry.job.video_id === videoId) {
        entry.controller.abort();
        waits.push(entry.done);
      }
    }
    await Promise.all(waits);
    this.db.prepare("DELETE FROM jobs WHERE video_id = ?").run(videoId);
    this.progress.delete(videoId);
  }

  // ---- worker --------------------------------------------------------------

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    // A previous process died mid-job: run those again.
    this.db
      .prepare(
        "UPDATE jobs SET status = 'queued', progress = 0, started_at = NULL WHERE status = 'running'"
      )
      .run();
    if (this.options.concurrency > 0) {
      this.timer = setInterval(() => this.tick(), this.options.pollMs ?? 5000);
      this.timer.unref();
      this.tick();
    }
  }

  /** Aborts running jobs and waits for them to settle. Their rows are re-queued on the next start. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const waits = [...this.running.values()].map((entry) => {
      entry.controller.abort();
      return entry.done;
    });
    await Promise.all(waits);
  }

  /** Resolves once no job is queued or running (useful in tests). */
  idle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private isIdle(): boolean {
    if (this.running.size > 0) return false;
    if (this.stopped || this.options.concurrency === 0) return true;
    return this.counts().queued === 0;
  }

  private wake(): void {
    if (!this.stopped) setImmediate(() => this.tick());
  }

  private tick(): void {
    if (this.stopped) return;
    try {
      while (this.running.size < this.options.concurrency) {
        const next = this.claimNext();
        if (!next) break;
        this.launch(next);
      }
    } catch (error) {
      this.options.logger?.error({ err: error }, "job loop failed");
    }
    this.notifyIfIdle();
  }

  private claimNext(): JobRow | null {
    const busy = [...this.running.values()].map((entry) => entry.job.video_id);
    return this.db.transaction(() => {
      const placeholders = busy.map(() => "?").join(",");
      const job = this.db
        .prepare(
          `SELECT * FROM jobs WHERE status = 'queued' ${busy.length ? `AND video_id NOT IN (${placeholders})` : ""}
           ORDER BY created_at ASC, rowid ASC LIMIT 1`
        )
        .get(...busy) as JobRow | undefined;
      if (!job) return null;
      const started = Date.now();
      this.db
        .prepare(
          "UPDATE jobs SET status = 'running', progress = 0, attempts = attempts + 1, error = NULL, started_at = ?, finished_at = NULL WHERE id = ?"
        )
        .run(started, job.id);
      return {
        ...job,
        status: "running" as const,
        progress: 0,
        attempts: job.attempts + 1,
        error: null,
        started_at: started,
        finished_at: null
      };
    })();
  }

  private launch(job: JobRow): void {
    const controller = new AbortController();
    let lastWrite = 0;
    const onProgress = (percent: number) => {
      const value = Math.max(0, Math.min(100, Math.round(percent)));
      this.progress.set(job.video_id, value);
      const now = Date.now();
      if (value === 100 || now - lastWrite > 750) {
        lastWrite = now;
        this.safeRun(() =>
          this.db.prepare("UPDATE jobs SET progress = ? WHERE id = ?").run(value, job.id)
        );
      }
    };
    const done = this.options
      .runner(job, { onProgress, signal: controller.signal })
      .then(() => {
        if (controller.signal.aborted) return;
        this.safeRun(() =>
          this.db
            .prepare(
              "UPDATE jobs SET status = 'done', progress = 100, finished_at = ? WHERE id = ?"
            )
            .run(Date.now(), job.id)
        );
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || error instanceof AbortedError) return;
        const message = String((error as Error)?.message || error).slice(0, 2000);
        this.options.logger?.warn(
          { jobId: job.id, videoId: job.video_id, err: error },
          "job failed"
        );
        this.safeRun(() =>
          this.db
            .prepare("UPDATE jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ?")
            .run(message, Date.now(), job.id)
        );
      })
      .finally(() => {
        this.running.delete(job.id);
        this.progress.delete(job.video_id);
        this.wake();
        this.notifyIfIdle();
      });
    this.running.set(job.id, { job, controller, done });
  }

  /** DB writes after the connection closed (shutdown) must not crash the process. */
  private safeRun(fn: () => unknown): void {
    try {
      fn();
    } catch (error) {
      this.options.logger?.debug({ err: error }, "job bookkeeping skipped");
    }
  }

  private notifyIfIdle(): void {
    if (!this.idleWaiters.length) return;
    let idle = false;
    try {
      idle = this.isIdle();
    } catch (_) {
      idle = true;
    }
    if (!idle) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

declare module "fastify" {
  interface FastifyInstance {
    jobs: JobQueue;
  }
}

/** Creates the queue with the `convert` runner, decorates `app.jobs` and starts the worker. */
export async function registerJobs(app: FastifyInstance) {
  const library = new Library(app.db);
  const ctx = { config: app.config, library };
  const runner: JobRunner = async (job, { onProgress, signal }) => {
    if (job.type !== "convert") throw new Error(`unknown job type ${job.type}`);
    try {
      await processVideo(ctx, job.video_id, {
        onProgress,
        signal,
        log: (message) => app.log.info({ videoId: job.video_id }, message)
      });
    } catch (error) {
      if (!signal.aborted && !(error instanceof AbortedError)) {
        const video: VideoRow | null = library.getVideo(job.video_id);
        if (video) {
          library.updateVideo(video.id, {
            status: "failed",
            error: String((error as Error)?.message || error).slice(0, 2000)
          });
        }
      }
      throw error;
    }
  };
  const queue = new JobQueue(app.db, {
    concurrency: app.config.CONVERT_CONCURRENCY,
    runner,
    logger: app.log
  });
  app.decorate("jobs", queue);
  queue.start();
  // onClose hooks run last-registered first, so the DB may already be closed
  // here; the queue only aborts ffmpeg and tolerates failed bookkeeping.
  app.addHook("onClose", async () => {
    await queue.stop();
  });
}
