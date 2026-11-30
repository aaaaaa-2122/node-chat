'use strict';

/**
 * 轻量聊天 agent —— 三个能力（复用仓库内 agentbus/mailer，作为 node-chat 的插件模块）：
 *   1. watch  — 挂 watchdog 监听所有群聊（收到 @ 唤醒）
 *   2. speak  — 按预设人格 + 群聊上下文，调 LLM 生成回复并发到群里
 *   3. mail   — 用与邮箱验证码相同的 SMTP 配置，发邮件给指定用户
 * 验证码由服务端 mailer 直接发送，不经过本 agent。
 *
 * CLI:
 *   node src/index.js                       # 默认 = watch
 *   node src/index.js watch                 # 监听所有群聊
 *   node src/index.js speak "问题"         # 单次发言（调试）
 *   node src/index.js mail a@b.com "主题" "正文"
 */
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const ChatConn = require('../../agentbus/src/conn');
const llm = require('./llm');
const mailer = require('./mailer');

function loadConfig() {
  const p = process.env.AGENT_CONFIG || path.join(__dirname, '..', 'config.json');
  const example = path.join(__dirname, '..', 'config.example.json');
  const file = fs.existsSync(p) ? p : example;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function textOf(data) {
  return (data && (data.text || (data.message && data.message.text))) || '';
}

class ChatAgent extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.conn = null;
    this.context = []; // 最近群聊上下文（全局，跨所有群）
    this.rooms = new Set(); // 已加入/发现的房间
    this.room = (cfg.chat.rooms || ['大厅'])[0];
    this.me = cfg.chat.user;
    // 人设：优先从文件读（完整角色卡），没有文件才退回配置里的 persona 字符串
    const pf = cfg.llm && cfg.llm.personaFile;
    if (pf) {
      const fp = path.isAbsolute(pf) ? pf : path.join(__dirname, '..', pf);
      try {
        this.persona = fs.readFileSync(fp, 'utf8');
      } catch (e) {
        console.warn('[agent] 人设文件读取失败，改用配置 persona:', e.message);
        this.persona = (cfg.llm && cfg.llm.persona) || '';
      }
    } else {
      this.persona = (cfg.llm && cfg.llm.persona) || '';
    }
    }

  /** 能力 1 的基础：连接聊天（复用加密 NDJSON 连接层） */
  async connect() {
    const c = this.cfg.chat;
    this.conn = new ChatConn({
      host: c.host, port: c.port, user: c.user, pass: c.pass,
      secure: c.secure !== false,
      pinFile: path.join(__dirname, '..', 'data', 'pin.json'),
    });
    this.conn.on('message', (data, type) => this._onMessage(data, type));
    this.conn.on('close', () => this.emit('close'));
    await this.conn.connect();
    // 默认监听所有群聊：向服务端拉取全部房间并逐个加入
    let rooms = (c.rooms || []).slice();
    if (this.cfg.wake && this.cfg.wake.allRooms) {
      try {
        const r = await this.conn.request('rooms', {}, { timeout: 8000 });
        const names = (r && r.rooms) || [];
        rooms = names.map((x) => (typeof x === 'string' ? x : x && x.name)).filter(Boolean);
        console.log('[agent] 发现房间:', rooms.join(', ') || '(无)');
      } catch (e) {
        console.warn('[agent] 拉取房间失败，用配置房间:', e.message);
      }
    }
    for (const r of rooms) {
      if (!r) continue;
      if (this.rooms.has(r)) continue;
      try { this.conn.send('join', { room: r }); this.rooms.add(r); } catch (e) { }
    }
    // 兜底：若一个房间都没进，至少进默认房间
    if (this.rooms.size === 0 && this.room) {
      try { this.conn.send('join', { room: this.room }); this.rooms.add(this.room); } catch (e) { }
    }
    return this;
  }

  _onMessage(data, type) {
    const from = data.from;
    const text = textOf(data);
    const room = data.room || this.room;
    if (!text) return;
    const w = this.cfg.wake || {};
    // 记录上下文（所有群都记；非自己发的；单条截断）
    if (from !== this.me) {
      const maxLen = w.messageMaxChars || 600;
      const line = from + '@' + room + ': ' + (text.length > maxLen ? text.slice(0, maxLen) + '…' : text);
      this.context.push(line);
      this._compressContext();
    }
    // 收到 @ 自己 → 唤醒（所有群监听）
    const mentioned = text.includes('@' + this.me);
    if (mentioned && from !== this.me) {
      this.emit('wake', { from, room, text });
    }
  }

  /** 上下文压缩/裁剪：双重上限（条数 + 总字符），防止人设+上下文撑爆 token */
  _compressContext() {
    const w = this.cfg.wake || {};
    const maxItems = w.contextLimit || 30;
    const maxChars = w.contextMaxChars || 4000;
    while (this.context.length > maxItems) this.context.shift();
    let total = this.context.reduce((n, s) => n + s.length, 0);
    while (this.context.length && total > maxChars) {
      total -= this.context[0].length;
      this.context.shift();
    }
  }

  /** 当前上下文（再按字符预算裁剪一次，给 speak 用） */
  _contextForPrompt() {
    const w = this.cfg.wake || {};
    const maxChars = w.contextMaxChars || 4000;
    const out = [];
    let total = 0;
    for (let i = this.context.length - 1; i >= 0; i--) {
      const s = this.context[i];
      if (total + s.length > maxChars) break;
      out.unshift(s);
      total += s.length;
    }
    return out;
  }

  /** 能力 2：按人格 + 上下文生成回复并发到群 */
  async speak(question, room) {
    const l = this.cfg.llm || {};
    const answer = await llm.complete(l, {
      persona: this.persona,
      context: this._contextForPrompt(),
      question,
    });
    const target = room || this.room;
    if (!this.conn) throw new Error('未连接');
    const prefix = (this.cfg.wake && this.cfg.wake.replyPrefix) || '';
    this.conn.send('group', { room: target, text: prefix + answer });
    return answer;
  }

  /** 能力 3：用同一 SMTP 配置发邮件给指定用户（验证码不走这里） */
  async mail(to, subject, text) {
    return mailer.sendTo(this.cfg.smtp, { to, subject, text });
  }

  /** 能力 1：挂 watchdog 监听所有群聊，收到 @ 自动生成人格化回复 */
  async watch() {
    if (!this.conn) await this.connect();
    this.on('wake', async ({ from, room, text }) => {
      try {
        await this.speak('（' + from + ' 在群里说）' + text, room);
      } catch (e) {
        console.error('[agent] 发言失败:', e.message);
      }
    });
    return this;
  }

  close() { if (this.conn) this.conn.close(); }
}

module.exports = { ChatAgent, loadConfig };

// ---- CLI ----
if (require.main === module) {
  (async () => {
    const cfg = loadConfig();
    const agent = new ChatAgent(cfg);
    const [cmd, ...args] = process.argv.slice(2);
    const action = cmd || 'watch';
    try {
      if (action === 'mail') {
        const [to, subject, ...rest] = args;
        const r = await agent.mail(to, subject, rest.join(' '));
        console.log('邮件已发送:', JSON.stringify(r));
        agent.close();
      } else if (action === 'speak') {
        await agent.connect();
        const a = await agent.speak(args.join(' '));
        console.log('已发言:', a);
        agent.close();
      } else if (action === 'watch') {
        await agent.watch();
        console.log('agent 已上线监听群聊:', cfg.chat.user + '@' + cfg.chat.host + ':' + cfg.chat.port);
      } else {
        console.error('用法: node src/index.js [watch|speak <文本>|mail <收件人> <主题> <正文>]');
        process.exit(2);
      }
    } catch (e) {
      console.error('✖', e.message);
      process.exit(1);
    }
  })();
}
