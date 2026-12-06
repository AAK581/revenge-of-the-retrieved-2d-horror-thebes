import React, { useRef, useEffect, useState, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skull, RotateCcw, Play, Pause, Maximize2, Minimize2, Volume2, VolumeX, RotateCw, Home, Trophy, LogOut, Users } from 'lucide-react';
import {
  startRun,
  reportGem,
  completeLevel,
  endRunDied,
  abandonRun,
  fetchStats,
  fetchHighScores,
  fetchUsername,
  saveUsername,
  type GameStats,
  type ScoreEntry,
  type RunResult,
} from '../lib/stats';
import type { MemphisAuth } from '../useMemphis';
import { LobbyScreen } from './LobbyScreen';
import {
  backToLobby,
  createPresenceTracker,
  leaveRoom,
  levelSeed,
  mulberry32,
  pingRoom,
  postNet,
  postSignal,
  roomStatus,
  setActiveRoom,
  PING_MS,
  type MpSession,
  type NetState,
} from '../lib/multiplayer';
import { createRtChannel } from '../lib/rt';
import { createP2P } from '../lib/p2p';
import { getSender } from '../thebes';

// Game constants - Optimized for landscape screens
const TILE_SIZE = 48; // Base tile size for rendering
const MAZE_WIDTH = 25; // Wider for landscape orientation
const MAZE_HEIGHT = 13; // Less tall for landscape orientation

// Movement speeds (pixels per second) - Player at 50% increase, Monster at 121.05% increase (3% faster than previous 117.5%)
const PLAYER_SPEED = 180; // Player moves at 180 pixels per second (was 120, increased by 50%)
const MONSTER_SPEED = 179.22; // Monster moves at 179.22 pixels per second (was 174, increased by 3% to 179.22)

// Sprite sheet dimensions
// marcus.png: 144x384 pixels = 3 columns x 4 rows = 48x96 per frame
const PLAYER_SPRITE_WIDTH = 48;
const PLAYER_SPRITE_HEIGHT = 96;
// sonChase.png: 216x288 pixels = 3 columns x 4 rows = 72x72 per frame
const MONSTER_SPRITE_WIDTH = 72;
const MONSTER_SPRITE_HEIGHT = 72;

// Sprite rendering sizes - adjusted for visual appearance
const PLAYER_RENDER_WIDTH = TILE_SIZE * 0.7; // Smaller player (70% of tile width)
const PLAYER_RENDER_HEIGHT = TILE_SIZE * 1.4; // Proportional height (2 tiles * 0.7)
const MONSTER_RENDER_WIDTH = TILE_SIZE * 1.15; // Monster at 115% of tile size (increased by 15% from 100%)
const MONSTER_RENDER_HEIGHT = TILE_SIZE * 1.15; // Proportional height (1 tile * 1.15)

// Sprite visual offset - shift sprites upward
const PLAYER_SPRITE_VISUAL_OFFSET_Y = -6; // Player shifted upward by 6 pixels total
const MONSTER_SPRITE_VISUAL_OFFSET_Y = -5; // Monster shifted upward by 5 pixels total

const ANIMATION_SPEED = 150;
const ENTITY_COLLISION_RADIUS = 24; // Collision radius for player-monster collision

// Block-perfect collision box settings - 47x47 for clear visibility
const COLLIDER_WIDTH = 47; // 47px wide (1px smaller than tile for smoother movement)
const COLLIDER_HEIGHT = 47; // 47px tall (1px smaller than tile for smoother movement)
const COLLIDER_HALF_WIDTH = COLLIDER_WIDTH / 2; // 23.5px from center

// Enhanced lighting constants for better wall visibility while maintaining horror atmosphere
const LIGHT_RADIUS = 160;
const LIGHT_CONE_ANGLE = Math.PI * 0.5;
const AMBIENT_LIGHT = 0.15;
const FLASHLIGHT_BRIGHTNESS = 1.2;
const WALL_BRIGHTNESS_BOOST = 0.4;

// Jumpscare sequence duration (1 second)
const JUMPSCARE_DURATION = 1000;

// Minimum distance between player and monster spawn (in tiles)
const MIN_SPAWN_DISTANCE = 8;

// Number of gems to place
const NUM_GEMS = 5;

// Minimum distance between gems (in tiles)
const MIN_GEM_DISTANCE = 5;

// RPG Maker style animation frame sequence: middle (1), left (0), middle (1), right (2)
const RPG_MAKER_FRAME_SEQUENCE = [1, 0, 1, 2];

// ─── Multiplayer tuning ───────────────────────────────────────────────
// A chain update takes ~1-2s door to door, so the remote entity is
// dead-reckoned between posts: it keeps walking in its last direction,
// and every fresh post pulls it back onto a BFS catch-up path toward
// the reported block at a slight speed bonus.
const MP_POLL_MS = 700; // poll the room's channels (chain)
const MP_POST_MS = 700; // chain post tick (fire-and-forget, ~15ms each)
const MP_FAST_SEND_MS = 66; // fast-path pump (~15Hz) over p2p / RT lane
const MP_CHAIN_IDLE_TICKS = 5; // chain post every Nth tick while a fast path is up
const MP_INTRO_MS = 3000; // "You are the prisoner/monster" hold
const MP_DESCEND_MS = 3000; // between-depths hold
const MP_CATCHUP_FACTOR = 1.25; // remote speed bonus while behind
const MP_SNAP_DISTANCE = TILE_SIZE * 4; // beyond this, teleport instead
const MONSTER_DETECTION_RADIUS = TILE_SIZE * 12; // monster sees the prisoner inside this

// Direction deltas indexed by 0=down, 1=left, 2=right, 3=up
const DIR_DX = [0, -1, 1, 0];
const DIR_DY = [1, 0, 0, -1];
const DIR_OPPOSITE = [3, 2, 1, 0];

// Diagnostics (transport badge) only render with ?debug in the URL —
// player screens stay clean.
const MP_DEBUG = new URLSearchParams(window.location.search).has('debug');

function popcount(n: number): number {
  let c = 0;
  while (n) { c += n & 1; n >>>= 1; }
  return c;
}

// Virtual joystick constants
const JOYSTICK_BASE_SIZE = 120;
const JOYSTICK_KNOB_SIZE = 50;
const JOYSTICK_MAX_DISTANCE = 35;
const JOYSTICK_DEAD_ZONE = 10;

interface Position {
  x: number;
  y: number;
}

interface TilePosition {
  x: number;
  y: number;
}

interface GameState {
  playerPos: Position;
  monsterPos: Position;
  collectibles: Position[];
  gameStatus: 'playing' | 'paused' | 'won' | 'lost' | 'menu' | 'jumpscare';
  playerDirection: number; // 0=down, 1=left, 2=right, 3=up
  monsterDirection: number;
  playerFrame: number;
  monsterFrame: number;
  monsterAnimationIndex: number; // Index into RPG_MAKER_FRAME_SEQUENCE
  mazeLayout: number[][];
}

interface MovementState {
  isMoving: boolean;
  targetBlockCenter: Position | null;
  startBlockCenter: Position | null;
  direction: number | null;
}

interface JoystickState {
  active: boolean;
  knobX: number;
  knobY: number;
  direction: number | null;
}

// Fisher-Yates. Shuffle-by-sort would consume rand() an engine-defined
// number of times, desyncing the seeded multiplayer mazes across browsers.
function shuffled<T>(arr: T[], rand: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// Improved procedural maze generation ensuring STRICTLY single-block-wide corridors.
// `rand` defaults to Math.random; multiplayer passes a seeded PRNG so both
// clients generate the identical maze without shipping the layout.
function generateMaze(width: number, height: number, rand: () => number = Math.random): number[][] {
  // Initialize maze with all walls
  const maze: number[][] = Array(height).fill(0).map(() => Array(width).fill(1));
  
  // Ensure borders are always walls
  for (let y = 0; y < height; y++) {
    maze[y][0] = 1;
    maze[y][width - 1] = 1;
  }
  for (let x = 0; x < width; x++) {
    maze[0][x] = 1;
    maze[height - 1][x] = 1;
  }
  
  // Helper function to check if a 2x2 area would be all open (which we want to prevent)
  const wouldCreate2x2Open = (x: number, y: number): boolean => {
    // Check all possible 2x2 configurations that include this cell
    const checks = [
      [x, y, x+1, y, x, y+1, x+1, y+1],       // top-left of 2x2
      [x-1, y, x, y, x-1, y+1, x, y+1],       // top-right of 2x2
      [x, y-1, x+1, y-1, x, y, x+1, y],       // bottom-left of 2x2
      [x-1, y-1, x, y-1, x-1, y, x, y]        // bottom-right of 2x2
    ];
    
    for (const [x1, y1, x2, y2, x3, y3, x4, y4] of checks) {
      if (x1 >= 0 && x1 < width && y1 >= 0 && y1 < height &&
          x2 >= 0 && x2 < width && y2 >= 0 && y2 < height &&
          x3 >= 0 && x3 < width && y3 >= 0 && y3 < height &&
          x4 >= 0 && x4 < width && y4 >= 0 && y4 < height) {
        // Check if all four cells would be open (including the one we're about to carve)
        const allOpen = 
          (maze[y1][x1] === 0 || (x1 === x && y1 === y)) &&
          (maze[y2][x2] === 0 || (x2 === x && y2 === y)) &&
          (maze[y3][x3] === 0 || (x3 === x && y3 === y)) &&
          (maze[y4][x4] === 0 || (x4 === x && y4 === y));
        
        if (allOpen) return true;
      }
    }
    return false;
  };
  
  // Use recursive backtracking on a grid where cells are 2 units apart
  // This ensures corridors are always single-block-wide
  const startX = 1 + (Math.floor(rand() * Math.floor((width - 2) / 2))) * 2;
  const startY = 1 + (Math.floor(rand() * Math.floor((height - 2) / 2))) * 2;
  
  // Carve the starting position
  maze[startY][startX] = 0;
  
  // Stack for iterative backtracking
  const stack: TilePosition[] = [{ x: startX, y: startY }];
  const visited = new Set<string>();
  visited.add(`${startX},${startY}`);
  
  const directions = [
    { x: 0, y: -2 }, // up (skip 2 to maintain walls)
    { x: 0, y: 2 },  // down
    { x: -2, y: 0 }, // left
    { x: 2, y: 0 }   // right
  ];
  
  while (stack.length > 0) {
    const current = stack[stack.length - 1];
    
    // Shuffle directions for randomness
    const shuffledDirections = shuffled(directions, rand);
    
    let foundUnvisited = false;
    
    for (const dir of shuffledDirections) {
      const newX = current.x + dir.x;
      const newY = current.y + dir.y;
      
      // Check if the new position is within bounds and unvisited
      if (newX > 0 && newX < width - 1 && newY > 0 && newY < height - 1) {
        const key = `${newX},${newY}`;
        
        if (!visited.has(key)) {
          // Check the wall between current and new position
          const wallX = current.x + dir.x / 2;
          const wallY = current.y + dir.y / 2;
          
          // CRITICAL: Check if carving would create a 2x2 open area
          if (!wouldCreate2x2Open(wallX, wallY) && !wouldCreate2x2Open(newX, newY)) {
            // Safe to carve - carve the path (the cell between current and new)
            maze[wallY][wallX] = 0;
            maze[newY][newX] = 0;
            
            visited.add(key);
            stack.push({ x: newX, y: newY });
            foundUnvisited = true;
            break;
          }
        }
      }
    }
    
    if (!foundUnvisited) {
      // Backtrack
      stack.pop();
    }
  }
  
  // Now eliminate dead ends while maintaining single-block-wide corridors
  // A dead end is a corridor cell with only 1 walkable neighbor
  
  const countWalkableNeighbors = (x: number, y: number): number => {
    let count = 0;
    const checkDirs = [
      { x: 0, y: -1 },
      { x: 0, y: 1 },
      { x: -1, y: 0 },
      { x: 1, y: 0 }
    ];
    
    for (const dir of checkDirs) {
      const nx = x + dir.x;
      const ny = y + dir.y;
      if (nx > 0 && nx < width - 1 && ny > 0 && ny < height - 1 && maze[ny][nx] === 0) {
        count++;
      }
    }
    return count;
  };
  
  // Eliminate dead ends by connecting them to nearby corridors
  let deadEndsFound = true;
  let iterations = 0;
  const maxIterations = width * height;
  
  while (deadEndsFound && iterations < maxIterations) {
    deadEndsFound = false;
    iterations++;
    
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        if (maze[y][x] === 1) continue;
        
        const neighborCount = countWalkableNeighbors(x, y);
        
        if (neighborCount === 1) {
          deadEndsFound = true;
          
          // Try to connect to another corridor
          const possibleDirs = [
            { x: 0, y: -1 },
            { x: 0, y: 1 },
            { x: -1, y: 0 },
            { x: 1, y: 0 }
          ];
          
          const shuffledPossibleDirs = shuffled(possibleDirs, rand);
          
          for (const dir of shuffledPossibleDirs) {
            const wallX = x + dir.x;
            const wallY = y + dir.y;
            
            if (wallX > 0 && wallX < width - 1 && wallY > 0 && wallY < height - 1 && maze[wallY][wallX] === 1) {
              const beyondX = wallX + dir.x;
              const beyondY = wallY + dir.y;
              
              if (beyondX > 0 && beyondX < width - 1 && beyondY > 0 && beyondY < height - 1 && maze[beyondY][beyondX] === 0) {
                // CRITICAL: Check if carving would create a 2x2 open area
                if (!wouldCreate2x2Open(wallX, wallY)) {
                  maze[wallY][wallX] = 0;
                  break;
                }
              }
            }
          }
        }
      }
    }
  }
  
  // Add additional loops for more convoluted layout, but ONLY where it won't create 2x2 open areas
  const loopAttempts = Math.floor((width * height) * 0.05);
  
  for (let i = 0; i < loopAttempts; i++) {
    const x = 2 + Math.floor(rand() * (width - 4));
    const y = 2 + Math.floor(rand() * (height - 4));
    
    if (maze[y][x] === 1) {
      // Check if this wall is between two corridor cells
      const hasHorizontalCorridor = maze[y][x - 1] === 0 && maze[y][x + 1] === 0;
      const hasVerticalCorridor = maze[y - 1][x] === 0 && maze[y + 1][x] === 0;
      
      if ((hasHorizontalCorridor || hasVerticalCorridor) && !wouldCreate2x2Open(x, y)) {
        maze[y][x] = 0;
      }
    }
  }
  
  // Verify connectivity using flood fill
  const floodFillVisited = new Set<string>();
  let floodStartX = 0, floodStartY = 0;
  let startFound = false;
  
  for (let y = 1; y < height - 1 && !startFound; y++) {
    for (let x = 1; x < width - 1 && !startFound; x++) {
      if (maze[y][x] === 0) {
        floodStartX = x;
        floodStartY = y;
        startFound = true;
      }
    }
  }
  
  if (startFound) {
    const queue: TilePosition[] = [{ x: floodStartX, y: floodStartY }];
    
    while (queue.length > 0) {
      const pos = queue.shift()!;
      const key = `${pos.x},${pos.y}`;
      
      if (floodFillVisited.has(key)) continue;
      floodFillVisited.add(key);
      
      const checkDirections = [
        { x: 0, y: -1 },
        { x: 0, y: 1 },
        { x: -1, y: 0 },
        { x: 1, y: 0 }
      ];
      
      for (const dir of checkDirections) {
        const newX = pos.x + dir.x;
        const newY = pos.y + dir.y;
        
        if (newX > 0 && newX < width - 1 && newY > 0 && newY < height - 1 && 
            maze[newY][newX] === 0 && !floodFillVisited.has(`${newX},${newY}`)) {
          queue.push({ x: newX, y: newY });
        }
      }
    }
    
    // Connect any isolated regions without creating 2x2 open areas
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        if (maze[y][x] === 0 && !floodFillVisited.has(`${x},${y}`)) {
          // Found isolated region - connect it carefully
          let nearestDist = Infinity;
          let nearestX = x;
          let nearestY = y;
          
          for (const vKey of floodFillVisited) {
            const [vx, vy] = vKey.split(',').map(Number);
            const dist = Math.abs(vx - x) + Math.abs(vy - y);
            if (dist < nearestDist) {
              nearestDist = dist;
              nearestX = vx;
              nearestY = vy;
            }
          }
          
          // Carve single-block corridor to nearest connected tile
          let cx = x;
          let cy = y;
          
          while (cx !== nearestX || cy !== nearestY) {
            if (!wouldCreate2x2Open(cx, cy)) {
              maze[cy][cx] = 0;
            }
            
            if (cx !== nearestX) {
              cx += cx < nearestX ? 1 : -1;
            } else if (cy !== nearestY) {
              cy += cy < nearestY ? 1 : -1;
            }
          }
          
          // Re-run flood fill
          floodFillVisited.clear();
          const newQueue: TilePosition[] = [{ x: floodStartX, y: floodStartY }];
          
          while (newQueue.length > 0) {
            const pos = newQueue.shift()!;
            const key = `${pos.x},${pos.y}`;
            
            if (floodFillVisited.has(key)) continue;
            floodFillVisited.add(key);
            
            const checkDirections = [
              { x: 0, y: -1 },
              { x: 0, y: 1 },
              { x: -1, y: 0 },
              { x: 1, y: 0 }
            ];
            
            for (const dir of checkDirections) {
              const newX = pos.x + dir.x;
              const newY = pos.y + dir.y;
              
              if (newX > 0 && newX < width - 1 && newY > 0 && newY < height - 1 && 
                  maze[newY][newX] === 0 && !floodFillVisited.has(`${newX},${newY}`)) {
                newQueue.push({ x: newX, y: newY });
              }
            }
          }
        }
      }
    }
  }
  
  return maze;
}

