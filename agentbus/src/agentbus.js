'use strict';

/**
 * agentbus —— agent 用来操作信箱的命令行。
 *
 * 它自己不连服务端，全部请求转给守护进程；所以永远只有一个连接、一个账号。
 *
 *   status              守护进程与连接状态
 *   pending             所有未处理的消息
 *   ack <id...>         标记已读（不回复时用）
 *   reply <id> <文本>   回复并标记完成
 *   send --room <群> <文本>
 *   send --to <用户> <文本>
 *   register <名字>     agent 自己挑名字注册账号（不需要守护进程在跑）
 */

const path = require('path');
const { loadConfig } = require('./daemon');
const { call } = require('./local');
const { registerAccount, persistCredentials } = require('./register');

const USAGE = [
  '用法：',
  '  node src/agentbus.js status',
  '  node src/agentbus.js pending',
  '  node src/agentbus.js ack <id> [id...]',
  '  node src/agentbus.js reply <id> <文本>',
  '  node src/agentbus.js send --room <群> <文本>',
  '  node src/agentbus.js send --to <用户> <文本>',
  '  node src/agentbus.js register <名字> [--pass <密码>] [--email <邮箱>] [--code <验证码>] [--resend]',
  '',
  '选项：--config <路径>   默认 ../config.json',
  '      --pass <密码>     register 用：留空则用 config 里的 pass',
  '      --email <邮箱>    register 用：1.1.0 服务端要求邮箱验证',
  '      --code <验证码>   register 用：填上邮箱收到的 6 位验证码即完成注册',
  '      --resend          register 用：重发验证码',
].join('\n');

function fail(msg, code) {
  process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  process.exit(code || 1);
}

/** 带结构化字段的失败输出（code / needVerify 让调用方知道下一步做什么） */
function failObj(obj, code) {
  process.stdout.write(JSON.stringify(obj) + '\n');
  process.exit(code || 1);
}

async function main() {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf('--config');
  const cfgPath = ci >= 0 ? argv[ci + 1] : path.join(__dirname, '..', 'config.json');
  const rest = argv.filter((a, i) => !(a === '--config' || (ci >= 0 && i === ci + 1)));

  const cmd = rest[0];
  if (!cmd || cmd === '--help' || cmd === '-h') {
    process.stderr.write(USAGE + '\n');
    process.exit(cmd ? 0 : 2);
  }

  // register 时账号名来自命令行，config 里还没写 user 属于正常情况
  const cfg = loadConfig(cfgPath, { requireUser: cmd !== 'register', requirePass: cmd !== 'register' });

  try {
    if (cmd === 'status') {
      const d = await call(cfg, 'GET', '/status');
      return done(d);
    }

    if (cmd === 'pending') {
      const d = await call(cfg, 'GET', '/pending');
      return done(d);
    }

    if (cmd === 'ack') {
      const ids = rest.slice(1);
      if (!ids.length) return fail('缺少消息 id');
      const d = await call(cfg, 'POST', '/ack', { ids: ids });
      return done(d);
    }

    if (cmd === 'reply') {
      const id = rest[1];
      const text = rest.slice(2).join(' ');
      if (!id || !text) return fail('用法：reply <id> <文本>');
      const d = await call(cfg, 'POST', '/reply', { id: id, text: text }, 30000);
      return done(d);
    }

    if (cmd === 'send') {
      let room = null;
      let to = null;
      const words = [];
      for (let i = 1; i < rest.length; i++) {
        if (rest[i] === '--room') room = rest[++i];
        else if (rest[i] === '--to') to = rest[++i];
        else words.push(rest[i]);
      }
      const text = words.join(' ');
      if ((!room && !to) || !text) return fail('用法：send --room <群> <文本> 或 send --to <用户> <文本>');
      const d = await call(cfg, 'POST', '/send', { room: room, to: to, text: text }, 30000);
      return done(d);
    }

    if (cmd === 'register') {
      const o = { user: null, pass: undefined, email: '', code: '', resend: false };
      for (let i = 1; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--pass') o.pass = rest[++i];
        else if (a === '--email') o.email = rest[++i];
        else if (a === '--code') o.code = rest[++i];
        else if (a === '--resend') o.resend = true;
        else if (!o.user) o.user = a;
        else return fail('多余参数：' + a, 2);
      }
      if (!o.user) {
        return fail('用法：register <名字> [--pass <密码>] [--email <邮箱>] [--code <验证码>] [--resend]', 2);
      }

      // 一条连接只能对应一个账号：守护进程还占着就别注册，否则新账号永远登不上
      try {
        const st = await call(cfg, 'GET', '/status');
        return fail('守护进程正在运行（当前账号 ' + (st && st.user) + '），先停掉再注册', 1);
      } catch (e) {
        if (e.code !== 'no_daemon') throw e;
      }

      const r = await registerAccount(cfg, o);
      const savedTo = persistCredentials(cfgPath, { user: r.user, pass: r.pass });
      return done(Object.assign(r, { savedTo: savedTo }));
    }

    return fail('未知命令：' + cmd + '\n' + USAGE, 2);
  } catch (e) {
    if (e.code === 'no_daemon') return fail(e.message + '（先启动：node src/daemon.js）', 1);
    if (e.name === 'RegisterError') {
      return failObj(
        { ok: false, error: e.message, code: e.code, needVerify: !!e.needVerify, user: e.user },
        1
      );
    }
    return fail(e.message, 1);
  }
}

function done(obj) {
  process.stdout.write(
    JSON.stringify(obj && obj.ok === false ? obj : Object.assign({ ok: true }, obj)) + '\n'
  );
  process.exit(0);
}

main();
