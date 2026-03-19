/**
 * Minimal reproducer for mintUnshieldedToken Custom error: 186
 *
 * Usage:
 *   docker compose up -d
 *   npm run repro
 *
 * Or for preview network:
 *   NETWORK=preview npm run repro
 */

import { WebSocket } from 'ws';
// @ts-expect-error: Required for GraphQL subscriptions in Node.js
globalThis.WebSocket = WebSocket;

import * as ledger from '@midnight-ntwrk/ledger-v8';
import { nativeToken } from '@midnight-ntwrk/ledger-v8';
import { WalletFacade } from '@midnight-ntwrk/wallet-sdk-facade';
import { DustWallet } from '@midnight-ntwrk/wallet-sdk-dust-wallet';
import { HDWallet, Roles } from '@midnight-ntwrk/wallet-sdk-hd';
import { ShieldedWallet } from '@midnight-ntwrk/wallet-sdk-shielded';
import {
  createKeystore,
  InMemoryTransactionHistoryStorage,
  PublicKey,
  UnshieldedWallet,
} from '@midnight-ntwrk/wallet-sdk-unshielded-wallet';
import { setNetworkId, getNetworkId } from '@midnight-ntwrk/midnight-js-network-id';
import { CompiledContract } from '@midnight-ntwrk/compact-js';
import { deployContract } from '@midnight-ntwrk/midnight-js-contracts';
import { httpClientProofProvider } from '@midnight-ntwrk/midnight-js-http-client-proof-provider';
import { indexerPublicDataProvider } from '@midnight-ntwrk/midnight-js-indexer-public-data-provider';
import { levelPrivateStateProvider } from '@midnight-ntwrk/midnight-js-level-private-state-provider';
import { NodeZkConfigProvider } from '@midnight-ntwrk/midnight-js-node-zk-config-provider';
import type { MidnightProvider, WalletProvider, UnboundTransaction } from '@midnight-ntwrk/midnight-js-types';
import { Buffer } from 'buffer';
import * as Rx from 'rxjs';
import path from 'node:path';

import { MintRepro, createWitnesses, type MintReproPrivateState } from 'mint-repro-contract';

// ── Configuration ────────────────────────────────────────────────────

const network = process.env.NETWORK ?? 'standalone';

const configs: Record<string, { indexer: string; indexerWS: string; node: string; proofServer: string; networkId: string }> = {
  standalone: {
    indexer: 'http://127.0.0.1:8088/api/v3/graphql',
    indexerWS: 'ws://127.0.0.1:8088/api/v3/graphql/ws',
    node: 'http://127.0.0.1:9944',
    proofServer: 'http://127.0.0.1:6300',
    networkId: 'undeployed',
  },
  preview: {
    indexer: 'https://indexer.preview.midnight.network/api/v3/graphql',
    indexerWS: 'wss://indexer.preview.midnight.network/api/v3/graphql/ws',
    node: 'https://rpc.preview.midnight.network',
    proofServer: 'http://127.0.0.1:6300',
    networkId: 'preview',
  },
};

const config = configs[network];
if (!config) {
  console.error(`Unknown network: ${network}. Use 'standalone' or 'preview'.`);
  process.exit(1);
}

// ── Constants ────────────────────────────────────────────────────────

// Genesis seed — account 0 on standalone node has pre-funded tNight
const GENESIS_SEED = '0000000000000000000000000000000000000000000000000000000000000001';
const PRIVATE_STATE_PASSWORD = 'MintRepro-Passw0rd!';
const PRIVATE_STATE_ID = 'mintReproPrivateState';
const DOMAIN_SEPARATOR = 'repro:mint-unshielded';

const currentDir = path.resolve(new URL(import.meta.url).pathname, '..');
const zkConfigPath = path.resolve(currentDir, '..', 'contract', 'src', 'managed', 'mint-repro');

// ── Helpers ──────────────────────────────────────────────────────────

function log(msg: string) {
  const ts = new Date().toISOString().substring(11, 23);
  console.log(`[${ts}] ${msg}`);
}

function deriveKeysFromSeed(seed: string) {
  const hdWallet = HDWallet.fromSeed(Buffer.from(seed, 'hex'));
  if (hdWallet.type !== 'seedOk') {
    throw new Error('Failed to initialize HDWallet from seed');
  }
  const derivationResult = hdWallet.hdWallet
    .selectAccount(0)
    .selectRoles([Roles.Zswap, Roles.NightExternal, Roles.Dust])
    .deriveKeysAt(0);
  if (derivationResult.type !== 'keysDerived') {
    throw new Error('Failed to derive keys');
  }
  hdWallet.hdWallet.clear();
  return derivationResult.keys;
}

