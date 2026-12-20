import { isDelivery } from '../commands.mjs';

// Pass only commands and configuration to the two DBs. Neither runner
// imports the model. A timeout does not end a receiver transaction.
export async function replay(
  sender,
  receiver,
  commands,
  policy,
  keyAvailable = true,
) {
  await Promise.all([
    sender.reset(policy, keyAvailable),
    receiver.reset(policy === 'D' && keyAvailable),
  ]);
  const results = {};
  async function perform(command) {
    const [name, op] = command.split('.');
    if (isDelivery(name)) {
      switch (op) {
        case 'send':
        case 'sendOther': {
          const event = await sender.dispatch(name);
          if (!event) return { outcome: 'skipped' };
          return receiver.send(
            name,
            op === 'sendOther' ? 'h0' : event.fingerprint,
          );
        }
        case 'timeout':
          return sender.report(name, 'unknown');
        case 'rollback':
        case 'commit':
          results[name] = await receiver.finish(name, op);
          return results[name];
        case 'report':
          if (results[name].outcome === 'skipped')
            return { outcome: 'skipped' };
          return sender.report(name, results[name].outcome);
        case 'confirmRollback':
          return sender.control(name, op, results[name]);
      }
    }
    const read = ['read', 'miss'].includes(op)
      ? await receiver.read(op === 'miss')
      : undefined;
    return sender.control(name, op, read);
  }
  const trace = [];
  for (const command of commands) {
    try {
      const reply = await perform(command);
      const [s, r] = await Promise.all([
        sender.snapshot(),
        receiver.snapshot(),
      ]);
      trace.push({ command, reply, sender: s, receiver: r });
    } catch (error) {
      throw new Error(`step ${trace.length + 1} ${command}: ${error.message}`, {
        cause: error,
      });
    }
  }
  return trace;
}
