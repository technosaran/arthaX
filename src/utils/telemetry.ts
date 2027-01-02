/**
 * Privacy-safe in-process operational telemetry collector for ArthaX.
 *
 * Intentionally zero-dependency (leaf module) so domain & utility layers can
 * emit operational metrics without introducing circular dependencies.
 * Never store PII, transaction amounts, narrations, or user identifiers here.
 */

export type MarketDataFreshness = 'live' | 'cached' | 'stale' | 'unavailable';
export type ParserOutcomeStatus = 'reconciled' | 'quarantined' | 'failed';
export type CalculationOutcomeStatus =
  | 'python_ok'
  | 'ts_fallback'
  | 'python_error_4xx'
  | 'failed_503';

interface LatencyStats {
  count: number;
  totalMs: number;
  maxMs: number;
  lastMs: number | null;
}

interface WorkerBatchTelemetryRecord {
  workerId: string;
  correlationId: string;
  claimed: number;
  completed: number;
  failed: number;
  recovered: number;
  durationMs: number;
  recordedAt: string;
}

function emptyLatencyStats(): LatencyStats {
  return {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    lastMs: null,
  };
}

function recordLatency(stats: LatencyStats, durationMs: number): void {
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? Math.round(durationMs) : 0;
  stats.count += 1;
  stats.totalMs += safeMs;
  if (safeMs > stats.maxMs) {
    stats.maxMs = safeMs;
  }
  stats.lastMs = safeMs;
}

function avgLatencyMs(stats: LatencyStats): number | null {
  if (stats.count === 0) return null;
  return Math.round((stats.totalMs / stats.count) * 100) / 100;
}

const MAX_RECENT_BATCHES = 20;

const state = {
  startedAt: new Date().toISOString(),
  worker: {
    batchesTotal: 0,
    claimedTotal: 0,
    completedTotal: 0,
    failedTotal: 0,
    recoveredTotal: 0,
    latency: emptyLatencyStats(),
    recentBatches: [] as WorkerBatchTelemetryRecord[],
  },
  parser: {
    total: 0,
    reconciled: 0,
    quarantined: 0,
    failed: 0,
    latency: emptyLatencyStats(),
    byFileType: {} as Record<string, { total: number; reconciled: number; quarantined: number; failed: number }>,
  },
  calculations: {
    total: 0,
    pythonOk: 0,
    tsFallback: 0,
    pythonError4xx: 0,
    failed503: 0,
    latency: emptyLatencyStats(),
  },
  marketData: {
    total: 0,
    live: 0,
    cached: 0,
    stale: 0,
    unavailable: 0,
    providerLatency: emptyLatencyStats(),
    byProvider: {} as Record<string, { total: number; live: number; cached: number; stale: number; unavailable: number }>,
    lastFetchedAt: null as string | null,
  },
  durableDelivery: {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    dropped: 0,
    lastFailureReason: null as string | null,
    lastFailureAt: null as string | null,
  },
  redisBudget: {
    commandsTotal: 0,
    warnedThreshold: false,
    criticalThreshold: false,
    byOperation: {} as Record<string, number>,
  },
  apiFailures: {
    total: 0,
    consecutive: 0,
    lastStatus: null as number | null,
    lastPath: null as string | null,
    lastAt: null as string | null,
  },
  reconciliation: {
    errorsTotal: 0,
    openHighSeverity: 0,
    lastAt: null as string | null,
  },
  backups: {
    failedBackups: 0,
    missedSchedules: 0,
    failedRestoreVerifications: 0,
    lastCheckedAt: null as string | null,
  },
};

export interface OperationalAlertItem {
  code:
    | 'FAILED_BACKUPS'
    | 'MISSED_BACKUP_SCHEDULE'
    | 'FAILED_RESTORE_VERIFICATION'
    | 'REDIS_OUTAGE'
    | 'PYTHON_ENGINE_OVERLOAD'
    | 'FAILED_STATEMENT_IMPORTS'
    | 'RECONCILIATION_ERRORS'
    | 'STALE_FX_INPUTS'
    | 'REPEATED_API_FAILURES';
  severity: 'critical' | 'warning';
  message: string;
  actionRequired: string;
  observedValue: number;
  threshold: number;
}

