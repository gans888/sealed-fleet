"use strict";
/* Sealed Fleet frontend — demo mode (local simulation) + live Sepolia mode (real FHE).
 * Demo mode hides the fleet in this page only. Real confidentiality happens only
 * in the contract on Sepolia: see the live flow below (shoot -> publicDecrypt -> settleShot). */

const $ = (s) => document.querySelector(s);
const GRID_CELLS = 25;
const SHIP_CELLS = 7;
const MAX_SHOTS = 10;
const SEPOLIA_CHAIN_ID = 11155111;
const SEPOLIA_HEX = "0xaa36a7";
const PUBLIC_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

// Same 16 layouts as the contract (demo mode only — the contract picks one encrypted).
const LAYOUT_MASKS = [
  0x1908842, 0x0cc4210, 0x0211d80, 0x0639800,
  0x00e08c4, 0x0005a07, 0x1c85800, 0x00842f0,
  0x00f8003, 0x000610f, 0x00118e1, 0x1080c0e,
  0x1c01908, 0x0e18420, 0x0472840, 0x0030067,
];

let mode = "demo"; // "demo" | "live"
let demo = null; // { mask, shotMask, shots, hits, finished, won }
let live = null; // { gameId, shotMask, shots, hits, finished, won, awaitingSettle }
let provider = null;
let signer = null;
let contract = null;
let relayer = null;
let busy = false;

const boardEl = $("#board");
const statusEl = $("#status");
const txlogEl = $("#txlog");

function cellLabel(i) {
  return String.fromCharCode(65 + Math.floor(i / 5)) + ((i % 5) + 1);
}
function setStatus(msg, kind) {
  statusEl.textContent = msg;
  statusEl.className = "status" + (kind ? " " + kind : "");
}
function txLink(hash, label) {
  const a = document.createElement("a");
  a.href = "https://sepolia.etherscan.io/tx/" + hash;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = label || hash.slice(0, 12) + "…";
  const div = document.createElement("div");
  div.append("↗ ", a);
  txlogEl.prepend(div);
}
function refreshStats(shots, hits, gameLabel) {
  $("#shotsLeft").textContent = String(MAX_SHOTS - shots);
  $("#hits").textContent = hits + " / " + SHIP_CELLS;
  $("#gameId").textContent = gameLabel;
}

function renderBoard() {
  boardEl.innerHTML = "";
  const state = mode === "demo" ? demo : live;
  for (let i = 0; i < GRID_CELLS; i++) {
    const b = document.createElement("button");
    b.className = "cell";
    b.type = "button";
    b.dataset.cell = String(i);
    b.setAttribute("aria-label", "Cell " + cellLabel(i));
    const shot = state && (state.shotMask & (1 << i)) !== 0;
    const hit = shot && state.hitsCells && state.hitsCells.has(i);
    const revealedShip =
      state && state.finished && state.fleetMask !== null && (state.fleetMask & (1 << i)) !== 0;
    if (hit) {
      b.classList.add("hit");
      b.textContent = "💥";
      b.disabled = true;
    } else if (shot) {
      b.classList.add("miss");
      b.textContent = "💧";
      b.disabled = true;
    } else if (revealedShip) {
      b.classList.add("ship");
      b.textContent = "🚢";
      b.disabled = true;
    } else {
      b.textContent = "";
      b.disabled = !state || state.finished || busy;
    }
    if (busy) b.classList.add("busy");
    b.addEventListener("click", () => onCellClick(i));
    boardEl.appendChild(b);
  }
}

function onCellClick(i) {
  if (mode === "demo") demoShoot(i);
  else liveShoot(i);
}

/* ---------------- Demo mode (local simulation) ---------------- */

