/**
 * Event-driven message delivery.
 *
 * Sole owner of message delivery — the health monitor does not participate.
 * Triggered immediately on enqueue via tryDeliver(agentName), with a drain
 * loop (6s interval, max 20 attempts) for batch delivery. A periodic sweep
 * picks up whatever a drain loop left behind, once the agent is reachable.
 *
 * Delivery is immediate when an agent can accept lifecycle actions. The
 * dispatcher does not gate on pane capture or persisted idle state.
 *
 * Race safety: the draining set prevents concurrent drain loops for the
 * same agent. A drain loop owns exclusive delivery rights until it finishes
 * or exhausts its attempts.
 */

import { Database } from './database.ts';
import type { LockManager } from '../shared/lock.ts';
import type { ProxyCommand, ProxyResponse, PendingMessage, DashboardMessage, AgentRecord } from '../shared/types.ts';
import { canSuspend } from '../shared/agent-entity.ts';
import { deliverToAgent, resumeAgent, type LifecycleContext } from './lifecycle.ts';

export type MessageDispatcherOptions = {
  db: Database;
  locks: LockManager;
  proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  orchestratorHost: string;
  onQueueUpdate?: (message: PendingMessage) => void;
  onDashboardMessage?: (message: DashboardMessage) => void;
  onMessageDelivered?: (agentName: string) => void;
  /** Called after a suspended agent is woken for a pending message. */
  onAgentUpdate?: (agentName: string) => void;
  /** Resume implementation; defaults to lifecycle.resumeAgent. Injectable for tests. */
  resumeAgentFn?: (ctx: LifecycleContext, name: string) => Promise<unknown>;
};

export class MessageDispatcher {
  private readonly db: Database;
  private readonly locks: LockManager;
  private readonly proxyDispatch: (proxyId: string, command: ProxyCommand) => Promise<ProxyResponse>;
  private readonly orchestratorHost: string;
  private readonly onQueueUpdate: (message: PendingMessage) => void;
  private readonly onDashboardMessage: (message: DashboardMessage) => void;
  private readonly onMessageDelivered: (agentName: string) => void;
  private readonly onAgentUpdate: (agentName: string) => void;
  private readonly resumeAgentFn: (ctx: LifecycleContext, name: string) => Promise<unknown>;
  /** Agents with a wake-on-message resume in flight; blocks a second trigger. */
  private readonly resumesInFlight = new Set<string>();
  private readonly drainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Guards against concurrent drain loops for the same agent. */
  private readonly draining = new Set<string>();
  /**
   * Per-agent in-flight delivery guard (duplicate-paste fix from upstream
   * sammons/agentic-collab@543683a, ported as T4 in PR with cherry-picks).
   * A message stays status='pending' while its paste is in flight —
   * markAttemptStarted only stamps last_attempt_at — so a concurrent
   * tryDeliver (event-driven enqueue, startup drainPending sweep) racing
   * an active delivery re-reads the same head row and pastes it twice.
   * The queue then shows ONE delivered row (markMessageDelivered is
   * idempotent) while the agent received two copies. Delivery per agent
   * is exclusive; losers return undelivered and the drain loop retries.
   */
  private readonly deliveriesInFlight = new Set<string>();
  /**
   * Cool-down timestamps per agent (Race 2 fix).
   * After compact/interrupt operations, delivery waits for the agent to
   * process the command before sending messages to avoid interleaving.
   */
  private readonly coolDownUntil = new Map<string, number>();
  private static readonly DRAIN_INTERVAL_MS = 6000;
  private static readonly DRAIN_MAX_ATTEMPTS = 20;
  private static readonly SWEEP_INTERVAL_MS = 60_000;
  /** A message still undelivered after this long fails, and its sender is told. */
  static readonly MAX_PENDING_HOURS = 24;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Cool-down period after lifecycle operations (ms). */
  static readonly LIFECYCLE_COOLDOWN_MS = 300;