const REDIS_MONTHLY_FREE_TIER_LIMIT = 500_000;
const REDIS_WARN_MONTHLY_PACE = 300_000;
const REDIS_CRITICAL_MONTHLY_PACE = 400_000;

export function recordRedisCommandTelemetry(operation: string, estimatedCommands: number = 1): void {
  const safeCount = Number.isFinite(estimatedCommands) && estimatedCommands > 0 ? Math.round(estimatedCommands) : 1;
  state.redisBudget.commandsTotal += safeCount;
  const key = (operation || 'unknown').toLowerCase().slice(0, 32);
  state.redisBudget.byOperation[key] = (state.redisBudget.byOperation[key] || 0) + safeCount;

  const elapsedMs = Math.max(60_000, Date.now() - Date.parse(state.startedAt));
  const projectedMonthlyCommands = Math.round(
    (state.redisBudget.commandsTotal / elapsedMs) * (30 * 24 * 60 * 60 * 1000)
  );
  if (projectedMonthlyCommands >= REDIS_CRITICAL_MONTHLY_PACE) {
    state.redisBudget.criticalThreshold = true;
    state.redisBudget.warnedThreshold = true;
  } else if (projectedMonthlyCommands >= REDIS_WARN_MONTHLY_PACE) {
    state.redisBudget.warnedThreshold = true;
  }
}

export function recordDurableDeliveryAttempt(): void {
  state.durableDelivery.attempted += 1;
}

export function recordDurableDeliverySuccess(): void {
  state.durableDelivery.succeeded += 1;
}

export function recordDurableDeliveryFailure(reason: 'redis_write_error' | 'redis_timeout' | 'redis_partial_error'): void {
  state.durableDelivery.failed += 1;
  state.durableDelivery.lastFailureReason = reason;
  state.durableDelivery.lastFailureAt = new Date().toISOString();
}

export function recordDurableDeliveryDropped(
  reason: 'redis_unconfigured' | 'redis_timeout' | 'invalid_increments' | 'redis_write_error'
): void {
  state.durableDelivery.dropped += 1;
  state.durableDelivery.lastFailureReason = reason;
  state.durableDelivery.lastFailureAt = new Date().toISOString();
}

export function recordWorkerBatchTelemetry(input: {
  workerId: string;
  correlationId: string;
  claimed: number;
  completed: number;
  failed: number;
  recovered: number;
  durationMs: number;
}): void {
  state.worker.batchesTotal += 1;
  state.worker.claimedTotal += Math.max(0, input.claimed);
  state.worker.completedTotal += Math.max(0, input.completed);
  state.worker.failedTotal += Math.max(0, input.failed);
  state.worker.recoveredTotal += Math.max(0, input.recovered);
  recordLatency(state.worker.latency, input.durationMs);

  state.worker.recentBatches.unshift({
    workerId: input.workerId.slice(0, 64),
    correlationId: input.correlationId.slice(0, 96),
    claimed: Math.max(0, input.claimed),
    completed: Math.max(0, input.completed),
    failed: Math.max(0, input.failed),
    recovered: Math.max(0, input.recovered),
    durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0,
    recordedAt: new Date().toISOString(),
  });
  if (state.worker.recentBatches.length > MAX_RECENT_BATCHES) {
    state.worker.recentBatches.length = MAX_RECENT_BATCHES;
  }
}

