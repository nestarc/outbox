import type { PrismaTransactionClient } from '../../src/interfaces/prisma-transaction-client.interface';

/** Shared SQL surface of the Prisma 5, 6 and 7 clients loaded by the E2E suite. */
export interface TestPrismaClient extends PrismaTransactionClient {
  $transaction<T>(
    work: (tx: PrismaTransactionClient) => Promise<T>,
  ): Promise<T>;
}