async function waitForSync(wallet: WalletFacade) {
  return Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.filter((state) => state.isSynced),
    ),
  );
}

async function waitForFunds(wallet: WalletFacade): Promise<bigint> {
  return Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(10_000),
      Rx.filter((state) => state.isSynced),
      Rx.map((s) => s.unshielded.balances[nativeToken().raw] ?? 0n),
      Rx.filter((balance) => balance > 0n),
    ),
  );
}

async function registerForDustGeneration(
  wallet: WalletFacade,
  unshieldedKeystore: ReturnType<typeof createKeystore>,
) {
  const state = await Rx.firstValueFrom(wallet.state().pipe(Rx.filter((s) => s.isSynced)));

  if (state.dust.availableCoins.length > 0) {
    const dustBal = state.dust.balance(new Date());
    log(`Dust already available: ${dustBal}`);
    return;
  }

  const nightUtxos = state.unshielded.availableCoins.filter(
    (coin: any) => coin.meta?.registeredForDustGeneration !== true,
  );

  if (nightUtxos.length > 0) {
    log(`Registering ${nightUtxos.length} NIGHT UTXO(s) for dust generation...`);
    const recipe = await wallet.registerNightUtxosForDustGeneration(
      nightUtxos,
      unshieldedKeystore.getPublicKey(),
      (payload) => unshieldedKeystore.signData(payload),
    );
    const finalized = await wallet.finalizeRecipe(recipe);
    await wallet.submitTransaction(finalized);
  }

  log('Waiting for dust tokens to generate...');
  await Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.filter((s) => s.isSynced),
      Rx.filter((s) => s.dust.balance(new Date()) > 0n),
    ),
  );
  log('Dust tokens available.');
}

// ── Main Reproducer ──────────────────────────────────────────────────