function startDemo() {
  const mask = LAYOUT_MASKS[Math.floor(Math.random() * LAYOUT_MASKS.length)];
  demo = { mask, shotMask: 0, shots: 0, hits: 0, hitsCells: new Set(), finished: false, won: false, fleetMask: null };
  refreshStats(0, 0, "demo");
  setStatus("Demo game started. Click a cell to fire — 10 shots, sink all 7 ship cells.");
  renderBoard();
}

function demoShoot(i) {
  if (!demo || demo.finished || busy) return;
  if ((demo.shotMask & (1 << i)) !== 0) return;
  demo.shotMask |= 1 << i;
  demo.shots++;
  const hit = (demo.mask & (1 << i)) !== 0;
  if (hit) {
    demo.hits++;
    demo.hitsCells.add(i);
  }
  refreshStats(demo.shots, demo.hits, "demo");
  if (demo.hits === SHIP_CELLS) {
    demo.finished = true;
    demo.won = true;
    demo.fleetMask = demo.mask;
    setStatus("🎉 You sank the fleet in " + demo.shots + " shots! Switch to Sepolia mode to play for real — same game, real encrypted fleet.", "win");
  } else if (demo.shots === MAX_SHOTS) {
    demo.finished = true;
    demo.fleetMask = demo.mask;
    setStatus("💥 Out of shots — the fleet survived with " + (SHIP_CELLS - demo.hits) + " cells afloat. Ships revealed below. Try a new game!", "lose");
  } else {
    setStatus((hit ? "💥 HIT on " : "💧 Miss on ") + cellLabel(i) + ". " + (MAX_SHOTS - demo.shots) + " shots left, " + demo.hits + "/" + SHIP_CELLS + " hits.");
  }
  renderBoard();
}

/* ---------------- Live mode (Sepolia + real FHE) ---------------- */

function setMode(next) {
  mode = next;
  $("#modeDemo").classList.toggle("active", next === "demo");
  $("#modeLive").classList.toggle("active", next === "live");
  $("#demoNote").classList.toggle("hidden", next !== "demo");
  $("#liveNote").classList.toggle("hidden", next !== "live");
  $("#connectBtn").classList.toggle("hidden", next !== "live");
  if (next === "demo") {
    if (!demo) startDemo();
    else {
      refreshStats(demo.shots, demo.hits, "demo");
      renderBoard();
    }
  } else {
    if (!contract) {
      setStatus("Connect your wallet to play on Sepolia (MetaMask, Sepolia network).");
      live = null;
      refreshStats(0, 0, "—");
      renderBoard();
    } else if (!live) {
      setStatus("Wallet connected. Press “New game” to start a live game.");
      refreshStats(0, 0, "—");
      renderBoard();
    } else {
      refreshStats(live.shots, live.hits, "#" + live.gameId);
      renderBoard();
    }
  }
}

async function ensureRelayer() {
  if (relayer) return relayer;
  if (!window.relayerSDK) throw new Error("Relayer SDK failed to load (vendor/relayer-sdk.js). Check your connection and reload.");
  setStatus("Loading the FHE Relayer SDK (decryption keys)…");
  await window.relayerSDK.initSDK();
  // Use a public RPC for reads: some wallet RPCs return empty results here.
  relayer = await window.relayerSDK.createInstance({
    ...window.relayerSDK.SepoliaConfig,
    network: PUBLIC_RPC,
  });
  return relayer;
}

