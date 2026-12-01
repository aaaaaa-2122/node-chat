'use strict';

/**
 * 账号注册 —— 让 agent 自己挑一个名字，把它在服务端建出来。
 *
 * 服务端有两种注册语义，这里靠「先 auth 试探」自动分流，调用方不用选模式：
 *   1) 局域网版（agent-cooperation）：auth 时账号不存在就自动注册 → 一次 auth 就完事
 *   2) 1.1.0（email-login）：auth 回「用户不存在，请先注册」→ 走 register + 邮箱验证码
 *
 * 为什么用「试 auth」而不是查版本：协议里 auth_err 只带 message 不带 code，
 * 没有可靠的版本握手；而 auth 的三种结果（成功 / 不存在 / 待验证）刚好覆盖全部分支。
 */

const fs = require('fs');
const path = require('path');
const ChatConn = require('./conn');

/** 与服务端 protocol.js 的 USERNAME_RE 对齐 */
const USERNAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5.\-]{1,24}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_RE = /^\d{6}$/;

/** 服务端 register_err / verify_err 的细分码 → 人话 */
const SERVER_ERR_TEXT = {
  bad_format: '用户名或密码格式不正确',
  bad_email: '邮箱格式不正确',
  user_exists: '用户名已被占用，换一个',
  email_exists: '这个邮箱已经注册过别的账号',
  rate_limited: '请求太频繁，等一会儿再试',
  mail_failed: '验证码邮件发送失败（服务端 SMTP 没配好）',
  no_user: '账号不存在，先注册',
  no_code: '还没有验证码，先注册获取',
  expired: '验证码已过期，用 --resend 重发',
  too_many_attempts: '尝试次数过多，用 --resend 重发',
  wrong_code: '验证码错误',
  already_verified: '账号已经验证过了，直接连就行',
};

class RegisterError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.name = 'RegisterError';
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

/** 一次性连接：与守护进程共用同一份指纹记录（注册时密码也是明文送的，要防冒充） */
function connFor(cfg, user, pass) {
  return new ChatConn({
    host: cfg.host,
    port: cfg.port,
    user: user,
    pass: pass,
    secure: cfg.secure,
    pinFile: path.join(cfg.dataDir, 'known-servers.json'),
  });
}

function mapServerErr(e, fallback, user) {
  const reason = e.reason || '';
  const text = SERVER_ERR_TEXT[reason];
  return new RegisterError(reason || e.code || 'failed', text || e.message || fallback, { user: user });
}

/**
 * 注册 / 确认账号。
 * 返回的 action 说明走到了哪一步：
 *   auth         直接登录成功（自动注册模式下即已可用）
 *   registered   已受理注册，等邮箱验证码
 *   awaiting_code 账号早先已注册，等验证码
 *   verified     验证码通过，账号可用
 *   resent       验证码已重发
 */
async function registerAccount(cfg, opts) {
  opts = opts || {};
  const user = String(opts.user || '').trim();
  if (!user) throw new RegisterError('bad_name', '缺少用户名');
  if (!USERNAME_RE.test(user)) {
    throw new RegisterError('bad_name', '用户名不合法：1-24 位，字母/数字/下划线/中文，可含 . 和 -');
  }
  const pass = opts.pass === undefined ? String(cfg.pass || '') : String(opts.pass);
  const email = String(opts.email || '').trim();
  const code = String(opts.code || '').trim();
  const resend = !!opts.resend;

  const out = await run(cfg, { user, pass, email, code, resend });
  return Object.assign({ user, pass }, out);
}

