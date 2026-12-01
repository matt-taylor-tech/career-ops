#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import {
  isSafeScheduledId,
  withResourceLock,
  withScheduledStore,
} from "../src/lib/scheduled-jobs-store.mjs";
import { nextScheduledRun } from "../src/lib/scheduled-cadence.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";
import { scheduledRunnerResourcePath, scheduledStorePath } from "../src/lib/scheduled-runner-path.mjs";
import { getCareerOpsRoot } from "../../path-resolver.mjs";
import { pollLinkedInInbox } from "../../lib/linkedin-auto.mjs";
import { getProfilePath } from "../src/lib/core/profile-path.mjs";
import { scanFailureMessage } from "../src/lib/scheduled-scan-error.mjs";

const CODE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const MAX_RUNS = 100;
export const MAX_ATTEMPTS = 3;
// Mirrors MAX_LIMIT_PER_ATS in src/lib/explore.ts.
const MAX_LIMIT_PER_ATS = 30000;
// 60 minutes (Matt's fork; upstream 25): an uncapped four-ATS sweep of
// ~27,800 boards outgrew 25 minutes in late 2026-11 (Workday alone ~11,900).
export const SCAN_TIMEOUT_MS = 60 * 60 * 1_000;
// The scanner stops itself this long before SCAN_TIMEOUT_MS (CAREER_OPS_SCAN_DEADLINE_MS),
// leaving time to save matches and the checkpoint before the hard kill, which on
// Windows skips its SIGTERM handler entirely (Matt's fork).
export const SCAN_STOP_GRACE_MS = 3 * 60 * 1_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
export const QUEUE_CLAIM_STALE_MS = 30 * 1_000;

const nowIso = () => new Date().toISOString();

export const nextFutureRun = nextScheduledRun;

export function enqueueDueJobs(store, nowMs = Date.now()) {
  let queued = 0;
  for (const job of store.jobs) {
    if (job.status !== "active") continue;
    const dueAt = job.nextRunAt || job.startAt;
    const dueMs = Date.parse(dueAt);
    if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

    if (!store.queue.some((item) => item.jobId === job.id)) {
      store.queue.push({ id: randomUUID(), jobId: job.id, queuedAt: new Date(nowMs).toISOString() });
      queued += 1;
    }

    const nextRunAt = nextScheduledRun(job.startAt, job.every, job.unit, nowMs, job.timezone || "UTC");
    if (nextRunAt) job.nextRunAt = nextRunAt;
    job.updatedAt = new Date(nowMs).toISOString();
  }
  return queued;
}

function claimIsStale(item, nowMs) {
  if (!item.claimToken || !item.claimedAt) return false;
  const claimedMs = Date.parse(item.claimedAt);
  return !Number.isFinite(claimedMs) || nowMs - claimedMs >= QUEUE_CLAIM_STALE_MS;
}

function claimQueueItem(store, item, job, nowMs) {
  if (item.claimToken && !claimIsStale(item, nowMs)) return null;
  if (item.claimToken) {
    const staleRun = item.runId && store.runs.find((run) => run.id === item.runId);
    if (staleRun) {
      staleRun.state = "queued";
      staleRun.message = "Requeued after an interrupted worker.";
    }
  }
  const claimToken = randomUUID();
  item.claimToken = claimToken;
  item.claimedAt = new Date(nowMs).toISOString();
  if (!item.runId || !isSafeScheduledId(item.runId)) item.runId = randomUUID();
  const run = store.runs.find((candidate) => candidate.id === item.runId);
  if (run) {
    run.state = "running";
    run.at = new Date(nowMs).toISOString();
    run.attempt = (run.attempt || 0) + 1;
  } else {
    store.runs.unshift({ id: item.runId, jobId: job.id, at: new Date(nowMs).toISOString(), state: "running", attempt: 1, engine: job.engine || "full" });
  }
  return { job: structuredClone(job), queueId: item.id, runId: item.runId, claimToken };
}

export function claimDueJob(store, nowMs = Date.now()) {
  for (const item of store.queue) {
    const job = store.jobs.find((candidate) => candidate.id === item.jobId && candidate.status === "active");
    if (!job) continue;
    const claim = claimQueueItem(store, item, job, nowMs);
    if (claim) return claim;
  }
  return null;
}

