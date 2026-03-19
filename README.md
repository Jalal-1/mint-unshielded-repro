# `mintUnshieldedToken` circuit call fails with `Custom error: 186`

## Environment

| Component | Version |
|---|---|
| midnight-node | 0.22.0 |
| indexer-standalone | 4.0.0 |
| proof-server | 8.0.2 |
| compact compiler | 0.30.0-rc.1 |
| compact-runtime | 0.15.0 |
| compact-js | 2.5.0-rc.3 |
| ledger-v8 | 8.0.3-rc.1 |
| midnight-js-* | 4.0.0-rc.2 |
| wallet-sdk-facade | 3.0.0-rc.0 |
| wallet-sdk-hd | 3.0.1 |
| Node.js | >= 22.0.0 |

## Summary

Calling `mintUnshieldedToken()` from a Compact circuit causes the transaction to fail with `Custom error: 186` during ledger validation. The proof is generated and submitted successfully, but the ledger runtime rejects the transaction with this opaque error code.

This affects any contract that attempts to mint unshielded (UTXO-based) custom tokens using the `mintUnshieldedToken` standard library function. The equivalent shielded operation (`mintShieldedToken`) works correctly.

## Steps to Reproduce

### 1. Clone and install

```bash
cd mint-unshielded-repro
npm install
```

### 2. Compile the contract

Requires Compact compiler 0.30.0-rc.1:

```bash
npm run compact
npm run build
```

### 3. Start the local network

```bash
docker compose up -d
```

Wait for the node and indexer to be healthy:

```bash
docker compose ps   # all services should show "healthy"
```

### 4. Run the reproducer

```bash
npm run repro
```

Or against the preview network (requires funded wallet):

```bash
NETWORK=preview npm run repro
```

## Minimal Contract

The contract is intentionally minimal -- just a constructor and one `mint_unshielded` circuit:

```compact
pragma language_version >= 0.20;

export { mint_unshielded }

import CompactStandardLibrary;

ledger owner: Bytes<32>;
ledger domain_separator: Bytes<32>;

witness local$secret_key(): Bytes<32>;
witness local$nonce(): Bytes<32>;

constructor(domain_sep: Bytes<32>) {
  const sk = local$secret_key();
  owner = derive_public_key(sk);
  domain_separator = disclose(domain_sep);
}

circuit derive_public_key(sk: Bytes<32>): Bytes<32> {
  return disclose(persistentHash<Vector<2, Bytes<32>>>([pad(32, "repro:pk:"), sk]));
}

circuit assert_owner(): [] {
  const sk = local$secret_key();
  assert(derive_public_key(sk) == owner, "not owner");
}

circuit mint_unshielded(amount: Uint<16>, recipient: UserAddress): Bytes<32> {
  assert_owner();
  assert(disclose(amount) > 0, "zero amount");
  return mintUnshieldedToken(
    domain_separator,
    disclose(amount) as Uint<64>,
    right<ContractAddress, UserAddress>(disclose(recipient))
  );
}
```

## Expected Behavior

The `mint_unshielded` circuit should:
1. Generate a ZK proof successfully
2. Submit the transaction to the network
3. Create an unshielded token UTXO with the specified amount and recipient
4. Return the token color (Bytes<32>)

## Actual Behavior

The transaction fails during ledger validation with:

```
Custom error: 186
```

The proof generation succeeds, and the transaction is submitted to the node. However, the ledger runtime rejects the transaction when it encounters the `mintUnshieldedToken` opcode. Error code 186 is not documented in any public SDK materials.

## Error Output

```
[HH:MM:SS.mmm] Deploying contract...
[HH:MM:SS.mmm] Contract deployed at: <address>
[HH:MM:SS.mmm] Deploy tx: <txId> (block <N>)

[HH:MM:SS.mmm] Calling mint_unshielded(100, ownAddress)...

==========================================================
  BUG REPRODUCED: mintUnshieldedToken error 186
==========================================================

Error: Custom error: 186

Stack trace:
<stack trace>

==========================================================
  This confirms the mintUnshieldedToken ledger error.
  Error code 186 is returned by the ledger runtime when
  processing the mintUnshieldedToken opcode.
==========================================================
```

## Notes

- `mintShieldedToken` works correctly with the same domain separator and contract structure
- The error occurs at the ledger level, not during proof generation
- Error code 186 is not documented in any public-facing SDK documentation
- The same pattern works in the Midnight examples for shielded minting but fails for unshielded
- This has been reproduced on both standalone (dev mode) and preview networks
- The contract deploys successfully; only the `mintUnshieldedToken` call fails

## Workaround

None known. As a workaround, use `mintShieldedToken` instead and have recipients receive shielded tokens, though this changes the token model from UTXO-based to commitment-based.
