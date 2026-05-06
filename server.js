const WebSocket = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const WORLD_FILE = path.join(__dirname, 'world.json');
const SAVE_INTERVAL = 10000; // сохранять мир каждые 10 сек

// ─── Размер мира ───────────────────────────────────────────
const W = 120, H = 80;

// Типы тайлов
const T = {
  SKY: 0, DIRT: 1, STONE: 2, ORE: 3,
  DIAMOND: 4, BEDROCK: 5, TUNNEL: 6
};

// ─── Генерация мира ────────────────────────────────────────
function generateWorld() {
  const tiles = new Array(W * H).fill(0);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (y < 4)        { tiles[i] = T.SKY; }
      else if (y === H-1) { tiles[i] = T.BEDROCK; }
      else if (y < 10)  { tiles[i] = T.DIRT; }
      else if (y < 30) {
        const r = Math.random();
        tiles[i] = r < 0.05 ? T.ORE : T.STONE;
      } else if (y < 60) {
        const r = Math.random();
        tiles[i] = r < 0.007 ? T.DIAMOND : r < 0.07 ? T.ORE : T.STONE;
      } else {
        const r = Math.random();
        tiles[i] = r < 0.015 ? T.DIAMOND : r < 0.04 ? T.ORE : T.BEDROCK;
      }
    }
  }
  return tiles;
}

// ─── Загрузка / сохранение мира ───────────────────────────
function loadWorld() {
  try {
    if (fs.existsSync(WORLD_FILE)) {
      const data = JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8'));
      if (data.tiles && data.tiles.length === W * H) {
        console.log('[world] загружен с диска');
        return data.tiles;
      }
    }
  } catch (e) { console.error('[world] ошибка загрузки:', e.message); }
  console.log('[world] генерируем новый мир');
  return generateWorld();
}

function saveWorld() {
  try {
    fs.writeFileSync(WORLD_FILE, JSON.stringify({ tiles: world, w: W, h: H }));
  } catch (e) { console.error('[world] ошибка сохранения:', e.message); }
}

let world = loadWorld();
setInterval(saveWorld, SAVE_INTERVAL);

// ─── Игроки ────────────────────────────────────────────────
const players = new Map(); // id → { ws, x, y, color, name, ore, diamonds }
let nextId = 1;

const COLORS = ['#FF6B35','#4ECDC4','#FFE66D','#A8E6CF','#FF8B94','#C3B1E1','#FDDB92','#96CEB4'];

function getSpawnX() { return Math.floor(W / 2) + Math.floor(Math.random() * 10) - 5; }

function tile(x, y) { return world[y * W + x]; }
function setTile(x, y, t) { world[y * W + x] = t; }
function inBounds(x, y) { return x >= 0 && x < W && y >= 0 && y < H; }
function isPassable(x, y) {
  if (!inBounds(x, y)) return false;
  const t = tile(x, y);
  return t === T.SKY || t === T.TUNNEL;
}

// ─── Рассылка сообщений ───────────────────────────────────
function broadcast(data, excludeId = null) {
  const msg = JSON.stringify(data);
  for (const [id, p] of players) {
    if (id !== excludeId && p.ws.readyState === WebSocket.OPEN) {
      p.ws.send(msg);
    }
  }
}

function sendTo(id, data) {
  const p = players.get(id);
  if (p && p.ws.readyState === WebSocket.OPEN) {
    p.ws.send(JSON.stringify(data));
  }
}

function getPlayersList() {
  const list = {};
  for (const [id, p] of players) {
    list[id] = { id, x: p.x, y: p.y, color: p.color, name: p.name };
  }
  return list;
}

// ─── HTTP сервер (раздаём клиент) ─────────────────────────
const server = http.createServer((req, res) => {
  const clientFile = path.join(__dirname, '../client/index.html');
  if (req.url === '/' || req.url === '/index.html') {
    try {
      const html = fs.readFileSync(clientFile, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch(e) {
      res.writeHead(404); res.end('client/index.html not found');
    }
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

// ─── WebSocket ─────────────────────────────────────────────
const wss = new WebSocket.Server({ server });

wss.on('connection', (ws) => {
  const id = String(nextId++);
  const color = COLORS[(nextId - 2) % COLORS.length];
  const spawnX = getSpawnX();
  const player = { ws, id, x: spawnX, y: 2, color, name: 'Robot_' + id, ore: 0, diamonds: 0 };
  players.set(id, player);

  console.log(`[+] игрок ${id} подключился. Онлайн: ${players.size}`);

  // Отправляем новому игроку: его id, весь мир, всех игроков
  ws.send(JSON.stringify({
    type: 'init',
    id,
    color,
    name: player.name,
    world: { tiles: world, w: W, h: H },
    players: getPlayersList()
  }));

  // Всем остальным сообщаем о новом игроке
  broadcast({ type: 'player_join', player: { id, x: player.x, y: player.y, color, name: player.name } }, id);

  // ─── Обработка сообщений от игрока ──────────────────────
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'move') {
      const { dx, dy } = msg;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) return; // защита
      if (dx !== 0 && dy !== 0) return; // только по одной оси
      const nx = player.x + dx, ny = player.y + dy;
      if (!inBounds(nx, ny)) return;

      const t = tile(nx, ny);
      if (t === T.BEDROCK) return; // нельзя пробурить

      let drilled = null;
      let reward = null;

      if (!isPassable(nx, ny)) {
        // Бурим блок
        if (t === T.DIAMOND) { player.diamonds++; reward = { type: 'diamond', x: nx, y: ny }; }
        else if (t === T.ORE) { player.ore++; reward = { type: 'ore', x: nx, y: ny }; }
        setTile(nx, ny, T.TUNNEL);
        drilled = { x: nx, y: ny, tile: T.TUNNEL };
      }

      player.x = nx;
      player.y = ny;

      // Гравитация: опускаем пока под ногами пусто
      while (player.y + 1 < H && isPassable(player.x, player.y + 1)) {
        player.y++;
      }

      // Рассылаем обновление
      const update = {
        type: 'update',
        player: { id, x: player.x, y: player.y }
      };
      if (drilled) update.drilled = drilled;
      if (reward) update.reward = reward;

      // Отправляем всем (включая самого игрока)
      const msg2 = JSON.stringify(update);
      for (const [, p] of players) {
        if (p.ws.readyState === WebSocket.OPEN) p.ws.send(msg2);
      }

      // Отправляем игроку его статистику
      sendTo(id, { type: 'stats', ore: player.ore, diamonds: player.diamonds });
    }
  });

  ws.on('close', () => {
    players.delete(id);
    broadcast({ type: 'player_leave', id });
    console.log(`[-] игрок ${id} отключился. Онлайн: ${players.size}`);
  });

  ws.on('error', (e) => { console.error(`[!] ошибка игрока ${id}:`, e.message); });
});

server.listen(PORT, () => {
  console.log(`DrillBot сервер запущен на порту ${PORT}`);
});

process.on('SIGINT', () => { saveWorld(); console.log('мир сохранён, выход'); process.exit(); });
process.on('SIGTERM', () => { saveWorld(); process.exit(); });
