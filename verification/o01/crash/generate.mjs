import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hash } from '../antt/tools.mjs';
import {
  commandOf,
  decode,
  fields,
  lookup,
  replyOf,
} from '../paths/decode.mjs';
import { generateCorpus, printCorpus } from '../paths/generate.mjs';
import { identify } from './coverage.mjs';

const source = readFileSync(new URL('Crash.antt', import.meta.url), 'utf8');

function command(instruction) {
  if (typeof instruction === 'string')
    return lookup(
      {
        kill: 'worker.kill',
        restart: 'worker.restart',
        probe: 'worker.probe',
        expire: 'worker.expire',
        claim: 'A.claim',
        reclaim: 'S.reclaim',
        timeoutR: 'R.timeout',
      },
      instruction,
    );
  const [tag, op] = instruction;
  const original = commandOf(op);
  if (tag === 'normal') return original;
  const [actor, action] = original.split('.');
  assert.equal(action, tag === 'before' ? 'rollback' : 'commit');
  return (
    actor +
    '.' +
    lookup(
      { before: 'crashBefore', after: 'crashAfter', drop: 'loseReply' },
      tag,
    )
  );
}

function frame(instruction, signal, ...rest) {
  const lease = lookup(
    { absent: null, live: 'live', expired: 'expired' },
    rest.pop(),
  );
  const state = fields(...rest);
  let reply;
  if (Array.isArray(signal)) {
    assert.equal(signal[0], 'shown');
    reply = replyOf(signal[1], instruction[1], state.commits);
  } else {
    reply = {
      outcome: lookup(
        {
          unknown: 'unknown',
          killed: 'killed',
          restarted: 'restarted',
          idlePoll: 'idle',
          elapsed: 'expired',
          claimed: 'claimed',
        },
        signal,
      ),
    };
  }
  return { command: command(instruction), reply, lease, ...state };
}

export function generate() {
  const corpus = generateCorpus(
    '\n' + source,
    identify,
    (expand, add) => {
      const neither = expand(false, false, ['faultBlind', 'noKeyBlind']);
      const token = expand(true, false, [
        'faultBlind',
        'faultChecked',
        'noKeyBlind',
        'noKeyRead',
        'noKeyCautious',
      ]);
      const both = expand(true, true, ['faultChecked']);
      add('A', neither.faultBlind, neither.noKeyBlind);
      add('B', token.faultBlind, token.noKeyBlind);
      add('C', token.faultChecked, token.noKeyRead);
      add('D', both.faultChecked, token.noKeyCautious);
    },
    {
      readRows: (text) =>
        decode(text, { tag: 'frame', arity: 11, read: frame }),
      terms: ['step', 'drive', 'act', 'walk'],
      options: { includeLease: true },
    },
  );
  corpus.summary.crashSHA256 = hash(source);
  return corpus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  printCorpus(generate);
