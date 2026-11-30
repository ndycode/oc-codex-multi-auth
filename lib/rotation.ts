/**
 * Rotation Strategy Module
 *
 * Implements health-based account selection with token bucket rate limiting.
 * Ported from antigravity-auth rotation logic for optimal account rotation
 * when rate limits are encountered.
 */

import { createLogger } from "./logger.js";

const log = createLogger("rotation");

/**
 * Re-key a map whose keys are `${accountIndex}` or `${accountIndex}:${quotaKey}`
 * after the account at `removedIndex` is removed and survivors are reindexed
 * in place (every account at a higher position shifts down by one).
 *
 * Entries for the removed index are dropped; entries for higher indices are
 * shifted down by one so per-account state stays attached to the right account.
 * Keys that don't parse to a leading integer are preserved untouched.
 */
export function remapIndexedKeys<V>(
  source: Map<string, V>,
  removedIndex: number,
): Map<string, V> {
  const next = new Map<string, V>();
  for (const [key, value] of source.entries()) {
    const colon = key.indexOf(":");
    const indexPart = colon === -1 ? key : key.slice(0, colon);
    const suffix = colon === -1 ? "" : key.slice(colon);
    const parsed = Number(indexPart);
    if (!Number.isInteger(parsed) || `${parsed}` !== indexPart) {
      // Not an index-keyed entry; keep as-is.
      next.set(key, value);
      continue;
    }
    if (parsed === removedIndex) {
      // Drop the removed account's state entirely.
      continue;
    }
    const newIndex = parsed > removedIndex ? parsed - 1 : parsed;
    next.set(`${newIndex}${suffix}`, value);
  }
  return next;
}

// ============================================================================
// Health Score Tracking
// ============================================================================

export interface HealthScoreConfig {
  /** Points added on successful request */
  successDelta: number;
  /** Points deducted on rate limit (negative) */
  rateLimitDelta: number;
  /** Points deducted on other failures (negative) */
  failureDelta: number;
  /** Maximum health score */
  maxScore: number;
  /** Minimum health score */
  minScore: number;
  /** Points recovered per hour of inactivity */
  passiveRecoveryPerHour: number;
}

export const DEFAULT_HEALTH_SCORE_CONFIG: HealthScoreConfig = {
  successDelta: 1,
  rateLimitDelta: -10,
  failureDelta: -20,
  maxScore: 100,
  minScore: 0,
  passiveRecoveryPerHour: 2,
};

interface HealthEntry {
  score: number;
  lastUpdated: number;
  consecutiveFailures: number;
}

const ROTATION_KEY_CACHE_QUOTA_LIMIT = 64;
const ROTATION_KEY_CACHE_INDEX_LIMIT = 256;

function deleteOldestMapKey<K, V>(map: Map<K, V>): void {
  const oldest = map.keys().next();
  if (!oldest.done) map.delete(oldest.value);
}

/**
 * Bounded memoization for rotation lookup keys.
 *
 * The maps these keys index can legitimately hold state for every pair, but
 * merely reading a missing pair must not retain strings forever. Keep the hot
 * bounded working set only: eviction never changes behavior because the key is
 * deterministic and can be rebuilt on the next lookup.
 */
class BoundedRotationKeyCache {
  private readonly byQuota = new Map<string | undefined, Map<number, string>>();

  get(accountIndex: number, quotaKey?: string): string {
    let byIndex = this.byQuota.get(quotaKey);
    if (!byIndex) {
      if (this.byQuota.size >= ROTATION_KEY_CACHE_QUOTA_LIMIT) {
        deleteOldestMapKey(this.byQuota);
      }
      byIndex = new Map();
      this.byQuota.set(quotaKey, byIndex);
    }
    let key = byIndex.get(accountIndex);
    if (!key) {
      if (byIndex.size >= ROTATION_KEY_CACHE_INDEX_LIMIT) {
        deleteOldestMapKey(byIndex);
      }
      key = quotaKey ? `${accountIndex}:${quotaKey}` : `${accountIndex}`;
      byIndex.set(accountIndex, key);
    }
    return key;
  }

  delete(accountIndex: number, quotaKey?: string): void {
    const byIndex = this.byQuota.get(quotaKey);
    if (!byIndex) return;
    byIndex.delete(accountIndex);
    if (byIndex.size === 0) this.byQuota.delete(quotaKey);
  }

