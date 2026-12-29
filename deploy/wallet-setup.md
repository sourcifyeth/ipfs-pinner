# Wallet and session key

The job pays for storage from one Filecoin wallet (the owner wallet). The job
itself never holds the owner key. It holds a session key: a second key that
the owner allows to do three things for a limited time:

| Scope | Lets the job |
|---|---|
| `createDataSet` | open a data set at a provider (once per provider) |
| `addPieces` | add a CAR file to a data set |
| `schedulePieceRemovals` | remove a CAR file (the unpin mode) |

The session key cannot move funds, change allowances, or end the storage
service. It only signs requests. The provider sends the transaction, so the
session key needs no FIL.

All commands below run on the owner's own machine, with the owner key in
`PRIVATE_KEY`. Use `--network calibration` to try them on the test network first.

## 1. Fund the owner wallet

The wallet needs two tokens on Filecoin mainnet (chain 314):

- FIL, for the gas of the owner's own transactions (steps 2 and 4). Keep at
  least 0.2 FIL in the wallet at all times: Filecoin Pin refuses an upload
  when the wallet has less than 0.1 FIL. The monitor job checks this.
- USDFC, the stablecoin that pays the providers. One way to get it: swap FIL
  to USDFC on SushiSwap on Filecoin. Read the USDFC terms first: they exclude
  some regions.

## 2. Payment approvals and deposit

```bash
npx filecoin-pin payments setup --auto --network mainnet
npx filecoin-pin payments fund --amount 50 --network mainnet
npx filecoin-pin payments status --network mainnet
```

`payments fund --amount 50` sets the deposit to 50 USDFC, enough for the
backfill (estimate: 10 to 35 USD). A new wallet needs `--amount`: without
stored data there is no spend, and `--days` stops with "No active spend
detected".

After the backfill, set the deposit by time:

```bash
npx filecoin-pin payments fund --days 365 --network mainnet
```

`payments fund --days N` deposits (or withdraws) USDFC so that the current
storage lasts N days. The monitor job fails when the runway drops below
`MIN_RUNWAY_DAYS`; then run `payments fund` again.

## 3. Choose two providers

```bash
npx filecoin-pin provider list --network mainnet
npx filecoin-pin provider ping --network mainnet
```

Choose two providers that answer the ping, in different locations and run by
different operators. Their IDs go into `PROVIDER_IDS`, for example `4,9`.

## 4. Create the session key

```bash
npx filecoin-pin session create --network mainnet --validity-days 365 \
  --scopes createDataSet,addPieces,schedulePieceRemovals
```

It prints `SESSION_KEY` (a private key) and the session address. Put
`SESSION_KEY` into Secret Manager as `ipfs-pinner-session-key`, and do not
store it anywhere else. `WALLET_ADDRESS` is the owner address; it is not secret.

## 5. Renew the session key each year

The monitor job fails 30 days (`MIN_SESSION_DAYS`) before the grants expire.
To renew the same key, so that the secret does not change:

```bash
SESSION_KEY=... npx filecoin-pin session create --network mainnet --validity-days 365 \
  --scopes createDataSet,addPieces,schedulePieceRemovals
```

To stop the job at once (for example after a leak), revoke the session address:

```bash
npx filecoin-pin session revoke <session-address> --network mainnet
```