export function claimManualJob(store, jobId, nowMs = Date.now()) {
  const job = store.jobs.find((candidate) => candidate.id === jobId && candidate.status !== "deleted");
  if (!job) return null;
  let item = store.queue.find((candidate) => candidate.jobId === jobId);
  if (!item) {
    item = { id: randomUUID(), jobId, queuedAt: new Date(nowMs).toISOString() };
    store.queue.push(item);
  }
  return claimQueueItem(store, item, job, nowMs);
}

export const runnerResourcePath = scheduledRunnerResourcePath;

function numericFilter(value, fallback, minimum, maximum = Number.POSITIVE_INFINITY) {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(number)));
}

export function buildScanCommand(job) {
  const filters = job.filters || {};
  const sinceDays = numericFilter(filters.sinceDays, 7, 1);
  if (job.engine === "portals") {
    return {
      script: "scan.mjs",
      args: ["--since", String(sinceDays), "--quiet"],
    };
  }

  const ats = Array.isArray(filters.ats) && filters.ats.length
    ? filters.ats.join(",")
    : "greenhouse,lever,ashby,workday";
  // 30000 mirrors MAX_LIMIT_PER_ATS in src/lib/explore.ts: enough for every
  // board in the employer registry (27,806 across four ATS as of 2026-11-24).
  const limit = numericFilter(filters.limitPerAts, 150, 50, MAX_LIMIT_PER_ATS);
  return {
    script: "scan-ats-full.mjs",
    // --shuffle: a capped sweep otherwise re-scans the same alphabetical prefix
    // of each ATS dataset every run; a random sample reaches new companies daily.
    // At the max limit every board is scanned and the scanner keeps dataset
    // order anyway (sampleCompanies), so --shuffle only blocked
    // --resume-if-compatible: a timed-out uncapped sweep restarted from zero
    // every run instead of continuing (Matt's fork).
    args: [
      "--since", String(sinceDays), "--ats", ats, "--limit", String(limit),
      ...(limit < MAX_LIMIT_PER_ATS ? ["--shuffle"] : []),
      "--json",
    ],
  };
}

export function extractRolesFound(engine, stdout) {
  if (engine === "full") {
    try {
      const result = JSON.parse(stdout);
      return Number.isFinite(Number(result.postingsKept)) ? Number(result.postingsKept) : 0;
    } catch {
      return 0;
    }
  }
  const match = stdout.match(/New offers added:\s*(\d+)/i);
  return match ? Number(match[1]) : 0;
}

function writeJobPortals(root, job) {
  if (!isSafeScheduledId(job.id)) throw new Error("Invalid scheduled job identifier.");
  const portalsPath = path.join(root, "portals.yml");
  const base = yaml.load(fs.readFileSync(portalsPath, "utf8"));
  if (!base || typeof base !== "object") throw new Error("portals.yml must contain a mapping");

  const filters = job.filters || {};
  const positive = Array.isArray(filters.positive)
    ? filters.positive.filter((value) => typeof value === "string" && value.trim())
    : [];
  const fallbackPositive = Array.isArray(base.title_filter?.positive)
    ? base.title_filter.positive.filter((value) => typeof value === "string" && value.trim())
    : [];
  if (!positive.length && !fallbackPositive.length) {
    throw new Error("Scheduled scans require title keywords in the job or portals.yml title_filter.positive.");
  }
  base.title_filter = {
    ...(base.title_filter || {}),
    positive: positive.length ? positive : fallbackPositive,
    negative: Array.isArray(filters.negative) ? filters.negative : [],
  };
  if (base.title_filter_full) base.title_filter_full = { ...base.title_filter_full, ...base.title_filter };
  base.location_filter = {
    ...(base.location_filter || {}),
    allow: Array.isArray(filters.allow) ? filters.allow : [],
    block: Array.isArray(filters.block) ? filters.block : [],
    block_hard: Array.isArray(filters.blockHard) ? filters.blockHard : [],
    always_allow: Array.isArray(filters.alwaysAllow) ? filters.alwaysAllow : [],
  };

  const tempDir = path.join(root, "data", "tmp");
  fs.mkdirSync(tempDir, { recursive: true });
  const tempPath = path.join(tempDir, `scheduled-${job.id}-${randomUUID()}.yml`);
  fs.writeFileSync(tempPath, yaml.dump(base, { lineWidth: 120, noRefs: true }), "utf8");
  return tempPath;
}

