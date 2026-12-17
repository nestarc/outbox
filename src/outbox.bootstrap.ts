import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { OutboxConfigurationError } from './errors/outbox-configuration.error';

/**
 * Keep this provider independent of the worker's dependency tree. Nest skips
 * lifecycle hooks on request-scoped trees, including indirect dependencies.
 * A missing registration must fail startup instead of leaving a silent queue.
 */
@Injectable()
export class OutboxBootstrap implements OnApplicationBootstrap {
  startPolling?: () => boolean;
  startListening?: () => Promise<void>;

  async onApplicationBootstrap(): Promise<void> {
    if (!this.startPolling) {
      throw new OutboxConfigurationError(
        'polling',
        'cannot start with request-scoped dependencies. Check the options factory, Prisma, transport and local tenant provider.',
      );
    }
    // All modules have finished onModuleInit, including handler discovery.
    // Register the interval first so a stopped worker never opens LISTEN.
    if (this.startPolling()) await this.startListening?.();
  }
}