async function connectWallet() {
  try {
    if (!window.ethereum) {
      setStatus("No wallet found. Install MetaMask, then reload this page.");
      return;
    }
    setStatus("Connecting wallet…");
    provider = new ethers.BrowserProvider(window.ethereum);
    await provider.send("eth_requestAccounts", []);
    const net = await provider.getNetwork();
    if (Number(net.chainId) !== SEPOLIA_CHAIN_ID) {
      setStatus("Switching wallet to Sepolia…");
      try {
        await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: SEPOLIA_HEX }] });
      } catch (e) {
        if (e && e.code === 4902) {
          await window.ethereum.request({
            method: "wallet_addEthereumChain",
            params: [{ chainId: SEPOLIA_HEX, chainName: "Sepolia", nativeCurrency: { name: "Sepolia ETH", symbol: "ETH", decimals: 18 }, rpcUrls: [PUBLIC_RPC], blockExplorerUrls: ["https://sepolia.etherscan.io"] }],
          });
        } else throw e;
      }
      provider = new ethers.BrowserProvider(window.ethereum);
    }
    signer = await provider.getSigner();
    contract = new ethers.Contract(window.SEALED_FLEET_ADDRESS, window.SEALED_FLEET_ABI, signer);
    $("#connectBtn").textContent = "Connected: " + (await signer.getAddress()).slice(0, 6) + "…" + (await signer.getAddress()).slice(-4);
    setStatus("Wallet connected on Sepolia. Press “New game” to start a live game.");
    renderBoard();
  } catch (e) {
    setStatus("Could not connect wallet: " + plainError(e));
  }
}

async function startLiveGame() {
  if (!contract) {
    await connectWallet();
    if (!contract) return;
  }
  if (busy) return;
  busy = true;
  renderBoard();
  try {
    setStatus("Creating a game on Sepolia — the fleet is drawn encrypted on-chain…");
    const tx = await contract.newGame();
    txLink(tx.hash, "newGame tx " + tx.hash.slice(0, 12) + "…");
    const receipt = await tx.wait();
    let gameId = null;
    for (const log of receipt.logs) {
      try {
        const parsed = contract.interface.parseLog(log);
        if (parsed && parsed.name === "GameCreated") gameId = parsed.args.gameId;
      } catch (_) { /* not our log */ }
    }
    if (gameId === null) gameId = (await contract.gameCount()) - 1n;
    live = { gameId, shotMask: 0, shots: 0, hits: 0, hitsCells: new Set(), finished: false, won: false, awaitingSettle: false, fleetMask: null };
    refreshStats(0, 0, "#" + gameId);
    setStatus("Live game #" + gameId + " started. The fleet is hidden — click a cell to fire.");
    renderBoard();
  } catch (e) {
    setStatus("Could not start a game: " + plainError(e));
  } finally {
    busy = false;
    renderBoard();
  }
}