export function recordParserTelemetry(input: {
  outcome: ParserOutcomeStatus;
  fileType?: string;
  durationMs: number;
}): void {
  state.parser.total += 1;
  state.parser[input.outcome] += 1;
  recordLatency(state.parser.latency, input.durationMs);

  const fileTypeKey = (input.fileType || 'unknown').toLowerCase().slice(0, 24);
  if (!state.parser.byFileType[fileTypeKey]) {
    state.parser.byFileType[fileTypeKey] = { total: 0, reconciled: 0, quarantined: 0, failed: 0 };
  }
  state.parser.byFileType[fileTypeKey].total += 1;
  state.parser.byFileType[fileTypeKey][input.outcome] += 1;
}

export function recordCalculationTelemetry(input: {
  outcome: CalculationOutcomeStatus;
  durationMs: number;
}): void {
  state.calculations.total += 1;
  if (input.outcome === 'python_ok') state.calculations.pythonOk += 1;
  else if (input.outcome === 'ts_fallback') state.calculations.tsFallback += 1;
  else if (input.outcome === 'python_error_4xx') state.calculations.pythonError4xx += 1;
  else state.calculations.failed503 += 1;
  recordLatency(state.calculations.latency, input.durationMs);
}

export function recordMarketDataTelemetry(input: {
  provider: string;
  freshness: MarketDataFreshness;
  providerLatencyMs?: number | null;
}): void {
  state.marketData.total += 1;
  state.marketData[input.freshness] += 1;
  state.marketData.lastFetchedAt = new Date().toISOString();

  if (typeof input.providerLatencyMs === 'number') {
    recordLatency(state.marketData.providerLatency, input.providerLatencyMs);
  }

  const providerKey = (input.provider || 'unknown').toLowerCase().slice(0, 32);
  if (!state.marketData.byProvider[providerKey]) {
    state.marketData.byProvider[providerKey] = {
      total: 0,
      live: 0,
      cached: 0,
      stale: 0,
      unavailable: 0,
    };
  }
  state.marketData.byProvider[providerKey].total += 1;
  state.marketData.byProvider[providerKey][input.freshness] += 1;
}

export interface OperationalTelemetrySnapshot {
  startedAt: string;
  snapshotAt: string;
  worker: {
    batchesTotal: number;
    claimedTotal: number;
    completedTotal: number;
    failedTotal: number;
    recoveredTotal: number;
    avgLatencyMs: number | null;
    maxLatencyMs: number;
    lastLatencyMs: number | null;
    recentBatches: WorkerBatchTelemetryRecord[];
  };
  parser: {
    total: number;
    reconciled: number;
    quarantined: number;
    failed: number;
    successRatePercent: number | null;
    avgLatencyMs: number | null;
    maxLatencyMs: number;
    byFileType: Record<string, { total: number; reconciled: number; quarantined: number; failed: number }>;
  };
  calculations: {
    total: number;
    pythonOk: number;
    tsFallback: number;
    pythonError4xx: number;
    failed503: number;
    failureRatePercent: number | null;
    avgLatencyMs: number | null;
    maxLatencyMs: number;
  };
  marketData: {
    total: number;
    live: number;
    cached: number;
    stale: number;
    unavailable: number;
    freshRatePercent: number | null;
    avgProviderLatencyMs: number | null;
    maxProviderLatencyMs: number;
    lastFetchedAt: string | null;
    byProvider: Record<string, { total: number; live: number; cached: number; stale: number; unavailable: number }>;
  };
  durableDelivery: {
    attempted: number;
    succeeded: number;
    failed: number;
    dropped: number;
    lastFailureReason: string | null;
    lastFailureAt: string | null;
  };
  redisBudget: {
    commandsTotal: number;
    monthlyFreeTierLimit: number;
    projectedMonthlyCommands: number;
    projectedPercentOfFreeTier: number;
    status: 'ok' | 'warning' | 'critical';
    byOperation: Record<string, number>;
  };
}

