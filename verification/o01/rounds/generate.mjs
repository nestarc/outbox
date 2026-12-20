import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { hash } from '../antt/tools.mjs';
import { generateCorpus, printCorpus } from '../paths/generate.mjs';
import { identify } from './coverage.mjs';

const rounds = readFileSync(new URL('Rounds.antt', import.meta.url), 'utf8');

export function generate() {
  const corpus = generateCorpus('\n' + rounds, identify, (expand, add) => {
    const neither = expand(false, false, ['roundsBlind']);
    const token = expand(true, false, ['roundsBlind', 'roundsChecked']);
    const both = expand(true, true, ['roundsChecked']);
    add('A', neither.roundsBlind);
    add('B', token.roundsBlind);
    add('C', token.roundsChecked);
    add('D', both.roundsChecked);
  });
  corpus.summary.roundsSHA256 = hash(rounds);
  return corpus;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  printCorpus(generate);
