import { isProxy } from 'node:util/types';

/** A thrown value must be safe to log and persist in PostgreSQL text. */
export function normalizeOutboxError(value: unknown): Error {
  try {
    if (value instanceof Error) {
      // Keep ordinary error subclasses and stacks. Snapshot accessors and
      // proxies here so reading the message later cannot throw.
      const message = String(value.message);
      if (
        !message.includes('\0') &&
        !isProxy(value) &&
        Object.getOwnPropertyDescriptor(value, 'message')?.value === message
      ) {
        return value;
      }
      return new Error(message.replaceAll('\0', '\\0'));
    }
    return new Error(String(value).replaceAll('\0', '\\0'));
  } catch {
    return new Error('Unprintable error');
  }
}