  constructor(opts: MessageDispatcherOptions) {
    this.db = opts.db;
    this.locks = opts.locks;
    this.proxyDispatch = opts.proxyDispatch;
    this.orchestratorHost = opts.orchestratorHost;
    this.onQueueUpdate = opts.onQueueUpdate ?? (() => {});
    this.onDashboardMessage = opts.onDashboardMessage ?? (() => {});
    this.onMessageDelivered = opts.onMessageDelivered ?? (() => {});
    this.onAgentUpdate = opts.onAgentUpdate ?? (() => {});
    this.resumeAgentFn = opts.resumeAgentFn ?? ((ctx, name) => resumeAgent(ctx, name));
  }

  /**
   * Wake a suspended agent that has a deliverable message waiting. Only the
   * `suspended` state qualifies: failed and void agents need an operator.
   * One resume at a time per agent; callers re-read the agent afterwards and
   * deliver normally once it is active.
   */
  private async wakeIfSuspended(agentName: string): Promise<void> {
    const agent = this.db.getAgent(agentName);
    if (!agent || !agent.proxyId || agent.state !== 'suspended') return;
    if (this.resumesInFlight.has(agentName)) return;
    if (this.db.getDeliverableMessages(agentName).length === 0) return;

    this.resumesInFlight.add(agentName);
    try {
      console.log(`[dispatcher] ${agentName} is suspended with a pending message, resuming`);
      await this.resumeAgentFn(this.makeLifecycleCtx(), agentName);
      this.db.logEvent(agentName, 'resumed_for_message');
      this.signalLifecycleOp(agentName);
      this.onAgentUpdate(agentName);
    } catch (err) {
      console.error(`[dispatcher] Wake-on-message resume failed for ${agentName}:`, (err as Error).message);
      this.db.logEvent(agentName, 'resume_for_message_failed', undefined, { error: (err as Error).message });
      this.onAgentUpdate(agentName);
    } finally {
      this.resumesInFlight.delete(agentName);
    }
  }

  /**
   * Attempt immediate delivery of pending messages to an agent.
   * Called on enqueue from API routes (event-driven, sub-second).
   *
   * Returns true if a message was delivered, false otherwise.
   * Schedules a drain loop on both success (for remaining messages) and
   * failure (to retry delivery) — preventing fire-and-forget loss.
   */
  async tryDeliver(agentName: string): Promise<boolean> {
    await this.wakeIfSuspended(agentName);

    const agent = this.db.getAgent(agentName);
    if (!agent || !this.isReachable(agent)) {
      console.log(`[dispatcher] Cannot deliver to ${agentName}: ${!agent ? 'not found' : !agent.proxyId ? 'no proxy' : `state=${agent.state}, proxy=${agent.proxyId}`}`);
      // Still schedule drain if there are pending messages — agent may become available
      const pending = this.db.getDeliverableMessages(agentName);
      if (pending.length > 0) {
        this.scheduleDrain(agentName);
      }
      return false;
    }

    const delivered = await this.deliverNextMessage(agentName);
    // Schedule drain on both success (more messages) and failure (retry)
    // This prevents fire-and-forget error swallowing (Race 1)
    // Use hasPendingMessages instead of getDeliverableMessages to include
    // messages with future next_attempt_at (in backoff state)
    if (this.db.hasPendingMessages(agentName)) {
      this.scheduleDrain(agentName);
    }
    return delivered;
  }

  /**
   * Sweep all agents with pending messages and trigger delivery.
   * Called at startup to resume delivery of messages queued before restart.
   */
  async drainPending(): Promise<void> {
    this.db.releaseInterruptedAttempts();
    this.expireOldMessages();
    const agents = this.db.agentsWithPendingMessages();
    if (agents.length === 0) return;
    console.log(`[dispatcher] Startup sweep: ${agents.length} agent(s) with pending messages`);
    for (const agentName of agents) {
      this.tryDeliver(agentName).catch((err) => {
        console.error(`[dispatcher] Startup delivery failed for ${agentName}:`, (err as Error).message);
      });
    }
  }

