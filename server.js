const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.static(path.join(__dirname, 'public')));

// ─── Room Management ────────────────────────────────────────────────────────

const rooms = {};

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms[code] ? generateCode() : code;
}

function createGameState() {
  return {
    players: [null, null],
    phase: 'waiting', // waiting, flags, placement, battle, over
    currentTurn: 0,
    flags: [null, null],
    pieces: [[], []],
    placementOrder: [
      ['S', 'D', 'D', 'R', 'R', 'R', 'R'],
      ['S', 'D', 'D', 'R', 'R', 'R', 'R']
    ],
    placementIndex: [0, 0],
    turnTimer: null,
    turnDeadline: null,
    winner: null,
    winReason: ''
  };
}

// ─── Board Helpers ──────────────────────────────────────────────────────────

function allOccupied(game) {
  // Returns set of "row,col" strings for all occupied squares
  const occ = new Set();
  for (let p = 0; p < 2; p++) {
    if (game.flags[p]) occ.add(`${game.flags[p].row},${game.flags[p].col}`);
    for (const pc of game.pieces[p]) {
      occ.add(`${pc.row},${pc.col}`);
    }
  }
  return occ;
}

function getPieceAt(game, row, col, playerIdx) {
  return game.pieces[playerIdx].find(p => p.row === row && p.col === col);
}

function isOnBoard(row, col) {
  if (row < 0 || row > 9 || col < 0 || col > 9) return false;
  // Octagonal board: clip 3 cells from each corner
  if (row + col < 3) return false;           // top-left
  if (row + col > 15) return false;           // bottom-right
  if (col - row > 6) return false;            // top-right
  if (row - col > 6) return false;            // bottom-left
  return true;
}

// ─── Move Validation ────────────────────────────────────────────────────────

function validateSuperiorMove(game, playerIdx, from, to) {
  const dr = to.row - from.row;
  const dc = to.col - from.col;
  if (dr === 0 && dc === 0) return false;
  // Must be straight line (horizontal, vertical, or diagonal)
  if (dr !== 0 && dc !== 0 && Math.abs(dr) !== Math.abs(dc)) return false;

  const stepR = dr === 0 ? 0 : dr / Math.abs(dr);
  const stepC = dc === 0 ? 0 : dc / Math.abs(dc);
  const occ = allOccupied(game);

  // Check path is clear (excluding destination)
  let r = from.row + stepR, c = from.col + stepC;
  while (r !== to.row || c !== to.col) {
    if (occ.has(`${r},${c}`)) return false;
    r += stepR;
    c += stepC;
  }

  // Can't land on own piece or own flag
  if (getPieceAt(game, to.row, to.col, playerIdx)) return false;
  if (game.flags[playerIdx] && game.flags[playerIdx].row === to.row && game.flags[playerIdx].col === to.col) return false;

  return true;
}

function validateDynamicMove(game, playerIdx, from, to) {
  const dr = Math.abs(to.row - from.row);
  const dc = Math.abs(to.col - from.col);
  if (!((dr === 1 && dc === 2) || (dr === 2 && dc === 1))) return false;

  // Can't land on ANY piece or flag
  const occ = allOccupied(game);
  if (occ.has(`${to.row},${to.col}`)) return false;

  return true;
}

function validateRegularMove(game, playerIdx, from, to) {
  const dr = Math.abs(to.row - from.row);
  const dc = Math.abs(to.col - from.col);
  if (dr === 0 && dc === 0) return false;
  if (dr > 1 || dc > 1) return false;

  // Can't land on own piece or own flag
  if (getPieceAt(game, to.row, to.col, playerIdx)) return false;
  if (game.flags[playerIdx] && game.flags[playerIdx].row === to.row && game.flags[playerIdx].col === to.col) return false;

  return true;
}

function validateMove(game, playerIdx, from, to) {
  const piece = getPieceAt(game, from.row, from.col, playerIdx);
  if (!piece) return false;
  if (!isOnBoard(to.row, to.col)) return false;

  switch (piece.type) {
    case 'S': return validateSuperiorMove(game, playerIdx, from, to);
    case 'D': return validateDynamicMove(game, playerIdx, from, to);
    case 'R': return validateRegularMove(game, playerIdx, from, to);
    default: return false;
  }
}

// ─── Combat & Move Execution ────────────────────────────────────────────────

