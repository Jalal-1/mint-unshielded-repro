import { type Ledger, type Witnesses } from './managed/mint-repro/contract/index.js';
import { type WitnessContext } from '@midnight-ntwrk/compact-runtime';
import { webcrypto } from 'crypto';

export type MintReproPrivateState = {
  readonly secretKey: Uint8Array;
};

export function createWitnesses(): Witnesses<MintReproPrivateState> {
  return {
    local$secret_key(
      context: WitnessContext<Ledger, MintReproPrivateState>,
    ): [MintReproPrivateState, Uint8Array] {
      return [context.privateState, context.privateState.secretKey];
    },

    local$nonce(
      context: WitnessContext<Ledger, MintReproPrivateState>,
    ): [MintReproPrivateState, Uint8Array] {
      const nonce = new Uint8Array(32);
      webcrypto.getRandomValues(nonce);
      return [context.privateState, nonce];
    },
  };
}
