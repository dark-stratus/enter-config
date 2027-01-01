#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MIN_MAX_AGE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 5000;
const MAX_ENTRIES_LIMIT = 20000;

function resolveMaxAgeMs(value) {
  const configured = Number(value ?? process.env.HEALTHCHECK_RUSSIA_GATE_STATE_MAX_AGE_MS);
  return Math.max(
    MIN_MAX_AGE_MS,
    Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_MAX_AGE_MS,
  );
}

function resolveMaxEntries(value) {
  const configured = Number(value ?? process.env.HEALTHCHECK_RUSSIA_GATE_STATE_MAX_ENTRIES);
  const requested = Number.isFinite(configured) && configured > 0
    ? Math.floor(configured)
    : DEFAULT_MAX_ENTRIES;
  return Math.max(100, Math.min(MAX_ENTRIES_LIMIT, requested));
}

/**
 * Retain only Russia Gate cache records that can still be used by the
 * configured cache TTL. Bound the total count as a second line of defence
 * against rapidly rotating source links.
 */
export function pruneRussiaGateState(state, options = {}) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    throw new TypeError("Russia Gate state must be a JSON object");
  }

  if (!Object.hasOwn(state, "russiaGate")) {
    return {
      state,
      beforeCount: 0,
      retainedCount: 0,
      removedExpired: 0,
      removedInvalid: 0,
      removedOverflow: 0,
    };
  }

  const now = Number(options.now) || Date.now();
  const maxAgeMs = resolveMaxAgeMs(options.maxAgeMs);
  const maxEntries = resolveMaxEntries(options.maxEntries);
  const cache = state.russiaGate && typeof state.russiaGate === "object" && !Array.isArray(state.russiaGate)
    ? state.russiaGate
    : {};
  const entries = Object.entries(cache);
  const eligible = [];
  let removedExpired = 0;
  let removedInvalid = 0;

  for (const [fingerprint, value] of entries) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      removedInvalid += 1;
      continue;
    }

    const checkedAt = Number(value.checkedAt);
    if (!Number.isFinite(checkedAt) || checkedAt <= 0) {
      removedInvalid += 1;
      continue;
    }

    // Future timestamps cannot be consumed by the cache reader and usually
    // indicate clock skew or corrupt persisted state.
    if (checkedAt > now || now - checkedAt >= maxAgeMs) {
      removedExpired += 1;
      continue;
    }

    eligible.push([fingerprint, value, checkedAt]);
  }

  eligible.sort((left, right) => {
    if (right[2] !== left[2]) return right[2] - left[2];
    return left[0].localeCompare(right[0]);
  });

  const retained = eligible.slice(0, maxEntries);
  const removedOverflow = Math.max(0, eligible.length - retained.length);
  const nextCache = Object.fromEntries(
    retained.map(([fingerprint, value]) => [fingerprint, value]),
  );

  return {
    state: {
      ...state,
      russiaGate: nextCache,
    },
    beforeCount: entries.length,
    retainedCount: retained.length,
    removedExpired,
    removedInvalid,
    removedOverflow,
  };
}

/** Compact a persisted state file atomically so an interrupted run cannot
 * leave a truncated JSON state file in the repository. */
export async function compactRussiaGateStateFile(filePath, options = {}) {
  const resolvedPath = path.resolve(filePath);
  let sourceText;

  try {
    sourceText = await fs.readFile(resolvedPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { missing: true, changed: false };
    }
    throw error;
  }

  let state;
  try {
    state = JSON.parse(sourceText);
  } catch (error) {
    throw new Error(`Cannot compact invalid source state ${resolvedPath}: ${error.message}`);
  }

  const result = pruneRussiaGateState(state, options);
  const nextText = `${JSON.stringify(result.state, null, 2)}\n`;
  const changed = nextText !== sourceText;

  if (changed) {
    const temporaryPath = `${resolvedPath}.${process.pid}.tmp`;
    try {
      await fs.writeFile(temporaryPath, nextText, "utf8");
      await fs.rename(temporaryPath, resolvedPath);
    } finally {
      await fs.rm(temporaryPath, { force: true }).catch(() => {});
    }
  }

  return {
    ...result,
    missing: false,
    changed,
    beforeBytes: Buffer.byteLength(sourceText),
    afterBytes: Buffer.byteLength(nextText),
  };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath && invokedPath === fileURLToPath(import.meta.url)) {
  const statePath = path.resolve(
    process.argv[2] || path.join(process.cwd(), "config", ".source-state.json"),
  );

  try {
    const result = await compactRussiaGateStateFile(statePath);
    if (result.missing) {
      console.log(`Source state not found; nothing to compact: ${statePath}`);
    } else {
      const savedMiB = ((result.beforeBytes - result.afterBytes) / (1024 * 1024)).toFixed(2);
      console.log(
        `Russia Gate state compacted: ${result.beforeCount} -> ${result.retainedCount} entries; ` +
        `${result.removedExpired} expired, ${result.removedInvalid} invalid, ` +
        `${result.removedOverflow} over limit; ${savedMiB} MiB reclaimed; ` +
        `${(result.afterBytes / (1024 * 1024)).toFixed(2)} MiB persisted.`,
      );
    }
  } catch (error) {
    console.error(`Russia Gate state compaction failed: ${error.message}`);
    process.exitCode = 1;
  }
}
