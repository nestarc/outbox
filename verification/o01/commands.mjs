// A and B are the initial deliveries. R (or R1, R2, …) and S are retries.
export function isDelivery(id) {
  return /^(?:[ABS]|R(?:[1-9]\d*)?)$/.test(id);
}