  clear(): void {
    this.byQuota.clear();
  }

  size(): number {
    let total = 0;
    for (const byIndex of this.byQuota.values()) total += byIndex.size;
    return total;
  }
}

/**
 * Tracks health scores for accounts to prioritize healthy accounts.
 * Accounts with higher health scores are preferred for selection.
 */
export class HealthScoreTracker {
  private entries: Map<string, HealthEntry> = new Map();
  private readonly keyCache = new BoundedRotationKeyCache();
  private config: HealthScoreConfig;

  constructor(config: Partial<HealthScoreConfig> = {}) {
    this.config = { ...DEFAULT_HEALTH_SCORE_CONFIG, ...config };
  }

  private getKey(accountIndex: number, quotaKey?: string): string {
    // Rotation evaluates every account against the same quota key once per
    // selection. Reusing those bounded key strings avoids most selector
    // allocation; eviction is safe because the key is deterministic.
    return this.keyCache.get(accountIndex, quotaKey);
  }

  private applyPassiveRecovery(entry: HealthEntry): number {
    const now = Date.now();
    // Elapsed time is clamped at zero. `lastUpdated` is always stamped with
    // Date.now() at write time, so a negative interval means the clock moved
    // backwards (NTP correction, a resumed VM) — and an unclamped negative
    // interval turns recovery into a penalty, driving the score arbitrarily far
    // below minScore instead of leaving it where it was. Measured: -17440.
    const hoursSinceUpdate = Math.max(0, now - entry.lastUpdated) / (1000 * 60 * 60);
    const recovery = hoursSinceUpdate * this.config.passiveRecoveryPerHour;
    return Math.min(entry.score + recovery, this.config.maxScore);
  }

  getScore(accountIndex: number, quotaKey?: string): number {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.entries.get(key);
    if (!entry) return this.config.maxScore;
    return this.applyPassiveRecovery(entry);
  }

  getConsecutiveFailures(accountIndex: number, quotaKey?: string): number {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.entries.get(key);
    return entry?.consecutiveFailures ?? 0;
  }

  recordSuccess(accountIndex: number, quotaKey?: string): void {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.entries.get(key);
    const baseScore = entry ? this.applyPassiveRecovery(entry) : this.config.maxScore;
    const newScore = Math.min(baseScore + this.config.successDelta, this.config.maxScore);
    this.entries.set(key, {
      score: newScore,
      lastUpdated: Date.now(),
      consecutiveFailures: 0,
    });
  }

  recordRateLimit(accountIndex: number, quotaKey?: string): void {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.entries.get(key);
    const baseScore = entry ? this.applyPassiveRecovery(entry) : this.config.maxScore;
    const newScore = Math.max(baseScore + this.config.rateLimitDelta, this.config.minScore);
    this.entries.set(key, {
      score: newScore,
      lastUpdated: Date.now(),
      consecutiveFailures: (entry?.consecutiveFailures ?? 0) + 1,
    });
  }

  recordFailure(accountIndex: number, quotaKey?: string): void {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.entries.get(key);
    const baseScore = entry ? this.applyPassiveRecovery(entry) : this.config.maxScore;
    const newScore = Math.max(baseScore + this.config.failureDelta, this.config.minScore);
    this.entries.set(key, {
      score: newScore,
      lastUpdated: Date.now(),
      consecutiveFailures: (entry?.consecutiveFailures ?? 0) + 1,
    });
  }

  reset(accountIndex: number, quotaKey?: string): void {
    const key = quotaKey ? `${accountIndex}:${quotaKey}` : `${accountIndex}`;
    this.entries.delete(key);
    this.keyCache.delete(accountIndex, quotaKey);
  }

  /**
   * Re-key entries after an account at `removedIndex` is removed and the
   * survivors are reindexed in place. Entries for the removed index are
   * dropped; entries for higher indices shift down by one so they stay
   * attached to the same account. Without this, survivors would inherit the
   * removed (or a shifted neighbor's) health state — see removeAccount.
   */
  remapAfterRemoval(removedIndex: number): void {
    this.entries = remapIndexedKeys(this.entries, removedIndex);
  }

  clear(): void {
    this.entries.clear();
    this.keyCache.clear();
  }