export function getOperationalTelemetrySnapshot(): OperationalTelemetrySnapshot {
  const parserSuccessRate =
    state.parser.total > 0
      ? Math.round((state.parser.reconciled / state.parser.total) * 10000) / 100
      : null;

  const calcFailureCount = state.calculations.failed503;
  const calcFailureRate =
    state.calculations.total > 0
      ? Math.round((calcFailureCount / state.calculations.total) * 10000) / 100
      : null;

  const freshCount = state.marketData.live + state.marketData.cached;
  const marketFreshRate =
    state.marketData.total > 0
      ? Math.round((freshCount / state.marketData.total) * 10000) / 100
      : null;

  return {
    startedAt: state.startedAt,
    snapshotAt: new Date().toISOString(),
    worker: {
      batchesTotal: state.worker.batchesTotal,
      claimedTotal: state.worker.claimedTotal,
      completedTotal: state.worker.completedTotal,
      failedTotal: state.worker.failedTotal,
      recoveredTotal: state.worker.recoveredTotal,
      avgLatencyMs: avgLatencyMs(state.worker.latency),
      maxLatencyMs: state.worker.latency.maxMs,
      lastLatencyMs: state.worker.latency.lastMs,
      recentBatches: state.worker.recentBatches.map((b) => ({ ...b })),
    },
    parser: {
      total: state.parser.total,
      reconciled: state.parser.reconciled,
      quarantined: state.parser.quarantined,
      failed: state.parser.failed,
      successRatePercent: parserSuccessRate,
      avgLatencyMs: avgLatencyMs(state.parser.latency),
      maxLatencyMs: state.parser.latency.maxMs,
      byFileType: Object.fromEntries(
        Object.entries(state.parser.byFileType).map(([k, v]) => [k, { ...v }]),
      ),
    },
    calculations: {
      total: state.calculations.total,
      pythonOk: state.calculations.pythonOk,
      tsFallback: state.calculations.tsFallback,
      pythonError4xx: state.calculations.pythonError4xx,
      failed503: state.calculations.failed503,
      failureRatePercent: calcFailureRate,
      avgLatencyMs: avgLatencyMs(state.calculations.latency),
      maxLatencyMs: state.calculations.latency.maxMs,
    },
    marketData: {
      total: state.marketData.total,
      live: state.marketData.live,
      cached: state.marketData.cached,
      stale: state.marketData.stale,
      unavailable: state.marketData.unavailable,
      freshRatePercent: marketFreshRate,
      avgProviderLatencyMs: avgLatencyMs(state.marketData.providerLatency),
      maxProviderLatencyMs: state.marketData.providerLatency.maxMs,
      lastFetchedAt: state.marketData.lastFetchedAt,
      byProvider: Object.fromEntries(
        Object.entries(state.marketData.byProvider).map(([k, v]) => [k, { ...v }]),
      ),
    },
    durableDelivery: { ...state.durableDelivery },
    redisBudget: (() => {
      const elapsedMs = Math.max(60_000, Date.now() - Date.parse(state.startedAt));
      const projectedMonthlyCommands =
        state.redisBudget.commandsTotal === 0
          ? 0
          : Math.round((state.redisBudget.commandsTotal / elapsedMs) * (30 * 24 * 60 * 60 * 1000));
      const projectedPercentOfFreeTier =
        Math.round((projectedMonthlyCommands / REDIS_MONTHLY_FREE_TIER_LIMIT) * 10000) / 100;
      const status: 'ok' | 'warning' | 'critical' =
        projectedMonthlyCommands >= REDIS_CRITICAL_MONTHLY_PACE
          ? 'critical'
          : projectedMonthlyCommands >= REDIS_WARN_MONTHLY_PACE
          ? 'warning'
          : 'ok';
      return {
        commandsTotal: state.redisBudget.commandsTotal,
        monthlyFreeTierLimit: REDIS_MONTHLY_FREE_TIER_LIMIT,
        projectedMonthlyCommands,
        projectedPercentOfFreeTier,
        status,
        byOperation: { ...state.redisBudget.byOperation },
      };
    })(),
  };
}