// One checkpoint per scheduled job (Matt's fork): the scanner's shared default
// file let two full-scan jobs over different ATS sets clobber each other's
// resume point. Passed to the scanner as CAREER_OPS_SCAN_CHECKPOINT.
export function jobCheckpointPath(root, job) {
  const id = typeof job?.id === "string" && /^[A-Za-z0-9-]+$/.test(job.id) ? job.id : null;
  return path.join(root, "data", "cache", id ? `ats-full-checkpoint-${id}.json` : "ats-full-checkpoint.json");
}

function readFullCheckpoint(root, job) {
  try {
    return JSON.parse(fs.readFileSync(jobCheckpointPath(root, job), "utf8"));
  } catch {
    return null;
  }
}

function checkpointCurrentResumable(current) {
  if (current === null) return true;
  if (!current || typeof current !== "object" || Array.isArray(current)) return false;
  if (typeof current.name !== "string") return false;
  if (!Number.isInteger(current.resumeAt) || current.resumeAt < 0) return false;
  if (!Number.isInteger(current.datasetLen) || current.datasetLen < 0) return false;
  if (current.deferred === undefined) return true;
  return Array.isArray(current.deferred)
    && current.deferred.every((index) => Number.isInteger(index) && index >= 0);
}

function hasResumableCheckpointShape(root, job) {
  const checkpoint = readFullCheckpoint(root, job);
  if (!checkpoint || checkpoint.version !== 1) return false;
  return checkpointCurrentResumable(checkpoint.current);
}

function parseFullScanResult(stdout) {
  try {
    const result = JSON.parse(stdout);
    if (!result || typeof result !== "object" || Array.isArray(result)) return null;
    return result;
  } catch {
    return null;
  }
}

function stoppedSweepMessage(saved, postingsKept, checkpointAvailable) {
  const count = Number(postingsKept);
  const known = Number.isFinite(count);
  const resume = checkpointAvailable === true ? " The next run continues this sweep." : "";
  if (saved === true && known) {
    return `Sweep stopped before it finished. Saved ${count} matching role${count === 1 ? "" : "s"}.${resume}`;
  }
  if (saved === false && known && count > 0) {
    return `Sweep stopped before it finished. ${count} matching role${count === 1 ? "" : "s"} were not saved.`;
  }
  return `Sweep stopped before it finished.${resume}`;
}

function stoppedSweepResult(startedAt, attempt, saved, postingsKept, checkpointAvailable) {
  const count = Number(postingsKept);
  return {
    state: "failed",
    attempt,
    rolesFound: saved === true && Number.isFinite(count) ? count : 0,
    durationMs: Date.now() - startedAt,
    message: stoppedSweepMessage(saved, postingsKept, checkpointAvailable),
  };
}

function outageStoppedMessage(parsed) {
  const count = Number(parsed.postingsKept);
  const known = Number.isFinite(count);
  const saved = parsed.saved === true;
  let message;
  if (saved && known) {
    message = `Resolver stopped the sweep. Saved ${count} matching role${count === 1 ? "" : "s"}.`;
  } else if (saved !== true && known && count > 0) {
    message = `Resolver stopped the sweep. ${count} matching role${count === 1 ? "" : "s"} were not saved.`;
  } else {
    message = "Resolver stopped the sweep.";
  }
  if (parsed.outageCheckpointWritten === true) {
    message += " The next run continues this sweep.";
  }
  return message;
}

function outageStoppedResult(startedAt, attempt, parsed) {
  const count = Number(parsed.postingsKept);
  return {
    state: "failed",
    attempt,
    rolesFound: parsed.saved === true && Number.isFinite(count) ? count : 0,
    durationMs: Date.now() - startedAt,
    message: outageStoppedMessage(parsed),
  };
}