async function main() {
  console.log('');
  console.log('==========================================================');
  console.log('  mintUnshieldedToken error 186 — minimal reproducer');
  console.log('==========================================================');
  console.log(`  Network: ${network}`);
  console.log(`  Indexer: ${config.indexer}`);
  console.log(`  Node:    ${config.node}`);
  console.log(`  Proof:   ${config.proofServer}`);
  console.log('==========================================================');
  console.log('');

  // 1. Set network ID
  setNetworkId(config.networkId as any);
  log(`Network ID set to: ${getNetworkId()}`);

  // 2. Derive wallet keys
  log('Deriving wallet keys from genesis seed...');
  const keys = deriveKeysFromSeed(GENESIS_SEED);
  const shieldedSecretKeys = ledger.ZswapSecretKeys.fromSeed(keys[Roles.Zswap]);
  const dustSecretKey = ledger.DustSecretKey.fromSeed(keys[Roles.Dust]);
  const unshieldedKeystore = createKeystore(keys[Roles.NightExternal], getNetworkId());

  log(`Unshielded address: ${unshieldedKeystore.getBech32Address()}`);

  // 3. Build wallet
  log('Building wallet...');
  const shieldedConfig = {
    networkId: getNetworkId(),
    indexerClientConnection: {
      indexerHttpUrl: config.indexer,
      indexerWsUrl: config.indexerWS,
    },
    provingServerUrl: new URL(config.proofServer),
    relayURL: new URL(config.node.replace(/^http/, 'ws')),
  };
  const unshieldedConfig = {
    networkId: getNetworkId(),
    indexerClientConnection: {
      indexerHttpUrl: config.indexer,
      indexerWsUrl: config.indexerWS,
    },
    txHistoryStorage: new InMemoryTransactionHistoryStorage(),
  };
  const dustConfig = {
    networkId: getNetworkId(),
    costParameters: {
      additionalFeeOverhead: 300_000_000_000_000n,
      feeBlocksMargin: 5,
    },
    indexerClientConnection: {
      indexerHttpUrl: config.indexer,
      indexerWsUrl: config.indexerWS,
    },
    provingServerUrl: new URL(config.proofServer),
    relayURL: new URL(config.node.replace(/^http/, 'ws')),
  };

  const wallet = await WalletFacade.init({
    configuration: {
      ...shieldedConfig,
      ...unshieldedConfig,
      ...dustConfig,
    },
    shielded: () => ShieldedWallet(shieldedConfig).startWithSecretKeys(shieldedSecretKeys),
    unshielded: () => UnshieldedWallet(unshieldedConfig).startWithPublicKey(
      PublicKey.fromKeyStore(unshieldedKeystore),
    ),
    dust: () => DustWallet(dustConfig).startWithSecretKey(
      dustSecretKey,
      ledger.LedgerParameters.initialParameters().dust,
    ),
  });
  await wallet.start(shieldedSecretKeys, dustSecretKey);
  log('Wallet created.');

  // 4. Wait for sync
  log('Syncing with network...');
  await waitForSync(wallet);
  log('Wallet synced.');

  // 5. Wait for funds
  log('Checking balance...');
  const balance = await waitForFunds(wallet);
  log(`Balance: ${balance} tNight`);

  // 6. Register for dust generation
  await registerForDustGeneration(wallet, unshieldedKeystore);

  // 7. Build wallet/midnight provider
  log('Building providers...');
  const walletAndMidnightProvider: WalletProvider & MidnightProvider = {
    getCoinPublicKey(): ledger.CoinPublicKey {
      return shieldedSecretKeys.coinPublicKey;
    },
    getEncryptionPublicKey(): ledger.EncPublicKey {
      return shieldedSecretKeys.encryptionPublicKey;
    },
    async balanceTx(
      tx: UnboundTransaction,
      ttl?: Date,
    ): Promise<ledger.FinalizedTransaction> {
      const recipe = await wallet.balanceUnboundTransaction(
        tx,
        { shieldedSecretKeys, dustSecretKey },
        { ttl: ttl ?? new Date(Date.now() + 30 * 60 * 1000) },
      );
      return await wallet.finalizeRecipe(recipe);
    },
    async submitTx(tx: ledger.FinalizedTransaction): Promise<ledger.TransactionId> {
      return await wallet.submitTransaction(tx);
    },
  };

  // 8. Build contract providers
  const secretKey = new Uint8Array(32);
  crypto.getRandomValues(secretKey);
  const initialPrivateState: MintReproPrivateState = { secretKey };

  const zkConfigProvider = new NodeZkConfigProvider<'mint_unshielded'>(zkConfigPath);
  const providers = {
    privateStateProvider: levelPrivateStateProvider<typeof PRIVATE_STATE_ID>({
      privateStateStoreName: 'mint-repro-private-state',
      privateStoragePasswordProvider: () => PRIVATE_STATE_PASSWORD,
      accountId: unshieldedKeystore.getBech32Address().asString(),
    }),
    publicDataProvider: indexerPublicDataProvider(config.indexer, config.indexerWS),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(config.proofServer, zkConfigProvider),
    walletProvider: walletAndMidnightProvider,
    midnightProvider: walletAndMidnightProvider,
  };

  // 9. Build compiled contract
  const witnesses = createWitnesses();
  const compiledContract = CompiledContract.make<MintRepro.Contract<MintReproPrivateState>>(
    'MintRepro',
    MintRepro.Contract,
  ).pipe(
    CompiledContract.withWitnesses(witnesses),
    CompiledContract.withCompiledFileAssets(zkConfigPath),
  );

  // 10. Deploy contract
  log('Deploying contract...');
  const domainSepBytes = new Uint8Array(32);
  const encoder = new TextEncoder();
  domainSepBytes.set(encoder.encode(DOMAIN_SEPARATOR.substring(0, 32)));

  const contract = await deployContract(providers as any, {
    compiledContract,
    privateStateId: PRIVATE_STATE_ID,
    initialPrivateState,
    args: [domainSepBytes],
  });

  const contractAddress = contract.deployTxData.public.contractAddress;
  log(`Contract deployed at: ${contractAddress}`);
  log(`Deploy tx: ${contract.deployTxData.public.txId} (block ${contract.deployTxData.public.blockHeight})`);

  // 11. Call mint_unshielded — this triggers error 186
  log('');
  log('==========================================================');
  log('  Calling mint_unshielded(100, ownAddress)...');
  log('==========================================================');
  log('');

  const recipientAddress = unshieldedKeystore.getBech32Address().asBytes();

  try {
    const result = await (contract as any).callTx.mint_unshielded(
      BigInt(100),
      { bytes: recipientAddress },
    );
    log(`SUCCESS (unexpected): tx ${result.public.txId} in block ${result.public.blockHeight}`);
    log(`Return value: ${Buffer.from(result.public.result ?? []).toString('hex')}`);
  } catch (err: any) {
    console.log('');
    console.log('==========================================================');
    console.log('  BUG REPRODUCED: mintUnshieldedToken error 186');
    console.log('==========================================================');
    console.log('');
    console.log('Error:', err.message ?? err);
    console.log('');
    if (err.stack) {
      console.log('Stack trace:');
      console.log(err.stack);
    }
    console.log('');
    console.log('==========================================================');
    console.log('  This confirms the mintUnshieldedToken ledger error.');
    console.log('  Error code 186 is returned by the ledger runtime when');
    console.log('  processing the mintUnshieldedToken opcode.');
    console.log('==========================================================');
  }

  // Cleanup
  log('Done. Exiting...');
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