  /** Cache size exposed only for focused regression tests. */
  keyCacheSizeForTests(): number {
    return this.keyCache.size();
  }
}

// ============================================================================
// Token Bucket Rate Limiting
// ============================================================================

export interface TokenBucketConfig {
  /** Maximum tokens in bucket */
  maxTokens: number;
  /** Tokens regenerated per minute */
  tokensPerMinute: number;
}

export const DEFAULT_TOKEN_BUCKET_CONFIG: TokenBucketConfig = {
  maxTokens: 50,
  tokensPerMinute: 6,
};

const TOKEN_REFUND_WINDOW_MS = 30_000;

interface TokenBucketEntry {
  tokens: number;
  lastRefill: number;
  consumptions: number[];
}

/**
 * Client-side token bucket for rate limiting requests per account.
 * Prevents sending requests to accounts that are likely to be rate-limited.
 */
export class TokenBucketTracker {
  private buckets: Map<string, TokenBucketEntry> = new Map();
  private readonly keyCache = new BoundedRotationKeyCache();
  private config: TokenBucketConfig;

  constructor(config: Partial<TokenBucketConfig> = {}) {
    this.config = { ...DEFAULT_TOKEN_BUCKET_CONFIG, ...config };
  }

  private getKey(accountIndex: number, quotaKey?: string): string {
    // Rotation evaluates every account against the same quota key once per
    // selection. Reusing those bounded key strings avoids most selector
    // allocation; eviction is safe because the key is deterministic.
    return this.keyCache.get(accountIndex, quotaKey);
  }

  private refillTokens(entry: TokenBucketEntry): number {
    const now = Date.now();
    // Elapsed time is clamped at zero, matching the identical guard in
    // HealthScoreTracker.applyPassiveRecovery: `lastRefill` is stamped with
    // Date.now() at write time, so a negative interval means the host clock
    // moved backwards (NTP correction, a resumed VM) — and an unclamped
    // negative interval turns refill into a drain, pushing the bucket below
    // zero and leaving the account unselectable until wall time catches up.
    const minutesSinceRefill = Math.max(0, now - entry.lastRefill) / (1000 * 60);
    const tokensToAdd = minutesSinceRefill * this.config.tokensPerMinute;
    return Math.min(entry.tokens + tokensToAdd, this.config.maxTokens);
  }

  getTokens(accountIndex: number, quotaKey?: string): number {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.buckets.get(key);
    if (!entry) return this.config.maxTokens;
    return this.refillTokens(entry);
  }

  /**
   * Whether at least one token is currently available (after refill). Used by
   * the rotation selectors to skip an account whose local proactive limiter is
   * depleted WITHOUT writing any persisted state — the token bucket is an
   * in-memory, per-process signal and must never leak into the cross-process
   * accounts file (see issue: local depletion previously spuriously
   * rate-limited healthy accounts in other processes).
   */
  hasToken(accountIndex: number, quotaKey?: string): boolean {
    return this.getTokens(accountIndex, quotaKey) >= 1;
  }

  /**
   * Milliseconds until at least one token is available. Returns 0 when a token
   * is available now. Used by the wait-time calculation so a fully
   * token-depleted pool waits for refill instead of failing fast.
   */
  msUntilToken(accountIndex: number, quotaKey?: string): number {
    const current = this.getTokens(accountIndex, quotaKey);
    if (current >= 1) return 0;
    const deficit = 1 - current;
    const perMs = this.config.tokensPerMinute / 60_000;
    if (perMs <= 0) return Number.POSITIVE_INFINITY;
    return Math.ceil(deficit / perMs);
  }

  /**
   * Attempt to consume a token. Returns true if successful, false if bucket is empty.
   */
  tryConsume(accountIndex: number, quotaKey?: string): boolean {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.buckets.get(key);
    const currentTokens = entry ? this.refillTokens(entry) : this.config.maxTokens;

    if (currentTokens < 1) {
      return false;
    }

    const now = Date.now();
    const cutoff = now - TOKEN_REFUND_WINDOW_MS;
    const consumptions = (entry?.consumptions ?? []).filter(
      (timestamp) => timestamp >= cutoff
    );
    consumptions.push(now);

    this.buckets.set(key, {
      tokens: currentTokens - 1,
      lastRefill: now,
      consumptions,
    });
    return true;
  }