export function resetOperationalTelemetryForTests(): void {
  state.startedAt = new Date().toISOString();
  state.worker = {
    batchesTotal: 0,
    claimedTotal: 0,
    completedTotal: 0,
    failedTotal: 0,
    recoveredTotal: 0,
    latency: emptyLatencyStats(),
    recentBatches: [],
  };
  state.parser = {
    total: 0,
    reconciled: 0,
    quarantined: 0,
    failed: 0,
    latency: emptyLatencyStats(),
    byFileType: {},
  };
  state.calculations = {
    total: 0,
    pythonOk: 0,
    tsFallback: 0,
    pythonError4xx: 0,
    failed503: 0,
    latency: emptyLatencyStats(),
  };
  state.marketData = {
    total: 0,
    live: 0,
    cached: 0,
    stale: 0,
    unavailable: 0,
    providerLatency: emptyLatencyStats(),
    byProvider: {},
    lastFetchedAt: null,
  };
  state.durableDelivery = {
    attempted: 0,
    succeeded: 0,
    failed: 0,
    dropped: 0,
    lastFailureReason: null,
    lastFailureAt: null,
  };
  state.redisBudget = {
    commandsTotal: 0,
    warnedThreshold: false,
    criticalThreshold: false,
    byOperation: {},
  };
  state.apiFailures = {
    total: 0,
    consecutive: 0,
    lastStatus: null,
    lastPath: null,
    lastAt: null,
  };
  state.reconciliation = {
    errorsTotal: 0,
    openHighSeverity: 0,
    lastAt: null,
  };
  state.backups = {
    failedBackups: 0,
    missedSchedules: 0,
    failedRestoreVerifications: 0,
    lastCheckedAt: null,
  };
}

export function recordApiFailureTelemetry(status: number, path?: string): void {
  if (status >= 500) {
    state.apiFailures.total += 1;
    state.apiFailures.consecutive += 1;
    state.apiFailures.lastStatus = status;
    state.apiFailures.lastPath = (path || '').slice(0, 120) || null;
    state.apiFailures.lastAt = new Date().toISOString();
  } else if (status > 0 && status < 500) {
    state.apiFailures.consecutive = 0;
  }
}

export function recordReconciliationTelemetry(errorsCount: number, openHighSeverity = 0): void {
  state.reconciliation.errorsTotal += Math.max(0, Math.round(errorsCount || 0));
  state.reconciliation.openHighSeverity = Math.max(0, Math.round(openHighSeverity || 0));
  state.reconciliation.lastAt = new Date().toISOString();
}

export function recordBackupAlertTelemetry(input: {
  failedBackups?: number;
  missedSchedules?: number;
  failedRestoreVerifications?: number;
}): void {
  if (typeof input.failedBackups === 'number') {
    state.backups.failedBackups = Math.max(0, Math.round(input.failedBackups));
  }
  if (typeof input.missedSchedules === 'number') {
    state.backups.missedSchedules = Math.max(0, Math.round(input.missedSchedules));
  }
  if (typeof input.failedRestoreVerifications === 'number') {
    state.backups.failedRestoreVerifications = Math.max(0, Math.round(input.failedRestoreVerifications));
  }
  state.backups.lastCheckedAt = new Date().toISOString();
}

