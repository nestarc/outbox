import {
  OutboxModule,
  OutboxTenantAdminService,
  type OutboxConditionalRetryResult,
  type OutboxFailure,
  type OutboxRetryTransaction,
  OutboxPoller,
  OutboxShutdownError,
  type OutboxStopOptions,
  type OutboxOptions,
  type OutboxRecord,
} from '@nestarc/outbox';

const options: OutboxOptions = {
  prisma: {
    $executeRaw: async () => 0,
    $queryRaw: async () => [],
  },
};

const recordId: OutboxRecord['id'] = '00000000-0000-0000-0000-000000000000';

const tenantProvider = { getTenantId: () => 'tenant-1' };
OutboxModule.forRootAsync({
  tenantProvider,
  useFactory: () => ({ prisma: options.prisma }),
});
OutboxModule.forRootAsync({
  // @ts-expect-error Tenant providers must be registered outside the factory.
  useFactory: () => ({ prisma: options.prisma, tenantProvider }),
});

const stopOptions: OutboxStopOptions = { timeoutMs: 1000 };
const stop: (options?: OutboxStopOptions) => Promise<void> =
  OutboxPoller.prototype.stop;

const tenant = new OutboxTenantAdminService(options).forTenant('tenant-1');
const readFailure: (
  tx: OutboxRetryTransaction,
  eventId: string,
) => Promise<OutboxFailure | null> = tenant.getFailure.bind(tenant);
const queueFailure: (
  tx: OutboxRetryTransaction,
  eventId: string,
  token: string,
) => Promise<OutboxConditionalRetryResult> =
  tenant.retryIfUnchanged.bind(tenant);

export {
  options,
  recordId,
  stop,
  stopOptions,
  OutboxShutdownError,
  readFailure,
  queueFailure,
};
