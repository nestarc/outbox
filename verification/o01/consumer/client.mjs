import 'reflect-metadata';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

export function prisma(config) {
  return new PrismaClient({ adapter: new PrismaPg(config) });
}
