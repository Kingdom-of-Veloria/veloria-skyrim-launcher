import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { v7 as uuidV7 } from "uuid";
import type { BridgeClock, BridgeRandom } from "./bridge/types.js";
import type { SkyMpServerMetadataProvider } from "./bridge/security/hmac.js";
import type { ServerKeyProvider } from "./bridge/security/server-keys.js";
import { rawBodyDigestPlugin } from "./plugins/raw-body-digest.js";
import { skyMpAuthPlugin } from "./plugins/skymp-auth.js";
import { healthRoute } from "./routes/health.js";
import type { RedisStore } from "./redis/redis-store.js";
import type { Pool } from "mysql2/promise";
import { MySqlSkyMpServerMetadataProvider } from "./bridge/repositories/servers.js";
import { FileServerKeyProvider } from "./bridge/security/server-keys.js";
import { IoredisStore, type IoredisClientFactory } from "./redis/ioredis-store.js";
import { createPasswordService, type PasswordService } from "./security/passwords.js";
import type { Mailer } from "./mail/mailer.js";
import type { RegistrationRepository } from "./repositories/registration.js";
import type { EmailOutboxRepository } from "./repositories/email-outbox.js";
import type { BreachedPasswordClient } from "./security/breached-passwords.js";
import {
  RegistrationService,
  type RegistrationRateLimiter,
} from "./services/registration.js";
import { registerRegistrationRoute } from "./routes/registration.js";
import { registerVerificationRoutes } from "./routes/verification.js";
import { RedisRegistrationRateLimiter } from "./services/registration-rate-limit.js";
import { EmailOutboxDispatcher, EmailOutboxWorker } from "./mail/outbox.js";
import type { AccountRepository } from "./repositories/accounts.js";
import type { SessionRepository } from "./repositories/sessions.js";
import { createAuthenticate } from "./services/authenticate.js";
import { WebSessionService } from "./services/web-sessions.js";
import { registerWebSecurity } from "./plugins/web-security.js";
import { registerWebAuthRoutes } from "./routes/web-auth.js";
import { LauncherSessionService } from "./services/launcher-sessions.js";
import { registerLauncherAuthRoutes } from "./routes/launcher-auth.js";
import type { RecoveryRepository } from "./repositories/recovery.js";
import { RecoveryService } from "./services/recovery.js";
import { registerRecoveryRoutes } from "./routes/recovery.js";
import { registerAccountEmailRoutes } from "./routes/account-email.js";
import {
  PasswordRecoveryRequestDispatcher,
  PasswordRecoveryRequestWorker,
} from "./services/recovery-requests.js";
import {
  RedisRecoveryAdmissionController,
  type RecoveryAdmissionController,
} from "./services/recovery-admission.js";
import type { TicketRepository } from "./repositories/tickets.js";
import { GameTicketService } from "./services/game-tickets.js";
import { registerGameTicketRoute } from "./routes/game-tickets.js";
import {
  MySqlSkyMpAdmissionService,
  type SkyMpAdmissionService,
} from "./bridge/admission/consume-ticket.js";
import { registerSkyMpAdmissionRoutes } from "./routes/internal/skymp-admission.js";
import {
  MySqlAccountLinkService,
  MySqlLauncherAccessAuthorizer,
  type AccountLinkService,
  type LauncherAccessAuthorizer,
} from "./bridge/admission/account-link-service.js";
import { registerSkyMpAdmissionChallengeRoutes } from "./routes/internal/skymp-admission-challenges.js";
import { registerWebSkyMpAdmissionApprovalRoute } from "./routes/auth/skymp-admission-approval.js";
import { registerLauncherSkyMpAdmissionApprovalRoute } from "./routes/auth/launcher-skymp-admission-approval.js";
import type { SkyMpActionService } from "./bridge/actions/execute-action.js";
import { MySqlSkyMpActionService } from "./bridge/actions/execute-action.js";
import { registerSkyMpActionRoutes } from "./routes/internal/skymp-actions.js";
import type { SkyMpWorldCellService } from "./bridge/world-cells/world-cell-service.js";
import { MySqlSkyMpWorldCellService } from "./bridge/world-cells/world-cell-service.js";
import { registerSkyMpWorldCellRoutes } from "./routes/internal/skymp-world-cells.js";
import { FileChannelKeyProvider } from "./bridge/events/event-mac.js";
import {
  BridgeChannelCredentialService,
  MySqlChannelCredentialRepository,
} from "./bridge/security/channel-credentials.js";
import { AcknowledgementService, MySqlAcknowledgementRepository } from "./bridge/events/acknowledge.js";
import { EqualJitterEventRetrySchedule, type EventRetrySchedule } from "./bridge/events/retry-schedule.js";
import { MySqlReplayRepository, ReplayService } from "./bridge/events/replay.js";
import { ActiveChannelRegistry } from "./bridge/events/channel-session.js";
import { registerSkyMpChannelRoute } from "./routes/internal/skymp-channel.js";
import { registerBridgeEventRoutes, type BridgeEventRoutesOptions } from "./routes/bridge-websocket.js";
import { createBridgeLifecyclePlugin } from "./plugins/bridge-lifecycle.js";
import { ActiveSocketRegistry, WorkerSupervisor, type SupervisedWorker } from "./workers/worker-supervisor.js";
import { BridgeHealthProbeWorker } from "./workers/bridge-health-probe.js";
import {
  LiveEventChannelRegistry,
  MySqlOutboxDispatchCycle,
  MySqlWorkerLeaseRepository,
  OutboxDispatcher,
} from "./workers/outbox-dispatcher.js";
import { MySqlQuarantineRepository, PoisonEventQuarantine } from "./bridge/events/quarantine.js";
import {
  AuthoritativeSnapshotProvider,
  MySqlSnapshotReplay,
  MySqlSnapshotRepository,
  SnapshotMacVerifier,
} from "./bridge/events/snapshot-provider.js";
import { MySqlInventorySnapshotMaterializer } from "./bridge/events/inventory-snapshot.js";
import { registerBridgeOperationsRoutes, type BridgeOperations } from "./routes/internal/bridge-operations.js";
import { FileOperatorCapabilityProvider } from "./bridge/operations/operator-capabilities.js";
import { MySqlBridgeOperations } from "./bridge/operations/mysql-bridge-operations.js";
import { InProcessBridgeMetrics } from "./bridge/observability/metrics.js";
import { ActionRegistry } from "./bridge/actions/action-registry.js";
import { createNoopObservationRegistration } from "./bridge/actions/noop-observation.js";
import { createEconomyTransferRegistration } from "./bridge/actions/economy-transfer.js";
import { createInventoryDropRegistration } from "./bridge/actions/inventory-drop.js";
import { createWorldDropClaimRegistration } from "./bridge/actions/world-drop-claim.js";
import type { ChannelKeyProvider } from "./bridge/events/event-mac.js";
import { BridgeReadiness } from "./bridge/operations/bridge-readiness.js";

