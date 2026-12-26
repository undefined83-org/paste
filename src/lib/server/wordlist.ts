import { WORDS_PART_1 } from './wordlist-part1';
import { WORDS_PART_2 } from './wordlist-part2';

const RAW = WORDS_PART_1 + WORDS_PART_2;

export const WORDS: readonly string[] = Object.freeze(
  RAW.split(/\s+/).filter((w) => w !== '')
);