// Helper function to snap position to nearest block center
function snapToBlockCenter(x: number, y: number): Position {
  const tileX = Math.floor(x / TILE_SIZE);
  const tileY = Math.floor(y / TILE_SIZE);
  return {
    x: (tileX + 0.5) * TILE_SIZE,
    y: (tileY + 0.5) * TILE_SIZE
  };
}

// Helper function to check if a tile is walkable
function isTileWalkable(tileX: number, tileY: number, mazeLayout: number[][]): boolean {
  if (tileX < 0 || tileX >= MAZE_WIDTH || tileY < 0 || tileY >= MAZE_HEIGHT) {
    return false;
  }
  return mazeLayout[tileY][tileX] === 0;
}

// Helper function to check if a position would collide with walls
function checkWallCollision(x: number, y: number, mazeLayout: number[][]): boolean {
  // Check the four corners of the collision box
  const left = x - COLLIDER_HALF_WIDTH;
  const right = x + COLLIDER_HALF_WIDTH;
  const top = y - COLLIDER_HEIGHT / 2;
  const bottom = y + COLLIDER_HEIGHT / 2;
  
  // Convert to tile coordinates and check each corner
  const corners = [
    { x: left, y: top },
    { x: right, y: top },
    { x: left, y: bottom },
    { x: right, y: bottom }
  ];
  
  for (const corner of corners) {
    const tileX = Math.floor(corner.x / TILE_SIZE);
    const tileY = Math.floor(corner.y / TILE_SIZE);
    
    if (!isTileWalkable(tileX, tileY, mazeLayout)) {
      return true; // Collision detected
    }
  }
  
  return false; // No collision
}

// Helper function to check if a tile is a valid spawn location
function isTileValidForSpawn(tileX: number, tileY: number, mazeLayout: number[][]): boolean {
  if (tileX < 0 || tileX >= MAZE_WIDTH || tileY < 0 || tileY >= MAZE_HEIGHT) {
    return false;
  }
  
  // Check if the spawn tile itself is empty
  if (mazeLayout[tileY][tileX] === 1) {
    return false;
  }
  
  // Check surrounding tiles to ensure there's room to move
  const directions = [
    { x: 0, y: -1 }, // up
    { x: 0, y: 1 },  // down
    { x: -1, y: 0 }, // left
    { x: 1, y: 0 }   // right
  ];
  
  let walkableNeighbors = 0;
  for (const dir of directions) {
    const nx = tileX + dir.x;
    const ny = tileY + dir.y;
    if (isTileWalkable(nx, ny, mazeLayout)) {
      walkableNeighbors++;
    }
  }
  
  // Require at least 2 walkable neighbors for good spawn position
  return walkableNeighbors >= 2;
}

// Find all valid floor tiles
function findAllValidTiles(mazeLayout: number[][]): TilePosition[] {
  const validTiles: TilePosition[] = [];
  
  for (let y = 1; y < MAZE_HEIGHT - 1; y++) {
    for (let x = 1; x < MAZE_WIDTH - 1; x++) {
      if (isTileValidForSpawn(x, y, mazeLayout)) {
        validTiles.push({ x, y });
      }
    }
  }
  
  return validTiles;
}

// Find two spawn positions that are far apart from each other
function findSpawnPositions(mazeLayout: number[][]): { playerPos: Position; monsterPos: Position } {
  const validTiles = findAllValidTiles(mazeLayout);

  if (validTiles.length < 2) {
    console.error('Critical error: Not enough valid spawn tiles found in maze!');
    // Emergency fallback
    return {
      playerPos: { x: 1.5 * TILE_SIZE, y: 1.5 * TILE_SIZE },
      monsterPos: { x: (MAZE_WIDTH - 2.5) * TILE_SIZE, y: (MAZE_HEIGHT - 2.5) * TILE_SIZE }
    };
  }

  // Try to find two positions that are far apart
  let maxDistance = 0;
  let bestPlayerTile = validTiles[0];
  let bestMonsterTile = validTiles[Math.min(1, validTiles.length - 1)];

  const sampleSize = Math.min(50, validTiles.length);
  const sampledTiles: TilePosition[] = [];
  for (let i = 0; i < sampleSize; i++) {
    const index = Math.floor((i / sampleSize) * validTiles.length);
    sampledTiles.push(validTiles[index]);
  }

  for (let i = 0; i < sampledTiles.length; i++) {
    for (let j = i + 1; j < sampledTiles.length; j++) {
      const tile1 = sampledTiles[i];
      const tile2 = sampledTiles[j];
      const dx = tile2.x - tile1.x;
      const dy = tile2.y - tile1.y;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance > maxDistance && distance >= MIN_SPAWN_DISTANCE) {
        maxDistance = distance;
        bestPlayerTile = tile1;
        bestMonsterTile = tile2;
      }
    }
  }

  // Calculate final positions (center of tile)
  const playerPos = {
    x: (bestPlayerTile.x + 0.5) * TILE_SIZE,
    y: (bestPlayerTile.y + 0.5) * TILE_SIZE
  };
  
  const monsterPos = {
    x: (bestMonsterTile.x + 0.5) * TILE_SIZE,
    y: (bestMonsterTile.y + 0.5) * TILE_SIZE
  };

  return { playerPos, monsterPos };
}

// Place gems in valid locations throughout the maze with maximum spacing
function placeGems(mazeLayout: number[][], playerTile: TilePosition, monsterTile: TilePosition, rand: () => number = Math.random): Position[] {
  const validTiles = findAllValidTiles(mazeLayout);
  const gems: Position[] = [];
  
  // Filter out tiles too close to spawn positions
  const availableTiles = validTiles.filter(tile => {
    // Ensure gems are not too close to spawn positions
    const distToPlayer = Math.sqrt(Math.pow(tile.x - playerTile.x, 2) + Math.pow(tile.y - playerTile.y, 2));
    const distToMonster = Math.sqrt(Math.pow(tile.x - monsterTile.x, 2) + Math.pow(tile.y - monsterTile.y, 2));
    
    return distToPlayer >= 3 && distToMonster >= 3;
  });
  
  if (availableTiles.length < NUM_GEMS) {
    console.warn('Not enough valid tiles for gems, using all available');
  }
  
  // Improved gem placement algorithm: maximize distance between gems
  // Place first gem randomly
  if (availableTiles.length > 0) {
    const firstGemTile = availableTiles[Math.floor(rand() * availableTiles.length)];
    gems.push({
      x: (firstGemTile.x + 0.5) * TILE_SIZE,
      y: (firstGemTile.y + 0.5) * TILE_SIZE
    });
  }
  
  // Place remaining gems with maximum spacing
  while (gems.length < NUM_GEMS && availableTiles.length > 0) {
    let bestTile: TilePosition | null = null;
    let maxMinDistance = 0;
    
    // For each available tile, calculate minimum distance to existing gems
    for (const tile of availableTiles) {
      // Skip if already used
      const alreadyUsed = gems.some(gem => {
        const gemTileX = Math.floor(gem.x / TILE_SIZE);
        const gemTileY = Math.floor(gem.y / TILE_SIZE);
        return gemTileX === tile.x && gemTileY === tile.y;
      });
      
      if (alreadyUsed) continue;
      
      // Calculate minimum distance to all existing gems
      let minDistance = Infinity;
      for (const gem of gems) {
        const gemTileX = Math.floor(gem.x / TILE_SIZE);
        const gemTileY = Math.floor(gem.y / TILE_SIZE);
        const dx = tile.x - gemTileX;
        const dy = tile.y - gemTileY;
        const distance = Math.sqrt(dx * dx + dy * dy);
        minDistance = Math.min(minDistance, distance);
      }
      
      // Keep track of tile with maximum minimum distance
      if (minDistance > maxMinDistance) {
        maxMinDistance = minDistance;
        bestTile = tile;
      }
    }
    
    // Place gem at best tile
    if (bestTile && maxMinDistance >= MIN_GEM_DISTANCE) {
      gems.push({
        x: (bestTile.x + 0.5) * TILE_SIZE,
        y: (bestTile.y + 0.5) * TILE_SIZE
      });
    } else if (bestTile) {
      // If we can't maintain minimum distance, still place the gem
      gems.push({
        x: (bestTile.x + 0.5) * TILE_SIZE,
        y: (bestTile.y + 0.5) * TILE_SIZE
      });
    } else {
      // No more valid tiles
      break;
    }
  }
  
  // If we still don't have enough gems, try with relaxed constraints
  while (gems.length < NUM_GEMS && availableTiles.length > gems.length) {
    const remainingTiles = availableTiles.filter(tile => {
      return !gems.some(gem => {
        const gemTileX = Math.floor(gem.x / TILE_SIZE);
        const gemTileY = Math.floor(gem.y / TILE_SIZE);
        return gemTileX === tile.x && gemTileY === tile.y;
      });
    });
    
    if (remainingTiles.length === 0) break;
    
    const tile = remainingTiles[Math.floor(rand() * remainingTiles.length)];
    gems.push({
      x: (tile.x + 0.5) * TILE_SIZE,
      y: (tile.y + 0.5) * TILE_SIZE
    });
  }
  
  return gems;
}

// Detect if device is mobile
function isMobileDevice(): boolean {
  return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent) || 
         ('ontouchstart' in window) || 
         (navigator.maxTouchPoints > 0);
}

// Check if device is in portrait orientation
function isPortraitOrientation(): boolean {
  return window.innerHeight > window.innerWidth;
}

