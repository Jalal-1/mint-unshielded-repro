# `mintUnshieldedToken` circuit call fails with `Custom error: 186`

## Environment

| Component | Version |
|---|---|
| Compact compiler | 0.30.0-rc.1 (ledger target: 8.0.2) |
| compact-runtime | 0.15.0 |
| compact-js | 2.5.0-rc.3 |
| ledger-v8 | 8.0.3-rc.1 |
| midnight-js-* | 4.0.0-rc.2 |
| midnight-node | 0.22.0 |
| indexer-standalone | 4.0.0 |
| proof-server | 8.0.2 |
| wallet-sdk-facade | 3.0.0-rc.0 |
| Node.js | >= 22.0.0 |

## Summary

Calling `mintUnshieldedToken()` from a Compact circuit to mint custom unshielded tokens causes the node to reject the transaction with `RpcError: 1010: Invalid Transaction: Custom error: 186`.

The ZK proof is generated successfully and the transaction is submitted, but the ledger runtime rejects it. The equivalent shielded operation (`mintShieldedToken`) works correctly on the same contract and stack.

**Note:** The `midnight-js` e2e test suite at [`testkit-js-e2e/test/unshielded.transfer.it.test.ts`](https://github.com/midnightntwrk/midnight-js/blob/main/testkit-js/testkit-js-e2e/test/unshielded.transfer.it.test.ts#L100) has `describe.skip('Custom color')` — indicating custom unshielded token operations are known to be non-functional. Only native NIGHT operations (`sendUnshielded`/`receiveUnshielded` with `default<Bytes<32>>`) currently work.

## Related Issues

- [#151: Circuit call fails when using `sendUnshielded` and `receiveUnshielded`](https://github.com/LFDT-Minokawa/compact/issues/151) — fixed in 0.30.0, but the fix only covers native NIGHT operations, not custom token minting
- [midnight-js#667](https://github.com/midnightntwrk/midnight-js/issues/667) — gas estimation fix for unshielded operations, also limited to native NIGHT

## Minimal Contract

```compact
pragma language_version >= 0.20;

export { mint_unshielded }

import CompactStandardLibrary;

ledger domain_separator: Bytes<32>;

constructor(domain_sep: Bytes<32>) {
  domain_separator = disclose(domain_sep);
}

circuit mint_unshielded(amount: Uint<16>, recipient: UserAddress): Bytes<32> {
  assert(disclose(amount) > 0, "zero amount");
  return mintUnshieldedToken(
    domain_separator,
    disclose(amount) as Uint<64>,
    right<ContractAddress, UserAddress>(disclose(recipient))
  );
}
```

This follows the exact standard library signature from `standard-library.compact`:

```compact
export circuit mintUnshieldedToken(
  domainSep: Bytes<32>,
  amount: Uint<64>,
  recipient: Either<ContractAddress, UserAddress>
): Bytes<32>
```

## Steps to Reproduce

```bash
git clone https://github.com/Jalal-1/mint-unshielded-repro.git
cd mint-unshielded-repro
npm install
cd contract && npm run compact && npm run build && cd ..
docker compose up -d
# Wait for healthy containers: docker compose ps
npm run repro
```

## Expected Behavior

The `mint_unshielded` circuit should create an unshielded token UTXO with the specified amount and recipient, and return the token color.

## Actual Behavior

```
RpcError: 1010: Invalid Transaction: Custom error: 186
```

The proof generation succeeds and the transaction is submitted, but the node rejects it at the ledger validation level.

### Full error trace

```
[cause]: SubmissionError: Transaction submission failed
  [cause]: RpcError: 1010: Invalid Transaction: Custom error: 186
      at checkError (.../node_modules/@polkadot/rpc-provider/coder/index.js:19:15)
      at RpcCoder.decodeResponse (.../node_modules/@polkadot/rpc-provider/coder/index.js:35:9)
```

## History

- On the older stack (compact 0.29.0, ledger-v7, midnight-js 3.2.0), the same operation failed with `Custom error: 139`
- After upgrading to the v4 stack (compact 0.30.0-rc.1, ledger-v8, midnight-js 4.0.0-rc.2), the error changed to `Custom error: 186`
- The fix in issue #151 / midnight-js#667 resolved native NIGHT unshielded operations but did not fix custom token minting

## Workaround

Use `mintShieldedToken` for custom tokens (works correctly), or use the OZ-style `FungibleToken` contract pattern with Map-based on-chain balances instead of UTXO-based unshielded tokens.