  /**
   * Attempt to refund a token consumed within the refund window.
   * Use this when a request fails due to network errors (not rate limits).
   * @returns true if refund was successful, false if no valid consumption found
   */
  refundToken(accountIndex: number, quotaKey?: string): boolean {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.buckets.get(key);
    if (!entry || entry.consumptions.length === 0) return false;

    const now = Date.now();
    const cutoff = now - TOKEN_REFUND_WINDOW_MS;

    const validIndex = entry.consumptions.findIndex(
      (timestamp) => timestamp >= cutoff
    );
    if (validIndex === -1) return false;

    entry.consumptions.splice(validIndex, 1);
    const currentTokens = this.refillTokens(entry);
    this.buckets.set(key, {
      tokens: Math.min(currentTokens + 1, this.config.maxTokens),
      lastRefill: now,
      consumptions: entry.consumptions,
    });

    return true;
  }

  /**
   * Drain tokens on rate limit to prevent immediate retries.
   */
  drain(accountIndex: number, quotaKey?: string, drainAmount: number = 10): void {
    const key = this.getKey(accountIndex, quotaKey);
    const entry = this.buckets.get(key);
    const currentTokens = entry ? this.refillTokens(entry) : this.config.maxTokens;
    this.buckets.set(key, {
      tokens: Math.max(0, currentTokens - drainAmount),
      lastRefill: Date.now(),
      consumptions: entry?.consumptions ?? [],
    });
  }

  reset(accountIndex: number, quotaKey?: string): void {
    const key = quotaKey ? `${accountIndex}:${quotaKey}` : `${accountIndex}`;
    this.buckets.delete(key);
    this.keyCache.delete(accountIndex, quotaKey);
  }

  /**
   * Re-key buckets after an account at `removedIndex` is removed and the
   * survivors are reindexed in place. Mirrors HealthScoreTracker.remapAfterRemoval.
   */
  remapAfterRemoval(removedIndex: number): void {
    this.buckets = remapIndexedKeys(this.buckets, removedIndex);
  }

  clear(): void {
    this.buckets.clear();
    this.keyCache.clear();
  }

  /** Cache size exposed only for focused regression tests. */
  keyCacheSizeForTests(): number {
    return this.keyCache.size();
  }
}

// ============================================================================
// Hybrid Account Selection
// ============================================================================

export interface AccountWithMetrics {
  index: number;
  isAvailable: boolean;
  lastUsed: number;
}

export interface HybridSelectionConfig {
  /** Weight for health score (default: 2) */
  healthWeight: number;
  /** Weight for token count (default: 5) */
  tokenWeight: number;
  /** Weight for freshness/last used (default: 2.0) */
  freshnessWeight: number;
}

export const DEFAULT_HYBRID_SELECTION_CONFIG: HybridSelectionConfig = {
  healthWeight: 2,
  tokenWeight: 5,
  freshnessWeight: 2.0,
};

/**
 * Selects the best account using a hybrid scoring strategy.
 *
 * Score = (health * healthWeight) + (tokens * tokenWeight) + (freshness * freshnessWeight)
 *
 * Where:
 * - health: Account health score (0-100)
 * - tokens: Available tokens in bucket (0-maxTokens)
 * - freshness: Hours since last used (higher = more fresh for rotation)
 */
export interface HybridSelectionOptions {
  pidOffsetEnabled?: boolean;
}