function executeMove(game, playerIdx, from, to) {
  const enemyIdx = 1 - playerIdx;
  const piece = getPieceAt(game, from.row, from.col, playerIdx);
  const events = [];

  // Move the piece
  piece.row = to.row;
  piece.col = to.col;

  // Check if landed on enemy flag
  if (game.flags[enemyIdx] && game.flags[enemyIdx].row === to.row && game.flags[enemyIdx].col === to.col) {
    events.push({ type: 'flag_captured', player: playerIdx });
    game.phase = 'over';
    game.winner = playerIdx;
    game.winReason = 'Flag captured!';
    return events;
  }

  // Check if landed on enemy piece (not Dynamic - Dynamic can't land on pieces)
  if (piece.type !== 'D') {
    const defender = getPieceAt(game, to.row, to.col, enemyIdx);
    if (defender) {
      if (defender.type === 'S') {
        // Attacker is destroyed by Superior
        game.pieces[playerIdx] = game.pieces[playerIdx].filter(p => p !== piece);
        events.push({
          type: 'combat',
          result: 'attacker_destroyed',
          attackerPlayer: playerIdx,
          defenderType: 'S',
          pos: { row: to.row, col: to.col }
        });
      } else {
        // Defender is destroyed
        game.pieces[enemyIdx] = game.pieces[enemyIdx].filter(p => p !== defender);
        events.push({
          type: 'combat',
          result: 'defender_destroyed',
          attackerPlayer: playerIdx,
          defenderType: defender.type,
          pos: { row: to.row, col: to.col }
        });
      }
    }
  }

  // Dynamic area damage
  if (piece.type === 'D') {
    const destroyed = [];
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const r = to.row + dr, c = to.col + dc;
        if (!isOnBoard(r, c)) continue;
        const enemy = getPieceAt(game, r, c, enemyIdx);
        if (enemy && enemy.type !== 'S') {
          destroyed.push({ row: r, col: c, type: enemy.type });
          game.pieces[enemyIdx] = game.pieces[enemyIdx].filter(p => p !== enemy);
        }
      }
    }
    if (destroyed.length > 0) {
      events.push({ type: 'dynamic_destroy', player: playerIdx, destroyed });
    }
  }

  // Check Superior trapping (for both players)
  for (let p = 0; p < 2; p++) {
    const superior = game.pieces[p].find(pc => pc.type === 'S');
    if (!superior) continue;
    const enemy = 1 - p;
    let trapped = true;
    let allBlocked = true;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        const r = superior.row + dr, c = superior.col + dc;
        if (!isOnBoard(r, c)) continue;
        // Check if this adjacent square is occupied by an enemy piece
        const enemyPiece = getPieceAt(game, r, c, enemy);
        const friendlyPiece = getPieceAt(game, r, c, p);
        const hasFlag = (game.flags[p] && game.flags[p].row === r && game.flags[p].col === c) ||
                        (game.flags[enemy] && game.flags[enemy].row === r && game.flags[enemy].col === c);
        if (!enemyPiece && !friendlyPiece && !hasFlag) {
          allBlocked = false;
        }
        if (!enemyPiece) {
          trapped = false;
        }
      }
    }
    // Superior is trapped if ALL adjacent in-bounds squares have enemy pieces
    if (trapped) {
      game.pieces[p] = game.pieces[p].filter(pc => pc !== superior);
      events.push({ type: 'superior_trapped', player: p, pos: { row: superior.row, col: superior.col } });
    }
  }

  return events;
}

// ─── Player View ────────────────────────────────────────────────────────────

function getPlayerView(game, playerIdx) {
  const enemyIdx = 1 - playerIdx;
  const enemyPositions = [];

  // Add enemy pieces as generic occupied squares
  for (const p of game.pieces[enemyIdx]) {
    enemyPositions.push({ row: p.row, col: p.col });
  }
  // Only reveal enemy flag as occupied square during battle (not during placement)
  if (game.flags[enemyIdx] && game.phase === 'battle') {
    enemyPositions.push({ row: game.flags[enemyIdx].row, col: game.flags[enemyIdx].col });
  }

  return {
    phase: game.phase,
    currentTurn: game.currentTurn,
    playerIndex: playerIdx,
    myPieces: game.pieces[playerIdx].map(p => ({ id: p.id, type: p.type, row: p.row, col: p.col })),
    myFlag: game.flags[playerIdx],
    enemyPositions,
    piecesRemaining: game.phase === 'placement'
      ? game.placementOrder[playerIdx].slice(game.placementIndex[playerIdx])
      : [],
    winner: game.winner,
    winReason: game.winReason,
    timeLeft: game.turnDeadline ? Math.max(0, Math.ceil((game.turnDeadline - Date.now()) / 1000)) : null
  };
}