export function evaluateOperationalAlerts(overrides?: {
  redisUnhealthy?: boolean;
  pythonUnhealthy?: boolean;
  pythonConsecutiveFailures?: number;
}): OperationalAlertItem[] {
  const alerts: OperationalAlertItem[] = [];
  if (state.backups.failedBackups > 0) {
    alerts.push({
      code: 'FAILED_BACKUPS',
      severity: 'critical',
      message: `${state.backups.failedBackups} failed scheduled database backup(s) detected.`,
      actionRequired: 'Inspect GitHub Actions supabase_backup.yml logs and production-backup secrets.',
      observedValue: state.backups.failedBackups,
      threshold: 0,
    });
  }
  if (state.backups.missedSchedules > 0) {
    alerts.push({
      code: 'MISSED_BACKUP_SCHEDULE',
      severity: 'critical',
      message: `${state.backups.missedSchedules} missed backup schedule window(s) (>26h without success).`,
      actionRequired: 'Check pending/stalled backup runs and trigger manual workflow_dispatch backup.',
      observedValue: state.backups.missedSchedules,
      threshold: 0,
    });
  }
  if (state.backups.failedRestoreVerifications > 0) {
    alerts.push({
      code: 'FAILED_RESTORE_VERIFICATION',
      severity: 'critical',
      message: `${state.backups.failedRestoreVerifications} isolated backup restore verification failure(s).`,
      actionRequired: 'Inspect scripts/verifyBackupRestore.sh and verify BACKUP_ENCRYPTION_PASSPHRASE integrity.',
      observedValue: state.backups.failedRestoreVerifications,
      threshold: 0,
    });
  }
  if (overrides?.redisUnhealthy) {
    alerts.push({
      code: 'REDIS_OUTAGE',
      severity: 'critical',
      message: 'Upstash Redis health ping failed or timed out.',
      actionRequired: 'Security-sensitive rate limiting and distributed delegation replay fail closed; restore Redis.',
      observedValue: 1,
      threshold: 0,
    });
  }
  const pyFailures = overrides?.pythonConsecutiveFailures ?? state.calculations.failed503;
  if (overrides?.pythonUnhealthy || pyFailures >= 3) {
    alerts.push({
      code: 'PYTHON_ENGINE_OVERLOAD',
      severity: 'critical',
      message: `Python calculation engine unavailable or experiencing 503 overload (failures=${pyFailures}).`,
      actionRequired: 'Inspect Vercel Python calculation service concurrency, timeouts, and /api/py/calculations/health.',
      observedValue: pyFailures,
      threshold: 3,
    });
  }
  if (state.parser.failed > 0) {
    alerts.push({
      code: 'FAILED_STATEMENT_IMPORTS',
      severity: 'warning',
      message: `${state.parser.failed} statement import(s) failed parsing.`,
      actionRequired: 'Inspect statement_attachment_jobs errors and password/MIME/parser diagnostics.',
      observedValue: state.parser.failed,
      threshold: 0,
    });
  }
  if (state.reconciliation.errorsTotal > 0 || state.reconciliation.openHighSeverity > 0) {
    alerts.push({
      code: 'RECONCILIATION_ERRORS',
      severity: 'warning',
      message: `Reconciliation errors=${state.reconciliation.errorsTotal}, highSeverityOpen=${state.reconciliation.openHighSeverity}.`,
      actionRequired: 'Review open reconciliation_issues mismatches before trusting portfolio closing valuations.',
      observedValue: state.reconciliation.errorsTotal + state.reconciliation.openHighSeverity,
      threshold: 0,
    });
  }
  const staleFxCount = state.marketData.stale + state.marketData.unavailable;
  if (staleFxCount >= 5) {
    alerts.push({
      code: 'STALE_FX_INPUTS',
      severity: 'warning',
      message: `${staleFxCount} stale or unavailable market/FX valuation inputs recorded.`,
      actionRequired: 'Check upstream FX/market quote providers and verify valuationMetadata.isPartialFallback handling.',
      observedValue: staleFxCount,
      threshold: 5,
    });
  }
  if (state.apiFailures.consecutive >= 5) {
    alerts.push({
      code: 'REPEATED_API_FAILURES',
      severity: 'critical',
      message: `${state.apiFailures.consecutive} consecutive HTTP 5xx API failures observed (last=${state.apiFailures.lastPath || 'unknown'}).`,
      actionRequired: 'Inspect server logs and downstream Supabase/Python/Redis dependency health.',
      observedValue: state.apiFailures.consecutive,
      threshold: 5,
    });
  }
  return alerts;
}