async function liveShoot(i) {
  if (!live || live.finished || busy) return;
  if ((live.shotMask & (1 << i)) !== 0) return;
  busy = true;
  renderBoard();
  try {
    setStatus("Firing at " + cellLabel(i) + " — the contract checks the encrypted fleet…");
    // The public RPC can lag a block behind: a shoot can be simulated against
    // stale state and revert with "settle previous shot first" even though the
    // previous settle already landed. Retry once after a short wait.
    let shootTx = null;
    for (let attempt = 0; attempt < 2 && !shootTx; attempt++) {
      try {
        shootTx = await contract.shoot(live.gameId, i);
        await shootTx.wait();
      } catch (e) {
        const msg = (e && (e.reason || e.message)) || "";
        if (attempt === 0 && msg.includes("settle previous shot")) {
          setStatus("The network node is a block behind — retrying the shot…");
          await new Promise((r) => setTimeout(r, 4000));
          const gNow = await contract.getGame(live.gameId);
          if (!gNow.awaitingSettle) continue;
          throw e;
        }
        throw e;
      }
    }
    txLink(shootTx.hash, "shoot tx " + shootTx.hash.slice(0, 12) + "…");

    setStatus("Shot sent. Decrypting just the hit/miss bit (a few seconds — the FHE coprocessor is working)…");
    const inst = await ensureRelayer();
    const g = await contract.getGame(live.gameId);
    const handle = g.lastHitHandle;
    const dec = await inst.publicDecrypt([handle]);
    const hit = firstClearValue(dec.clearValues, handle);
    if (typeof hit !== "boolean") throw new Error("Relayer returned an unexpected hit value.");

    setStatus("Result: " + (hit ? "HIT! 💥" : "miss 💧") + " — settling on-chain (proof verified by the contract)…");
    const tx2 = await contract.settleShot(live.gameId, hit, dec.abiEncodedClearValues, dec.decryptionProof);
    txLink(tx2.hash, "settle tx " + tx2.hash.slice(0, 12) + "…");
    await tx2.wait();

    const g2 = await contract.getGame(live.gameId);
    live.shotMask = Number(g2.shotMask);
    live.shots = Number(g2.shotsFired);
    live.hits = Number(g2.hits);
    live.awaitingSettle = g2.awaitingSettle;
    live.finished = g2.finished;
    live.won = g2.won;
    if (hit) live.hitsCells.add(i);
    refreshStats(live.shots, live.hits, "#" + live.gameId);

    if (live.finished) {
      await revealFleet();
      if (live.won) setStatus("🎉 You sank the fleet in " + live.shots + " shots! Fleet revealed below — anyone can verify it on Etherscan.", "win");
      else setStatus("💥 Out of shots — the fleet survived. Fleet revealed below. Start a new game!", "lose");
    } else {
      setStatus((hit ? "💥 HIT on " : "💧 Miss on ") + cellLabel(i) + ". " + (MAX_SHOTS - live.shots) + " shots left, " + live.hits + "/" + SHIP_CELLS + " hits.");
    }
  } catch (e) {
    setStatus("Shot failed: " + plainError(e) + " Your shot was not counted — try again.");
    try {
      const g = await contract.getGame(live.gameId);
      live.shotMask = Number(g.shotMask);
      live.shots = Number(g.shotsFired);
      live.hits = Number(g.hits);
      live.awaitingSettle = g.awaitingSettle;
      live.finished = g.finished;
      live.won = g.won;
      refreshStats(live.shots, live.hits, "#" + live.gameId);
    } catch (_) { /* keep previous state */ }
  } finally {
    busy = false;
    renderBoard();
  }
}

async function revealFleet() {
  try {
    const inst = await ensureRelayer();
    const g = await contract.getGame(live.gameId);
    const dec = await inst.publicDecrypt([g.fleetHandle]);
    const value = firstClearValue(dec.clearValues, g.fleetHandle);
    live.fleetMask = Number(value);
  } catch (e) {
    setStatus("Game over, but the fleet reveal failed to decrypt: " + plainError(e) + " You can still verify it on Etherscan.");
  }
}

function firstClearValue(clearValues, handle) {
  if (!clearValues) return undefined;
  if (handle in clearValues) return clearValues[handle];
  const lower = String(handle).toLowerCase();
  for (const k of Object.keys(clearValues)) {
    if (String(k).toLowerCase() === lower) return clearValues[k];
  }
  const vals = Object.values(clearValues);
  return vals.length ? vals[0] : undefined;
}

function plainError(e) {
  const m = (e && (e.reason || e.message)) || String(e);
  if (m.includes("user rejected") || m.includes("User denied")) return "transaction rejected in your wallet.";
  if (m.includes("insufficient funds")) return "not enough Sepolia ETH for gas — get some from a Sepolia faucet.";
  if (m.includes("cell already shot")) return "that cell was already shot.";
  if (m.includes("settle previous shot")) return "settle the previous shot first.";
  if (m.includes("game over")) return "this game is already over — start a new one.";
  if (m.includes("Relayer SDK")) return m;
  return m.length > 220 ? m.slice(0, 220) + "…" : m;
}

/* ---------------- wiring ---------------- */

$("#modeDemo").addEventListener("click", () => setMode("demo"));
$("#modeLive").addEventListener("click", () => setMode("live"));
$("#connectBtn").addEventListener("click", connectWallet);
$("#newGameBtn").addEventListener("click", () => {
  if (mode === "demo") startDemo();
  else startLiveGame();
});

startDemo();