// ─── Timer Management ───────────────────────────────────────────────────────

function clearTurnTimer(game) {
  if (game.turnTimer) {
    clearInterval(game.turnTimer);
    game.turnTimer = null;
  }
  game.turnDeadline = null;
}

function startTurnTimer(game, roomCode, duration = 20) {
  clearTurnTimer(game);
  game.turnDeadline = Date.now() + duration * 1000;

  game.turnTimer = setInterval(() => {
    const timeLeft = Math.ceil((game.turnDeadline - Date.now()) / 1000);
    if (timeLeft <= 0) {
      clearTurnTimer(game);
      // Skip turn
      if (game.phase === 'placement') {
        // Auto-place in first available square
        autoPlace(game, roomCode);
      } else if (game.phase === 'battle') {
        // Skip turn
        game.currentTurn = 1 - game.currentTurn;
        sendStateToPlayers(game, roomCode, [{ type: 'turn_skipped', player: 1 - game.currentTurn }]);
        startTurnTimer(game, roomCode);
      }
    } else {
      // Send timer ticks every second
      for (let p = 0; p < 2; p++) {
        const socket = io.sockets.sockets.get(game.players[p]);
        if (socket) socket.emit('timer-tick', { timeLeft });
      }
    }
  }, 1000);
}

function autoPlace(game, roomCode) {
  const playerIdx = game.currentTurn;
  const pIdx = game.placementIndex[playerIdx];
  if (pIdx >= game.placementOrder[playerIdx].length) return;

  const occ = allOccupied(game);
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 10; c++) {
      if (isOnBoard(r, c) && !occ.has(`${r},${c}`)) {
        const type = game.placementOrder[playerIdx][pIdx];
        game.pieces[playerIdx].push({
          id: `${playerIdx}-${type}-${pIdx}`,
          type, row: r, col: c
        });
        game.placementIndex[playerIdx]++;
        advancePlacement(game, roomCode);
        return;
      }
    }
  }
}

function advancePlacement(game, roomCode) {
  // Check if all pieces placed
  const allPlaced = game.placementIndex[0] >= 7 && game.placementIndex[1] >= 7;
  if (allPlaced) {
    game.phase = 'battle';
    game.currentTurn = 0;
    sendStateToPlayers(game, roomCode, [{ type: 'phase_change', phase: 'battle' }]);
    startTurnTimer(game, roomCode);
  } else {
    game.currentTurn = 1 - game.currentTurn;
    // If next player has placed all, switch again
    if (game.placementIndex[game.currentTurn] >= 7) {
      game.currentTurn = 1 - game.currentTurn;
    }
    sendStateToPlayers(game, roomCode, [{ type: 'piece_placed' }]);
    startTurnTimer(game, roomCode);
  }
}

// ─── Send State ─────────────────────────────────────────────────────────────

function sendStateToPlayers(game, roomCode, events = []) {
  for (let p = 0; p < 2; p++) {
    if (!game.players[p]) continue;
    const socket = io.sockets.sockets.get(game.players[p]);
    if (socket) {
      socket.emit('game-state', { ...getPlayerView(game, p), events });
    }
  }
}

