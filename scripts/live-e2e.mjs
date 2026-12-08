// Live end-to-end test on Sepolia: plays one full Sealed Fleet game exactly the
// way the frontend does it — newGame -> shoot -> publicDecrypt -> settleShot,
// until the game finishes, then decrypts and verifies the revealed fleet.
// Run: node scripts/live-e2e.mjs
// Uses the deployer mnemonic (testnet only) from ~/workspace/zama-s5/.deployer-mnemonic.
import { ethers } from "ethers";
import { createInstance, SepoliaConfig } from "@zama-fhe/relayer-sdk/node";
import fs from "fs";

const RPC = "https://ethereum-sepolia-rpc.publicnode.com";
const ADDRESS = "0x0d3f764cF045AC39781def7D9fc2360d5FCcea6b";
const LAYOUTS = [
  0x1908842, 0x0cc4210, 0x0211d80, 0x0639800,
  0x00e08c4, 0x0005a07, 0x1c85800, 0x00842f0,
  0x00f8003, 0x000610f, 0x00118e1, 0x1080c0e,
  0x1c01908, 0x0e18420, 0x0472840, 0x0030067,
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function publicDecryptWithRetry(instance, handle, tries = 12) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await instance.publicDecrypt([handle]);
    } catch (e) {
      lastErr = e;
      await sleep(3000);
    }
  }
  throw lastErr;
}

function firstClearValue(clearValues, handle) {
  if (handle in clearValues) return clearValues[handle];
  const lower = String(handle).toLowerCase();
  for (const k of Object.keys(clearValues)) {
    if (String(k).toLowerCase() === lower) return clearValues[k];
  }
  const vals = Object.values(clearValues);
  return vals.length ? vals[0] : undefined;
}

const mnemonic = fs.readFileSync(process.env.HOME + "/workspace/zama-s5/.deployer-mnemonic", "utf8").trim();
const provider = new ethers.JsonRpcProvider(RPC);
const wallet = ethers.Wallet.fromPhrase(mnemonic, provider);
const artifact = JSON.parse(fs.readFileSync("artifacts/contracts/SealedFleet.sol/SealedFleet.json", "utf8"));
const contract = new ethers.Contract(ADDRESS, artifact.abi, wallet);

console.log("player:", wallet.address);
console.log("balance:", ethers.formatEther(await provider.getBalance(wallet.address)), "Sepolia ETH");

const instance = await createInstance({ ...SepoliaConfig, network: RPC });
console.log("relayer instance ready");

const tx0 = await contract.newGame();
console.log("newGame tx:", tx0.hash);
const rc0 = await tx0.wait();
let gameId = null;
for (const log of rc0.logs) {
  try {
    const parsed = contract.interface.parseLog(log);
    if (parsed && parsed.name === "GameCreated") gameId = parsed.args.gameId;
  } catch {}
}
if (gameId === null) gameId = (await contract.gameCount()) - 1n;
console.log("gameId:", gameId.toString());

let shots = 0;
let hits = 0;
for (let cell = 0; cell < 25; cell++) {
  let g = await contract.getGame(gameId);
  if (g.finished) break;
  // The public RPC can lag a block behind: if the previous settle has not
  // shown up yet, wait for the state to catch up instead of shooting blind.
  for (let k = 0; k < 6 && g.awaitingSettle; k++) {
    console.log(`  waiting for settle to appear on-chain (try ${k + 1})...`);
    await sleep(5000);
    g = await contract.getGame(gameId);
  }
  if (g.awaitingSettle) throw new Error("previous shot never settled on-chain");
  // Shoot with retries: a lagging node can simulate against stale state and
  // revert with "settle previous shot first" even though the settle landed.
  let shotTx = null;
  for (let k = 0; k < 4 && !shotTx; k++) {
    try {
      const t0 = Date.now();
      shotTx = await contract.shoot(gameId, cell);
      await shotTx.wait();
      console.log(`  shoot cell ${cell} mined in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (e) {
      console.log(`  shoot cell ${cell} attempt ${k + 1} failed: ${(e.shortMessage || e.message || "").slice(0, 120)}`);
      await sleep(5000);
      const gNow = await contract.getGame(gameId);
      if (!gNow.awaitingSettle && Number(gNow.shotsFired) === shots && (Number(gNow.shotMask) & (1 << cell)) === 0) {
        // Still unshot: safe to retry.
      } else if ((Number(gNow.shotMask) & (1 << cell)) !== 0) {
        shotTx = "already-shot";
      } else {
        throw e;
      }
    }
  }
  if (!shotTx) throw new Error("shoot failed after retries, cell " + cell);
  const t1 = Date.now();
  const g2 = await contract.getGame(gameId);
  const dec = await publicDecryptWithRetry(instance, g2.lastHitHandle);
  console.log(`  decrypt took ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  const hit = firstClearValue(dec.clearValues, g2.lastHitHandle);
  if (typeof hit !== "boolean") throw new Error("unexpected hit value: " + JSON.stringify(hit));
  const tx2 = await contract.settleShot(gameId, hit, dec.abiEncodedClearValues, dec.decryptionProof);
  await tx2.wait();
  shots++;
  if (hit) hits++;
  console.log(`cell ${cell}: ${hit ? "HIT" : "miss"} (shots ${shots}, hits ${hits})`);
}

const g = await contract.getGame(gameId);
console.log("finished:", g.finished, "won:", g.won, "shotsFired:", Number(g.shotsFired), "hits:", Number(g.hits));
if (!g.finished) throw new Error("game did not finish");
if (Number(g.hits) !== hits || Number(g.shotsFired) !== shots) throw new Error("state mismatch");
if (g.won !== (hits === 7)) throw new Error("won flag mismatch");

const decFleet = await publicDecryptWithRetry(instance, g.fleetHandle);
const fleetMask = Number(firstClearValue(decFleet.clearValues, g.fleetHandle));
console.log("fleet mask: 0x" + fleetMask.toString(16));
if (!LAYOUTS.includes(fleetMask)) throw new Error("revealed fleet is not a valid layout");
console.log("fleet is a valid layout. LIVE E2E PASSED.");