export interface BridgeDependencies {
  redis: RedisStore;
  clock: BridgeClock;
  random: BridgeRandom;
}

declare module "fastify" {
  interface FastifyInstance {
    bridgeDependencies: BridgeDependencies;
    passwordService: PasswordService;
    bridgeMetrics: InProcessBridgeMetrics;
  }
}

export interface BuildAppOptions {
  mode: "development" | "production" | "test" | "local_staff_test";
  readiness?: BridgeReadiness;
  dependencies?: Partial<BridgeDependencies>;
  skyMpAuthentication?: {
    serverKeys: ServerKeyProvider;
    servers: SkyMpServerMetadataProvider;
  };
  authoritativeSkyMpAuthentication?: {
    databasePool: Pool;
    serverKeysFile: string;
    channelKeysFile: string;
    redisUrl?: string;
    redisClientFactory?: IoredisClientFactory;
  };
  skyMpAdmission?: SkyMpAdmissionService;
  accountLinkAdmission?: {
    service: AccountLinkService;
    launcherAccess?: LauncherAccessAuthorizer;
  };
  skyMpActions?: SkyMpActionService;
  skyMpWorldCells?: SkyMpWorldCellService;
  skyMpEventChannels?: Omit<BridgeEventRoutesOptions, "mode" | "clock"> & {
    issue: Pick<BridgeChannelCredentialService, "issue">;
  };
  authoritativeSkyMpAdmission?: {
    databasePool: Pool;
    ticketDigestKey: Uint8Array;
    audience: string;
  };
  authoritativeAccountLinkAdmission?: {
    databasePool: Pool;
    ticketDigestKey: Uint8Array;
    launcherAccessDigestKey: Uint8Array;
    audience: string;
    lifetimeSeconds: number;
  };
  bridgeLifecycle?: {
    workers: readonly SupervisedWorker[];
    sockets: { closeAll(code: number, reason: string): void | Promise<void> };
    pool?: { end(): Promise<void> };
    drainTimeoutMs?: number;
  };
  bridgeOperations?: {
    operations: BridgeOperations;
  };
  authoritativeBridgeOperations?: {
    databasePool: Pool;
    operatorKeysFile: string;
  };
  registerRoutes?: (app: FastifyInstance) => void | Promise<void>;
  passwordService?: PasswordService;
  trustedProxyCidrs?: readonly string[];
  accountApi?: {
    repository: RegistrationRepository;
    outboxRepository: EmailOutboxRepository;
    mailer: Mailer;
    breachedPasswordClient: BreachedPasswordClient;
    rateLimiter?: RegistrationRateLimiter;
    tokenDigestKey: Uint8Array;
    outboxEncryptionKey: Uint8Array;
    rateLimitKey: Uint8Array;
    termsVersion: string;
    outboxDispatchIntervalMs?: number;
  };
  webAuth?: {
    accounts: AccountRepository;
    sessions: SessionRepository;
    csrfKey: Uint8Array;
    websiteOrigins: readonly string[];
    sessionLifetimeSeconds: number;
  };
  launcherAuth?: {
    accounts: AccountRepository;
    sessions: SessionRepository;
    accessDigestKey: Uint8Array;
    refreshDigestKey: Uint8Array;
    accessLifetimeSeconds: number;
    refreshLifetimeSeconds: number;
  };
  gameTickets?: {
    repository: TicketRepository;
    accessDigestKey: Uint8Array;
    ticketDigestKey: Uint8Array;
    auditSourceDigestKey: Uint8Array;
    audience: string;
    lifetimeSeconds: number;
  };
  recoveryApi?: {
    repository: RecoveryRepository;
    accounts: AccountRepository;
    breachedPasswordClient: BreachedPasswordClient;
    rateLimiter?: RegistrationRateLimiter;
    admission?: RecoveryAdmissionController;
    resetDigestKey: Uint8Array;
    emailChangeDigestKey: Uint8Array;
    emailChangeEncryptionKey: Uint8Array;
    recoveryRequestEncryptionKey: Uint8Array;
    outboxEncryptionKey: Uint8Array;
    rateLimitKey: Uint8Array;
    globalAdmissionLimit: number;
    globalAdmissionWindowSeconds: number;
    requestLifetimeSeconds: number;
    queueCapacity: number;
    requestBatchSize: number;
    requestConcurrency: number;
    requestDispatchIntervalMs?: number;
  };
}