// ─── Socket Handling ────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  let currentRoom = null;
  let playerIndex = -1;

  socket.on('create-room', () => {
    const code = generateCode();
    rooms[code] = createGameState();
    rooms[code].players[0] = socket.id;
    currentRoom = code;
    playerIndex = 0;
    socket.join(code);
    socket.emit('room-created', { code });
  });

  socket.on('join-room', ({ code }) => {
    code = code.toUpperCase();
    if (!rooms[code]) {
      socket.emit('error-msg', { message: 'Room not found' });
      return;
    }
    const game = rooms[code];
    if (game.players[1]) {
      socket.emit('error-msg', { message: 'Room is full' });
      return;
    }
    game.players[1] = socket.id;
    currentRoom = code;
    playerIndex = 1;
    socket.join(code);

    game.phase = 'flags';
    sendStateToPlayers(game, code, [{ type: 'phase_change', phase: 'flags' }]);
  });

  socket.on('place-flag', ({ row, col }) => {
    if (!currentRoom || playerIndex < 0) return;
    const game = rooms[currentRoom];
    if (game.phase !== 'flags') return;
    if (game.flags[playerIndex]) return; // Already placed

    if (!isOnBoard(row, col)) return;
    // Restrict flag to own half: player 0 = rows 0-4, player 1 = rows 5-9
    if (playerIndex === 0 && row > 4) return;
    if (playerIndex === 1 && row < 5) return;
    game.flags[playerIndex] = { row, col };

    // Check if both flags placed
    if (game.flags[0] && game.flags[1]) {
      game.phase = 'placement';
      game.currentTurn = 0;
      sendStateToPlayers(game, currentRoom, [{ type: 'phase_change', phase: 'placement' }]);
      startTurnTimer(game, currentRoom);
    } else {
      socket.emit('flag-placed', { row, col });
    }
  });

  socket.on('place-piece', ({ row, col, type }) => {
    if (!currentRoom || playerIndex < 0) return;
    const game = rooms[currentRoom];
    if (game.phase !== 'placement') return;
    if (game.currentTurn !== playerIndex) return;

    const pIdx = game.placementIndex[playerIndex];
    if (pIdx >= 7) return;

    // Validate type is available
    const remaining = game.placementOrder[playerIndex].slice(pIdx);
    if (!remaining.includes(type)) return;

    // Check square is valid and empty
    if (!isOnBoard(row, col)) return;
    const occ = allOccupied(game);
    if (occ.has(`${row},${col}`)) return;

    // Place the piece (swap type to the front of remaining if needed)
    const typeIdx = game.placementOrder[playerIndex].indexOf(type, pIdx);
    if (typeIdx > pIdx) {
      // Swap
      [game.placementOrder[playerIndex][pIdx], game.placementOrder[playerIndex][typeIdx]] =
        [game.placementOrder[playerIndex][typeIdx], game.placementOrder[playerIndex][pIdx]];
    }

    game.pieces[playerIndex].push({
      id: `${playerIndex}-${type}-${pIdx}`,
      type, row, col
    });
    game.placementIndex[playerIndex]++;

    advancePlacement(game, currentRoom);
  });

  socket.on('move', ({ fromRow, fromCol, toRow, toCol }) => {
    if (!currentRoom || playerIndex < 0) return;
    const game = rooms[currentRoom];
    if (game.phase !== 'battle') return;
    if (game.currentTurn !== playerIndex) return;

    const from = { row: fromRow, col: fromCol };
    const to = { row: toRow, col: toCol };

    if (!validateMove(game, playerIndex, from, to)) {
      socket.emit('error-msg', { message: 'Invalid move' });
      return;
    }

    clearTurnTimer(game);
    const events = executeMove(game, playerIndex, from, to);

    if (game.phase === 'over') {
      clearTurnTimer(game);
      sendStateToPlayers(game, currentRoom, events);
      return;
    }

    // Check if a player has no pieces left
    for (let p = 0; p < 2; p++) {
      if (game.pieces[p].length === 0) {
        game.phase = 'over';
        game.winner = 1 - p;
        game.winReason = 'All enemy pieces destroyed!';
        clearTurnTimer(game);
        sendStateToPlayers(game, currentRoom, events);
        return;
      }
    }

    game.currentTurn = 1 - game.currentTurn;
    sendStateToPlayers(game, currentRoom, events);
    startTurnTimer(game, currentRoom);
  });

  socket.on('forfeit', () => {
    if (!currentRoom || playerIndex < 0) return;
    const game = rooms[currentRoom];
    if (game.phase === 'over') return;
    game.phase = 'over';
    game.winner = 1 - playerIndex;
    game.winReason = 'Opponent forfeited!';
    clearTurnTimer(game);
    sendStateToPlayers(game, currentRoom, [{ type: 'forfeit', player: playerIndex }]);
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const game = rooms[currentRoom];
    if (!game) return;
    if (game.phase !== 'over') {
      game.phase = 'over';
      game.winner = 1 - playerIndex;
      game.winReason = 'Opponent disconnected!';
      clearTurnTimer(game);
      sendStateToPlayers(game, currentRoom, [{ type: 'disconnect', player: playerIndex }]);
    }
    // Clean up room after a delay
    setTimeout(() => {
      if (rooms[currentRoom]) {
        clearTurnTimer(rooms[currentRoom]);
        delete rooms[currentRoom];
      }
    }, 60000);
  });
});

// ─── Start Server ───────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Capture the Flag server running on port ${PORT}`);
});