export function selectHybridAccount(
  accounts: AccountWithMetrics[],
  healthTracker: HealthScoreTracker,
  tokenTracker: TokenBucketTracker,
  quotaKey?: string,
  config: Partial<HybridSelectionConfig> = {},
  options: HybridSelectionOptions = {},
): AccountWithMetrics | null {
  const healthWeight = config.healthWeight ?? DEFAULT_HYBRID_SELECTION_CONFIG.healthWeight;
  const tokenWeight = config.tokenWeight ?? DEFAULT_HYBRID_SELECTION_CONFIG.tokenWeight;
  const freshnessWeight = config.freshnessWeight ?? DEFAULT_HYBRID_SELECTION_CONFIG.freshnessWeight;

  // Scan availability without materializing a filtered candidate array. Large
  // pools call this once per retry/probe; the array and per-account key strings
  // used to dominate selector allocation even though the result is one account.
  let availableCount = 0;
  let onlyAvailable: AccountWithMetrics | null = null;
  let leastRecentlyUsed: AccountWithMetrics | null = null;
  let oldestTime = Infinity;
  for (const account of accounts) {
    if (account.isAvailable) {
      availableCount += 1;
      onlyAvailable = account;
    }
    if (account.lastUsed < oldestTime) {
      oldestTime = account.lastUsed;
      leastRecentlyUsed = account;
    }
  }

  if (availableCount === 0) {
    return accounts.length === 0 ? null : leastRecentlyUsed;
  }
  if (availableCount === 1) return onlyAvailable;

  const now = Date.now();
  let bestAccount: AccountWithMetrics | null = null;
  let bestScore = -Infinity;
  let bestHealth = 0;
  let bestTokens = 0;

  // PID offset: distribute account selection across parallel processes
  // Each process gets a small deterministic bonus based on its PID
  const pidBonus = options.pidOffsetEnabled ? (process.pid % 100) * 0.01 : 0;

  for (const account of accounts) {
    if (!account.isAvailable) continue;
    const health = healthTracker.getScore(account.index, quotaKey);
    const tokens = tokenTracker.getTokens(account.index, quotaKey);
    const hoursSinceUsed = (now - account.lastUsed) / (1000 * 60 * 60);

    let score =
      health * healthWeight +
      tokens * tokenWeight +
      hoursSinceUsed * freshnessWeight;

    // PID-based offset distributes selection across parallel agents
    if (options.pidOffsetEnabled) {
      score += ((account.index * 0.131 + pidBonus) % 1) * freshnessWeight * 0.1;
    }

    if (score > bestScore) {
      bestScore = score;
      bestAccount = account;
      bestHealth = health;
      bestTokens = tokens;
    }
  }

  if (bestAccount) {
    log.debug("Selected account", {
      index: bestAccount.index,
      health: Math.round(bestHealth),
      tokens: Math.round(bestTokens),
      score: Math.round(bestScore),
      candidateCount: availableCount,
    });
  }

  return bestAccount;
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Adds random jitter to a delay value.
 * @param baseMs - Base delay in milliseconds
 * @param jitterFactor - Jitter factor (0-1), default 0.1 (10%)
 * @returns Delay with jitter applied
 */
export function addJitter(baseMs: number, jitterFactor: number = 0.1): number {
  const jitter = baseMs * jitterFactor * (Math.random() * 2 - 1);
  return Math.max(0, Math.floor(baseMs + jitter));
}

/**
 * Returns a random delay within a range.
 * @param minMs - Minimum delay in milliseconds
 * @param maxMs - Maximum delay in milliseconds
 * @returns Random delay within range
 */
export function randomDelay(minMs: number, maxMs: number): number {
  return Math.floor(minMs + Math.random() * (maxMs - minMs));
}

/**
 * Calculates exponential backoff with jitter.
 * @param attempt - Attempt number (1-based)
 * @param baseMs - Base delay in milliseconds
 * @param maxMs - Maximum delay in milliseconds
 * @param jitterFactor - Jitter factor (0-1)
 * @returns Backoff delay with jitter
 */
export function exponentialBackoff(
  attempt: number,
  baseMs: number = 1000,
  maxMs: number = 60000,
  jitterFactor: number = 0.1,
): number {
  const delay = Math.min(baseMs * Math.pow(2, attempt - 1), maxMs);
  return addJitter(delay, jitterFactor);
}

// ============================================================================
// Singleton Instances
// ============================================================================

let healthTrackerInstance: HealthScoreTracker | null = null;
let tokenTrackerInstance: TokenBucketTracker | null = null;

export function getHealthTracker(config?: Partial<HealthScoreConfig>): HealthScoreTracker {
  if (!healthTrackerInstance) {
    healthTrackerInstance = new HealthScoreTracker(config);
  }
  return healthTrackerInstance;
}

export function getTokenTracker(config?: Partial<TokenBucketConfig>): TokenBucketTracker {
  if (!tokenTrackerInstance) {
    tokenTrackerInstance = new TokenBucketTracker(config);
  }
  return tokenTrackerInstance;
}

export function resetTrackers(): void {
  healthTrackerInstance?.clear();
  tokenTrackerInstance?.clear();
}