  /** Start the periodic sweep. Call after drainPending. */
  startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.sweep().catch((err) => {
        console.error('[dispatcher] Sweep failed:', (err as Error).message);
      });
    }, MessageDispatcher.SWEEP_INTERVAL_MS);
  }

  /**
   * Fail messages that are too old, then retry the rest for every reachable agent.
   * Suspended agents are left alone: waking them is tied to a new message arriving.
   */
  async sweep(): Promise<void> {
    this.expireOldMessages();
    for (const agentName of this.db.agentsWithPendingMessages()) {
      const agent = this.db.getAgent(agentName);
      if (!agent || !this.isReachable(agent)) continue;
      if (this.db.getDeliverableMessages(agentName).length === 0) continue;
      try {
        await this.tryDeliver(agentName);
      } catch (err) {
        console.error(`[dispatcher] Sweep delivery failed for ${agentName}:`, (err as Error).message);
      }
    }
  }

  private isReachable(agent: AgentRecord): boolean {
    return canSuspend(agent) && !!agent.proxyId && this.db.getProxy(agent.proxyId) !== undefined;
  }

  private expireOldMessages(): void {
    for (const message of this.db.expirePendingMessages(MessageDispatcher.MAX_PENDING_HOURS)) {
      console.log(`[dispatcher] Message ${message.id} to ${message.targetAgent} expired undelivered`);
      this.onQueueUpdate(message);
      // Counts above the limit come from an old bug that postponed messages for months.
      // Those senders have long moved on, so do not wake them.
      if (message.retryCount <= Database.MAX_DELIVERY_RETRIES) this.notifySender(message);
    }
  }

  /**
   * Clean up drain timers on shutdown.
   */
  stop(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    for (const timer of this.drainTimers.values()) {
      clearTimeout(timer);
    }
    this.drainTimers.clear();
    this.draining.clear();
    this.deliveriesInFlight.clear();
    this.coolDownUntil.clear();
  }

  /**
   * Signal that a lifecycle operation completed for an agent.
   * Delivery will wait for LIFECYCLE_COOLDOWN_MS before sending messages
   * to avoid command interleaving in the agent's tmux pane (Race 2 fix).
   */
  signalLifecycleOp(agentName: string): void {
    const coolDownEnd = Date.now() + MessageDispatcher.LIFECYCLE_COOLDOWN_MS;
    this.coolDownUntil.set(agentName, coolDownEnd);
  }

  /**
   * Wait for any active cool-down period to expire.
   * Returns immediately if no cool-down is active.
   */
  private async waitForCoolDown(agentName: string): Promise<void> {
    const coolDownEnd = this.coolDownUntil.get(agentName);
    if (!coolDownEnd) return;

    const now = Date.now();
    if (now >= coolDownEnd) {
      this.coolDownUntil.delete(agentName);
      return;
    }

    const waitMs = coolDownEnd - now;
    console.log(`[dispatcher] ${agentName}: waiting ${waitMs}ms for lifecycle cool-down`);
    await new Promise(resolve => setTimeout(resolve, waitMs));
    this.coolDownUntil.delete(agentName);
  }

  /**
   * Schedule a drain loop to deliver remaining queued messages.
   * Retries every DRAIN_INTERVAL_MS until queue is empty or max attempts reached.
   *
   * Race-safe: the draining set prevents concurrent drain loops for the same agent.
   * The flag is held for the entire drain lifecycle (across all attempts), not just
   * while a single delivery is in-flight.
   */
  private scheduleDrain(agentName: string, attempt: number = 0): void {
    if (this.draining.has(agentName)) return; // another drain loop is active
    if (attempt >= MessageDispatcher.DRAIN_MAX_ATTEMPTS) return;

    // Check for any pending messages (including those with backoff)
    // Don't bail out just because no messages are immediately deliverable
    if (!this.db.hasPendingMessages(agentName)) return;

    // Claim exclusive drain rights
    this.draining.add(agentName);

    const timer = setTimeout(async () => {
      this.drainTimers.delete(agentName);
      try {
        await this.wakeIfSuspended(agentName);

        const agent = this.db.getAgent(agentName);
        if (!agent || !this.isReachable(agent)) {
          this.draining.delete(agentName);
          return;
        }
        await this.deliverNextMessage(agentName);

        // Check if more messages remain (including those with backoff)
        if (this.db.hasPendingMessages(agentName) && attempt + 1 < MessageDispatcher.DRAIN_MAX_ATTEMPTS) {
          // Release drain lock, then re-schedule
          this.draining.delete(agentName);
          this.scheduleDrain(agentName, attempt + 1);
        } else {
          this.draining.delete(agentName);
        }
      } catch (err) {
        console.error(`[dispatcher] Drain error for ${agentName}:`, (err as Error).message);
        this.draining.delete(agentName);
      }
    }, MessageDispatcher.DRAIN_INTERVAL_MS);
    this.drainTimers.set(agentName, timer);
  }

  /**
   * Deliver the next pending message to an agent.
   * One message per call to avoid flooding.
   */
  private async deliverNextMessage(agentName: string): Promise<boolean> {
    // Exclusive per-agent delivery (T4 from upstream sammons/agentic-collab@543683a).
    // The check-and-add is synchronous (before the first await), so two racing
    // calls cannot both claim the agent. Callers already schedule a drain when
    // pending messages remain, which redelivers what the loser skipped.
    if (this.deliveriesInFlight.has(agentName)) {
      return false;
    }
    this.deliveriesInFlight.add(agentName);
    try {
      // Wait for any lifecycle cool-down before delivery (Race 2 fix)
      await this.waitForCoolDown(agentName);

      const messages = this.db.getDeliverableMessages(agentName);
      if (messages.length === 0) return false;

      const message = messages[0]!;
      this.db.markAttemptStarted(message.id);

      const agent = this.db.getAgent(agentName);
      if (!agent || !agent.proxyId) {
        this.recordFailedAttempt(message.id, 'Agent not available or has no proxy');
        return false;
      }

      const lifecycleCtx = this.makeLifecycleCtx();
      // A lock timeout throws instead of returning an error; it is a failed attempt too.
      const error = await deliverToAgent(lifecycleCtx, agent, message.envelope)
        .catch((err: unknown) => (err as Error).message || 'Unknown delivery error');

      if (error) {
        this.recordFailedAttempt(message.id, error);
        return false;
      }

      this.db.markMessageDelivered(message.id);
      const updated = this.db.getPendingMessageById(message.id);
      if (updated) {
        this.onQueueUpdate(updated);
      }
      this.onMessageDelivered(agentName);
      return true;
    } finally {
      this.deliveriesInFlight.delete(agentName);
    }
  }

  private recordFailedAttempt(id: number, error: string): void {
    this.db.markAttemptFailed(id, error);
    const updated = this.db.getPendingMessageById(id);
    if (!updated) return;
    console.log(`[dispatcher] Attempt ${updated.retryCount} for message ${id} to ${updated.targetAgent} failed: ${error}`);
    this.onQueueUpdate(updated);
    if (updated.status === 'failed') this.notifySender(updated);
  }

  /**
   * Tell the sender that delivery permanently failed. Senders that are not agents
   * (the operator, Telegram, jobs) get it in the target agent's dashboard thread.
   */
  private notifySender(message: PendingMessage): void {
    const failureText = `[system] Message ${message.id} to ${message.targetAgent} was not delivered (${message.retryCount} attempts): ${message.error ?? 'unknown error'}. Send it again if it still matters.`;

    try {
      if (message.sourceAgent && this.db.getAgent(message.sourceAgent)) {
        const reply = this.db.enqueueMessage({
          sourceAgent: null,
          targetAgent: message.sourceAgent,
          envelope: failureText,
        });
        this.onQueueUpdate(reply);
        this.tryDeliver(message.sourceAgent).catch((err) => {
          console.error(`[dispatcher] Failure notice to ${message.sourceAgent} not delivered:`, (err as Error).message);
        });
      } else {
        const msg = this.db.addDashboardMessage(message.targetAgent, 'from_agent', failureText, { topic: 'system' });
        this.onDashboardMessage(msg);
      }
    } catch (err) {
      console.error(`[dispatcher] Failed to enqueue failure notice for ${message.targetAgent}:`, (err as Error).message);
    }
  }

  private makeLifecycleCtx(): LifecycleContext {
    return {
      db: this.db,
      locks: this.locks,
      proxyDispatch: this.proxyDispatch,
      orchestratorHost: this.orchestratorHost,
    };
  }
}
