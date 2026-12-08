// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint8, euint32, ebool} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Sealed Fleet — encrypted Battleship on FHEVM
/// @author Sealed Fleet (Zama Developer Program Season 5: Confidential Gaming)
/// @notice Solo game vs the house fleet. 5x5 grid, 3 ships (3+2+2 = 7 cells), 10 shots.
/// Ship positions live ONLY as an encrypted bitmask; each shot reveals ONLY hit/miss.
/// On a transparent chain the fleet would be readable from storage and the game
/// would be trivially cheatable — here the contract itself never sees a ship cell.
///
/// @dev Flow per shot (two transactions, turn-based):
///   1. shoot(gameId, cell) — computes hit = fleet[cell] on encrypted data and
///      makes ONLY that one bit publicly decryptable. The fleet stays encrypted.
///   2. Frontend public-decrypts the hit bit via the Relayer, then calls
///      settleShot(gameId, hit, abiEncodedCleartexts, decryptionProof).
///      settleShot verifies the KMS signatures on-chain (FHE.checkSignatures),
///      so a forged hit/miss cannot be submitted. Win = 7 hits, loss = 10 shots.
///   On game end the fleet mask itself is made publicly decryptable, so anyone
///   can verify the final board.
contract SealedFleet is ZamaEthereumConfig {
    uint8 public constant GRID_CELLS = 25;
    uint8 public constant SHIP_CELLS = 7;
    uint8 public constant MAX_SHOTS = 10;
    uint8 public constant LAYOUT_COUNT = 16;

    struct Game {
        address player;
        euint32 fleetMask; // encrypted 25-bit mask of ship cells
        ebool lastHit; // encrypted hit flag of the latest unsettled shot
        uint8 lastCell; // cell of the latest unsettled shot
        uint32 shotMask; // plaintext: cells already shot (shots are public, the fleet is not)
        uint8 shotsFired;
        uint8 hits;
        bool awaitingSettle; // true between shoot() and settleShot()
        bool finished;
        bool won;
    }

    mapping(uint256 => Game) private _games;
    uint256 public gameCount;

    event GameCreated(uint256 indexed gameId, address indexed player);
    event ShotFired(uint256 indexed gameId, uint8 indexed cell, bytes32 hitHandle);
    event ShotSettled(uint256 indexed gameId, uint8 indexed cell, bool hit, uint8 hits, uint8 shotsFired);
    event GameFinished(uint256 indexed gameId, bool indexed won, uint8 shotsFired, uint8 hits);

    /// @notice 16 precomputed non-overlapping fleet layouts (ships 3+2+2).
    /// Each mask has exactly 7 of 25 bits set. The layouts themselves are public
    /// data; WHICH layout a game uses stays encrypted (FHE.randEuint8 + select).
    /// @param idx layout index in [0, 16)
    /// @return mask 25-bit fleet bitmask (bit c = 1 iff cell c holds a ship)
    function layoutMask(uint8 idx) public pure returns (uint32 mask) {
        uint32[16] memory masks = [
            uint32(0x1908842),
            uint32(0x0cc4210),
            uint32(0x0211d80),
            uint32(0x0639800),
            uint32(0x00e08c4),
            uint32(0x0005a07),
            uint32(0x1c85800),
            uint32(0x00842f0),
            uint32(0x00f8003),
            uint32(0x000610f),
            uint32(0x00118e1),
            uint32(0x1080c0e),
            uint32(0x1c01908),
            uint32(0x0e18420),
            uint32(0x0472840),
            uint32(0x0030067)
        ];
        require(idx < LAYOUT_COUNT, "bad layout");
        return masks[idx];
    }

    /// @notice Start a new game. The fleet layout is drawn on-chain, encrypted,
    /// and never revealed until the game ends.
    /// @return gameId id of the created game
    function newGame() external returns (uint256 gameId) {
        gameId = gameCount++;
        euint8 idx = FHE.randEuint8(LAYOUT_COUNT);
        // Pick the fleet mask entirely in the encrypted domain: 15 eq + 15 select.
        euint32 fleet = FHE.asEuint32(layoutMask(0));
        for (uint8 i = 1; i < LAYOUT_COUNT; i++) {
            ebool isLayout = FHE.eq(idx, FHE.asEuint8(i));
            fleet = FHE.select(isLayout, FHE.asEuint32(layoutMask(i)), fleet);
        }
        FHE.allowThis(fleet);
        Game storage g = _games[gameId];
        g.player = msg.sender;
        g.fleetMask = fleet;
        emit GameCreated(gameId, msg.sender);
    }

    /// @notice Fire at a cell. Computes hit/miss on encrypted data and makes
    /// ONLY that single bit publicly decryptable. Does not settle the shot —
    /// call settleShot() after decrypting the bit via the Relayer.
    /// @param gameId id of the game
    /// @param cell cell index in [0, 25)
    function shoot(uint256 gameId, uint8 cell) external {
        Game storage g = _games[gameId];
        require(g.player != address(0), "game does not exist");
        require(msg.sender == g.player, "not your game");
        require(!g.finished, "game over");
        require(!g.awaitingSettle, "settle previous shot first");
        require(cell < GRID_CELLS, "cell out of range");
        uint32 bit = uint32(1) << cell;
        require(g.shotMask & bit == 0, "cell already shot");

        euint32 masked = FHE.and(g.fleetMask, FHE.asEuint32(bit));
        ebool hit = FHE.ne(masked, FHE.asEuint32(0));
        hit = FHE.makePubliclyDecryptable(hit);
        g.lastHit = hit;
        g.lastCell = cell;
        g.shotMask |= bit;
        g.awaitingSettle = true;
        emit ShotFired(gameId, cell, FHE.toBytes32(hit));
    }

    /// @notice Settle the latest shot with the Relayer's public-decryption result.
    /// Verifies the KMS signatures on-chain, so the submitted hit/miss is
    /// provably the value the contract computed — a player cannot forge a hit.
    /// @param gameId id of the game
    /// @param hit cleartext hit flag returned by the Relayer public decrypt
    /// @param abiEncodedCleartexts ABI-encoded cleartext from the Relayer (must encode `hit`)
    /// @param decryptionProof KMS public-decryption proof from the Relayer
    function settleShot(
        uint256 gameId,
        bool hit,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Game storage g = _games[gameId];
        require(g.player != address(0), "game does not exist");
        require(g.awaitingSettle, "nothing to settle");
        // Bind the claimed cleartext to the proof: the proof must be for `hit`.
        require(abi.decode(abiEncodedCleartexts, (bool)) == hit, "cleartext mismatch");
        bytes32[] memory handles = new bytes32[](1);
        handles[0] = FHE.toBytes32(g.lastHit);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        g.awaitingSettle = false;
        g.shotsFired += 1;
        if (hit) {
            g.hits += 1;
        }
        emit ShotSettled(gameId, g.lastCell, hit, g.hits, g.shotsFired);
        if (g.hits == SHIP_CELLS) {
            _finish(g, gameId, true);
        } else if (g.shotsFired == MAX_SHOTS) {
            _finish(g, gameId, false);
        }
    }

    /// @notice Read a game's public state plus the ciphertext handles.
    /// The fleet handle decrypts to the 25-bit fleet mask ONLY after the game ends.
    function getGame(
        uint256 gameId
    )
        external
        view
        returns (
            address player,
            bytes32 fleetHandle,
            bytes32 lastHitHandle,
            uint8 lastCell,
            uint32 shotMask,
            uint8 shotsFired,
            uint8 hits,
            bool awaitingSettle,
            bool finished,
            bool won
        )
    {
        Game storage g = _games[gameId];
        return (
            g.player,
            FHE.toBytes32(g.fleetMask),
            FHE.toBytes32(g.lastHit),
            g.lastCell,
            g.shotMask,
            g.shotsFired,
            g.hits,
            g.awaitingSettle,
            g.finished,
            g.won
        );
    }

    function _finish(Game storage g, uint256 gameId, bool won) internal {
        g.finished = true;
        g.won = won;
        // Reveal the whole board so anyone can verify the final result.
        g.fleetMask = FHE.makePubliclyDecryptable(g.fleetMask);
        emit GameFinished(gameId, won, g.shotsFired, g.hits);
    }
}
