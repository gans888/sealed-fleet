# Sealed Fleet — Encrypted Battleship on Zama FHEVM

**Zama Developer Program Mainnet Season 5: Confidential Gaming**

A solo Battleship game where the enemy fleet lives only as **encrypted state** on Sepolia.
The house hides 3 ships (7 cells) on a 5×5 grid. You get 10 shots. Sink all 7 ship cells to win.
Each shot reveals **only hit or miss** — ship positions never leave ciphertext.

- **Contract (Sepolia):** [`0x0d3f764cF045AC39781def7D9fc2360d5FCcea6b`](https://sepolia.etherscan.io/address/0x0d3f764cF045AC39781def7D9fc2360d5FCcea6b)
- **Live demo:** `frontend/` (static site — open `index.html` or serve it; no build step)
- **Video pitch (3 min) + X post:** by the author (scripts in `NOTES.md`)

## Why FHE is load-bearing

On a transparent chain this game is trivially cheatable: anyone can read the fleet from
contract storage and shoot only ship cells. Here the fleet is a single **encrypted 25-bit
mask** (`euint32`). The game only exists because the state stays encrypted — FHE is the
entry ticket, not a decoration.

## How it works

1. **New game.** The contract draws a fleet with `FHE.randEuint8(16)` and picks one of
   16 hand-checked, non-overlapping layouts with a chain of `FHE.eq` / `FHE.select` —
   all on encrypted data. No plaintext layout ever exists on-chain.
2. **Shoot.** `shoot(gameId, cell)` computes the hit with `FHE.and` + `FHE.ne` on the
   encrypted mask, then calls `FHE.makePubliclyDecryptable` on **only that one hit/miss
   bit**. Ship positions stay encrypted.
3. **Settle.** The Relayer publicly decrypts the single bit; the contract verifies the
   KMS signatures with `FHE.checkSignatures` against the exact cleartext, so a forged
   hit is impossible. Win at 7 hits, lose at 10 shots — then the whole fleet mask is
   made publicly decryptable so anyone can verify the game was fair.

Each shot is two transactions by design: the win/lose decision is authoritative on-chain,
and a hit can never be faked by the player. Public decryption takes ~3–4 s per shot
(the FHE coprocessor at work); the UI shows a "decrypting…" state while it runs.

## Play

**Demo mode (no wallet):** a local simulation so anyone can try the game in seconds.
The fleet is hidden in the page only — honest label on the page. Real confidentiality
happens only in the contract on Sepolia.

**Live mode (Sepolia):** connect MetaMask, switch to Sepolia, press *New game*. You need
a little Sepolia test ETH for gas (a full game is ~21 small transactions; the deploy
cost was ~0.0000002 ETH). Every transaction links to Etherscan from the game panel.

## Contract

`contracts/SealedFleet.sol` — `SealedFleet`

| Function | What it does |
|---|---|
| `newGame()` | Draws an encrypted fleet layout, returns `gameId` |
| `shoot(gameId, cell)` | Checks the cell on encrypted data, publishes one decryptable hit bit |
| `settleShot(gameId, hit, abiEncodedCleartexts, decryptionProof)` | Verifies the KMS proof, counts the shot, finishes the game at 7 hits / 10 shots and reveals the fleet |
| `getGame(gameId)` | View: player, handles, shot mask, shots, hits, state |
| `layoutMask(idx)` | Pure helper: the 16 layouts as 25-bit masks |

Guards: only the game owner can shoot, no double shots, no shooting after the game ends,
settle must match the decrypted cleartext exactly (`cleartext mismatch` reverts).

## Verified end-to-end on Sepolia

`scripts/live-e2e.mjs` plays a full game exactly the way the frontend does it
(newGame → shoot → publicDecrypt → settleShot × 10 → fleet reveal) and passed
8 Dec 2026: game finished 10 shots / 4 hits, revealed fleet mask `0x118e1` matched
one of the 16 layouts. Shoot confirmations took 9–25 s, public decryption ~3.5 s.
One earlier run exposed a real hazard: the public RPC can lag a block behind, so a
shoot can be simulated against stale state — both the script and the frontend now
retry the shoot after a short wait.

## Develop

```bash
npm install
npm run compile
npm test            # 10 passing (3 template FHECounter + 7 SealedFleet)
npx hardhat deploy --network sepolia --tags SealedFleet
```

Built on the [FHEVM Hardhat template](https://github.com/zama-ai/fhevm-hardhat-template)
(hardhat 2.28.6, `@fhevm/solidity` 0.11.1, `@fhevm/hardhat-plugin` 0.4.2,
`@zama-fhe/relayer-sdk` 0.4.1 — vendored into `frontend/vendor/` with both `.wasm` files,
so the demo has no CDN dependency). Sepolia RPC is the public node
(`ethereum-sepolia-rpc.publicnode.com`); the deployer is a fresh mnemonic kept in
Hardhat vars, never in the repo.

## Structure

```
contracts/SealedFleet.sol     # the game
test/SealedFleet.ts           # 7 tests: layouts, guards, full game, fleet reveal
deploy/deploy.ts              # hardhat-deploy script (SealedFleet)
frontend/                     # static demo: index.html, styles.css, app.js, config.js, vendor/
scripts/live-e2e.mjs          # full-game live test on Sepolia
```
