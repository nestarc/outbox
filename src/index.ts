// Module
export { OutboxModule } from './outbox.module';

// Core
export { OutboxEvent } from './outbox.event';
export {
  OutboxAdminService,
  OutboxOperatorService,
  OutboxTenantAdminService,
} from './outbox.admin.service';
export { OutboxEmitter } from './outbox.emitter';
export { OutboxListener } from './outbox.listener';
export { OutboxPoller } from './outbox.poller';
export type { OutboxStopOptions } from './outbox.poller';
export {
  OUTBOX_SHUTDOWN_INCOMPLETE,
  OutboxShutdownError,
} from './errors/outbox-shutdown.error';
export {
  OUTBOX_INVALID_CURSOR,
  OutboxCursorError,
} from './errors/outbox-cursor.error';
export {
  OUTBOX_INVALID_ENVELOPE,
  OutboxEnvelopeError,
} from './errors/outbox-envelope.error';
export type { OutboxEnvelopeErrorReason } from './errors/outbox-envelope.error';
export {
  OUTBOX_INVALID_CONFIGURATION,
  OutboxConfigurationError,
} from './errors/outbox-configuration.error';
export {
  OUTBOX_PERSISTED_INVARIANT_VIOLATION,
  OutboxPersistedInvariantError,
} from './errors/outbox-persisted-invariant.error';
export {
  OUTBOX_WAKEUP_UNAVAILABLE,
  OutboxWakeupUnavailableError,
} from './errors/outbox-wakeup-unavailable.error';
export {
  OUTBOX_SCHEMA_MISMATCH,
  OutboxSchemaError,
} from './errors/outbox-schema.error';
export { REQUIRED_OUTBOX_SCHEMA_VERSION } from './outbox.schema';
export { OnOutboxEvent } from './outbox.decorator';

// Transport
export { LocalTransport } from './transports/local.transport';

// Constants (injection tokens)
export {
  OUTBOX_OPTIONS,
  OUTBOX_TRANSPORT,
  OUTBOX_TENANT_PROVIDER,
  OUTBOX_EVENT_METADATA,
} from './outbox.constants';

// Interfaces
export type {
  OutboxHealth,
  OutboxHealthOptions,
  OutboxListOptions,
  OutboxListPage,
  OutboxAdminMutationResult,
  OutboxConditionalRetryResult,
  OutboxFailure,
  OutboxRetryTransaction,
  OutboxPageOptions,
  OutboxStats,
  OutboxTenantListOptions,
  OutboxTenantPageOptions,
} from './interfaces/outbox-admin.interface';
export type {
  OutboxOptions,
  OutboxAsyncOptions,
  OutboxAsyncRuntimeOptions,
  OutboxOptionsFactory,
  OutboxPollingOptions,
  OutboxRetryOptions,
  OutboxDeliveryOptions,
  OutboxLeaseOptions,
} from './interfaces/outbox-options.interface';
export type {
  OutboxEmitManyEntry,
  OutboxEmitOptions,
} from './interfaces/outbox-emit-options.interface';
export type {
  OutboxDispatchContext,
  OutboxEmitContext,
  OutboxHooks,
  OutboxPollContext,
  OutboxRetryContext,
} from './interfaces/outbox-hooks.interface';
export type { OutboxHandlerContext } from './interfaces/outbox-handler-context.interface';
export type { OutboxRecord } from './interfaces/outbox-record.interface';
export type {
  OutboxTenantPolicy,
  OutboxTenancyOptions,
  OutboxTenantProvider,
} from './interfaces/outbox-tenancy.interface';
export type { OutboxTransport } from './interfaces/outbox-transport.interface';
export type {
  OutboxNotification,
  OutboxNotificationClient,
  OutboxWakeupOptions,
} from './interfaces/outbox-wakeup.interface';
export type { OutboxPublisher } from './interfaces/outbox-publisher.interface';
export type { OutboxHandler } from './interfaces/outbox-handler.interface';
export type {
  PrismaTransactionClient,
  PrismaLike,
} from './interfaces/prisma-transaction-client.interface';