/*
 * Keep the temporary portal overlay scoped to each retry. A thrown setup or
 * spawn error is retryable just like a non-zero scanner exit, while cleanup
 * still runs before the next attempt. A scanner that ran into the timeout is
 * not retried: the same sweep would hit the same limit, three times over.
 */

export function executeJob(root, job, options = {}) {
  const spawnFn = options.spawnFn || spawnSync;
  const startedAt = Date.now();
  let lastError = "Scan failed";
  let finalAttempt = MAX_ATTEMPTS;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let tempPortals = null;
    try {
      tempPortals = writeJobPortals(root, job);
      const command = buildScanCommand(job);
      const args = [...command.args];
      if (command.script === "scan-ats-full.mjs" && hasResumableCheckpointShape(root, job)) args.push("--resume-if-compatible");
      const scanRunId = `${startedAt}-${attempt}-${randomUUID()}`;
      const result = spawnFn(
        process.execPath,
        [command.script, ...args],
        {
          cwd: CODE_ROOT,
          env: {
            ...process.env,
            CAREER_OPS_ROOT: root,
            CAREER_OPS_PORTALS: tempPortals,
            // The scanner stamps this on partialSave. A timeout drops stdout,
            // and a fallback checkpoint write keeps the previous savedAt, so
            // the timestamp cannot say which attempt saved the roles.
            CAREER_OPS_SCAN_RUN: scanRunId,
            CAREER_OPS_SCAN_CHECKPOINT: jobCheckpointPath(root, job),
            CAREER_OPS_SCAN_DEADLINE_MS: String(Date.now() + SCAN_TIMEOUT_MS - SCAN_STOP_GRACE_MS),
            // The scanner runs with cwd = the checkout; a relative override is
            // resolved here, the way the web resolves it, so both read one file.
            ...(process.env.CAREER_OPS_PROFILE?.trim() ? { CAREER_OPS_PROFILE: getProfilePath(root) } : {}),
          },
          encoding: "utf8",
          timeout: SCAN_TIMEOUT_MS,
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true,
        },
      );

      if (result.status === 0) {
        const engine = job.engine || "full";
        if (engine === "full") {
          const parsed = parseFullScanResult(result.stdout || "");
          if (parsed?.stoppedByOutage === true) {
            return outageStoppedResult(startedAt, attempt, parsed);
          }
          if (parsed && parsed.stoppedEarly !== true) {
            const rolesFound = extractRolesFound(engine, result.stdout || "");
            return {
              state: "success",
              attempt,
              rolesFound,
              durationMs: Date.now() - startedAt,
              message: `Scan finished with ${rolesFound} matching role${rolesFound === 1 ? "" : "s"}.`,
            };
          }
          if (parsed?.stoppedEarly === true) {
            return stoppedSweepResult(startedAt, attempt, parsed.saved, parsed.postingsKept, parsed.checkpointAvailable === true);
          }
          // spawnSync with a timeout drops the handler's stdout and still reports status 0.
          // partialSave counts only when this attempt stamped it. An older
          // count stays in the checkpoint and is not reported as this run's.
          if (result.error?.code === "ETIMEDOUT") {
            const checkpoint = readFullCheckpoint(root, job);
            const partial = checkpoint?.partialSave;
            const thisRun = partial?.runId === scanRunId;
            const available = Boolean(checkpoint?.current) && hasResumableCheckpointShape(root, job);
            return stoppedSweepResult(
              startedAt,
              attempt,
              thisRun ? partial.saved : undefined,
              thisRun ? partial.postingsKept : undefined,
              available,
            );
          }
          return {
            state: "failed",
            attempt,
            rolesFound: 0,
            durationMs: Date.now() - startedAt,
            message: "Scanner exited 0 without a readable result.",
          };
        }
        const rolesFound = extractRolesFound(engine, result.stdout || "");
        return {
          state: "success",
          attempt,
          rolesFound,
          durationMs: Date.now() - startedAt,
          message: `Scan finished with ${rolesFound} matching role${rolesFound === 1 ? "" : "s"}.`,
        };
      }
      lastError = scanFailureMessage(result, { timeoutMs: SCAN_TIMEOUT_MS });
      if (result.error?.code === "ETIMEDOUT") {
        finalAttempt = attempt;
        break;
      }
    } catch (error) {
      lastError = scanFailureMessage({ error });
    } finally {
      if (tempPortals) {
        try {
          fs.rmSync(tempPortals, { force: true });
        } catch {
          // Temporary filter cleanup is best effort.
        }
      }
    }
  }

  return {
    state: "failed",
    attempt: finalAttempt,
    rolesFound: 0,
    durationMs: Date.now() - startedAt,
    message: lastError,
  };
}