async function run(cfg, { user, pass, email, code, resend }) {
  // ---- 第一步：试 auth。局域网版会在这里顺手把账号建好
  const c1 = connFor(cfg, user, pass);
  let authErr = null;
  try {
    const info = await c1.connect();
    if (info && info.user) return { action: 'auth', verified: true, rooms: info.rooms || [] };
    // 防御：老服务端把 auth_err 带 id 回，可能被当成功 resolve
    authErr = new RegisterError('auth_failed', (info && info.message) || '认证失败');
  } catch (e) {
    authErr = e;
  } finally {
    c1.close();
  }

  const msg = String(authErr.message || '');
  const reason = authErr.reason || '';

  // ---- 账号已建但没验证：只差验证码
  if (reason === 'not_verified' || /尚未通过邮箱验证/.test(msg)) {
    if (resend) return resendCode(cfg, user);
    if (!code) return { action: 'awaiting_code', needVerify: true, email: email || null };
    return verifyEmail(cfg, user, code);
  }

  // ---- 账号不存在：1.1.0 要 register + 邮箱验证
  if (/不存在|请先注册/.test(msg)) {
    if (resend) throw new RegisterError('no_user', '账号「' + user + '」还没注册，没有验证码可重发', { user });
    return doRegister(cfg, { user, pass, email, code });
  }

  // ---- 名字被占
  if (/密码错误/.test(msg)) {
    throw new RegisterError('name_taken', '账号「' + user + '」已存在，但密码对不上。换个名字，或用 --pass 带上原密码', { user });
  }
  if (/该账号无需密码/.test(msg)) {
    throw new RegisterError('name_taken', '账号「' + user + '」是无密码账号，只能用空口令。去掉 --pass 再试', { user });
  }
  // 1.1.0 服务端只接受加密连接，明文握手会被直接掐断，表现为「连接已断开」
  if (!cfg.secure && /连接已断开|ECONNRESET|socket hang up/i.test(msg)) {
    throw new RegisterError(
      'need_secure',
      '连接被服务端关闭。该服务端可能只接受加密连接：把 config.json 里的 secure 改成 true 再试',
      { user }
    );
  }
  throw new RegisterError(authErr.code || 'auth_failed', msg || '认证失败', { user });
}

async function doRegister(cfg, { user, pass, email, code }) {
  if (!email) {
    throw new RegisterError('email_required', '这个服务端要求邮箱验证注册：带上 --email <邮箱> 再来一次', {
      user,
      needVerify: true,
    });
  }
  if (!EMAIL_RE.test(email)) throw new RegisterError('bad_email', '邮箱格式不正确：' + email, { user });

  const c = connFor(cfg, user, pass);
  let d;
  try {
    await c.connectNoAuth();
    d = await c.request(
      'register',
      { username: user, password: pass, email: email },
      { expectType: 'register_ok', errorTypes: { register_err: 'register_failed' }, timeoutMs: 25000 }
    );
  } catch (e) {
    throw mapServerErr(e, '注册失败', user);
  } finally {
    c.close();
  }

  if (!code) {
    return {
      action: 'registered',
      email: email,
      needVerify: !!d.needVerify,
      devMode: !!d.devMode,
    };
  }
  return verifyEmail(cfg, user, code);
}

async function verifyEmail(cfg, user, code) {
  if (!CODE_RE.test(code)) throw new RegisterError('bad_code', '验证码应为 6 位数字，收到：' + code, { user });

  const c = connFor(cfg, user, '');
  let d;
  try {
    await c.connectNoAuth();
    // 验证通过后服务端直接回 auth_ok（顺手把会话登进去），不是 verify_ok
    d = await c.request(
      'verify_email',
      { username: user, code: code },
      { expectType: 'auth_ok', errorTypes: { verify_err: 'verify_failed' }, timeoutMs: 20000 }
    );
  } catch (e) {
    throw mapServerErr(e, '验证失败', user);
  } finally {
    c.close();
  }
  return { action: 'verified', verified: true, rooms: (d && d.rooms) || [] };
}

async function resendCode(cfg, user) {
  const c = connFor(cfg, user, '');
  try {
    await c.connectNoAuth();
    await c.request(
      'resend_code',
      { username: user },
      { expectType: 'verify_ok', errorTypes: { verify_err: 'resend_failed' }, timeoutMs: 20000 }
    );
  } catch (e) {
    throw mapServerErr(e, '重发验证码失败', user);
  } finally {
    c.close();
  }
  return { action: 'resent', needVerify: true };
}

/**
 * 把账号写回配置文件，后续 `node src/agentbus.js status` / 守护进程直接用它。
 * 空密码时顺手补上 allowEmptyPass，否则守护进程启动会拒绝。
 */
function persistCredentials(cfgPath, { user, pass }) {
  const abs = path.resolve(cfgPath);
  const cfg = JSON.parse(fs.readFileSync(abs, 'utf8'));
  cfg.user = user;
  if (pass !== undefined) cfg.pass = pass;
  if (!cfg.pass) cfg.allowEmptyPass = true;
  fs.writeFileSync(abs, JSON.stringify(cfg, null, 2) + '\n');
  return abs;
}

module.exports = { registerAccount, persistCredentials, RegisterError, USERNAME_RE };