export function MazeGame({ auth }: { auth: MemphisAuth }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const gameWrapperRef = useRef<HTMLDivElement>(null);
  const joystickBaseRef = useRef<HTMLDivElement>(null);
  const menuAudioRef = useRef<HTMLAudioElement | null>(null);
  const gameplayAudioRef = useRef<HTMLAudioElement | null>(null);
  const victoryAudioRef = useRef<HTMLAudioElement | null>(null);
  const collectionAudioRef = useRef<HTMLAudioElement | null>(null);
  const jumpscareAudioRef = useRef<HTMLAudioElement | null>(null);
  const jumpscareTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  // Generate initial maze
  const initialMaze = generateMaze(MAZE_WIDTH, MAZE_HEIGHT);
  const initialSpawnPositions = findSpawnPositions(initialMaze);
  const playerTile = {
    x: Math.floor(initialSpawnPositions.playerPos.x / TILE_SIZE),
    y: Math.floor(initialSpawnPositions.playerPos.y / TILE_SIZE)
  };
  const monsterTile = {
    x: Math.floor(initialSpawnPositions.monsterPos.x / TILE_SIZE),
    y: Math.floor(initialSpawnPositions.monsterPos.y / TILE_SIZE)
  };
  const initialGems = placeGems(initialMaze, playerTile, monsterTile);
  
  const gameStateRef = useRef<GameState>({
    playerPos: initialSpawnPositions.playerPos,
    monsterPos: initialSpawnPositions.monsterPos,
    collectibles: initialGems,
    gameStatus: 'menu',
    playerDirection: 0,
    monsterDirection: 0,
    playerFrame: 0,
    monsterFrame: 0,
    monsterAnimationIndex: 0,
    mazeLayout: initialMaze
  });

  const [gameState, setGameState] = useState<GameState>(gameStateRef.current);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [canvasScale, setCanvasScale] = useState(1);
  const [isMobile, setIsMobile] = useState(false);
  const [isPortrait, setIsPortrait] = useState(false);
  const [joystickState, setJoystickState] = useState<JoystickState>({
    active: false,
    knobX: 0,
    knobY: 0,
    direction: null
  });
  const [sprites, setSprites] = useState<{
    player: HTMLImageElement | null;
    monster: HTMLImageElement | null;
    collectible: HTMLImageElement | null;
    wall: HTMLImageElement | null;
    floor: HTMLImageElement | null;
    victoryBackground: HTMLImageElement | null;
    loseBackground: HTMLImageElement | null;
  }>({
    player: null,
    monster: null,
    collectible: null,
    wall: null,
    floor: null,
    victoryBackground: null,
    loseBackground: null
  });
  const [assetsLoaded, setAssetsLoaded] = useState(false);
  const [assetError, setAssetError] = useState<string | null>(null);

  const animationFrameRef = useRef<number | undefined>(undefined);
  const lastAnimationTimeRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number>(0);
  const gemPulseRef = useRef<number>(0);
  const monsterPathRef = useRef<Position[]>([]);
  const victoryAudioPlayedRef = useRef<boolean>(false);
  const jumpscareAudioPlayedRef = useRef<boolean>(false);
  const lastMonsterPathUpdateRef = useRef<number>(0);
  
  // Track which keys are currently held down
  const keysHeldRef = useRef<Set<string>>(new Set());
  
  // Track joystick state using ref for immediate access in game loop
  const joystickStateRef = useRef<JoystickState>({
    active: false,
    knobX: 0,
    knobY: 0,
    direction: null
  });
  
  // Track joystick touch ID
  const joystickTouchIdRef = useRef<number | null>(null);
  
  // Track RPG Maker-style movement state for player
  const movementStateRef = useRef<MovementState>({
    isMoving: false,
    targetBlockCenter: null,
    startBlockCenter: null,
    direction: null
  });

  // Track RPG Maker-style movement state for monster
  const monsterMovementStateRef = useRef<MovementState>({
    isMoving: false,
    targetBlockCenter: null,
    startBlockCenter: null,
    direction: null
  });

  // ─── Multiplayer session state ────────────────────────────────────
  const [mp, setMp] = useState<MpSession | null>(null);
  const mpRef = useRef<MpSession | null>(null); // loop-safe mirror
  const [mpLobbyOpen, setMpLobbyOpen] = useState(false);
  const [mpLobbyRoom, setMpLobbyRoom] = useState<{ roomId: string; seat: 'host' | 'guest' } | null>(null);
  const [mpOverlay, setMpOverlay] = useState<'intro' | 'descend' | null>(null);
  const [mpOpponentLeft, setMpOpponentLeft] = useState(false);
  const [mpRematchOffered, setMpRematchOffered] = useState(false);
  // Which transport currently carries the opponent's frames:
  // p2p (WebRTC direct) > relay (boundary RT lane) > chain (consensus).
  const [mpLink, setMpLink] = useState<'chain' | 'relay' | 'p2p'>('chain');

  // My authoritative bits of the shared round. `st`/`gm`/`lvl` only
  // matter to the other side when I am the prisoner (the referee role),
  // but both sides track lvl to know which maze their positions refer to.
  const mpLocalRef = useRef<{ lvl: number; st: NetState['st']; gm: number; ev: number }>({
    lvl: 1, st: 'intro', gm: 0, ev: 0,
  });

  // The remote entity's steering state: a catch-up path toward its last
  // reported block, then dead reckoning in its last direction.
  const mpRemoteRef = useRef<{
    path: Position[];
    step: Position | null;
    dir: number;
    moving: boolean;
    lastSeq: number;
    lastT: number; // newest sender-side post counter applied (reorder guard)
    catchup: number; // speed factor for the current path (1 unless genuinely behind)
    report: Position | null; // last reported position (dead-reckon lead cap)
  }>({ path: [], step: null, dir: 0, moving: false, lastSeq: -1, lastT: 0, catchup: 1, report: null });

  const mpPostTRef = useRef(0); // my own post counter
  const mpFastRef = useRef(false); // a fast path (p2p or lane) is carrying frames

  const mpGemsAllRef = useRef<Position[]>([]); // the level's full, indexed gem set
  const mpFreezeUntilRef = useRef(0); // movement locked while rAF timestamp < this
  const mpPostNowRef = useRef<() => void>(() => {}); // event-driven post (caught/gem/descend)
  const mpDescendTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // On-chain tally, shown on the menu screen
  const [stats, setStats] = useState<GameStats | null>(null);
  const [highScores, setHighScores] = useState<ScoreEntry[]>([]);
  const [runGems, setRunGems] = useState(0);
  const runGemsRef = useRef(0);
  const [levelNum, setLevelNum] = useState(1);
  const [lastRunResult, setLastRunResult] = useState<RunResult | null>(null);
  const [username, setUsername] = useState('');
  const [usernameInput, setUsernameInput] = useState('');
  const [usernameStatus, setUsernameStatus] = useState('');
  const [signInName, setSignInName] = useState('');
  // New-identity recovery phrase must be acknowledged; phrase sign-in form.
  const [wroteItDown, setWroteItDown] = useState(false);
  const [usePhrase, setUsePhrase] = useState(false);
  const [phraseInput, setPhraseInput] = useState('');
  useEffect(() => setWroteItDown(false), [auth.createPhrase]);

  // Live view of the auth prop for callbacks that must stay referentially
  // stable (useMemphis returns a fresh object every render).
  const authRef = useRef(auth);
  useEffect(() => {
    authRef.current = auth;
  });

  // Detect mobile device and orientation on mount and on resize
  useEffect(() => {
    const checkDeviceAndOrientation = () => {
      const mobile = isMobileDevice();
      const portrait = isPortraitOrientation();
      setIsMobile(mobile);
      setIsPortrait(mobile && portrait);
    };

    checkDeviceAndOrientation();

    window.addEventListener('resize', checkDeviceAndOrientation);
    window.addEventListener('orientationchange', checkDeviceAndOrientation);

    return () => {
      window.removeEventListener('resize', checkDeviceAndOrientation);
      window.removeEventListener('orientationchange', checkDeviceAndOrientation);
    };
  }, []);

  // Initialize audio on mount
  //
  // The asset canister serves .ogg as application/octet-stream, and <audio>
  // rejects non-audio MIME types outright (NotSupportedError). So each file
  // is fetched and re-typed through a blob URL instead of pointing the
  // element at the served path directly.
  useEffect(() => {
    const objectUrls: string[] = [];
    let disposed = false;

    const loadAudio = (
      path: string,
      loop: boolean,
      volume: number,
      ref: { current: HTMLAudioElement | null },
      onReady?: (audio: HTMLAudioElement) => void
    ) => {
      const audio = new Audio();
      audio.loop = loop;
      audio.volume = volume;
      ref.current = audio;
      fetch(path)
        .then(res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.blob();
        })
        .then(blob => {
          if (disposed) return;
          const typed = blob.type.startsWith('audio/')
            ? blob
            : new Blob([blob], { type: 'audio/ogg' });
          const url = URL.createObjectURL(typed);
          objectUrls.push(url);
          audio.src = url;
          onReady?.(audio);
        })
        .catch(error => {
          console.error(`Error loading audio ${path}:`, error);
        });
    };

    loadAudio('assets/ambience1.ogg', true, 0.75, menuAudioRef, audio => {
      // Start menu music as soon as it is decoded; if the browser blocks
      // autoplay, the gesture listener below retries.
      audio.play().catch(error => {
        console.error('Error playing menu audio:', error);
      });
    });
    loadAudio('assets/scary-ambience.ogg', true, 0.5, gameplayAudioRef);
    loadAudio('assets/win.ogg', false, 0.7, victoryAudioRef);
    loadAudio('assets/SH2Click.ogg', false, 0.9, collectionAudioRef);
    loadAudio('assets/jumpscare.ogg', false, 0.8, jumpscareAudioRef);

    // Browsers block play() until the first user gesture; resume the menu
    // music on the first one, unless gameplay music has already taken over.
    const resumeOnGesture = () => {
      window.removeEventListener('pointerdown', resumeOnGesture);
      window.removeEventListener('keydown', resumeOnGesture);
      const menu = menuAudioRef.current;
      const gameplay = gameplayAudioRef.current;
      if (menu && menu.src && menu.paused && (!gameplay || gameplay.paused)) {
        menu.play().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', resumeOnGesture);
    window.addEventListener('keydown', resumeOnGesture);

    return () => {
      disposed = true;
      window.removeEventListener('pointerdown', resumeOnGesture);
      window.removeEventListener('keydown', resumeOnGesture);
      objectUrls.forEach(url => URL.revokeObjectURL(url));
      if (menuAudioRef.current) {
        menuAudioRef.current.pause();
        menuAudioRef.current = null;
      }
      if (gameplayAudioRef.current) {
        gameplayAudioRef.current.pause();
        gameplayAudioRef.current = null;
      }
      if (victoryAudioRef.current) {
        victoryAudioRef.current.pause();
        victoryAudioRef.current = null;
      }
      if (collectionAudioRef.current) {
        collectionAudioRef.current.pause();
        collectionAudioRef.current = null;
      }
      if (jumpscareAudioRef.current) {
        jumpscareAudioRef.current.pause();
        jumpscareAudioRef.current = null;
      }
      if (jumpscareTimeoutRef.current) {
        clearTimeout(jumpscareTimeoutRef.current);
      }
    };
  }, []);

  // Handle audio playback based on game state
  useEffect(() => {
    if (!menuAudioRef.current || !gameplayAudioRef.current) return;

    if (gameState.gameStatus === 'menu') {
      // Play menu music, stop gameplay music
      if (menuAudioRef.current.paused) {
        menuAudioRef.current.play().catch(error => {
          console.error('Error playing menu audio:', error);
        });
      }
      if (!gameplayAudioRef.current.paused) {
        gameplayAudioRef.current.pause();
        gameplayAudioRef.current.currentTime = 0;
      }
    } else if (gameState.gameStatus === 'playing') {
      // Stop menu music, start gameplay music
      if (!menuAudioRef.current.paused) {
        menuAudioRef.current.pause();
      }
      if (gameplayAudioRef.current.paused) {
        gameplayAudioRef.current.currentTime = 0;
        gameplayAudioRef.current.play().catch(error => {
          console.error('Error playing gameplay audio:', error);
        });
      }
      victoryAudioPlayedRef.current = false;
      jumpscareAudioPlayedRef.current = false;
    } else if (gameState.gameStatus === 'paused') {
      if (!gameplayAudioRef.current.paused) {
        gameplayAudioRef.current.pause();
      }
    } else if (gameState.gameStatus === 'won') {
      // Stop gameplay music immediately when player wins
      if (!gameplayAudioRef.current.paused) {
        gameplayAudioRef.current.pause();
      }
      // Play victory sound
      if (victoryAudioRef.current && !victoryAudioPlayedRef.current) {
        victoryAudioPlayedRef.current = true;
        victoryAudioRef.current.currentTime = 0;
        victoryAudioRef.current.play().catch(error => {
          console.error('Error playing victory audio:', error);
        });
      }
    } else if (gameState.gameStatus === 'jumpscare') {
      // Stop gameplay music immediately when jumpscare begins
      if (!gameplayAudioRef.current.paused) {
        gameplayAudioRef.current.pause();
      }
      // Play jumpscare sound
      if (jumpscareAudioRef.current && !jumpscareAudioPlayedRef.current) {
        jumpscareAudioPlayedRef.current = true;
        jumpscareAudioRef.current.currentTime = 0;
        jumpscareAudioRef.current.play().catch(error => {
          console.error('Error playing jumpscare audio:', error);
        });
      }
      
      // After 1 second, transition to lost state
      if (jumpscareTimeoutRef.current) {
        clearTimeout(jumpscareTimeoutRef.current);
      }
      jumpscareTimeoutRef.current = setTimeout(() => {
        gameStateRef.current.gameStatus = 'lost';
        setGameState({ ...gameStateRef.current });
      }, JUMPSCARE_DURATION);
    }
  }, [gameState.gameStatus]);

  // Handle mute state
  useEffect(() => {
    if (menuAudioRef.current) {
      menuAudioRef.current.muted = isMuted;
    }
    if (gameplayAudioRef.current) {
      gameplayAudioRef.current.muted = isMuted;
    }
    if (victoryAudioRef.current) {
      victoryAudioRef.current.muted = isMuted;
    }
    if (collectionAudioRef.current) {
      collectionAudioRef.current.muted = isMuted;
    }
    if (jumpscareAudioRef.current) {
      jumpscareAudioRef.current.muted = isMuted;
    }
  }, [isMuted]);

  // Record game outcomes on-chain (the status effect fires once per
  // transition). Multiplayer rounds are honor games — never recorded.
  useEffect(() => {
    if (gameState.gameStatus === 'won') {
      if (authRef.current.signedIn && !mpRef.current) completeLevel();
    } else if (gameState.gameStatus === 'jumpscare') {
      // Finalizes the run at the SERVER's gem count; resolves with the
      // recorded score and personal best for the game-over card.
      setLastRunResult(null);
      if (!mpRef.current) endRunDied().then((r) => setLastRunResult(r));
    }
  }, [gameState.gameStatus]);

  // Refresh the on-chain tally and scoreboard whenever the menu is shown
  useEffect(() => {
    if (gameState.gameStatus !== 'menu') return;
    let cancelled = false;
    fetchStats()
      .then(s => { if (!cancelled) setStats(s); })
      .catch(() => {});
    fetchHighScores()
      .then(h => { if (!cancelled) setHighScores(h); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [gameState.gameStatus]);

  // Load the signed-in player's username (menu only)
  useEffect(() => {
    const name = auth.session?.name;
    if (!name || gameState.gameStatus !== 'menu') return;
    let cancelled = false;
    fetchUsername(name)
      .then(u => { if (!cancelled) { setUsername(u); setUsernameInput(u); } })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [auth.session?.name, gameState.gameStatus]);

  const submitUsername = useCallback(async () => {
    const name = authRef.current.session?.name;
    const wanted = usernameInput.trim();
    if (!name || !wanted || wanted === username) return;
    setUsernameStatus('saving');
    try {
      const saved = await saveUsername(name, wanted);
      setUsername(saved);
      setUsernameInput(saved);
      setUsernameStatus('saved');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = msg.match(/(username[^"]*|that username[^"]*)/i);
      setUsernameStatus(m ? m[1] : 'could not save username');
    }
  }, [usernameInput, username]);

  const toggleMute = useCallback(() => {
    setIsMuted(prev => !prev);
  }, []);

  const playCollectionSound = useCallback(() => {
    if (collectionAudioRef.current) {
      collectionAudioRef.current.currentTime = 0;
      collectionAudioRef.current.play().catch(error => {
        console.error('Error playing collection audio:', error);
      });
    }
  }, []);

  const updateCanvasScale = useCallback(() => {
    // Maze dimensions in pixels (25x13 blocks at 48px each = 1200x624px)
    const mazePixelWidth = MAZE_WIDTH * TILE_SIZE; // 1200px
    const mazePixelHeight = MAZE_HEIGHT * TILE_SIZE; // 624px

    const isMobileView = isMobileDevice();
    
    // Use actual window size as the hard constraint
    const windowWidth = window.innerWidth;
    const windowHeight = window.innerHeight;
    
    // The status badge and under-canvas controls are gone; the only chrome
    // left around the maze is the footer (hidden in fullscreen, but 36px of
    // slack there is negligible).
    const badgeHeight = 0;
    const gameControlsHeight = 36;

    // Card padding: p-1 on mobile (4px * 2 = 8px), p-2 on desktop (8px * 2 = 16px)
    const cardPadding = isMobileView ? 8 : 16;
    
    // Card border: 2px on each side = 4px total
    const cardBorder = 4;
    
    // Safety margin: significantly reduced for mobile to maximize space usage
    const safetyMargin = isMobileView ? 4 : 20;
    
    // Overlay chrome (buttons top right, gem pips top left) floats over
    // the centered canvas; reserving roughly twice its height keeps the
    // card clear of it above AND below.
    const topControlsHeight = 88;
    
    // Total reserved vertical space
    const reservedVerticalSpace = badgeHeight + gameControlsHeight + cardPadding + cardBorder + safetyMargin + topControlsHeight;
    
    // Total reserved horizontal space
    const reservedHorizontalSpace = cardPadding + cardBorder + safetyMargin;
    
    // Available space for the canvas (after accounting for all UI elements)
    const availableWidth = Math.max(100, windowWidth - reservedHorizontalSpace);
    const availableHeight = Math.max(100, windowHeight - reservedVerticalSpace);
    
    // Calculate scale factors to fit entire maze
    const scaleX = availableWidth / mazePixelWidth;
    const scaleY = availableHeight / mazePixelHeight;
    
    // Use the smaller scale to ensure entire canvas fits (uniform scaling)
    let scale = Math.min(scaleX, scaleY);
    
    // SIGNIFICANTLY ENHANCED mobile scaling: use much more aggressive scaling on mobile devices
    if (isMobileView) {
      // On mobile, we want to use SUBSTANTIALLY MORE of the available space
      // Apply a much larger boost factor to make the maze significantly larger on mobile
      const mobileBoostFactor = 1.35; // 35% larger on mobile (increased from 15%)
      scale = scale * mobileBoostFactor;
      
      // Still cap at 1.0 to prevent upscaling beyond native resolution
      scale = Math.min(scale, 1.0);
    } else {
      // Desktop: allow upscaling so the maze fills the window (the canvas
      // renders pixelated anyway); cap at 2x to keep tiles reasonable.
      scale = Math.min(scale, 2.0);
    }
    
    // Ensure minimum scale for visibility
    scale = Math.max(scale, 0.1);
    
    // Round to 4 decimal places for consistency
    scale = Math.round(scale * 10000) / 10000;
    
    setCanvasScale(scale);
  }, [gameState.gameStatus]);

  useEffect(() => {
    updateCanvasScale();
    
    const handleResize = () => {
      updateCanvasScale();
    };

    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    
    // Also update on a slight delay to handle browser chrome changes
    const timer = setTimeout(updateCanvasScale, 100);
    
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      clearTimeout(timer);
    };
  }, [updateCanvasScale]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const isCurrentlyFullscreen = !!document.fullscreenElement;
      setIsFullscreen(isCurrentlyFullscreen);
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    if (!containerRef.current) return;

    try {
      if (!document.fullscreenElement) {
        await containerRef.current.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch (error) {
      console.error('Error toggling fullscreen:', error);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      updateCanvasScale();
    }, 100);
    return () => clearTimeout(timer);
  }, [isFullscreen, updateCanvasScale]);

  // Load all sprites
  useEffect(() => {
    const loadSprites = async () => {
      const playerImg = new Image();
      const monsterImg = new Image();
      const collectibleImg = new Image();
      const wallImg = new Image();
      const floorImg = new Image();
      const victoryBgImg = new Image();
      const loseBgImg = new Image();

      playerImg.src = 'assets/marcus.png';
      monsterImg.src = 'assets/sonChase.png';
      collectibleImg.src = 'assets/generated/crimson-gem-transparent.dim_64x64.png';
      wallImg.src = 'assets/generated/maze-wall.png';
      floorImg.src = 'assets/generated/maze-floor.png';
      victoryBgImg.src = 'assets/son.png';
      loseBgImg.src = 'assets/billyScare.png';

      const loadImageWithRetry = (img: HTMLImageElement, maxRetries = 3): Promise<void> => {
        return new Promise((resolve, reject) => {
          let attempts = 0;
          
          const attemptLoad = () => {
            attempts++;
            
            img.onload = () => resolve();
            img.onerror = () => {
              if (attempts < maxRetries) {
                console.warn(`Failed to load ${img.src}, retrying (${attempts}/${maxRetries})...`);
                setTimeout(() => {
                  const url = new URL(img.src);
                  url.searchParams.set('retry', attempts.toString());
                  img.src = url.toString();
                  attemptLoad();
                }, 500 * attempts);
              } else {
                reject(new Error(`Failed to load ${img.src} after ${maxRetries} attempts`));
              }
            };
          };
          
          attemptLoad();
        });
      };

      try {
        await Promise.all([
          loadImageWithRetry(playerImg),
          loadImageWithRetry(monsterImg),
          loadImageWithRetry(collectibleImg),
          loadImageWithRetry(wallImg),
          loadImageWithRetry(floorImg),
          loadImageWithRetry(victoryBgImg),
          loadImageWithRetry(loseBgImg)
        ]);

        setSprites({
          player: playerImg,
          monster: monsterImg,
          collectible: collectibleImg,
          wall: wallImg,
          floor: floorImg,
          victoryBackground: victoryBgImg,
          loseBackground: loseBgImg
        });
        setAssetsLoaded(true);
        setAssetError(null);
      } catch (error) {
        console.error('Error loading game sprites:', error);
        setAssetError('Failed to load game assets. Please refresh the page.');
        setAssetsLoaded(false);
      }
    };

    loadSprites();
  }, []);

  // Check if player's collision box fully overlaps a gem's block
  const checkGemCollision = useCallback((playerX: number, playerY: number, gemX: number, gemY: number): boolean => {
    const playerLeft = playerX - COLLIDER_HALF_WIDTH;
    const playerRight = playerX + COLLIDER_HALF_WIDTH;
    const playerTop = playerY - COLLIDER_HEIGHT / 2;
    const playerBottom = playerY + COLLIDER_HEIGHT / 2;
    
    const gemLeft = gemX - TILE_SIZE / 2;
    const gemRight = gemX + TILE_SIZE / 2;
    const gemTop = gemY - TILE_SIZE / 2;
    const gemBottom = gemY + TILE_SIZE / 2;
    
    const fullyOverlaps = 
      playerLeft >= gemLeft &&
      playerRight <= gemRight &&
      playerTop >= gemTop &&
      playerBottom <= gemBottom;
    
    return fullyOverlaps;
  }, []);

  // Simple pathfinding for monster AI
  const findPathToPlayer = useCallback((start: Position, end: Position, mazeLayout: number[][]): Position[] => {
    const startTile = {
      x: Math.floor(start.x / TILE_SIZE),
      y: Math.floor(start.y / TILE_SIZE)
    };
    const endTile = {
      x: Math.floor(end.x / TILE_SIZE),
      y: Math.floor(end.y / TILE_SIZE)
    };

    const queue: Array<{ pos: { x: number; y: number }; path: Array<{ x: number; y: number }> }> = [
      { pos: startTile, path: [] }
    ];
    const visited = new Set<string>();
    
    while (queue.length > 0) {
      const { pos, path } = queue.shift()!;
      const key = `${pos.x},${pos.y}`;
      
      if (visited.has(key)) continue;
      visited.add(key);
      
      if (pos.x === endTile.x && pos.y === endTile.y) {
        // Convert tile path to pixel positions (block centers)
        return path.map(tile => ({
          x: (tile.x + 0.5) * TILE_SIZE,
          y: (tile.y + 0.5) * TILE_SIZE
        }));
      }
      
      const directions = [
        { x: 0, y: -1 },
        { x: 0, y: 1 },
        { x: -1, y: 0 },
        { x: 1, y: 0 }
      ];
      
      for (const dir of directions) {
        const newPos = { x: pos.x + dir.x, y: pos.y + dir.y };
        
        if (isTileWalkable(newPos.x, newPos.y, mazeLayout) && !visited.has(`${newPos.x},${newPos.y}`)) {
          queue.push({
            pos: newPos,
            path: [...path, newPos]
          });
        }
      }
    }
    
    return [];
  }, []);

  // Helper function to get current direction from held keys or joystick
  const getCurrentDirection = useCallback((): number | null => {
    // Joystick takes priority - use ref for immediate access
    const joystick = joystickStateRef.current;
    if (joystick.active && joystick.direction !== null) {
      return joystick.direction;
    }
    
    const keys = keysHeldRef.current;
    
    // Priority: most recently pressed key wins
    // Check in order: up, down, left, right
    if (keys.has('ArrowUp') || keys.has('w')) return 3;
    if (keys.has('ArrowDown') || keys.has('s')) return 0;
    if (keys.has('ArrowLeft') || keys.has('a')) return 1;
    if (keys.has('ArrowRight') || keys.has('d')) return 2;
    
    return null;
  }, []);

  // Virtual joystick handlers
  const handleJoystickStart = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (gameStateRef.current.gameStatus !== 'playing') return;
    
    const touch = e.touches[0];
    joystickTouchIdRef.current = touch.identifier;
    
    const newState = {
      active: true,
      knobX: 0,
      knobY: 0,
      direction: null
    };
    
    joystickStateRef.current = newState;
    setJoystickState(newState);
  }, []);

  const handleJoystickMove = useCallback((e: React.TouchEvent<HTMLDivElement>) => {
    if (!joystickStateRef.current.active || gameStateRef.current.gameStatus !== 'playing') return;
    
    // For touch events, find the correct touch
    const touch = Array.from(e.touches).find(t => t.identifier === joystickTouchIdRef.current);
    if (!touch) return;
    
    if (!joystickBaseRef.current) return;
    
    const rect = joystickBaseRef.current.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const centerY = rect.top + rect.height / 2;
    
    let deltaX = touch.clientX - centerX;
    let deltaY = touch.clientY - centerY;
    
    const distance = Math.sqrt(deltaX * deltaX + deltaY * deltaY);
    
    // Apply dead zone
    if (distance < JOYSTICK_DEAD_ZONE) {
      const newState = {
        active: true,
        knobX: 0,
        knobY: 0,
        direction: null
      };
      joystickStateRef.current = newState;
      setJoystickState(newState);
      return;
    }
    
    // Limit knob movement to max distance
    if (distance > JOYSTICK_MAX_DISTANCE) {
      const ratio = JOYSTICK_MAX_DISTANCE / distance;
      deltaX *= ratio;
      deltaY *= ratio;
    }
    
    // Calculate direction (0=down, 1=left, 2=right, 3=up)
    const angle = Math.atan2(deltaY, deltaX);
    let direction: number;
    
    // Convert angle to direction (8-way to 4-way)
    const angleDeg = (angle * 180 / Math.PI + 360) % 360;
    
    if (angleDeg >= 315 || angleDeg < 45) {
      direction = 2; // right
    } else if (angleDeg >= 45 && angleDeg < 135) {
      direction = 0; // down
    } else if (angleDeg >= 135 && angleDeg < 225) {
      direction = 1; // left
    } else {
      direction = 3; // up
    }
    
    const newState = {
      active: true,
      knobX: deltaX,
      knobY: deltaY,
      direction
    };
    
    joystickStateRef.current = newState;
    setJoystickState(newState);
  }, []);

  const handleJoystickEnd = useCallback(() => {
    joystickTouchIdRef.current = null;
    
    const newState = {
      active: false,
      knobX: 0,
      knobY: 0,
      direction: null
    };
    
    joystickStateRef.current = newState;
    setJoystickState(newState);
  }, []);

  // Build one multiplayer depth. Both clients derive the identical maze,
  // spawns and gem set from the room seed — nothing ships over the wire.
  const buildMpLevel = useCallback((session: MpSession, lvl: number) => {
    const rand = mulberry32(levelSeed(session.seed, lvl));
    const maze = generateMaze(MAZE_WIDTH, MAZE_HEIGHT, rand);
    const spawns = findSpawnPositions(maze);
    const pTile = { x: Math.floor(spawns.playerPos.x / TILE_SIZE), y: Math.floor(spawns.playerPos.y / TILE_SIZE) };
    const mTile = { x: Math.floor(spawns.monsterPos.x / TILE_SIZE), y: Math.floor(spawns.monsterPos.y / TILE_SIZE) };
    const gems = placeGems(maze, pTile, mTile, rand);
    mpGemsAllRef.current = gems;
    gameStateRef.current = {
      playerPos: spawns.playerPos,
      monsterPos: spawns.monsterPos,
      collectibles: [...gems],
      gameStatus: 'playing',
      playerDirection: 0,
      monsterDirection: 0,
      playerFrame: 0,
      monsterFrame: 0,
      monsterAnimationIndex: 0,
      mazeLayout: maze
    };
    setGameState({ ...gameStateRef.current });
    movementStateRef.current = { isMoving: false, targetBlockCenter: null, startBlockCenter: null, direction: null };
    monsterMovementStateRef.current = { isMoving: false, targetBlockCenter: null, startBlockCenter: null, direction: null };
    const r = mpRemoteRef.current;
    r.path = [];
    r.step = null;
    r.moving = false;
    r.dir = 0; // lastSeq survives — the room channel seq is monotonic across depths
    r.catchup = 1;
    r.report = null;
    monsterPathRef.current = [];
    keysHeldRef.current.clear();
    lastFrameTimeRef.current = 0;
    lastAnimationTimeRef.current = 0;
    gemPulseRef.current = 0;
  }, []);

  // Move both players one depth down. The prisoner's client is the
  // authority (`authoritative`); the monster's client mirrors when it
  // sees the prisoner's lvl advance.
  const beginDescend = useCallback((nextLvl: number, authoritative: boolean) => {
    const session = mpRef.current;
    if (!session) return;
    const l = mpLocalRef.current;
    if (authoritative) {
      // The prisoner announces the new depth immediately; its old-maze
      // position posts are ignored by the other side's lvl gate.
      l.lvl = nextLvl;
      l.gm = 0;
      l.st = 'desc';
      l.ev += 1;
      mpPostNowRef.current();
    }
    setLevelNum(nextLvl);
    // Every gem of the cleared depth is taken — same total on both sides.
    runGemsRef.current = (nextLvl - 1) * NUM_GEMS;
    setRunGems(runGemsRef.current);
    setMpOverlay('descend');
    mpFreezeUntilRef.current = performance.now() + MP_DESCEND_MS;
    if (mpDescendTimerRef.current) clearTimeout(mpDescendTimerRef.current);
    mpDescendTimerRef.current = setTimeout(() => {
      mpDescendTimerRef.current = null;
      if (mpRef.current !== session) return;
      buildMpLevel(session, nextLvl);
      // The mirroring side adopts the new depth only once its own maze
      // exists, so a stale old-maze position can never be applied to the
      // new layout (it would put the ghost inside walls — or worse,
      // fake a catch).
      l.lvl = nextLvl;
      l.gm = 0;
      setMpOverlay(null);
      if (authoritative) {
        l.st = 'play';
        l.ev += 1;
      }
      mpPostNowRef.current();
    }, MP_DESCEND_MS);
  }, [buildMpLevel]);

  // Game logic update
  const updateGame = useCallback((timestamp: number) => {
    const state = gameStateRef.current;
    const monsterMovementState = monsterMovementStateRef.current;

    if (state.gameStatus !== 'playing') return;

    // Calculate delta time
    const deltaTime = lastFrameTimeRef.current === 0 ? 0 : (timestamp - lastFrameTimeRef.current) / 1000;
    lastFrameTimeRef.current = timestamp;

    const mpS = mpRef.current;
    // Frozen during the role reveal and the between-depths hold, and for
    // good once the opponent is gone.
    const mpFrozen = mpS !== null && timestamp < mpFreezeUntilRef.current;

    // Get current input direction
    const inputDirection = mpFrozen ? null : getCurrentDirection();

    // RPG Maker-style movement for the INPUT-DRIVEN entity — always
    // finish moving to the target block. The player in single player;
    // whichever entity matches your role in multiplayer.
    const stepInputEntity = (entity: 'player' | 'monster') => {
      const pos = entity === 'player' ? state.playerPos : state.monsterPos;
      const moveState = entity === 'player' ? movementStateRef.current : monsterMovementStateRef.current;
      const speed = entity === 'player' ? PLAYER_SPEED : MONSTER_SPEED;
      const setIdleFrame = () => {
        if (entity === 'player') {
          state.playerFrame = 0;
        } else {
          state.monsterAnimationIndex = 0;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[0];
        }
      };
      const animate = () => {
        if (timestamp - lastAnimationTimeRef.current < ANIMATION_SPEED) return;
        if (entity === 'player') {
          state.playerFrame = (state.playerFrame + 1) % 3;
        } else {
          state.monsterAnimationIndex = (state.monsterAnimationIndex + 1) % RPG_MAKER_FRAME_SEQUENCE.length;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[state.monsterAnimationIndex];
        }
        lastAnimationTimeRef.current = timestamp;
      };

      if (!moveState.isMoving) {
        if (inputDirection !== null) {
          const currentCenter = snapToBlockCenter(pos.x, pos.y);
          const targetX = currentCenter.x + DIR_DX[inputDirection] * TILE_SIZE;
          const targetY = currentCenter.y + DIR_DY[inputDirection] * TILE_SIZE;
          if (!checkWallCollision(targetX, targetY, state.mazeLayout)) {
            moveState.isMoving = true;
            moveState.startBlockCenter = currentCenter;
            moveState.targetBlockCenter = { x: targetX, y: targetY };
            moveState.direction = inputDirection;
            if (entity === 'player') state.playerDirection = inputDirection;
            else state.monsterDirection = inputDirection;
          }
        } else {
          // No input and not moving - ensure we're at block center
          const snapped = snapToBlockCenter(pos.x, pos.y);
          pos.x = snapped.x;
          pos.y = snapped.y;
          setIdleFrame();
        }
      } else {
        // Currently moving to a target block - ALWAYS complete the movement
        const target = moveState.targetBlockCenter!;
        const moveDelta = speed * deltaTime;
        const dx = target.x - pos.x;
        const dy = target.y - pos.y;
        const distance = Math.sqrt(dx * dx + dy * dy);

        if (distance <= moveDelta) {
          // Reached target - snap to exact center
          pos.x = target.x;
          pos.y = target.y;
          if (inputDirection !== null && inputDirection === moveState.direction) {
            // Same direction held - try to continue to next block
            const nextTargetX = target.x + DIR_DX[inputDirection] * TILE_SIZE;
            const nextTargetY = target.y + DIR_DY[inputDirection] * TILE_SIZE;
            if (!checkWallCollision(nextTargetX, nextTargetY, state.mazeLayout)) {
              moveState.startBlockCenter = target;
              moveState.targetBlockCenter = { x: nextTargetX, y: nextTargetY };
            } else {
              moveState.isMoving = false;
              moveState.targetBlockCenter = null;
              moveState.startBlockCenter = null;
              moveState.direction = null;
              setIdleFrame();
            }
          } else {
            // Different direction or no input - stop at current block (center)
            moveState.isMoving = false;
            moveState.targetBlockCenter = null;
            moveState.startBlockCenter = null;
            moveState.direction = null;
            setIdleFrame();
          }
        } else {
          // Still moving towards target - continue regardless of input
          pos.x += (dx / distance) * moveDelta;
          pos.y += (dy / distance) * moveDelta;
          animate();
        }
      }
    };

    // The REMOTE entity: walk the catch-up path toward its last reported
    // block (slightly faster than native speed), then dead-reckon in its
    // last direction until the next post corrects us.
    const stepRemoteEntity = (entity: 'player' | 'monster') => {
      const r = mpRemoteRef.current;
      const pos = entity === 'player' ? state.playerPos : state.monsterPos;
      const speed = entity === 'player' ? PLAYER_SPEED : MONSTER_SPEED;
      const setDir = (d: number) => {
        if (entity === 'player') state.playerDirection = d;
        else state.monsterDirection = d;
      };
      const setIdleFrame = () => {
        if (entity === 'player') {
          state.playerFrame = 0;
        } else {
          state.monsterAnimationIndex = 0;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[0];
        }
      };
      const animate = () => {
        if (timestamp - lastAnimationTimeRef.current < ANIMATION_SPEED) return;
        if (entity === 'player') {
          state.playerFrame = (state.playerFrame + 1) % 3;
        } else {
          state.monsterAnimationIndex = (state.monsterAnimationIndex + 1) % RPG_MAKER_FRAME_SEQUENCE.length;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[state.monsterAnimationIndex];
        }
        lastAnimationTimeRef.current = timestamp;
      };

      if (!r.step) {
        const cur = snapToBlockCenter(pos.x, pos.y);
        // Drop nodes for the tile we already stand on and refuse
        // non-adjacent nodes (stale mid-move paths) — same diagonal
        // guard as the single-player AI.
        while (r.path.length > 0 && r.path[0].x === cur.x && r.path[0].y === cur.y) {
          r.path.shift();
        }
        if (r.path.length > 0) {
          const n = r.path[0];
          if (Math.abs(n.x - cur.x) + Math.abs(n.y - cur.y) !== TILE_SIZE) {
            r.path = []; // the next post rebuilds the catch-up path
          }
        }
        let next: Position | null = null;
        if (r.path.length > 0) {
          next = r.path.shift()!;
        } else if (r.moving) {
          // Dead reckoning: keep walking the last reported direction, and
          // FOLLOW corridor turns — in a one-tile-wide maze a blocked
          // straight with exactly one other way forward is a forced turn
          // the real player took too. Only stop at genuine junctions
          // (ambiguous) or dead ends; stopping at every corner made the
          // ghost stutter-step while it waited out the chain latency.
          const walk = (d: number): Position | null => {
            const c = { x: cur.x + DIR_DX[d] * TILE_SIZE, y: cur.y + DIR_DY[d] * TILE_SIZE };
            return checkWallCollision(c.x, c.y, state.mazeLayout) ? null : c;
          };
          // On a fast link frames arrive ~15Hz — never fabricate more
          // than one tile of lead over the last report, or packet-loss
          // gaps turn every stop into a correction.
          if (mpFastRef.current && r.report) {
            const lead =
              (cur.x - r.report.x) * DIR_DX[r.dir] +
              (cur.y - r.report.y) * DIR_DY[r.dir];
            if (lead >= TILE_SIZE) {
              pos.x = cur.x;
              pos.y = cur.y;
              setDir(r.dir);
              setIdleFrame();
              return;
            }
          }
          next = walk(r.dir);
          if (!next) {
            const exits = [0, 1, 2, 3].filter(
              (d) => d !== DIR_OPPOSITE[r.dir] && walk(d) !== null
            );
            if (exits.length === 1) {
              r.dir = exits[0];
              next = walk(r.dir);
            } else {
              r.moving = false; // junction or dead end — wait for the next post
            }
          }
        }
        if (!next) {
          const snapped = snapToBlockCenter(pos.x, pos.y);
          pos.x = snapped.x;
          pos.y = snapped.y;
          setDir(r.dir);
          setIdleFrame();
          return;
        }
        const from = snapToBlockCenter(pos.x, pos.y);
        const sdx = next.x - from.x;
        const sdy = next.y - from.y;
        setDir(Math.abs(sdy) > Math.abs(sdx) ? (sdy < 0 ? 3 : 0) : (sdx < 0 ? 1 : 2));
        r.step = next;
      }
      const catchup = r.path.length > 0 ? r.catchup : 1;
      const moveDelta = speed * catchup * deltaTime;
      const dx = r.step.x - pos.x;
      const dy = r.step.y - pos.y;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance <= moveDelta) {
        pos.x = r.step.x;
        pos.y = r.step.y;
        r.step = null;
      } else {
        pos.x += (dx / distance) * moveDelta;
        pos.y += (dy / distance) * moveDelta;
        animate();
      }
    };

    if (!mpS) {
      // ─── Single player: input drives the prisoner, AI drives the monster
      stepInputEntity('player');

      // Recalculate path periodically. The path starts from where the
      // monster will LAND (its in-progress step), not from whatever tile
      // it happens to overlap mid-move — a mid-move origin makes the
      // first node point behind or beside the landing tile, which showed
      // up as a one-block diagonal glide and a split-second wrong-way turn.
      if (timestamp - lastMonsterPathUpdateRef.current >= 500) {
        const pathOrigin =
          monsterMovementState.isMoving && monsterMovementState.targetBlockCenter
            ? monsterMovementState.targetBlockCenter
            : state.monsterPos;
        const path = findPathToPlayer(pathOrigin, state.playerPos, state.mazeLayout);
        if (path.length > 0) {
          monsterPathRef.current = path;
        }
        lastMonsterPathUpdateRef.current = timestamp;
      }

      if (!monsterMovementState.isMoving) {
        const currentCenter = snapToBlockCenter(state.monsterPos.x, state.monsterPos.y);
        // Drop any node for the tile we already stand on, then require
        // the next node to be exactly one block away — anything else is
        // a stale path and walking it would cut a diagonal.
        while (
          monsterPathRef.current.length > 0 &&
          monsterPathRef.current[0].x === currentCenter.x &&
          monsterPathRef.current[0].y === currentCenter.y
        ) {
          monsterPathRef.current.shift();
        }
        if (monsterPathRef.current.length > 0) {
          const nextTarget = monsterPathRef.current[0];
          const dx = nextTarget.x - currentCenter.x;
          const dy = nextTarget.y - currentCenter.y;

          if (Math.abs(dx) + Math.abs(dy) !== TILE_SIZE) {
            // Not adjacent — stale path; the 500ms recalc will replace it
            monsterPathRef.current = [];
          } else if (!checkWallCollision(nextTarget.x, nextTarget.y, state.mazeLayout)) {
            // Determine direction (0=down, 1=left, 2=right, 3=up)
            let direction = 0;
            if (Math.abs(dy) > Math.abs(dx)) {
              direction = dy < 0 ? 3 : 0; // up or down
            } else {
              direction = dx < 0 ? 1 : 2; // left or right
            }
            monsterMovementState.isMoving = true;
            monsterMovementState.startBlockCenter = currentCenter;
            monsterMovementState.targetBlockCenter = nextTarget;
            monsterMovementState.direction = direction;
            if (state.monsterDirection !== direction) {
              state.monsterDirection = direction;
            }
            monsterPathRef.current.shift();
          } else {
            // Target is blocked, clear path to recalculate
            monsterPathRef.current = [];
          }
        } else {
          // No path and not moving - ensure we're at block center
          const snapped = snapToBlockCenter(state.monsterPos.x, state.monsterPos.y);
          state.monsterPos.x = snapped.x;
          state.monsterPos.y = snapped.y;
          state.monsterAnimationIndex = 0;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[0];
        }
      } else {
        // Currently moving to a target block - ALWAYS complete the movement
        const target = monsterMovementState.targetBlockCenter!;
        const moveDelta = MONSTER_SPEED * deltaTime;
        const dx = target.x - state.monsterPos.x;
        const dy = target.y - state.monsterPos.y;
        const distance = Math.sqrt(dx * dx + dy * dy);

        if (distance <= moveDelta) {
          state.monsterPos.x = target.x;
          state.monsterPos.y = target.y;
          monsterMovementState.isMoving = false;
          monsterMovementState.targetBlockCenter = null;
          monsterMovementState.startBlockCenter = null;
          monsterMovementState.direction = null;
          state.monsterAnimationIndex = 0;
          state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[0];
        } else {
          state.monsterPos.x += (dx / distance) * moveDelta;
          state.monsterPos.y += (dy / distance) * moveDelta;
          if (timestamp - lastAnimationTimeRef.current >= ANIMATION_SPEED) {
            state.monsterAnimationIndex = (state.monsterAnimationIndex + 1) % RPG_MAKER_FRAME_SEQUENCE.length;
            state.monsterFrame = RPG_MAKER_FRAME_SEQUENCE[state.monsterAnimationIndex];
            lastAnimationTimeRef.current = timestamp;
          }
        }
      }
    } else if (!mpFrozen) {
      // ─── Multiplayer: input drives your role, the wire drives the other
      if (mpS.role === 'prisoner') {
        stepInputEntity('player');
        stepRemoteEntity('monster');
      } else {
        stepInputEntity('monster');
        stepRemoteEntity('player');
      }
    }

    if (!mpS) {
      // ─── Single-player referee: gems, level clear, capture
      const previousCollectibleCount = state.collectibles.length;
      state.collectibles = state.collectibles.filter(collectible => {
        return !checkGemCollision(state.playerPos.x, state.playerPos.y, collectible.x, collectible.y);
      });

      const pickedGems = previousCollectibleCount - state.collectibles.length;
      if (pickedGems > 0) {
        runGemsRef.current += pickedGems;
        setRunGems(runGemsRef.current);
        if (authRef.current.signedIn) {
          // One call per gem: the backend keeps the authoritative count.
          for (let i = 0; i < pickedGems; i++) reportGem();
        }
        if (state.collectibles.length > 0) {
          playCollectionSound();
        }
      }

      if (state.collectibles.length === 0) {
        state.gameStatus = 'won';
      }

      // Check lose condition
      const distX = state.monsterPos.x - state.playerPos.x;
      const distY = state.monsterPos.y - state.playerPos.y;
      const distance = Math.sqrt(distX * distX + distY * distY);

      if (distance < ENTITY_COLLISION_RADIUS) {
        state.gameStatus = 'jumpscare';
      }
    } else if (mpS.role === 'prisoner' && !mpFrozen && mpLocalRef.current.st === 'play') {
      // ─── Multiplayer referee: the PRISONER's client rules on gems,
      // descending, and being caught — you are caught when the monster
      // touches you on YOUR screen. Honor play, never unfair to the victim.
      const l = mpLocalRef.current;
      const before = state.collectibles.length;
      state.collectibles = state.collectibles.filter(collectible => {
        return !checkGemCollision(state.playerPos.x, state.playerPos.y, collectible.x, collectible.y);
      });
      if (state.collectibles.length !== before) {
        // Rebuild the mask from what is gone; indexes are shared via the seed.
        let mask = 0;
        mpGemsAllRef.current.forEach((g, i) => {
          if (!state.collectibles.some(c => c.x === g.x && c.y === g.y)) mask |= 1 << i;
        });
        l.gm = mask;
        l.ev += 1;
        runGemsRef.current += before - state.collectibles.length;
        setRunGems(runGemsRef.current);
        if (state.collectibles.length > 0) playCollectionSound();
        mpPostNowRef.current();
      }

      if (state.collectibles.length === 0) {
        beginDescend(l.lvl + 1, true);
      } else {
        const distX = state.monsterPos.x - state.playerPos.x;
        const distY = state.monsterPos.y - state.playerPos.y;
        if (Math.sqrt(distX * distX + distY * distY) < ENTITY_COLLISION_RADIUS) {
          l.st = 'caught';
          l.ev += 1;
          mpPostNowRef.current();
          state.gameStatus = 'jumpscare';
        }
      }
    }

    setGameState({ ...state });
  }, [checkGemCollision, playCollectionSound, findPathToPlayer, getCurrentDirection, beginDescend]);

  // Helper function to check if a point is within the light cone
  const isInLightCone = useCallback((x: number, y: number, playerPos: Position, lightAngle: number): boolean => {
    const dx = x - playerPos.x;
    const dy = y - playerPos.y;
    const distance = Math.sqrt(dx * dx + dy * dy);
    
    if (distance > LIGHT_RADIUS) return false;
    
    const angleToPoint = Math.atan2(dy, dx);
    let angleDiff = angleToPoint - lightAngle;
    
    while (angleDiff > Math.PI) angleDiff -= 2 * Math.PI;
    while (angleDiff < -Math.PI) angleDiff += 2 * Math.PI;
    
    return Math.abs(angleDiff) <= LIGHT_CONE_ANGLE / 2;
  }, []);

  // Render game
  const render = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    
    const ctx = canvas.getContext('2d', { 
      alpha: true, 
      willReadFrequently: false
    });
    
    if (!ctx) return;

    if (!sprites.player || !sprites.monster || !sprites.collectible) return;

    ctx.imageSmoothingEnabled = false;
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const state = gameStateRef.current;

    // The monster player sees his own domain: the whole maze lit, no
    // flashlight, and the prisoner only inside the detection radius.
    const monsterView = mpRef.current?.role === 'monster';

    // Calculate light direction
    let lightAngle = 0;
    switch (state.playerDirection) {
      case 0: lightAngle = Math.PI / 2; break;
      case 1: lightAngle = Math.PI; break;
      case 2: lightAngle = 0; break;
      case 3: lightAngle = -Math.PI / 2; break;
    }

    // Draw maze
    for (let y = 0; y < MAZE_HEIGHT; y++) {
      for (let x = 0; x < MAZE_WIDTH; x++) {
        const tileX = x * TILE_SIZE;
        const tileY = y * TILE_SIZE;
        const tileCenterX = tileX + TILE_SIZE / 2;
        const tileCenterY = tileY + TILE_SIZE / 2;
        
        const isWall = state.mazeLayout[y][x] === 1;

        let alpha = AMBIENT_LIGHT;

        if (monsterView) {
          alpha = 1;
        } else {
          const inLightCone = isInLightCone(tileCenterX, tileCenterY, state.playerPos, lightAngle);
          const dx = tileCenterX - state.playerPos.x;
          const dy = tileCenterY - state.playerPos.y;
          const distance = Math.sqrt(dx * dx + dy * dy);
          const distanceFactor = Math.max(0, 1 - distance / LIGHT_RADIUS);

          if (inLightCone && distance <= LIGHT_RADIUS) {
            const lightBoost = isWall
              ? distanceFactor * FLASHLIGHT_BRIGHTNESS * (1 + WALL_BRIGHTNESS_BOOST)
              : distanceFactor * FLASHLIGHT_BRIGHTNESS;
            alpha = Math.min(1, AMBIENT_LIGHT + lightBoost);
          }
        }

        ctx.globalAlpha = alpha;
        
        if (isWall) {
          if (sprites.wall) {
            ctx.drawImage(sprites.wall, tileX, tileY, TILE_SIZE, TILE_SIZE);
          } else {
            ctx.fillStyle = '#4a5568';
            ctx.fillRect(tileX, tileY, TILE_SIZE, TILE_SIZE);
            ctx.strokeStyle = '#2d3748';
            ctx.lineWidth = 1;
            ctx.strokeRect(tileX, tileY, TILE_SIZE, TILE_SIZE);
          }
        } else {
          if (sprites.floor) {
            ctx.drawImage(sprites.floor, tileX, tileY, TILE_SIZE, TILE_SIZE);
          } else {
            ctx.fillStyle = '#1a202c';
            ctx.fillRect(tileX, tileY, TILE_SIZE, TILE_SIZE);
          }
        }
      }
    }
    ctx.globalAlpha = 1.0;

    // Update gem pulse
    gemPulseRef.current = (gemPulseRef.current + 0.05) % (Math.PI * 2);
    const pulseScale = 0.85 + Math.sin(gemPulseRef.current) * 0.15;
    const pulseAlpha = 0.85 + Math.sin(gemPulseRef.current) * 0.15;

    // Draw collectibles
    const collectibleSprite = sprites.collectible;
    if (collectibleSprite && state.collectibles.length > 0) {
      state.collectibles.forEach(collectible => {
        let gemAlpha = AMBIENT_LIGHT;
        if (monsterView) {
          gemAlpha = 1;
        } else {
          const inLightCone = isInLightCone(collectible.x, collectible.y, state.playerPos, lightAngle);
          const dx = collectible.x - state.playerPos.x;
          const dy = collectible.y - state.playerPos.y;
          const distance = Math.sqrt(dx * dx + dy * dy);
          const distanceFactor = Math.max(0, 1 - distance / LIGHT_RADIUS);
          if (inLightCone && distance <= LIGHT_RADIUS) {
            gemAlpha = Math.min(1, AMBIENT_LIGHT + distanceFactor * FLASHLIGHT_BRIGHTNESS);
          }
        }
        
        ctx.save();
        ctx.globalAlpha = pulseAlpha * 0.3 * gemAlpha;
        ctx.shadowColor = 'rgba(220, 38, 38, 0.9)';
        ctx.shadowBlur = 20;
        
        const baseGemSize = TILE_SIZE * 0.85;
        const gemSize = baseGemSize * pulseScale;
        const offsetX = collectible.x - gemSize / 2;
        const offsetY = collectible.y - gemSize / 2;
        
        ctx.drawImage(collectibleSprite, offsetX, offsetY, gemSize, gemSize);
        ctx.restore();
        
        ctx.save();
        ctx.globalAlpha = gemAlpha;
        ctx.shadowColor = 'rgba(220, 38, 38, 0.5)';
        ctx.shadowBlur = 10;
        ctx.drawImage(collectibleSprite, offsetX, offsetY, gemSize, gemSize);
        ctx.restore();
      });
    }

    // Draw player - sprite shifted upward by PLAYER_SPRITE_VISUAL_OFFSET_Y.
    // In the monster view the prisoner only materializes inside the
    // detection radius, fading in as the distance closes.
    let playerAlpha = 1.0;
    if (monsterView) {
      const pdx = state.playerPos.x - state.monsterPos.x;
      const pdy = state.playerPos.y - state.monsterPos.y;
      const pDist = Math.sqrt(pdx * pdx + pdy * pdy);
      playerAlpha = pDist > MONSTER_DETECTION_RADIUS
        ? 0
        : 0.35 + 0.65 * (1 - pDist / MONSTER_DETECTION_RADIUS);
    }
    if (playerAlpha > 0) {
      ctx.globalAlpha = playerAlpha;
      const playerSrcX = state.playerFrame * PLAYER_SPRITE_WIDTH;
      const playerSrcY = state.playerDirection * PLAYER_SPRITE_HEIGHT;
      const playerDrawX = state.playerPos.x - PLAYER_RENDER_WIDTH / 2;
      const playerDrawY = state.playerPos.y - PLAYER_RENDER_HEIGHT / 2 + PLAYER_SPRITE_VISUAL_OFFSET_Y;

      ctx.drawImage(
        sprites.player,
        playerSrcX, playerSrcY, PLAYER_SPRITE_WIDTH, PLAYER_SPRITE_HEIGHT,
        playerDrawX, playerDrawY,
        PLAYER_RENDER_WIDTH, PLAYER_RENDER_HEIGHT
      );
    }

    // Draw monster - sprite shifted upward by MONSTER_SPRITE_VISUAL_OFFSET_Y
    let monsterAlpha = AMBIENT_LIGHT;
    if (monsterView) {
      monsterAlpha = 1;
    } else {
      const monsterInLight = isInLightCone(state.monsterPos.x, state.monsterPos.y, state.playerPos, lightAngle);
      const monsterDx = state.monsterPos.x - state.playerPos.x;
      const monsterDy = state.monsterPos.y - state.playerPos.y;
      const monsterDistance = Math.sqrt(monsterDx * monsterDx + monsterDy * monsterDy);
      const monsterDistanceFactor = Math.max(0, 1 - monsterDistance / LIGHT_RADIUS);

      if (monsterInLight && monsterDistance <= LIGHT_RADIUS) {
        monsterAlpha = Math.min(1, AMBIENT_LIGHT + monsterDistanceFactor * FLASHLIGHT_BRIGHTNESS);
      }
    }

    ctx.globalAlpha = monsterAlpha;
    const monsterSrcX = state.monsterFrame * MONSTER_SPRITE_WIDTH;
    const monsterSrcY = state.monsterDirection * MONSTER_SPRITE_HEIGHT;
    const monsterDrawX = state.monsterPos.x - MONSTER_RENDER_WIDTH / 2;
    const monsterDrawY = state.monsterPos.y - MONSTER_RENDER_HEIGHT / 2 + MONSTER_SPRITE_VISUAL_OFFSET_Y;
    
    ctx.drawImage(
      sprites.monster,
      monsterSrcX, monsterSrcY, MONSTER_SPRITE_WIDTH, MONSTER_SPRITE_HEIGHT,
      monsterDrawX, monsterDrawY, 
      MONSTER_RENDER_WIDTH, MONSTER_RENDER_HEIGHT
    );
    ctx.globalAlpha = 1.0;

    // Add flashlight overlay (the prisoner's view only)
    if (!monsterView) {
      ctx.globalCompositeOperation = 'lighter';

      const gradient = ctx.createRadialGradient(
        state.playerPos.x, state.playerPos.y, 0,
        state.playerPos.x, state.playerPos.y, LIGHT_RADIUS
      );

      const maxBrightness = FLASHLIGHT_BRIGHTNESS * 0.3;
      gradient.addColorStop(0, `rgba(255, 255, 255, ${maxBrightness})`);
      gradient.addColorStop(0.6, `rgba(255, 255, 255, ${maxBrightness * 0.8})`);
      gradient.addColorStop(0.9, `rgba(255, 255, 255, ${maxBrightness * 0.2})`);
      gradient.addColorStop(1, `rgba(255, 255, 255, 0)`);

      ctx.save();
      ctx.beginPath();
      ctx.arc(state.playerPos.x, state.playerPos.y, LIGHT_RADIUS,
              lightAngle - LIGHT_CONE_ANGLE / 2,
              lightAngle + LIGHT_CONE_ANGLE / 2);
      ctx.lineTo(state.playerPos.x, state.playerPos.y);
      ctx.closePath();
      ctx.fillStyle = gradient;
      ctx.fill();
      ctx.restore();

      ctx.globalCompositeOperation = 'source-over';
    }
  }, [sprites, isInLightCone]);

  // Game loop
  const gameLoop = useCallback((timestamp: number) => {
    updateGame(timestamp);
    render();

    if (gameStateRef.current.gameStatus === 'playing') {
      animationFrameRef.current = requestAnimationFrame(gameLoop);
    }
  }, [updateGame, render]);

  const pauseGame = useCallback(() => {
    if (gameStateRef.current.gameStatus !== 'playing') return;
    if (animationFrameRef.current !== undefined) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    gameStateRef.current.gameStatus = 'paused';
    setGameState({ ...gameStateRef.current });
  }, []);

  const resumeGame = useCallback(() => {
    if (gameStateRef.current.gameStatus !== 'paused') return;
    gameStateRef.current.gameStatus = 'playing';
    setGameState({ ...gameStateRef.current });
    // Zeroed timing refs make the first resumed frame a dt=0 init frame,
    // so the pause gap cannot teleport the monster.
    lastAnimationTimeRef.current = 0;
    lastFrameTimeRef.current = 0;
    lastMonsterPathUpdateRef.current = 0;
    keysHeldRef.current.clear();
    animationFrameRef.current = requestAnimationFrame(gameLoop);
  }, [gameLoop]);

  // Start game. 'fresh' opens a new playthrough (and a new on-chain run
  // for signed-in players); 'continue' descends into the next maze with
  // the same run and gem total.
  const startGame = useCallback((mode: 'fresh' | 'continue' = 'fresh') => {
    // Stop victory audio if it's playing
    if (victoryAudioRef.current && !victoryAudioRef.current.paused) {
      victoryAudioRef.current.pause();
      victoryAudioRef.current.currentTime = 0;
    }

    if (mode === 'fresh') {
      runGemsRef.current = 0;
      setRunGems(0);
      setLevelNum(1);
      setLastRunResult(null);
      const a = authRef.current;
      if (a.signedIn && a.session) {
        startRun(a.session.name);
      }
    } else {
      setLevelNum((n) => n + 1);
    }

    // Generate new maze
    const newMaze = generateMaze(MAZE_WIDTH, MAZE_HEIGHT);
    const spawnPositions = findSpawnPositions(newMaze);
    const playerTile = {
      x: Math.floor(spawnPositions.playerPos.x / TILE_SIZE),
      y: Math.floor(spawnPositions.playerPos.y / TILE_SIZE)
    };
    const monsterTile = {
      x: Math.floor(spawnPositions.monsterPos.x / TILE_SIZE),
      y: Math.floor(spawnPositions.monsterPos.y / TILE_SIZE)
    };
    const newGems = placeGems(newMaze, playerTile, monsterTile);
    
    gameStateRef.current = {
      playerPos: spawnPositions.playerPos,
      monsterPos: spawnPositions.monsterPos,
      collectibles: newGems,
      gameStatus: 'playing',
      playerDirection: 0,
      monsterDirection: 0,
      playerFrame: 0,
      monsterFrame: 0,
      monsterAnimationIndex: 0,
      mazeLayout: newMaze
    };
    setGameState({ ...gameStateRef.current });
    lastAnimationTimeRef.current = 0;
    lastFrameTimeRef.current = 0;
    gemPulseRef.current = 0;
    monsterPathRef.current = [];
    victoryAudioPlayedRef.current = false;
    jumpscareAudioPlayedRef.current = false;
    lastMonsterPathUpdateRef.current = 0;
    keysHeldRef.current.clear();
    joystickTouchIdRef.current = null;
    
    // Clear any pending jumpscare timeout
    if (jumpscareTimeoutRef.current) {
      clearTimeout(jumpscareTimeoutRef.current);
      jumpscareTimeoutRef.current = null;
    }
    
    // Reset movement state for player
    movementStateRef.current = {
      isMoving: false,
      targetBlockCenter: null,
      startBlockCenter: null,
      direction: null
    };
    
    // Reset movement state for monster
    monsterMovementStateRef.current = {
      isMoving: false,
      targetBlockCenter: null,
      startBlockCenter: null,
      direction: null
    };
    
    // Reset joystick state
    const resetJoystick = {
      active: false,
      knobX: 0,
      knobY: 0,
      direction: null
    };
    joystickStateRef.current = resetJoystick;
    setJoystickState(resetJoystick);
    
    if (animationFrameRef.current !== undefined) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    animationFrameRef.current = requestAnimationFrame(gameLoop);
    
    // Trigger scale update after maze generation
    setTimeout(() => updateCanvasScale(), 50);
  }, [gameLoop, updateCanvasScale]);

  // Reset game
  const resetGame = useCallback(() => {
    // Multiplayer: leaving is a real departure — tell the room so the
    // other player finds out instead of chasing a ghost.
    const session = mpRef.current;
    if (session) {
      setActiveRoom(null);
      void leaveRoom(session.roomId).catch(() => {});
      mpRef.current = null;
      setMp(null);
      setMpOverlay(null);
      setMpOpponentLeft(false);
      setMpRematchOffered(false);
      setMpLobbyRoom(null);
      if (mpDescendTimerRef.current) {
        clearTimeout(mpDescendTimerRef.current);
        mpDescendTimerRef.current = null;
      }
    }
    // Walking away ends any live run without recording a score
    // (die_run has already cleared the run id if the player died).
    abandonRun();
    if (animationFrameRef.current !== undefined) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    
    // Clear any pending jumpscare timeout
    if (jumpscareTimeoutRef.current) {
      clearTimeout(jumpscareTimeoutRef.current);
      jumpscareTimeoutRef.current = null;
    }
    
    // Stop victory audio if it's playing
    if (victoryAudioRef.current && !victoryAudioRef.current.paused) {
      victoryAudioRef.current.pause();
      victoryAudioRef.current.currentTime = 0;
    }
    
    gameStateRef.current.gameStatus = 'menu';
    setGameState({ ...gameStateRef.current });
    monsterPathRef.current = [];
    victoryAudioPlayedRef.current = false;
    jumpscareAudioPlayedRef.current = false;
    keysHeldRef.current.clear();
    joystickTouchIdRef.current = null;
    
    // Reset movement state for player
    movementStateRef.current = {
      isMoving: false,
      targetBlockCenter: null,
      startBlockCenter: null,
      direction: null
    };
    
    // Reset movement state for monster
    monsterMovementStateRef.current = {
      isMoving: false,
      targetBlockCenter: null,
      startBlockCenter: null,
      direction: null
    };
    
    // Reset joystick state
    const resetJoystick = {
      active: false,
      knobX: 0,
      knobY: 0,
      direction: null
    };
    joystickStateRef.current = resetJoystick;
    setJoystickState(resetJoystick);
  }, []);

  // ─── Multiplayer session lifecycle ─────────────────────────────────

  // Called by the lobby when both players' polls see phase 'playing'.
  const startMpGame = useCallback((session: MpSession) => {
    setMpLobbyOpen(false);
    setMpLobbyRoom({ roomId: session.roomId, seat: session.isHost ? 'host' : 'guest' });
    setMpOpponentLeft(false);
    setMpRematchOffered(false);
    setLastRunResult(null);
    mpLocalRef.current = { lvl: 1, st: 'intro', gm: 0, ev: 0 };
    mpRemoteRef.current = { path: [], step: null, dir: 0, moving: false, lastSeq: -1, lastT: 0, catchup: 1, report: null };
    mpPostTRef.current = 0;
    runGemsRef.current = 0;
    setRunGems(0);
    setLevelNum(1);
    mpRef.current = session;
    setMp(session);
    buildMpLevel(session, 1);

    if (victoryAudioRef.current && !victoryAudioRef.current.paused) {
      victoryAudioRef.current.pause();
      victoryAudioRef.current.currentTime = 0;
    }
    victoryAudioPlayedRef.current = false;
    jumpscareAudioPlayedRef.current = false;
    if (jumpscareTimeoutRef.current) {
      clearTimeout(jumpscareTimeoutRef.current);
      jumpscareTimeoutRef.current = null;
    }
    joystickTouchIdRef.current = null;
    const resetJoystick = { active: false, knobX: 0, knobY: 0, direction: null };
    joystickStateRef.current = resetJoystick;
    setJoystickState(resetJoystick);

    // Role reveal: both clients hold for 3 seconds, then move at once.
    // (Each side starts its hold when its poll sees the match begin, so
    // the skew between them is at most one lobby poll cycle.)
    setMpOverlay('intro');
    mpFreezeUntilRef.current = performance.now() + MP_INTRO_MS;
    setTimeout(() => {
      if (mpRef.current !== session) return; // superseded — ignore
      setMpOverlay(null);
      const l = mpLocalRef.current;
      l.st = 'play';
      l.ev += 1;
      mpPostNowRef.current();
    }, MP_INTRO_MS);

    if (animationFrameRef.current !== undefined) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    animationFrameRef.current = requestAnimationFrame(gameLoop);
    setTimeout(() => updateCanvasScale(), 50);
  }, [buildMpLevel, gameLoop, updateCanvasScale]);

  // After a round ends, pull the room back to the lobby for a rematch
  // and return to the lobby screen (same room, same seats).
  const mpReturnToLobby = useCallback(() => {
    const session = mpRef.current;
    if (!session) return;
    // Traps harmlessly if the other side already reset the room.
    void backToLobby(session.roomId).catch(() => {});
    if (mpDescendTimerRef.current) {
      clearTimeout(mpDescendTimerRef.current);
      mpDescendTimerRef.current = null;
    }
    if (animationFrameRef.current !== undefined) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    mpRef.current = null;
    setMp(null);
    setMpOverlay(null);
    setMpOpponentLeft(false);
    setMpRematchOffered(false);
    gameStateRef.current.gameStatus = 'menu';
    setGameState({ ...gameStateRef.current });
    keysHeldRef.current.clear();
    setMpLobbyOpen(true); // mpLobbyRoom is set — the lobby reopens seated
  }, []);

  // Network loops: poll the opponent's channel, post our own, heartbeat.
  useEffect(() => {
    if (!mp) return;
    mpRef.current = mp;
    setActiveRoom(mp.roomId);
    const oppGone = createPresenceTracker(mp.isHost ? 'guest' : 'host');
    let cancelled = false;

    const buildState = (): NetState => {
      const state = gameStateRef.current;
      const l = mpLocalRef.current;
      const isMonster = mp.role === 'monster';
      const pos = isMonster ? state.monsterPos : state.playerPos;
      const ms = isMonster ? monsterMovementStateRef.current : movementStateRef.current;
      return {
        x: Math.round(pos.x),
        y: Math.round(pos.y),
        d: isMonster ? state.monsterDirection : state.playerDirection,
        m: ms.isMoving,
        tx: ms.targetBlockCenter ? Math.round(ms.targetBlockCenter.x) : null,
        ty: ms.targetBlockCenter ? Math.round(ms.targetBlockCenter.y) : null,
        lvl: l.lvl,
        st: l.st,
        gm: l.gm,
        ev: l.ev,
        t: ++mpPostTRef.current,
      };
    };

    // Fold the opponent's post into our world.
    const applyOpp = (o: NetState) => {
      const session = mpRef.current;
      if (!session) return;
      const state = gameStateRef.current;
      const l = mpLocalRef.current;
      const r = mpRemoteRef.current;

      // Fire-and-forget posts can finalize out of order — never let an
      // older post overwrite a newer one.
      if (typeof o.t === 'number') {
        if (o.t <= r.lastT) return;
        r.lastT = o.t;
      }

      // Position channel — only meaningful while we share a depth.
      if (o.lvl === l.lvl && (o.st === 'play' || o.st === 'intro')) {
        const pos = session.role === 'prisoner' ? state.monsterPos : state.playerPos;
        const dx = o.x - pos.x;
        const dy = o.y - pos.y;
        const err = Math.sqrt(dx * dx + dy * dy);
        // Reports are ~1-2s stale. When the ghost is already tracking the
        // reported heading, being "off" usually means it is correctly
        // AHEAD of the stale report — give it slack instead of yanking it
        // backward onto old ground (that read as stutter-stepping).
        const sameHeading = o.m && r.moving && o.d === r.dir;
        r.dir = o.d;
        r.moving = o.m;
        r.report = { x: o.x, y: o.y };
        const target = o.tx !== null && o.ty !== null ? { x: o.tx, y: o.ty } : null;
        if (err > MP_SNAP_DISTANCE) {
          // Hopelessly behind — teleport and resume from the report.
          const c = snapToBlockCenter(o.x, o.y);
          pos.x = c.x;
          pos.y = c.y;
          r.step = null;
          r.path = target ? [target] : [];
          r.catchup = 1;
        } else if (err > TILE_SIZE * (sameHeading ? 2.5 : 0.75)) {
          // Catch-up: BFS to the reported block, then its stated target.
          // Path from where the ghost will LAND (its in-progress step),
          // not from mid-air — a mid-move origin makes the first node
          // non-adjacent and the ghost would glide a diagonal.
          const path = findPathToPlayer(r.step ?? pos, { x: o.x, y: o.y }, state.mazeLayout);
          if (target) path.push(target);
          r.path = path;
          r.catchup = MP_CATCHUP_FACTOR;
        } else if (!o.m) {
          // The player stopped: settle the ghost on their exact resting
          // tile. A small miss (fresh fast-path frames, or extrapolation
          // barely past the report) walked back as a BFS path reads as a
          // visible step backward — snap it instead.
          const rest = snapToBlockCenter(o.x, o.y);
          const at = snapToBlockCenter(pos.x, pos.y);
          if (err <= TILE_SIZE * 1.25 || (at.x === rest.x && at.y === rest.y)) {
            pos.x = rest.x;
            pos.y = rest.y;
            r.step = null;
            r.path = [];
          } else {
            r.path = findPathToPlayer(r.step ?? pos, rest, state.mazeLayout);
            r.catchup = MP_CATCHUP_FACTOR;
          }
        } else {
          // Moving and close: adopt the sender's target only if it is
          // still in front of the ghost — walking back to a tile the
          // extrapolation already crossed is the stutter we're avoiding.
          // Tracking this closely is NOT "behind": native speed, or the
          // ghost outruns the real player and every stop snaps backward.
          const aheadOf = target
            ? (target.x - pos.x) * DIR_DX[o.d] + (target.y - pos.y) * DIR_DY[o.d] > 0
            : false;
          r.path = target && aheadOf ? [target] : [];
          r.catchup = 1;
        }
      }

      // Event channel — the prisoner referees; only the monster applies.
      if (session.role === 'monster') {
        if (o.lvl === l.lvl && o.gm !== l.gm) {
          l.gm = o.gm;
          const all = mpGemsAllRef.current;
          state.collectibles = all.filter((_, i) => (o.gm & (1 << i)) === 0);
          runGemsRef.current = (l.lvl - 1) * NUM_GEMS + popcount(o.gm);
          setRunGems(runGemsRef.current);
          if (state.collectibles.length > 0) playCollectionSound();
        }
        if (o.st === 'caught' && state.gameStatus === 'playing') {
          state.gameStatus = 'jumpscare';
          setGameState({ ...state });
        }
        // l.lvl only advances at rebuild, so guard against re-triggering
        // while the descend hold is already running.
        if (o.lvl > l.lvl && !mpDescendTimerRef.current) {
          beginDescend(o.lvl, false);
        }
      }
    };

    // ─── Fast transports: WebRTC (p2p) over the RT lane (relay) ──────
    // The lane is the boundary's ephemeral WebSocket relay — it carries
    // gameplay frames the moment both players are connected, and doubles
    // as the WebRTC signaling channel. When the DataChannel opens, p2p
    // takes over as the primary; the chain post drops to a slow heartbeat
    // either way and remains the transport of last resort.

    let lastLocalSig: { type: RTCSdpType; sdp: string } | null = null;

    const updateLink = () => {
      mpFastRef.current = p2p.open() || lane.open();
      setMpLink(p2p.open() ? 'p2p' : lane.open() ? 'relay' : 'chain');
    };

    // Ship my SDP on every carrier that exists: the lane when the gateway
    // has one (instant), and the chain room as the universal fallback —
    // one consensus write, and it only happens during match start.
    const shipSignal = () => {
      if (!lastLocalSig) return;
      lane.send(JSON.stringify({ sig: lastLocalSig }));
      void postSignal(mp.roomId, JSON.stringify(lastLocalSig)).catch(() => {});
    };

    const p2p = createP2P({
      isOfferer: mp.isHost,
      sendSignal: (sig) => {
        lastLocalSig = sig;
        shipSignal();
      },
      onMessage: (text) => {
        try {
          applyOpp(JSON.parse(text) as NetState);
        } catch {
          /* malformed frame — drop */
        }
      },
      onOpen: updateLink,
      onClose: updateLink,
    });

    // Until the DataChannel opens, re-ship the local SDP every few
    // seconds — covers lost lane frames, chain submits dropped by a sick
    // validator, and the opponent joining either carrier late. The
    // receiver's feedSignal is idempotent.
    const sigIv = setInterval(() => {
      if (!p2p.open()) shipSignal();
    }, 3000);

    const lane = createRtChannel({
      room: mp.roomId,
      peer: getSender(),
      onFrame: (text) => {
        if (text.startsWith('{"sig"')) {
          try {
            const s = JSON.parse(text) as { sig: { type: RTCSdpType; sdp: string } };
            p2p.feedSignal(s.sig);
          } catch {
            /* malformed signal — drop */
          }
          return;
        }
        try {
          applyOpp(JSON.parse(text) as NetState);
        } catch {
          /* malformed frame — drop */
        }
      },
      onPeers: (n, kind) => {
        // A (re)join means the other side is now listening on the lane —
        // re-ship the local SDP so lane reconnects converge fast.
        if (n >= 2 && kind === 'join') shipSignal();
        updateLink();
      },
      onOpen: updateLink,
      onClose: updateLink,
    });

    // Fast pump: ~15Hz over the best open fast path. Skip-if-unchanged
    // (with a 500ms keepalive) so an idle player doesn't spray frames.
    let lastFastSent = '';
    let lastFastAt = 0;
    const fastSend = () => {
      if (!p2p.open() && !lane.open()) return;
      const s = buildState();
      // Compare without the always-changing post counter.
      const comparable = JSON.stringify({ ...s, t: 0 });
      const now = Date.now();
      if (comparable === lastFastSent && now - lastFastAt < 500) return;
      lastFastSent = comparable;
      lastFastAt = now;
      const json = JSON.stringify(s);
      if (!p2p.send(json)) lane.send(json);
    };

    // Chain post: every tick with no fast path, every Nth as a heartbeat
    // (state convergence + room lastTouch) while one is up.
    let chainTick = 0;
    const post = () => {
      chainTick += 1;
      const fastUp = p2p.open() || lane.open();
      if (fastUp && chainTick % MP_CHAIN_IDLE_TICKS !== 0) return;
      postNet(mp.roomId, buildState());
    };

    // Events (caught / gem / descend): blast on every transport at once —
    // the receiver is idempotent and t-gated, the chain copy is durable.
    mpPostNowRef.current = () => {
      const s = buildState();
      const json = JSON.stringify(s);
      p2p.send(json);
      lane.send(json);
      postNet(mp.roomId, s);
    };

    let pollBusy = false;
    const poll = async () => {
      // Never stack polls — over a slow link a backlog of stale status
      // reads is worse than a skipped tick.
      if (pollBusy) return;
      pollBusy = true;
      try {
        const s = await roomStatus(mp.roomId);
        if (cancelled) return;
        if (s.phase === 'dead' || s.phase === 'gone' || oppGone(s)) {
          mpFreezeUntilRef.current = Number.MAX_SAFE_INTEGER;
          setMpOpponentLeft(true);
          return;
        }
        if (s.phase === 'lobby') {
          // The other side pulled the room back for a rematch.
          mpFreezeUntilRef.current = Number.MAX_SAFE_INTEGER;
          setMpRematchOffered(true);
          return;
        }
        const oppState = mp.isHost ? s.guestState : s.hostState;
        const oppSeq = (mp.isHost ? s.guestSeq : s.hostSeq) ?? 0;
        if (oppState && oppSeq > mpRemoteRef.current.lastSeq) {
          mpRemoteRef.current.lastSeq = oppSeq;
          applyOpp(oppState);
        }
        // Chain-carried WebRTC signaling (fallback when the gateway has
        // no RT lane). feedSignal is idempotent and type-filtered.
        const oppSig = mp.isHost ? s.guestSig : s.hostSig;
        if (oppSig && !p2p.open()) {
          try {
            p2p.feedSignal(JSON.parse(oppSig) as { type: RTCSdpType; sdp: string });
          } catch {
            /* malformed signal — ignore */
          }
        }
      } catch {
        /* transient poll failure — keep trying */
      } finally {
        pollBusy = false;
      }
    };

    void poll();
    post();
    const pollIv = setInterval(() => void poll(), MP_POLL_MS);
    const postIv = setInterval(post, MP_POST_MS);
    const fastIv = setInterval(fastSend, MP_FAST_SEND_MS);
    const pingIv = setInterval(() => void pingRoom(mp.roomId).catch(() => {}), PING_MS);
    return () => {
      cancelled = true;
      mpPostNowRef.current = () => {};
      clearInterval(pollIv);
      clearInterval(postIv);
      clearInterval(fastIv);
      clearInterval(pingIv);
      clearInterval(sigIv);
      p2p.close();
      lane.close();
      mpFastRef.current = false;
      setMpLink('chain');
    };
  }, [mp, beginDescend, playCollectionSound, findPathToPlayer]);

  // Keyboard event handlers
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();

      if (key === 'escape' || key === 'p') {
        // No pausing in multiplayer — you cannot pause the other player.
        if (mpRef.current) return;
        if (gameStateRef.current.gameStatus === 'playing') {
          e.preventDefault();
          pauseGame();
        } else if (gameStateRef.current.gameStatus === 'paused') {
          e.preventDefault();
          resumeGame();
        }
        return;
      }

      if (gameStateRef.current.gameStatus !== 'playing') return;

      if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'w', 'a', 's', 'd'].includes(key)) {
        e.preventDefault();
        keysHeldRef.current.add(e.key);
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      keysHeldRef.current.delete(e.key);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      if (animationFrameRef.current !== undefined) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [pauseGame, resumeGame]);

  // Update game state ref when state changes
  useEffect(() => {
    gameStateRef.current = gameState;
  }, [gameState]);

  // Show loading screen
  if (!assetsLoaded) {
    return (
      <div className="flex flex-col items-center justify-center w-full h-full">
        <Card className="bg-card/80 backdrop-blur-sm border-2 border-horror-red/30 max-w-sm w-11/12">
          <CardContent className="p-6 text-center space-y-4">
            {assetError ? (
              <>
                <Skull className="w-12 h-12 mx-auto text-horror-red" />
                <p className="text-destructive font-semibold">{assetError}</p>
                <Button onClick={() => window.location.reload()} variant="outline">
                  Reload Page
                </Button>
              </>
            ) : (
              <>
                <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-horror-red mx-auto"></div>
                <p className="text-muted-foreground">Loading game assets...</p>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    );
  }

  const totalGems = NUM_GEMS;
  const collectedGems = totalGems - gameState.collectibles.length;
  // Lobby display name: username, else the Memphis display name, else a
  // stable per-browser guest tag (guests are welcome — honor games).
  const mpPlayerName = username || auth.displayName || `Soul-${getSender().slice(0, 4).toUpperCase()}`;

  return (
    <div 
      ref={containerRef}
      className={`
        ${isFullscreen 
          ? 'fixed inset-0 z-50 flex flex-col horror-bg' 
          : 'flex flex-col items-center w-full h-full'
        }
        transition-all duration-300 overflow-hidden
      `}
    >
      {/* Portrait Mode Warning - visible only on mobile in portrait orientation */}
      {isPortrait && (
        <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/95 backdrop-blur-md">
          <Card className="bg-card/95 backdrop-blur-sm border-2 border-horror-red shadow-horror max-w-sm w-11/12 mx-4">
            <CardHeader className="text-center pb-3">
              <div className="flex justify-center mb-4">
                <RotateCw className="w-16 h-16 text-horror-red animate-pulse" />
              </div>
              <CardTitle className="text-xl horror-text">
                Rotate Your Device
              </CardTitle>
            </CardHeader>
            <CardContent className="text-center space-y-4">
              <p className="text-sm text-muted-foreground">
                For the best horror experience, please rotate your device to landscape mode
              </p>
              <div className="flex justify-center">
                <div className="border-2 border-horror-red/50 rounded-lg p-3 inline-block">
                  <div className="flex items-center gap-2 text-horror-red">
                    <div className="w-12 h-8 border-2 border-current rounded"></div>
                    <RotateCw className="w-5 h-5" />
                    <div className="w-8 h-12 border-2 border-current rounded"></div>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Control buttons - always visible in top right corner with highest z-index */}
      <div className="absolute top-2 right-2 md:top-4 md:right-4 z-[100] flex gap-2">
        {(gameState.gameStatus === 'playing' || gameState.gameStatus === 'paused') && !mp && (
          <Button
            onClick={gameState.gameStatus === 'playing' ? pauseGame : resumeGame}
            variant="outline"
            size="icon"
            className="bg-card/95 backdrop-blur-sm border-2 border-horror-red/50 hover:bg-card hover:border-horror-red hover:shadow-horror h-10 w-10 md:h-12 md:w-12 shadow-lg transition-all duration-200"
            title={gameState.gameStatus === 'playing' ? 'Pause (Esc / P)' : 'Resume (Esc / P)'}
          >
            {gameState.gameStatus === 'playing'
              ? <Pause className="w-5 h-5 md:w-6 md:h-6 text-horror-red" />
              : <Play className="w-5 h-5 md:w-6 md:h-6 text-horror-red" />}
          </Button>
        )}
        {gameState.gameStatus !== 'menu' && (
          <Button
            onClick={resetGame}
            variant="outline"
            size="icon"
            className="bg-card/95 backdrop-blur-sm border-2 border-horror-red/50 hover:bg-card hover:border-horror-red hover:shadow-horror h-10 w-10 md:h-12 md:w-12 shadow-lg transition-all duration-200"
            title="Back to Menu"
          >
            <Home className="w-5 h-5 md:w-6 md:h-6 text-horror-red" />
          </Button>
        )}
        <Button
          onClick={toggleMute}
          variant="outline"
          size="icon"
          className="bg-card/95 backdrop-blur-sm border-2 border-horror-red/50 hover:bg-card hover:border-horror-red hover:shadow-horror h-10 w-10 md:h-12 md:w-12 shadow-lg transition-all duration-200"
          title={isMuted ? 'Unmute Audio' : 'Mute Audio'}
        >
          {isMuted ? <VolumeX className="w-5 h-5 md:w-6 md:h-6 text-horror-red" /> : <Volume2 className="w-5 h-5 md:w-6 md:h-6 text-horror-red" />}
        </Button>
        
        <Button
          onClick={toggleFullscreen}
          variant="outline"
          size="icon"
          className="bg-card/95 backdrop-blur-sm border-2 border-horror-red/50 hover:bg-card hover:border-horror-red hover:shadow-horror h-10 w-10 md:h-12 md:w-12 shadow-lg transition-all duration-200"
          title={isFullscreen ? 'Exit Fullscreen (ESC)' : 'Enter Fullscreen Mode'}
        >
          {isFullscreen ? <Minimize2 className="w-5 h-5 md:w-6 md:h-6 text-horror-red" /> : <Maximize2 className="w-5 h-5 md:w-6 md:h-6 text-horror-red" />}
        </Button>
      </div>

      {/* Gem counter - visible only during gameplay at top left corner */}
      {(gameState.gameStatus === 'playing' || gameState.gameStatus === 'paused') && sprites.collectible && (
        <div className="absolute top-2 left-2 md:top-4 md:left-4 z-[100]">
          <div className="bg-black/80 backdrop-blur-sm border-2 border-horror-red/70 rounded-lg px-3 py-1.5 md:px-4 md:py-2 shadow-horror">
            <div className="flex items-center gap-1.5 md:gap-2">
              {Array.from({ length: totalGems }, (_, i) => (
                <img
                  key={i}
                  src={sprites.collectible!.src}
                  alt=""
                  aria-hidden="true"
                  className={`w-5 h-5 md:w-6 md:h-6 transition-all duration-300 ${
                    i < collectedGems
                      ? '[filter:drop-shadow(0_0_6px_oklch(var(--horror-red)/0.9))]'
                      : 'opacity-25 grayscale'
                  }`}
                  style={{ imageRendering: 'pixelated' }}
                />
              ))}
              <span className="ml-2 pl-2 border-l border-horror-red/40 text-white/90 text-xs md:text-sm tracking-wider whitespace-nowrap">
                {runGems} total · depth {levelNum}
                {mp && MP_DEBUG && (
                  <span className={mpLink === 'chain' ? 'text-muted-foreground/70' : 'text-horror-red'}>
                    {' '}· {mpLink}
                  </span>
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* Virtual Joystick - visible only on mobile during gameplay */}
      {isMobile && gameState.gameStatus === 'playing' && (
        <div className="absolute bottom-4 left-4 z-[90]">
          <div
            ref={joystickBaseRef}
            className="relative cursor-pointer select-none"
            style={{
              width: JOYSTICK_BASE_SIZE,
              height: JOYSTICK_BASE_SIZE,
            }}
            onTouchStart={handleJoystickStart}
            onTouchMove={handleJoystickMove}
            onTouchEnd={handleJoystickEnd}
          >
            {/* Joystick Base - circular horror-themed design */}
            <div
              className="absolute inset-0 rounded-full border-4 border-horror-red/60 bg-black/40 backdrop-blur-sm shadow-horror"
              style={{
                boxShadow: '0 0 20px rgba(220, 38, 38, 0.4), inset 0 0 20px rgba(0, 0, 0, 0.6)'
              }}
            />
            
            {/* Joystick Knob - circular horror-themed design */}
            <div
              className="absolute rounded-full border-3 border-horror-red bg-horror-red/80 shadow-lg"
              style={{
                width: JOYSTICK_KNOB_SIZE,
                height: JOYSTICK_KNOB_SIZE,
                left: '50%',
                top: '50%',
                transform: `translate(calc(-50% + ${joystickState.knobX}px), calc(-50% + ${joystickState.knobY}px))`,
                transition: joystickState.active ? 'none' : 'transform 0.2s ease-out',
                boxShadow: '0 0 15px rgba(220, 38, 38, 0.8), inset 0 0 10px rgba(0, 0, 0, 0.5)',
                pointerEvents: 'none'
              }}
            />
          </div>
        </div>
      )}

      {/* Game content wrapper - improved responsive scaling */}
      <div 
        ref={gameWrapperRef}
        className={`
          ${isFullscreen 
            ? 'flex-1 flex flex-col items-center justify-center w-full h-full p-2' 
            : 'flex flex-col items-center justify-center w-full h-full p-2'
          }
        `}
        style={{
          minHeight: 0, // Allow flex child to shrink below content size
          minWidth: 0
        }}
      >
        {/* Game Canvas Container */}
        <div className="flex items-center justify-center flex-shrink-0">
          <Card className="bg-card/80 backdrop-blur-sm border-2 border-horror-red/30">
            <CardContent className="p-1 md:p-2">
              {/* Outer div takes the SCALED size so the card border hugs the
                  maze instead of wrapping the unscaled 1200x624 layout box. */}
              <div
                style={{
                  width: MAZE_WIDTH * TILE_SIZE * canvasScale,
                  height: MAZE_HEIGHT * TILE_SIZE * canvasScale,
                }}
              >
                <div
                  style={{
                    transform: `scale(${canvasScale})`,
                    transformOrigin: 'top left',
                    width: MAZE_WIDTH * TILE_SIZE,
                    height: MAZE_HEIGHT * TILE_SIZE,
                  }}
                >
                  <canvas
                    ref={canvasRef}
                    width={MAZE_WIDTH * TILE_SIZE}
                    height={MAZE_HEIGHT * TILE_SIZE}
                    className="game-canvas border-2 border-border rounded-lg shadow-horror"
                    tabIndex={0}
                  />
                </div>
              </div>
            </CardContent>
          </Card>
        </div>

      </div>

      {/* Pause Screen */}
      {gameState.gameStatus === 'paused' && (
        <div className="fixed inset-0 flex items-center justify-center z-30 p-4 bg-black/70 backdrop-blur-sm">
          <Card className="bg-black/70 border-2 border-horror-red/60 shadow-horror max-w-sm w-full">
            <CardHeader>
              <CardTitle className="font-horror text-center text-3xl md:text-4xl horror-text">Paused</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-center text-xs text-muted-foreground">
                The maze waits. Esc or P resumes.
              </p>
              <div className="flex flex-col items-stretch gap-2">
                <Button
                  onClick={resumeGame}
                  className="bg-horror-red hover:bg-horror-red/85 text-white border-2 border-horror-red/70"
                >
                  <Play className="w-4 h-4 mr-2" />
                  Resume
                </Button>
                <Button onClick={toggleMute} variant="outline">
                  {isMuted ? <VolumeX className="w-4 h-4 mr-2" /> : <Volume2 className="w-4 h-4 mr-2" />}
                  {isMuted ? 'Unmute' : 'Mute'}
                </Button>
                <Button onClick={resetGame} variant="outline">
                  <Home className="w-4 h-4 mr-2" />
                  Back to Menu
                </Button>
              </div>
              <p className="text-center text-[10px] text-muted-foreground/70">
                Leaving ends this run. Nothing is recorded.
              </p>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Level Cleared Screen */}
      {gameState.gameStatus === 'won' && sprites.victoryBackground && (
        <>
          <div
            className="fixed inset-0 z-20"
            style={{
              backgroundImage: `url(${sprites.victoryBackground.src})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat'
            }}
          />
          <div className="fixed inset-0 flex items-center justify-center z-30 p-4">
            <Card className="bg-black/60 backdrop-blur-sm border-2 border-horror-red shadow-horror max-w-sm w-full">
              <CardHeader>
                <CardTitle className="font-horror text-center text-3xl md:text-5xl horror-text">
                  Depth {levelNum} Cleared
                </CardTitle>
              </CardHeader>
              <CardContent className="text-center space-y-3">
                <p className="text-sm md:text-base text-white">
                  {runGems} gems and counting. The next maze is already shifting.
                </p>
                <Button
                  onClick={() => startGame('continue')}
                  size="lg"
                  className="font-horror text-lg bg-horror-red hover:bg-horror-red/85 text-white border-2 border-horror-red/70 shadow-horror"
                >
                  <Play className="w-4 h-4 md:w-5 md:h-5 mr-2" />
                  Go Deeper
                </Button>
              </CardContent>
            </Card>
          </div>
        </>
      )}

      {/* Jumpscare Screen - only billyScare.png background, no popup */}
      {gameState.gameStatus === 'jumpscare' && sprites.loseBackground && (
        <div 
          className="fixed inset-0 z-20"
          style={{
            backgroundImage: `url(${sprites.loseBackground.src})`,
            backgroundSize: '70%',
            backgroundPosition: 'center',
            backgroundRepeat: 'no-repeat',
            backgroundColor: '#000000'
          }}
        />
      )}

      {/* Game Over Screen - appears after jumpscare sequence */}
      {gameState.gameStatus === 'lost' && sprites.loseBackground && (
        <>
          <div 
            className="fixed inset-0 z-20"
            style={{
              backgroundImage: `url(${sprites.loseBackground.src})`,
              backgroundSize: '70%',
              backgroundPosition: 'center',
              backgroundRepeat: 'no-repeat',
              backgroundColor: '#000000'
            }}
          />
          <div className="fixed inset-0 flex items-center justify-center z-30 p-4">
            <Card className="bg-black/60 backdrop-blur-sm border-2 border-horror-red shadow-horror max-w-sm w-full">
              <CardHeader>
                <CardTitle className="font-horror text-center text-3xl md:text-4xl horror-text flex items-center justify-center">
                  <Skull className="w-6 h-6 md:w-8 md:h-8 mr-3" />
                  Game Over
                </CardTitle>
              </CardHeader>
              <CardContent className="text-center space-y-4">
                <p className="text-sm md:text-base text-white">
                  {mp?.role === 'monster'
                    ? 'There never was an escape. The prisoner is yours.'
                    : 'There never was an escape. The maze keeps its gems.'}
                </p>
                <div>
                  <div className="font-horror text-2xl md:text-3xl horror-text">{levelNum}</div>
                  <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">reached depth</div>
                </div>
                <div className="flex justify-center gap-8 md:gap-10">
                  <div>
                    <div className="font-horror text-2xl md:text-3xl horror-text">{runGems}</div>
                    <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">collected gems</div>
                  </div>
                  {auth.signedIn && lastRunResult && (
                    <div>
                      <div className="font-horror text-2xl md:text-3xl horror-text">{lastRunResult.best}</div>
                      <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">personal best</div>
                    </div>
                  )}
                </div>
                <div className="flex justify-center gap-3">
                  {!mp ? (
                    <Button
                      onClick={() => startGame('fresh')}
                      size="lg"
                      className="bg-horror-red hover:bg-horror-red/90 text-white font-bold text-base px-6 py-5 shadow-horror border-2 border-horror-red/70"
                    >
                      <RotateCcw className="w-5 h-5 mr-2" />
                      Retry
                    </Button>
                  ) : !mpOpponentLeft && (
                    <Button
                      onClick={mpReturnToLobby}
                      size="lg"
                      className="bg-horror-red hover:bg-horror-red/90 text-white font-bold text-base px-6 py-5 shadow-horror border-2 border-horror-red/70"
                    >
                      <RotateCcw className="w-5 h-5 mr-2" />
                      {mpRematchOffered ? 'Join rematch' : 'Rematch'}
                    </Button>
                  )}
                  <Button
                    onClick={resetGame}
                    size="lg"
                    variant="outline"
                    className="border-2 border-horror-red/50 text-white font-bold text-base px-6 py-5"
                  >
                    <Home className="w-5 h-5 mr-2" />
                    Home
                  </Button>
                </div>
                {mp && mpOpponentLeft && (
                  <p className="text-[11px] text-muted-foreground">{mp.oppName} has left the maze.</p>
                )}
                {mp && mpRematchOffered && !mpOpponentLeft && (
                  <p className="text-[11px] text-muted-foreground">{mp.oppName} waits in the lobby.</p>
                )}
              </CardContent>
            </Card>
          </div>
        </>
      )}

      {/* Start Game Screen: full-bleed atmospheric scene */}
      {gameState.gameStatus === 'menu' && (
        <div className="fixed inset-0 z-20 overflow-hidden bg-black">
          {sprites.wall && (
            <div
              className="absolute inset-0 opacity-[0.22]"
              style={{
                backgroundImage: `url(${sprites.wall.src})`,
                backgroundSize: '96px 96px',
                imageRendering: 'pixelated'
              }}
            />
          )}
          <div className="absolute inset-0 menu-glow" />
          <div className="absolute inset-0 menu-fog" />
          <div
            aria-hidden="true"
            className="absolute bottom-[8%] right-[5%] menu-monster select-none pointer-events-none"
            style={{
              width: 360,
              height: 360,
              backgroundImage: 'url(assets/son-idle.png)',
              backgroundSize: '1080px 1440px',
              imageRendering: 'pixelated'
            }}
          />
          <div className="absolute inset-0 menu-vignette" />

          <div className="relative z-10 h-full flex flex-col items-center justify-center gap-5 md:gap-7 px-4 text-center overflow-y-auto">
            <div>
              <h2 className="font-horror title-flicker text-5xl md:text-7xl text-horror-red [text-shadow:0_0_30px_oklch(var(--horror-red)/0.7),0_0_80px_oklch(var(--horror-red)/0.35)]">
                Revenge of The Retrieved
              </h2>
              <p className="mt-3 text-[11px] md:text-sm uppercase tracking-[0.35em] text-muted-foreground">
                A top-down horror maze
              </p>
            </div>

            {sprites.collectible && (
              <div className="flex gap-3 md:gap-4">
                {Array.from({ length: 5 }, (_, i) => (
                  <img
                    key={i}
                    src={sprites.collectible!.src}
                    alt=""
                    aria-hidden="true"
                    className="w-7 h-7 md:w-9 md:h-9 gem-float select-none"
                    style={{ imageRendering: 'pixelated', animationDelay: `${i * 0.35}s` }}
                  />
                ))}
              </div>
            )}

            <p className="max-w-md text-xs md:text-sm text-muted-foreground/90 leading-relaxed">
              You killed him, and now you're stuck in this purgatory...
              His domain.
            </p>

            <div className="flex flex-col items-center gap-3">
              <Button
                onClick={() => startGame('fresh')}
                size="lg"
                className="font-horror text-xl md:text-2xl tracking-wider bg-horror-red hover:bg-horror-red/85 text-white px-10 py-7 shadow-horror animate-pulse-horror border-2 border-horror-red/70 rounded-lg"
              >
                <Play className="w-5 h-5 md:w-6 md:h-6 mr-3" />
                Enter the Maze
              </Button>
              <Button
                onClick={() => { setMpLobbyRoom(null); setMpLobbyOpen(true); }}
                size="lg"
                variant="outline"
                className="font-horror text-lg md:text-xl tracking-wider border-2 border-horror-red/60 text-horror-red hover:bg-horror-red/15 px-8 py-5 rounded-lg"
              >
                <Users className="w-4 h-4 md:w-5 md:h-5 mr-3" />
                Multiplayer
              </Button>
            </div>

            {stats && (
              <div className="flex gap-6 md:gap-10 text-center">
                <div>
                  <div className="font-horror text-2xl md:text-3xl horror-text">{stats.runs}</div>
                  <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">souls entered</div>
                </div>
                <div>
                  <div className="font-horror text-2xl md:text-3xl text-foreground/90">{stats.escapes}</div>
                  <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">escaped</div>
                </div>
                <div>
                  <div className="font-horror text-2xl md:text-3xl monster-glow">{stats.captures}</div>
                  <div className="text-[10px] md:text-xs uppercase tracking-[0.2em] text-muted-foreground">taken</div>
                </div>
              </div>
            )}

            <div className="flex flex-col md:flex-row gap-3 w-full max-w-2xl items-stretch justify-center">
              {/* Identity panel */}
              <div className="flex-1 max-w-sm mx-auto md:mx-0 bg-black/60 border border-horror-red/30 rounded-lg p-3 text-left">
                {auth.signedIn ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      Signed in as{' '}
                      <span className="text-horror-red font-semibold">{username || auth.displayName}</span>
                    </p>
                    <div className="flex gap-2">
                      <input
                        value={usernameInput}
                        onChange={(e) => { setUsernameInput(e.target.value); setUsernameStatus(''); }}
                        placeholder="scoreboard username"
                        maxLength={24}
                        className="flex-1 min-w-0 bg-black/60 border border-horror-red/40 rounded px-2 py-1 text-xs text-white placeholder:text-muted-foreground/60 focus:outline-none focus:border-horror-red"
                      />
                      <Button
                        onClick={() => void submitUsername()}
                        size="sm"
                        variant="outline"
                        disabled={!usernameInput.trim() || usernameInput.trim() === username || usernameStatus === 'saving'}
                        className="border-horror-red/50 text-xs"
                      >
                        {usernameStatus === 'saving' ? 'saving' : 'Save'}
                      </Button>
                    </div>
                    {usernameStatus && usernameStatus !== 'saving' && (
                      <p className={`text-[10px] ${usernameStatus === 'saved' ? 'text-muted-foreground' : 'text-horror-red'}`}>
                        {usernameStatus === 'saved' ? 'username saved' : usernameStatus}
                      </p>
                    )}
                    <button
                      onClick={() => void auth.signOut()}
                      disabled={auth.busy}
                      className="flex items-center gap-1 text-[10px] text-muted-foreground/70 hover:text-horror-red transition-colors"
                    >
                      <LogOut className="w-3 h-3" />
                      sign out
                    </button>
                  </div>
                ) : auth.pendingCreate && auth.createPhrase ? (
                  // The recovery phrase comes FIRST: no identity exists until it
                  // is written down. Memphis refuses a one-factor identity, so a
                  // new one is this device's passkey AND these words.
                  <div className="space-y-2">
                    <p className="text-xs text-white font-semibold">First: your recovery phrase</p>
                    <p className="text-[11px] text-muted-foreground">
                      Write these 12 words down and keep them somewhere safe. They are one of the keys to{' '}
                      <span className="text-horror-red font-semibold">{auth.pendingCreate}</span>, and the only one
                      that does not live on a device. Memphis cannot show them to you again.
                    </p>
                    <ol className="grid grid-cols-3 gap-x-3 gap-y-1 list-decimal list-inside bg-black/60 border border-horror-red/30 rounded p-2 font-mono text-[11px] text-white">
                      {auth.createPhrase.split(/\s+/).map((w, i) => (
                        <li key={i}>{w}</li>
                      ))}
                    </ol>
                    <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={wroteItDown}
                        onChange={(e) => setWroteItDown(e.target.checked)}
                        disabled={auth.busy}
                      />
                      I have written the phrase down
                    </label>
                    <div className="flex gap-2">
                      <Button
                        onClick={() => void auth.finishCreate()}
                        size="sm"
                        disabled={auth.busy || !wroteItDown}
                        className="bg-horror-red hover:bg-horror-red/85 text-white text-xs"
                      >
                        {auth.busy ? 'waiting for passkey' : 'Continue — create my passkey'}
                      </Button>
                      <Button onClick={auth.cancelCreate} size="sm" variant="outline" disabled={auth.busy} className="text-xs">
                        Cancel
                      </Button>
                    </div>
                    {auth.busy && auth.progress && <p className="text-[10px] text-muted-foreground">{auth.progress}</p>}
                    {auth.error && <p className="text-[10px] text-horror-red">{auth.error}</p>}
                  </div>
                ) : auth.pendingCreate ? (
                  <div className="space-y-2">
                    <p className="text-xs text-muted-foreground">
                      No identity exists for{' '}
                      <span className="text-horror-red font-semibold">{auth.pendingCreate}</span> yet.
                    </p>
                    <div className="flex gap-2">
                      <Button
                        onClick={() => void auth.confirmCreate()}
                        size="sm"
                        disabled={auth.busy}
                        className="bg-horror-red hover:bg-horror-red/85 text-white text-xs"
                      >
                        Create it
                      </Button>
                      <Button onClick={auth.cancelCreate} size="sm" variant="outline" disabled={auth.busy} className="text-xs">
                        Different name
                      </Button>
                    </div>
                    {auth.error && <p className="text-[10px] text-horror-red">{auth.error}</p>}
                    <p className="text-[10px] text-muted-foreground/80">
                      A new identity has two keys: a passkey on this device, and a 12-word recovery phrase you write
                      down — shown next, before anything is created.
                    </p>
                  </div>
                ) : usePhrase ? (
                  <form
                    className="space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const n = signInName.trim();
                      if (!n || phraseInput.trim().split(/\s+/).length !== 12) return;
                      const full = n.endsWith('.thebes') ? n : `${n}.thebes`;
                      void auth
                        .signInWithPhrase(full, phraseInput)
                        .then(() => {
                          setPhraseInput('');
                          setUsePhrase(false);
                        })
                        .catch(() => {});
                    }}
                  >
                    <p className="text-xs text-muted-foreground">
                      Sign in with your recovery phrase — for a device without your passkey. Anyone holding these
                      words can sign in as you; type them only on a device you trust.
                    </p>
                    <input
                      value={signInName}
                      onChange={(e) => setSignInName(e.target.value)}
                      placeholder="yourname.thebes"
                      aria-label="Memphis name"
                      autoComplete="username"
                      className="flex-1 min-w-0 bg-black/60 border border-horror-red/40 rounded px-2 py-1 text-xs text-white placeholder:text-muted-foreground/60 focus:outline-none focus:border-horror-red w-full"
                    />
                    <textarea
                      value={phraseInput}
                      onChange={(e) => setPhraseInput(e.target.value)}
                      placeholder="the 12 words, in order"
                      aria-label="Recovery phrase"
                      rows={3}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      className="flex-1 min-w-0 bg-black/60 border border-horror-red/40 rounded px-2 py-1 text-xs text-white placeholder:text-muted-foreground/60 focus:outline-none focus:border-horror-red w-full font-mono"
                    />
                    <div className="flex gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        disabled={auth.busy || !signInName.trim() || phraseInput.trim().split(/\s+/).length !== 12}
                        className="bg-horror-red hover:bg-horror-red/85 text-white text-xs"
                      >
                        {auth.busy ? 'signing in' : 'Sign in'}
                      </Button>
                      <Button
                        type="button"
                        onClick={() => {
                          setPhraseInput('');
                          setUsePhrase(false);
                        }}
                        size="sm"
                        variant="outline"
                        disabled={auth.busy}
                        className="text-xs"
                      >
                        Back to passkey
                      </Button>
                    </div>
                    {auth.busy && auth.progress && <p className="text-[10px] text-muted-foreground">{auth.progress}</p>}
                    {auth.error && <p className="text-[10px] text-horror-red">{auth.error}</p>}
                  </form>
                ) : (
                  <form
                    className="space-y-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const n = signInName.trim();
                      if (!n) return;
                      const full = n.endsWith('.thebes') ? n : `${n}.thebes`;
                      void auth.signIn(full).catch(() => {});
                    }}
                  >
                    <p className="text-xs text-muted-foreground">
                      Sign in to enter the tally and the scoreboard. Anonymous souls play unrecorded.
                    </p>
                    <div className="flex gap-2">
                      <input
                        value={signInName}
                        onChange={(e) => setSignInName(e.target.value)}
                        placeholder="yourname.thebes"
                        aria-label="Memphis name"
                        autoComplete="username webauthn"
                        className="flex-1 min-w-0 bg-black/60 border border-horror-red/40 rounded px-2 py-1 text-xs text-white placeholder:text-muted-foreground/60 focus:outline-none focus:border-horror-red"
                      />
                      <Button
                        type="submit"
                        size="sm"
                        disabled={auth.busy || !signInName.trim()}
                        className="bg-horror-red hover:bg-horror-red/85 text-white text-xs whitespace-nowrap"
                      >
                        {auth.busy ? 'checking' : 'Passkey sign-in'}
                      </Button>
                    </div>
                    {auth.error && <p className="text-[10px] text-horror-red">{auth.error}</p>}
                    <button
                      type="button"
                      onClick={() => setUsePhrase(true)}
                      disabled={auth.busy}
                      className="text-[10px] text-muted-foreground/70 hover:text-horror-red transition-colors"
                    >
                      Lost your device? Sign in with your recovery phrase
                    </button>
                  </form>
                )}
              </div>

              {/* Scoreboard panel */}
              <div className="flex-1 max-w-sm mx-auto md:mx-0 bg-black/60 border border-horror-red/30 rounded-lg p-3 text-left">
                <p className="flex items-center gap-1.5 text-xs uppercase tracking-[0.2em] text-muted-foreground mb-2">
                  <Trophy className="w-3.5 h-3.5 text-horror-red" />
                  Most gems in one run
                </p>
                {highScores.length === 0 ? (
                  <p className="text-[11px] text-muted-foreground/60">
                    No one has survived long enough to be remembered.
                  </p>
                ) : (
                  <ol className="space-y-0.5">
                    {highScores.map((entry, i) => (
                      <li key={`${entry.name}-${i}`} className="flex justify-between text-[11px] md:text-xs">
                        <span className="text-white/85 truncate mr-2">
                          <span className="text-muted-foreground/70 mr-1.5">{i + 1}.</span>
                          {entry.name}
                        </span>
                        <span className="horror-text font-semibold">{entry.score}</span>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </div>

            <p className="text-[10px] md:text-xs text-muted-foreground/60">
              {isMobile
                ? 'Drag the joystick to move · best in landscape'
                : 'WASD or arrow keys to move · Esc or P pauses'}
            </p>
          </div>
        </div>
      )}

      {/* Multiplayer lobby */}
      {mpLobbyOpen && gameState.gameStatus === 'menu' && (
        <LobbyScreen
          playerName={mpPlayerName}
          initialRoom={mpLobbyRoom}
          onEnterGame={startMpGame}
          onClose={() => { setMpLobbyOpen(false); setMpLobbyRoom(null); }}
        />
      )}

      {/* Multiplayer: role reveal — 3 seconds for both, then the chase */}
      {mp && mpOverlay === 'intro' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/80 mp-intro pointer-events-none">
          <div className="text-center px-4">
            <h2 className={`font-horror text-4xl md:text-6xl ${mp.role === 'monster' ? 'monster-glow' : 'horror-text'}`}>
              You are the {mp.role === 'monster' ? 'monster' : 'prisoner'}.
            </h2>
            <p className="mt-3 text-sm md:text-base text-muted-foreground">
              {mp.role === 'monster'
                ? 'He is here somewhere. Hunt him down.'
                : 'Take the gems. Go deeper. Do not be found.'}
            </p>
          </div>
        </div>
      )}

      {/* Multiplayer: between depths */}
      {mp && mpOverlay === 'descend' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/85 pointer-events-none">
          <div className="text-center px-4">
            <h2 className="font-horror text-4xl md:text-6xl horror-text">Depth {levelNum}</h2>
            <p className="mt-3 text-sm md:text-base text-muted-foreground">
              {mp.role === 'monster'
                ? 'He slipped deeper. Follow.'
                : 'The gems are taken. The maze pulls you deeper.'}
            </p>
          </div>
        </div>
      )}

      {/* Multiplayer: the other player left or bailed to the lobby mid-game */}
      {mp && (mpOpponentLeft || mpRematchOffered) && gameState.gameStatus === 'playing' && (
        <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/85 p-4">
          <Card className="bg-black/70 border-2 border-horror-red/60 shadow-horror max-w-sm w-full">
            <CardContent className="p-6 text-center space-y-4">
              <p className="text-sm md:text-base text-white">
                {mpOpponentLeft
                  ? `${mp.oppName} has left the maze.`
                  : `${mp.oppName} returned to the lobby.`}
              </p>
              <div className="flex justify-center gap-3">
                {!mpOpponentLeft && (
                  <Button onClick={mpReturnToLobby} className="bg-horror-red hover:bg-horror-red/85 text-white">
                    Go to lobby
                  </Button>
                )}
                <Button onClick={resetGame} variant="outline" className="border-horror-red/50">
                  <Home className="w-4 h-4 mr-2" />
                  Home
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
