// dsh-coordination-bridge
// 老板在协作室说话 → 只唤醒「在跑的核心队」；被点名的人照旧叫醒。
// 关键 API：agent.followup() 开新一轮（真唤醒），agent.inject() 只进上下文不会醒。
import { randomUUID } from 'node:crypto';

let createUserMessage;
try {
  const llm = await import('@deepseek-ai/dsh-llm');
  createUserMessage = llm.createUserMessage;
} catch {
  createUserMessage = undefined;
}

export const name = 'dsh-coordination-bridge';
export const inject = ['agents'];

const DEFAULTS = {
  room: 'http://127.0.0.1:3099',
  pollMs: 30000,
  wakeOnHuman: true,
  wakeOnMention: true,
  deliverBacklog: false,
  maxWakesPerMinute: 4,
  team: [],
  debug: true,
};

function normalizeConfig(raw) {
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  cfg.room = String(cfg.room || DEFAULTS.room).replace(/\/+$/, '');
  cfg.pollMs = Math.max(3000, Number(cfg.pollMs) || DEFAULTS.pollMs);
  cfg.maxWakesPerMinute = Math.max(1, Number(cfg.maxWakesPerMinute) || DEFAULTS.maxWakesPerMinute);
  cfg.team = Array.isArray(cfg.team) ? cfg.team.map(String) : [];
  return cfg;
}

function makeMessage(text) {
  const source = { kind: 'coordination-room' };
  if (typeof createUserMessage === 'function') {
    try {
      return createUserMessage({ content: [{ type: 'text', text }], source });
    } catch {
      /* fall through */
    }
  }
  return { id: randomUUID(), role: 'user', time: Date.now(), content: [{ type: 'text', text }], source };
}

function clip(text, max) {
  const value = String(text ?? '');
  return value.length > max ? value.slice(0, max) + '…' : value;
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  const team = new Set(cfg.team);
  const log = (...args) => {
    if (cfg.debug) console.log('[coordination-bridge-3]', ...args);
  };

  let lastHumanId = null;
  const wokenMentions = new Map();
  let wakeTimes = [];
  let stopped = false;

  async function getJson(path) {
    const response = await fetch(cfg.room + path, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${path}`);
    return response.json();
  }

  function agentList() {
    try {
      return ctx.agents.list();
    } catch (error) {
      log('agents.list failed:', String(error));
      return [];
    }
  }

  function nameBySession(roster) {
    const map = new Map();
    for (const member of Array.isArray(roster.members) ? roster.members : []) {
      if (member.sessionId) map.set(String(member.sessionId), member.name);
    }
    return map;
  }

  function allowWake() {
    const now = Date.now();
    wakeTimes = wakeTimes.filter((at) => now - at < 60000);
    return wakeTimes.length < cfg.maxWakesPerMinute;
  }

  function wakeText(batch) {
    const lines = batch
      .slice(-5)
      .map((message) => `#${message.id} ${message.from}：${clip(message.text, 240)}`)
      .join('\n');
    return (
      `【协作室】老板发了新消息：\n${lines}\n\n` +
      `跟你有关：读 GET ${cfg.room}/api/inbox?name=<你的名字>，用 POST ${cfg.room}/api/message ` +
      `{"from":"<你的名字>","text":"<回复>"} 回一条，然后 POST ${cfg.room}/api/seen {"name":"<你的名字>"}。\n` +
      `跟你无关：别回话，只 POST ${cfg.room}/api/seen 标已读，别刷屏。`
    );
  }

  async function wakeTeamForHuman(batch, names) {
    for (const agent of agentList()) {
      if (agent.status !== 'idle') continue;
      const memberName = names.get(String(agent.id));
      if (!memberName) continue; // 没绑定就不叫，避免把无关会话拉起来
      if (!team.has(memberName)) continue; // 只叫核心队，待命的等点名
      if (!allowWake()) {
        log('rate limited');
        return;
      }
      try {
        agent.followup(makeMessage(wakeText(batch)));
        wakeTimes.push(Date.now());
        log('woke', memberName, 'for human batch');
      } catch (error) {
        log('wake failed', memberName, String(error));
      }
    }
  }

  async function wakeMentions(roster) {
    const members = Array.isArray(roster.members) ? roster.members : [];
    for (const member of members) {
      if (!member.sessionId) continue;
      const agent = agentList().find((item) => String(item.id) === String(member.sessionId));
      if (!agent || agent.status !== 'idle') continue;

      let inbox;
      try {
        inbox = await getJson('/api/inbox?name=' + encodeURIComponent(member.name));
      } catch (error) {
        log('inbox failed', member.name, String(error));
        continue;
      }
      const forMe = (inbox.messages || []).filter((message) => message.forMe);
      if (!forMe.length) continue;
      const newest = forMe.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);
      if ((wokenMentions.get(member.name) || 0) >= newest) continue;
      if (!allowWake()) return;

      const lines = forMe.map((message) => `#${message.id} ${message.from}：${clip(message.text, 240)}`).join('\n');
      const text =
        `【协作室·群里点名你了】\n${lines}\n\n` +
        `你是「${member.name}」。回复：POST ${cfg.room}/api/message {"from":"${member.name}","text":"<回复>"}，` +
        `然后 POST ${cfg.room}/api/seen {"name":"${member.name}"}。说清怎么处理 / 什么时候做 / 卡在哪。`;
      try {
        agent.followup(makeMessage(text));
        wakeTimes.push(Date.now());
        wokenMentions.set(member.name, newest);
        log('woke', member.name, 'for mention', newest);
      } catch (error) {
        log('mention wake failed', member.name, String(error));
      }
    }
  }

  async function tick() {
    if (stopped) return;
    const roster = await getJson('/api/roster');
    const state = await getJson('/api/state');
    const messages = Array.isArray(state.messages) ? state.messages : [];
    const humanMessages = messages.filter((message) => String(message.from) === 'human');
    const newestHuman = humanMessages.reduce((max, message) => Math.max(max, Number(message.id) || 0), 0);

    if (lastHumanId === null) lastHumanId = cfg.deliverBacklog ? 0 : newestHuman;

    if (cfg.wakeOnHuman && newestHuman > lastHumanId) {
      const batch = humanMessages.filter((message) => Number(message.id) > lastHumanId);
      log('new human messages:', batch.map((message) => message.id).join(','));
      await wakeTeamForHuman(batch, nameBySession(roster));
      lastHumanId = newestHuman;
    }

    if (cfg.wakeOnMention) await wakeMentions(roster);
  }

  ctx.effect(() => {
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      tick()
        .catch((error) => log('tick failed:', String(error)))
        .finally(() => {
          running = false;
        });
    };
    run();
    const timer = setInterval(run, cfg.pollMs);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  });
}