export const bridgeLoggerOptions = Object.freeze({
  redact: {
    paths: ["req.url", "req.headers.authorization", "req.headers.Authorization"],
    censor: "[REDACTED]",
  },
});

class InMemoryRedisStore implements RedisStore {
  readonly #values = new Map<string, { value: string; expiresAt: number }>();

  constructor(private readonly clock: BridgeClock) {}

  async setIfAbsent(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (this.getStoredValue(key) !== undefined) {
      return false;
    }

    this.#values.set(key, {
      value,
      expiresAt: this.clock.now().getTime() + ttlSeconds * 1_000,
    });
    return true;
  }

  async get(key: string): Promise<string | null> {
    return this.getStoredValue(key)?.value ?? null;
  }

  async delete(key: string): Promise<void> {
    this.#values.delete(key);
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async close(): Promise<void> {
    this.#values.clear();
  }

  private getStoredValue(key: string): { value: string; expiresAt: number } | undefined {
    const storedValue = this.#values.get(key);
    if (storedValue && storedValue.expiresAt <= this.clock.now().getTime()) {
      this.#values.delete(key);
      return undefined;
    }

    return storedValue;
  }
}

class UnconfiguredRedisStore implements RedisStore {
  async setIfAbsent(): Promise<boolean> {
    throw new Error("bridge_dependencies_required");
  }

  async get(): Promise<string | null> {
    throw new Error("bridge_dependencies_required");
  }

  async delete(): Promise<void> {
    throw new Error("bridge_dependencies_required");
  }

  async ping(): Promise<boolean> {
    return false;
  }

  async close(): Promise<void> {}
}

function defaultDependencies(
  mode: BuildAppOptions["mode"],
  overrides: Partial<BridgeDependencies>,
): BridgeDependencies {
  const clock = overrides.clock ?? { now: () => new Date() };
  return {
    redis: overrides.redis ?? (mode === "test" ? new InMemoryRedisStore(clock) : new UnconfiguredRedisStore()),
    clock,
    random: overrides.random ?? {
      bytes: (length) => randomBytes(length),
      uuidV7,
    },
  };
}

export function createAuthoritativeActionRegistry(dependencies: {
  pool: Pool;
  clock: BridgeClock;
  random: BridgeRandom;
  channelKeys: ChannelKeyProvider;
}): ActionRegistry {
  return new ActionRegistry([
    createNoopObservationRegistration(dependencies),
    createEconomyTransferRegistration(dependencies),
    createInventoryDropRegistration(dependencies),
    createWorldDropClaimRegistration(dependencies),
  ]);
}

export function createAuthoritativeWorldCellService(dependencies: {
  pool: Pool;
  random: BridgeRandom;
}): SkyMpWorldCellService {
  return new MySqlSkyMpWorldCellService({ pool: dependencies.pool, random: dependencies.random });
}

export function createAuthoritativeAcknowledgements(dependencies: {
  pool: Pool;
  retrySchedule?: EventRetrySchedule;
}): AcknowledgementService {
  return new AcknowledgementService(new MySqlAcknowledgementRepository(dependencies.pool, {
    retrySchedule: dependencies.retrySchedule ?? new EqualJitterEventRetrySchedule(),
  }));
}