export async function recordCompletion(storePath, claim, result, inMemoryStore = null) {
  const at = nowIso();
  const apply = (store) => {
    const job = claim.job;
    const queueItem = claim.queueId && store.queue.find((item) => item.id === claim.queueId && item.claimToken === claim.claimToken);
    // A stale worker may finish after another worker reclaimed the item. Its
    // result must not overwrite the newer claim's run or job metadata.
    if (claim.queueId && !queueItem) return;
    const current = store.jobs.find((item) => item.id === job.id);
    if (current) {
      current.lastRunAt = at;
      current.rolesFoundCount = result.rolesFound;
      current.updatedAt = at;
      if (result.state === "failed") current.lastError = result.message;
      else delete current.lastError;
    }

    const run = store.runs.find((item) => item.id === claim.runId && item.jobId === job.id);
    if (run) Object.assign(run, { at, durationMs: result.durationMs, state: result.state, attempt: result.attempt, message: result.message, rolesFound: result.rolesFound, engine: job.engine || "full" });
    else store.runs.unshift({ id: claim.runId || randomUUID(), jobId: job.id, at, durationMs: result.durationMs, state: result.state, attempt: result.attempt, message: result.message, rolesFound: result.rolesFound, engine: job.engine || "full" });
    store.queue = store.queue.filter((item) => !(item.id === claim.queueId && item.claimToken === claim.claimToken));
    if (store.runs.length > MAX_RUNS) store.runs = store.runs.slice(0, MAX_RUNS);
  };
  if (inMemoryStore) apply(inMemoryStore);
  else await withScheduledStore(storePath, apply);
}

async function takeDueJob(storePath) {
  return withScheduledStore(storePath, (store) => {
    enqueueDueJobs(store);
    return claimDueJob(store);
  });
}

function requestedJobId(args) {
  const index = args.indexOf("--job");
  return index >= 0 ? args[index + 1] || null : null;
}

async function main() {
  const root = getCareerOpsRoot();
  const manualJobId = requestedJobId(process.argv.slice(2));
  const storePath = scheduledStorePath(root);
  const runnerResource = runnerResourcePath(storePath);

  return withResourceLock(
    runnerResource,
    async () => {
      // The inbox belongs to the 15-minute worker. Running one job by hand does not drain it.
      // The poll shares this lock so two workers cannot plan the same alert.
      if (!manualJobId) {
        try {
          await pollLinkedInInbox(root, {
            log: (line) => process.stderr.write(`${line}\n`),
          });
        } catch (error) {
          process.stderr.write(`linkedin inbox: ${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
      let claim;
      if (manualJobId) {
        if (!isSafeScheduledId(manualJobId)) throw new Error("Invalid scheduled job identifier.");
        claim = await withScheduledStore(storePath, (store) => {
          const job = store.jobs.find((item) => item.id === manualJobId && item.status !== "deleted");
          if (!job) throw new Error("Scheduled job not found.");
          const manualClaim = claimManualJob(store, manualJobId);
          if (!manualClaim) throw new Error("Scheduled job is already running.");
          return manualClaim;
        });
      } else {
        claim = await takeDueJob(storePath);
      }

      if (!claim) return { status: "idle" };

      const result = executeJob(root, claim.job);
      await recordCompletion(storePath, claim, result);
      if (result.state === "failed") throw new Error(result.message);
      return { status: "success", jobId: claim.job.id, ...result };
    },
    { timeoutMs: 1_000, staleMs: SCAN_TIMEOUT_MS * MAX_ATTEMPTS + 60_000 },
  );
}

if (isMainModule(import.meta.url)) {
  main()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
