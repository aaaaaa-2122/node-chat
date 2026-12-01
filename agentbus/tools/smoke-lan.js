'use strict';

/**
 * 局域网冒烟测试 —— 不依赖守护进程，只验证「服务端侧」这条链路：
 *   服务端可达 → 明文认证通过（免密账号）→ 进群 → 发一条 @ 本账号 的消息。
 *
 * 它用一个临时账号（smokeXXXX）发消息，测完就退出，不会在数据里留下正式账号。
 * 守护进程有没有收到，用 `node src/agentbus.js pending` 或 `status` 确认。
 *
 *   node tools/smoke-lan.js [--config config.json]
 */

const fs = require('fs');
const path = require('path');
const ChatConn = require('../src/conn');

function pickConfigPath() {
  const i = process.argv.indexOf('--config');
  if (i >= 0 && process.argv[i + 1]) return path.resolve(process.argv[i + 1]);
  return path.join(__dirname, '..', 'config.json');
}

function fail(msg) {
  console.error('[x] ' + msg);
  process.exit(1);
}

async function main() {
  const cfgPath = pickConfigPath();
  if (!fs.existsSync(cfgPath)) fail('找不到配置：' + cfgPath);

  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const host = cfg.host;
  const port = cfg.port || 9099;
  const room = (cfg.rooms && cfg.rooms[0]) || '大厅';
  const target = cfg.user;

  if (!target) fail('配置里没有 user');

  const smokeUser = 'smoke' + Math.random().toString(36).slice(2, 8);
  console.log('目标    : ' + host + ':' + port + '  房间「' + room + '」  唤醒对象 @' + target);
  console.log('临时账号: ' + smokeUser + '（免密）');

  const conn = new ChatConn({ host: host, port: port, user: smokeUser, pass: '', secure: false });

  try {
    const t0 = Date.now();
    await conn.connect();
    console.log('[1/3] 连接 + 认证 OK（' + (Date.now() - t0) + 'ms，明文）');

    await conn.request('join', { room: room }, { expectType: 'join_ok', timeoutMs: 8000 });
    console.log('[2/3] 已进群「' + room + '」');

    const text = '@' + target + ' 冒烟测试 ' + new Date().toISOString();
    await conn.request('group', { room: room, text: text }, { expectType: 'ack', timeoutMs: 10000 });
    console.log('[3/3] 已发出：' + text);
  } catch (e) {
    conn.close();
    fail('失败：' + e.message);
  }

  conn.close();
  console.log('');
  console.log('服务端侧链路正常。接下来确认守护进程收到了：');
  console.log('  node src/agentbus.js status     # 看 connected 是否为 true');
  console.log('  node src/agentbus.js pending    # 应该能看到刚才那条 @ 消息');
}

main().catch((e) => fail(e.message));