export function createAuthoritativeSnapshotProvider(dependencies: {
  pool: Pool;
  clock: BridgeClock;
  random: Pick<BridgeRandom, "uuidV7">;
  channelKeys: ChannelKeyProvider;
}): AuthoritativeSnapshotProvider {
  const repository = new MySqlSnapshotRepository(dependencies.pool, dependencies.channelKeys);
  const materializer = new MySqlInventorySnapshotMaterializer({
    pool: dependencies.pool,
    repository,
    clock: dependencies.clock,
    random: dependencies.random,
  });
  return new AuthoritativeSnapshotProvider({
    repository,
    replay: new MySqlSnapshotReplay(dependencies.pool),
    verifier: new SnapshotMacVerifier(dependencies.channelKeys),
    clock: dependencies.clock,
    random: dependencies.random,
    materializer,
  });
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  if (options.mode === "local_staff_test") throw new Error("bridge_dependencies_required");
  return buildAppWithRuntime(options, false);
}

/** Dedicated local-authority composition; the normal builder cannot select this runtime. */
export async function buildLocalStaffApp(
  options: Omit<BuildAppOptions, "mode">,
): Promise<FastifyInstance> {
  return buildAppWithRuntime({ ...options, mode: "local_staff_test" }, true);
}

async function buildAppWithRuntime(options: BuildAppOptions, localStaffRuntime: boolean): Promise<FastifyInstance> {
  const authoritativeRuntime = options.mode === "production" || localStaffRuntime;
  const authorityEnvironment: "development" | "production" | "test" =
    localStaffRuntime || options.mode === "local_staff_test" ? "development" : options.mode;
  const routeMode: "development" | "production" | "test" = authorityEnvironment;
  if (options.skyMpAuthentication && options.mode !== "test") {
    throw new Error("bridge_dependencies_required");
  }
  if (authoritativeRuntime && !options.authoritativeSkyMpAuthentication) {
    throw new Error("bridge_dependencies_required");
  }
  if (authoritativeRuntime && (!options.authoritativeBridgeOperations
    || options.authoritativeBridgeOperations.databasePool !== options.authoritativeSkyMpAuthentication?.databasePool)) {
    throw new Error("bridge_dependencies_required");
  }
  if (authoritativeRuntime && options.dependencies?.redis) {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpAdmission && options.mode !== "test") {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpActions && options.mode !== "test") {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpActions && !options.skyMpAuthentication && !options.authoritativeSkyMpAuthentication) {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpEventChannels && options.mode !== "test") {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpEventChannels && !options.skyMpAuthentication && !options.authoritativeSkyMpAuthentication) {
    throw new Error("bridge_dependencies_required");
  }
  if (options.skyMpAdmission && options.authoritativeSkyMpAdmission) {
    throw new Error("bridge_dependencies_required");
  }
  if (options.accountLinkAdmission && options.mode !== "test") throw new Error("bridge_dependencies_required");
  if (options.accountLinkAdmission && options.authoritativeAccountLinkAdmission) throw new Error("bridge_dependencies_required");
  if (
    (options.accountLinkAdmission || options.authoritativeAccountLinkAdmission) &&
    !options.skyMpAuthentication && !options.authoritativeSkyMpAuthentication
  ) throw new Error("bridge_dependencies_required");
  if (
    authoritativeRuntime && options.authoritativeAccountLinkAdmission &&
    options.authoritativeAccountLinkAdmission.databasePool !== options.authoritativeSkyMpAuthentication?.databasePool
  ) throw new Error("bridge_dependencies_required");
  if (
    authoritativeRuntime && options.authoritativeAccountLinkAdmission &&
    (!options.webAuth || !options.launcherAuth)
  ) throw new Error("bridge_dependencies_required");
  if (
    (options.skyMpAdmission || options.authoritativeSkyMpAdmission) &&
    !options.skyMpAuthentication && !options.authoritativeSkyMpAuthentication
  ) {
    throw new Error("bridge_dependencies_required");
  }
  if (
    authoritativeRuntime &&
    (!options.authoritativeSkyMpAdmission ||
      options.authoritativeSkyMpAdmission.databasePool !== options.authoritativeSkyMpAuthentication?.databasePool)
  ) {
    throw new Error("bridge_dependencies_required");
  }

  let productionRedis: IoredisStore | undefined;
  if (authoritativeRuntime) {
    const redisUrl = options.authoritativeSkyMpAuthentication?.redisUrl;
    try {
      if (!redisUrl) {
        throw new Error("bridge_dependencies_required");
      }
      const parsed = new URL(redisUrl);
      if (localStaffRuntime
        ? parsed.protocol !== "redis:" || parsed.hostname !== "127.0.0.1" || parsed.port !== "36379"
        : parsed.protocol !== "rediss:" || !parsed.hostname) {
        throw new Error("bridge_dependencies_required");
      }
      productionRedis = new IoredisStore(
        redisUrl,
        options.authoritativeSkyMpAuthentication?.redisClientFactory,
      );
    } catch {
      throw new Error("bridge_dependencies_required");
    }
  }

  const dependencies = defaultDependencies(options.mode, {
    ...(options.dependencies ?? {}),
    ...(productionRedis ? { redis: productionRedis } : {}),
  });
  const bridgeMetrics = new InProcessBridgeMetrics();
  const activeSockets = new ActiveSocketRegistry();
  const passwordService = options.passwordService ?? createPasswordService();
  let skyMpAdmission = options.skyMpAdmission;
  let accountLinkService = options.accountLinkAdmission?.service;
  let launcherAccessAuthorizer = options.accountLinkAdmission?.launcherAccess;
  let skyMpActions = options.skyMpActions;
  let skyMpWorldCells = options.skyMpWorldCells;
  let skyMpEventChannels = options.skyMpEventChannels;
  let productionLiveChannels: LiveEventChannelRegistry | undefined;
  let bridgeHealthProbe: BridgeHealthProbeWorker | undefined;
  const productionWorkers: SupervisedWorker[] = [];
  if (options.authoritativeSkyMpAdmission) {
    try {
      skyMpAdmission = new MySqlSkyMpAdmissionService({
        pool: options.authoritativeSkyMpAdmission.databasePool,
        clock: dependencies.clock,
        random: dependencies.random,
        ticketDigestKey: options.authoritativeSkyMpAdmission.ticketDigestKey,
        audience: options.authoritativeSkyMpAdmission.audience,
        environment: authorityEnvironment,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("bridge_dependencies_required");
    }
  }
  if (options.authoritativeAccountLinkAdmission) {
    try {
      accountLinkService = new MySqlAccountLinkService({
        pool: options.authoritativeAccountLinkAdmission.databasePool,
        clock: dependencies.clock,
        random: dependencies.random,
        ticketDigestKey: options.authoritativeAccountLinkAdmission.ticketDigestKey,
        audience: options.authoritativeAccountLinkAdmission.audience,
        environment: authorityEnvironment,
        lifetimeSeconds: options.authoritativeAccountLinkAdmission.lifetimeSeconds,
      });
      launcherAccessAuthorizer = new MySqlLauncherAccessAuthorizer({
        pool: options.authoritativeAccountLinkAdmission.databasePool,
        clock: dependencies.clock,
        accessDigestKey: options.authoritativeAccountLinkAdmission.launcherAccessDigestKey,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("bridge_dependencies_required");
    }
  }
  if (authoritativeRuntime) {
    const pool = options.authoritativeSkyMpAuthentication?.databasePool;
    const channelKeysFile = options.authoritativeSkyMpAuthentication?.channelKeysFile;
    if (!pool || !productionRedis || !channelKeysFile) throw new Error("bridge_dependencies_required");
    bridgeHealthProbe = new BridgeHealthProbeWorker({
      redis: productionRedis,
      pool,
      telemetry: bridgeMetrics,
      environment: authorityEnvironment,
      intervalMs: 5_000,
    });
    productionWorkers.push(bridgeHealthProbe);
    const channelKeys = new FileChannelKeyProvider(channelKeysFile);
    skyMpActions = new MySqlSkyMpActionService({
      pool,
      redis: productionRedis,
      rateLimitStore: productionRedis,
      clock: dependencies.clock,
      random: dependencies.random,
      channelKeys,
      registry: createAuthoritativeActionRegistry({
        pool,
        clock: dependencies.clock,
        random: dependencies.random,
        channelKeys,
      }),
    });
    skyMpWorldCells = createAuthoritativeWorldCellService({ pool, random: dependencies.random });
  }
  if (options.authoritativeSkyMpAuthentication) {
    const pool = options.authoritativeSkyMpAuthentication.databasePool;
    const servers = new MySqlSkyMpServerMetadataProvider(pool);
    const credentialService = new BridgeChannelCredentialService({
      repository: new MySqlChannelCredentialRepository(pool),
      servers,
      clock: dependencies.clock,
      random: dependencies.random,
    });
    const retrySchedule = new EqualJitterEventRetrySchedule();
    const acknowledgements = createAuthoritativeAcknowledgements({ pool, retrySchedule });
    const liveChannels = new LiveEventChannelRegistry();
    productionLiveChannels = liveChannels;
    const channelKeys = new FileChannelKeyProvider(options.authoritativeSkyMpAuthentication.channelKeysFile);
    const quarantine = new PoisonEventQuarantine(new MySqlQuarantineRepository(pool, channelKeys), {
      telemetry: bridgeMetrics, environment: authorityEnvironment,
    });
    skyMpEventChannels = {
      issue: credentialService,
      credentials: credentialService,
      acknowledgements,
      replay: new ReplayService(new MySqlReplayRepository(pool), { telemetry: bridgeMetrics, environment: authorityEnvironment }),
      registry: new ActiveChannelRegistry(1),
      liveChannels,
      snapshots: createAuthoritativeSnapshotProvider({
        pool,
        channelKeys,
        clock: dependencies.clock,
        random: dependencies.random,
      }),
      quarantine,
    };
    if (authoritativeRuntime) {
      const ownerId = dependencies.random.uuidV7();
      const cycle = new MySqlOutboxDispatchCycle({
        pool,
        liveChannels,
        acknowledgements,
        quarantine,
        ownerId,
        clock: dependencies.clock,
      });
      productionWorkers.push(new OutboxDispatcher({
        leaseName: "skymp-events",
        ownerId,
        leases: new MySqlWorkerLeaseRepository(pool),
        cycle: async (signal) => await cycle.run(signal),
        intervalMs: 250,
        leaseDurationSeconds: 30,
      }));
    }
  }
  const registrationRateLimiter = options.accountApi?.rateLimiter
    ?? (productionRedis ? new RedisRegistrationRateLimiter(productionRedis) : undefined);
  if (options.accountApi && !registrationRateLimiter) throw new Error("account_dependencies_required");
  const registrationService = options.accountApi && registrationRateLimiter
    ? new RegistrationService({
      ...options.accountApi,
      rateLimiter: registrationRateLimiter,
      passwordService,
      clock: dependencies.clock,
      random: dependencies.random,
    })
    : undefined;
  if (authoritativeRuntime && options.accountApi && !options.webAuth) {
    throw new Error("web_auth_dependencies_required");
  }
  if (authoritativeRuntime && (options.accountApi || options.webAuth) && !options.launcherAuth) {
    throw new Error("launcher_auth_dependencies_required");
  }
  if (authoritativeRuntime && options.launcherAuth && !options.gameTickets) {
    throw new Error("game_ticket_dependencies_required");
  }
  if (authoritativeRuntime && (options.accountApi || options.webAuth) && !options.recoveryApi) {
    throw new Error("recovery_dependencies_required");
  }
  let webSessionService: WebSessionService | undefined;
  let authenticate;
  if (options.webAuth) {
    try {
      authenticate = await createAuthenticate({
        accounts: options.webAuth.accounts,
        passwordService,
        random: dependencies.random,
      });
      webSessionService = new WebSessionService({
        sessions: options.webAuth.sessions,
        clock: dependencies.clock,
        random: dependencies.random,
        csrfKey: options.webAuth.csrfKey,
        sessionLifetimeSeconds: options.webAuth.sessionLifetimeSeconds,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("web_auth_dependencies_required");
    }
  }
  let launcherSessionService: LauncherSessionService | undefined;
  let launcherAuthenticate;
  if (options.launcherAuth) {
    try {
      launcherAuthenticate = await createAuthenticate({
        accounts: options.launcherAuth.accounts,
        passwordService,
        random: dependencies.random,
      });
      launcherSessionService = new LauncherSessionService({
        sessions: options.launcherAuth.sessions,
        clock: dependencies.clock,
        random: dependencies.random,
        accessDigestKey: options.launcherAuth.accessDigestKey,
        refreshDigestKey: options.launcherAuth.refreshDigestKey,
        accessLifetimeSeconds: options.launcherAuth.accessLifetimeSeconds,
        refreshLifetimeSeconds: options.launcherAuth.refreshLifetimeSeconds,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("launcher_auth_dependencies_required");
    }
  }
  let gameTicketService: GameTicketService | undefined;
  if (options.gameTickets) {
    try {
      gameTicketService = new GameTicketService({
        tickets: options.gameTickets.repository,
        clock: dependencies.clock,
        random: dependencies.random,
        accessDigestKey: options.gameTickets.accessDigestKey,
        ticketDigestKey: options.gameTickets.ticketDigestKey,
        auditSourceDigestKey: options.gameTickets.auditSourceDigestKey,
        audience: options.gameTickets.audience,
        environment: authorityEnvironment,
        lifetimeSeconds: options.gameTickets.lifetimeSeconds,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("game_ticket_dependencies_required");
    }
  }
  let recoveryService: RecoveryService | undefined;
  if (options.recoveryApi && webSessionService) {
    const recoveryRateLimiter = options.recoveryApi.rateLimiter ?? registrationRateLimiter;
    const recoveryAdmission = options.recoveryApi.admission ?? (productionRedis
      ? new RedisRecoveryAdmissionController(productionRedis, {
        limit: options.recoveryApi.globalAdmissionLimit,
        windowSeconds: options.recoveryApi.globalAdmissionWindowSeconds,
      })
      : undefined);
    if (!recoveryRateLimiter || !recoveryAdmission) throw new Error("recovery_dependencies_required");
    try {
      recoveryService = new RecoveryService({
        ...options.recoveryApi,
        webSessions: webSessionService,
        passwordService,
        rateLimiter: recoveryRateLimiter,
        admission: recoveryAdmission,
        clock: dependencies.clock,
        random: dependencies.random,
      });
    } catch {
      await productionRedis?.close().catch(() => {});
      throw new Error("recovery_dependencies_required");
    }
  } else if (options.recoveryApi) {
    throw new Error("recovery_dependencies_required");
  }

  const app = Fastify({
    logger: options.mode === "test" ? false : bridgeLoggerOptions,
    trustProxy: options.trustedProxyCidrs ? [...options.trustedProxyCidrs] : false,
    ajv: { customOptions: { removeAdditional: false } },
  });
  app.decorate("bridgeDependencies", dependencies);
  app.decorate("passwordService", passwordService);
  app.decorate("bridgeMetrics", bridgeMetrics);
  const productionLifecycle = authoritativeRuntime && options.authoritativeSkyMpAuthentication
    ? {
        workers: productionWorkers,
        sockets: activeSockets,
        pool: options.authoritativeSkyMpAuthentication.databasePool,
      }
    : undefined;
  const lifecycle = options.bridgeLifecycle ?? productionLifecycle;
  let workerSupervisor: WorkerSupervisor | undefined;
  if (lifecycle) {
    const sockets = options.bridgeLifecycle
      ? {
          closeAll: async (code: number, reason: string) => {
            await Promise.allSettled([
              activeSockets.closeAll(code, reason),
              Promise.resolve(options.bridgeLifecycle?.sockets.closeAll(code, reason)),
            ]);
          },
        }
      : activeSockets;
    const supervisor = new WorkerSupervisor({
      ...lifecycle,
      sockets,
      redis: dependencies.redis,
      clock: dependencies.clock,
    });
    workerSupervisor = supervisor;
    await app.register(createBridgeLifecyclePlugin(supervisor).plugin);
  } else {
    app.addHook("onClose", async () => {
      await dependencies.redis.close();
    });
  }
  const authoritativePool = options.authoritativeSkyMpAuthentication?.databasePool;
  const readiness = options.readiness ?? (authoritativePool ? new BridgeReadiness({
    mysql: { probe: async () => { await authoritativePool.query("SELECT 1 AS healthy"); return true; } },
    ...(options.authoritativeSkyMpAuthentication?.redisUrl
      ? { redis: { probe: async () => await dependencies.redis.ping() } }
      : {}),
    workerSample: () => {
      const sample = bridgeHealthProbe?.latestSample();
      return sample ? { ...sample, failed: sample.failed || workerSupervisor?.workerFailed === true } : undefined;
    },
    shutdownStarted: () => app.bridgeLifecycle?.closing === true,
    clock: { nowMs: () => dependencies.clock.now().getTime() },
  }) : undefined);
  try {
    await app.register(rawBodyDigestPlugin);
    let allowedOrigins: ReadonlySet<string> | undefined;
    if (options.webAuth) {
      allowedOrigins = await registerWebSecurity(app, {
        mode: routeMode,
        websiteOrigins: options.webAuth.websiteOrigins,
      });
    }
    if (options.skyMpAuthentication) {
      await app.register(skyMpAuthPlugin, {
        ...options.skyMpAuthentication,
        redis: dependencies.redis,
        clock: dependencies.clock,
        expectedEnvironment: "test",
        telemetry: bridgeMetrics,
      });
    }
    if (options.authoritativeSkyMpAuthentication) {
      const { databasePool, serverKeysFile } = options.authoritativeSkyMpAuthentication;
      await app.register(skyMpAuthPlugin, {
        serverKeys: new FileServerKeyProvider(serverKeysFile),
        servers: new MySqlSkyMpServerMetadataProvider(databasePool),
        redis: dependencies.redis,
        clock: dependencies.clock,
        expectedEnvironment: authorityEnvironment === "production" ? "production" : "development",
        telemetry: bridgeMetrics,
      });
      if (!lifecycle) app.addHook("onClose", async () => { await databasePool.end(); });
    }
    await app.register(healthRoute, { readiness });
    if (registrationService) {
      await registerRegistrationRoute(app, registrationService);
      await registerVerificationRoutes(app, registrationService);
      const accountApi = options.accountApi!;
      const dispatcher = new EmailOutboxDispatcher({
        repository: accountApi.outboxRepository,
        mailer: accountApi.mailer,
        encryptionKey: accountApi.outboxEncryptionKey,
        clock: dependencies.clock,
        random: dependencies.random,
      });
      const intervalMs = accountApi.outboxDispatchIntervalMs
      ?? (authoritativeRuntime ? 5_000 : undefined);
      if (intervalMs !== undefined) {
        if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 60_000) {
          throw new Error("account_dependencies_required");
        }
        const worker = new EmailOutboxWorker({ dispatcher, intervalMs });
        worker.start();
        app.addHook("onClose", async () => { await worker.stop(); });
      }
    }
    if (authenticate && webSessionService && allowedOrigins && options.webAuth) {
      await registerWebAuthRoutes(app, {
        authenticate,
        sessions: webSessionService,
        allowedOrigins,
        sessionLifetimeSeconds: options.webAuth.sessionLifetimeSeconds,
      });
    }
    if (launcherAuthenticate && launcherSessionService) {
      await registerLauncherAuthRoutes(app, {
        authenticate: launcherAuthenticate,
        sessions: launcherSessionService,
      });
    }
    if (gameTicketService) {
      await registerGameTicketRoute(app, gameTicketService);
    }
    if (accountLinkService) {
      await registerSkyMpAdmissionChallengeRoutes(app, accountLinkService);
      if (webSessionService && allowedOrigins) {
        await registerWebSkyMpAdmissionApprovalRoute(app, {
          service: accountLinkService,
          sessions: webSessionService,
          allowedOrigins,
        });
      }
      if (launcherAccessAuthorizer) {
        await registerLauncherSkyMpAdmissionApprovalRoute(app, {
          service: accountLinkService,
          access: launcherAccessAuthorizer,
        });
      }
    }
    if (skyMpAdmission) {
      await registerSkyMpAdmissionRoutes(app, skyMpAdmission, { telemetry: bridgeMetrics, environment: authorityEnvironment });
    }
    if (skyMpActions) {
      await registerSkyMpActionRoutes(app, skyMpActions, { telemetry: bridgeMetrics, environment: authorityEnvironment });
    }
    if (skyMpWorldCells) {
      await registerSkyMpWorldCellRoutes(app, skyMpWorldCells);
    }
    if (skyMpEventChannels) {
      await registerSkyMpChannelRoute(app, skyMpEventChannels.issue, routeMode);
      await registerBridgeEventRoutes(app, {
        mode: routeMode,
        clock: dependencies.clock,
        credentials: skyMpEventChannels.credentials,
        acknowledgements: skyMpEventChannels.acknowledgements,
        replay: skyMpEventChannels.replay,
        registry: skyMpEventChannels.registry,
        socketRegistry: activeSockets,
        accepting: () => app.bridgeLifecycle?.closing !== true,
        liveChannels: skyMpEventChannels.liveChannels,
        snapshots: skyMpEventChannels.snapshots,
        quarantine: skyMpEventChannels.quarantine,
        telemetry: bridgeMetrics,
      });
    }
    const bridgeOperations = options.bridgeOperations?.operations ?? (options.authoritativeBridgeOperations && productionLiveChannels
      ? new MySqlBridgeOperations({
          pool: options.authoritativeBridgeOperations.databasePool,
          capabilities: new FileOperatorCapabilityProvider(options.authoritativeBridgeOperations.operatorKeysFile),
          random: dependencies.random,
          liveChannels: productionLiveChannels,
        })
      : undefined);
    if (bridgeOperations) {
      await registerBridgeOperationsRoutes(app, {
        mode: routeMode,
        operations: bridgeOperations,
        clock: dependencies.clock,
        random: dependencies.random,
        metrics: bridgeMetrics,
      });
    }
    if (recoveryService && allowedOrigins) {
      await registerRecoveryRoutes(app, recoveryService);
      await registerAccountEmailRoutes(app, { service: recoveryService, allowedOrigins });
      const recoveryApi = options.recoveryApi!;
      const intervalMs = recoveryApi.requestDispatchIntervalMs
      ?? (authoritativeRuntime ? 5_000 : undefined);
      if (intervalMs !== undefined) {
        if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 60_000) {
          throw new Error("recovery_dependencies_required");
        }
        const dispatcher = new PasswordRecoveryRequestDispatcher({
          repository: recoveryApi.repository,
          identityEncryptionKey: recoveryApi.recoveryRequestEncryptionKey,
          resetDigestKey: recoveryApi.resetDigestKey,
          outboxEncryptionKey: recoveryApi.outboxEncryptionKey,
          clock: dependencies.clock,
          random: dependencies.random,
          batchSize: recoveryApi.requestBatchSize,
          concurrency: recoveryApi.requestConcurrency,
        });
        const worker = new PasswordRecoveryRequestWorker({ dispatcher, intervalMs });
        worker.start();
        app.addHook("onClose", async () => { await worker.stop(); });
      }
    }
    await options.registerRoutes?.(app);
    await app.ready();
    return app;
  } catch (error) {
    try {
      await app.close();
    } catch {
      // Preserve the startup error; close adapters redact their own failures.
    }
    throw error;
  }
}
