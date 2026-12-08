import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { ethers, fhevm } from "hardhat";
import { SealedFleet, SealedFleet__factory } from "../types";
import { expect } from "chai";
import { FhevmType } from "@fhevm/hardhat-plugin";

const LAYOUT_MASKS = [
  0x1908842, 0x0cc4210, 0x0211d80, 0x0639800,
  0x00e08c4, 0x0005a07, 0x1c85800, 0x00842f0,
  0x00f8003, 0x000610f, 0x00118e1, 0x1080c0e,
  0x1c01908, 0x0e18420, 0x0472840, 0x0030067,
];

function popcount(n: number): number {
  let c = 0;
  while (n > 0) {
    c += n & 1;
    n >>= 1;
  }
  return c;
}

type Signers = {
  deployer: HardhatEthersSigner;
  alice: HardhatEthersSigner;
  bob: HardhatEthersSigner;
};

async function deployFixture() {
  const factory = (await ethers.getContractFactory("SealedFleet")) as SealedFleet__factory;
  const contract = (await factory.deploy()) as SealedFleet;
  const contractAddress = await contract.getAddress();
  return { contract, contractAddress };
}

describe("SealedFleet", function () {
  let signers: Signers;
  let contract: SealedFleet;
  let contractAddress: string;

  before(async function () {
    const ethSigners: HardhatEthersSigner[] = await ethers.getSigners();
    signers = { deployer: ethSigners[0], alice: ethSigners[1], bob: ethSigners[2] };
  });

  beforeEach(async function () {
    if (!fhevm.isMock) {
      console.warn(`This hardhat test suite cannot run on Sepolia Testnet`);
      this.skip();
    }
    ({ contract, contractAddress } = await deployFixture());
  });

  /** Shoot one cell and settle it via the mocked Relayer public decrypt. */
  async function shootAndSettle(gameId: bigint, cell: number, player: HardhatEthersSigner) {
    const tx = await contract.connect(player).shoot(gameId, cell);
    await tx.wait();
    const game = await contract.getGame(gameId);
    const hitHandle = game.lastHitHandle;
    expect(hitHandle).to.not.eq(ethers.ZeroHash);
    const hit = await fhevm.publicDecryptEbool(hitHandle);
    const dec = await fhevm.publicDecrypt([hitHandle]);
    const tx2 = await contract
      .connect(player)
      .settleShot(gameId, hit, dec.abiEncodedClearValues, dec.decryptionProof);
    await tx2.wait();
    return hit;
  }

  it("all 16 layouts have exactly 7 ship cells and are distinct", async function () {
    const seen = new Set<number>();
    for (let i = 0; i < 16; i++) {
      const mask = Number(await contract.layoutMask(i));
      expect(mask).to.eq(LAYOUT_MASKS[i]);
      expect(popcount(mask)).to.eq(7);
      expect(mask).to.be.lt(1 << 25);
      seen.add(mask);
    }
    expect(seen.size).to.eq(16);
    await expect(contract.layoutMask(16)).to.be.revertedWith("bad layout");
  });

  it("newGame creates a game with an encrypted fleet", async function () {
    const tx = await contract.connect(signers.alice).newGame();
    await tx.wait();
    expect(await contract.gameCount()).to.eq(1);
    const g = await contract.getGame(0);
    expect(g.player).to.eq(signers.alice.address);
    expect(g.fleetHandle).to.not.eq(ethers.ZeroHash);
    expect(g.shotsFired).to.eq(0);
    expect(g.hits).to.eq(0);
    expect(g.finished).to.eq(false);
    expect(g.won).to.eq(false);
  });

  it("shoot guards: bad cell, wrong player, double shoot before settle", async function () {
    await (await contract.connect(signers.alice).newGame()).wait();
    await expect(contract.connect(signers.alice).shoot(0, 25)).to.be.revertedWith("cell out of range");
    await expect(contract.connect(signers.bob).shoot(0, 0)).to.be.revertedWith("not your game");
    await expect(contract.connect(signers.alice).shoot(99, 0)).to.be.revertedWith("game does not exist");
    await (await contract.connect(signers.alice).shoot(0, 0)).wait();
    await expect(contract.connect(signers.alice).shoot(0, 1)).to.be.revertedWith("settle previous shot first");
  });

  it("settle guards: nothing to settle, forged cleartext reverts", async function () {
    await (await contract.connect(signers.alice).newGame()).wait();
    await expect(
      contract.connect(signers.alice).settleShot(0, true, ethers.ZeroHash, "0x"),
    ).to.be.revertedWith("nothing to settle");

    await (await contract.connect(signers.alice).shoot(0, 0)).wait();
    const g = await contract.getGame(0);
    const dec = await fhevm.publicDecrypt([g.lastHitHandle]);
    const realHit = await fhevm.publicDecryptEbool(g.lastHitHandle);
    // Flip the claimed hit while keeping the real proof: must revert on mismatch.
    await expect(
      contract.connect(signers.alice).settleShot(0, !realHit, dec.abiEncodedClearValues, dec.decryptionProof),
    ).to.be.revertedWith("cleartext mismatch");
  });

  it("full game: shoot cells in order until finished, fleet revealed at the end", async function () {
    await (await contract.connect(signers.alice).newGame()).wait();
    let hits = 0;
    let shots = 0;
    for (let cell = 0; cell < 25; cell++) {
      const g = await contract.getGame(0);
      if (g.finished) break;
      const hit = await shootAndSettle(0n, cell, signers.alice);
      shots++;
      if (hit) hits++;
    }
    const g = await contract.getGame(0);
    expect(g.finished).to.eq(true);
    expect(g.shotsFired).to.eq(shots);
    expect(g.shotsFired).to.be.lte(10);
    expect(g.hits).to.eq(hits);
    expect(g.hits).to.be.lte(7);
    expect(g.won).to.eq(hits === 7);
    // Fleet is revealed at game end: decrypted mask must be one of the 16 layouts.
    const fleetMask = await fhevm.publicDecryptEuint(FhevmType.euint32, g.fleetHandle);
    expect(LAYOUT_MASKS.map(BigInt)).to.include(fleetMask);
    expect(popcount(Number(fleetMask))).to.eq(7);
    // No more shots after the game ends.
    await expect(contract.connect(signers.alice).shoot(0, 24)).to.be.revertedWith("game over");
  });

  it("duplicate cell cannot be shot twice", async function () {
    await (await contract.connect(signers.alice).newGame()).wait();
    await shootAndSettle(0n, 3, signers.alice);
    await expect(contract.connect(signers.alice).shoot(0, 3)).to.be.revertedWith("cell already shot");
  });

  it("two games are independent", async function () {
    await (await contract.connect(signers.alice).newGame()).wait();
    await (await contract.connect(signers.bob).newGame()).wait();
    expect(await contract.gameCount()).to.eq(2);
    const g0 = await contract.getGame(0);
    const g1 = await contract.getGame(1);
    expect(g0.player).to.eq(signers.alice.address);
    expect(g1.player).to.eq(signers.bob.address);
    expect(g0.fleetHandle).to.not.eq(g1.fleetHandle);
  });
});
