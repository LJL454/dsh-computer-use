import { createPhrasePicker, formatGreeting, greetingCategory } from './pet-phrases.mjs';

const minute = 60_000;
const CHAT_MINUTES = { quiet: [20, 35], normal: [8, 14], lively: [1, 2] };
const IDLE_SECONDS = { quiet: [60, 110], normal: [25, 50], lively: [12, 25] };
const IDLE_CHAT_CHANCE = { quiet: 0.15, normal: 0.25, lively: 0.4 };
const IDLE_CHAT_COOLDOWN = { quiet: 420_000, normal: 180_000, lively: 60_000 };
const IDLE_PHRASE = { idle_eat: 'idleEat', idle_grass: 'idleGrass' };
const IDLE_RETRY_MS = 5_000;
const BUBBLE_WATCHDOG_MS = 15_000;
const RESET_CHAT_ACTIONS = new Set(['click', 'chat', 'happy', 'toggleNap']);
export const PET_IDLE_ACTIONS = Object.freeze(['idle_tiptoe', 'idle_eat', 'idle_grass']);

function isNight(date, hour) {
  return date.getHours() >= hour || date.getHours() < 5;
}

export function createPetBrain({
  profile, say, act, isOperating, reducedMotion = () => false, onError = () => {},
  now = Date.now, schedule = setTimeout, cancel = clearTimeout, random = Math.random,
}) {
  const pick = createPhrasePicker(random);
  let timer;
  let ready = false, disposed = false, ticking = false;
  let startup = Infinity, lastCare = 0, lastInteraction = 0, nightGraceUntil = 0, lastClick = -Infinity;
  let lastIdleChat = -Infinity;
  let nap = null, napNotice = false, bubble = null;
  let lastPeriod, lastIdle, unansweredChats = 0;
  let chatMode, idleMode, chatAt = Infinity, idleAt = Infinity;

  function interval(range, unit, multiplier = 1) {
    if (!range) return Infinity;
    const [min, max] = range;
    return Math.round((min + (max - min) * random()) * unit * multiplier);
  }

  const nextChat = time => time + interval(
    CHAT_MINUTES[chatMode], minute, chatMode !== 'lively' && unansweredChats >= 2 ? 1.5 : 1,
  );
  const nextIdle = time => time + interval(IDLE_SECONDS[idleMode], 1000);

  function syncRhythms(time) {
    const { spontaneousChat, idleMotion } = profile();
    const chat = spontaneousChat.enabled ? spontaneousChat.frequency : null;
    const idle = idleMotion.enabled && !reducedMotion() ? idleMotion.frequency : null;
    if (chat !== chatMode) {
      chatMode = chat;
      unansweredChats = 0;
      chatAt = nextChat(time);
    }
    if (idle !== idleMode) {
      idleMode = idle;
      idleAt = nextIdle(time);
    }
  }

  async function show(text, talk = true) {
    const previous = bubble;
    const notice = { expiresAt: now() + BUBBLE_WATCHDOG_MS };
    bubble = notice;
    let applied = false;
    try {
      applied = await say(text, { talk });
      if (applied && bubble === notice) notice.expiresAt = now() + BUBBLE_WATCHDOG_MS;
      return applied;
    } finally {
      if (!applied && bubble === notice) bubble = previous;
    }
  }

  function send(category, talk = true, allowCustom = true) {
    return show(pick(category, profile(), { allowCustom, date: new Date(now()) }), talk);
  }

  async function changeNap(next) {
    const applied = await act(next ? 'nap' : 'wake');
    if (applied) nap = next;
    return applied;
  }

  function touch(time = now(), { resetChat = true } = {}) {
    lastInteraction = time;
    nightGraceUntil = time + profile().care.idleMinutes * minute;
    napNotice = false;
    unansweredChats = 0;
    if (resetChat) chatAt = nextChat(time);
  }

  function napDeadline(time, care) {
    if (!care.autoNap) return Infinity;
    if (napNotice) return time;
    const date = new Date(time);
    const nightAt = new Date(time);
    nightAt.setHours(care.nightHour, 0, 0, 0);
    const night = isNight(date, care.nightHour) ? nightGraceUntil : nightAt.getTime();
    return Math.min(lastInteraction + care.idleMinutes * minute, night);
  }

  function arm() {
    cancel(timer);
    if (!ready || disposed || ticking || nap) return;
    const time = now();
    if (bubble) {
      const remaining = Math.max(0, bubble.expiresAt - time);
      timer = schedule(() => {
        if (bubble && now() >= bubble.expiresAt) bubble = null;
        arm();
      }, remaining);
      timer?.unref?.();
      return;
    }
    syncRhythms(time);
    const { care } = profile();
    const careAt = care.reminders ? lastCare + care.reminderMinutes * minute : Infinity;
    const due = Math.min(startup, careAt, napDeadline(time, care), chatAt, idleAt);
    if (!Number.isFinite(due)) return;
    const delay = due <= time && isOperating() ? 15_000 : Math.max(0, due - time);
    timer = schedule(() => {
      ticking = true;
      void tick().catch(onError).finally(() => { ticking = false; arm(); });
    }, delay);
    timer?.unref?.();
  }

  async function maybeSpeakForIdle(action, time) {
    const category = IDLE_PHRASE[action];
    const { spontaneousChat } = profile();
    if (!category || !spontaneousChat.enabled || bubble || nap) return false;
    const cooldown = IDLE_CHAT_COOLDOWN[spontaneousChat.frequency] ?? IDLE_CHAT_COOLDOWN.normal;
    if (time - lastIdleChat < cooldown) return false;
    const chance = IDLE_CHAT_CHANCE[spontaneousChat.frequency] ?? IDLE_CHAT_CHANCE.normal;
    if (random() >= chance) return false;
    const spoken = await send(category, false, false);
    if (spoken) {
      lastIdleChat = time;
      chatAt = Math.max(chatAt, time + 30_000);
    }
    return spoken;
  }

  async function playIdle(action = 'randomIdle', { manual = false } = {}) {
    if (nap || reducedMotion()) return false;
    if (action === 'randomIdle') {
      const choices = PET_IDLE_ACTIONS.filter(candidate => candidate !== lastIdle);
      action = choices[Math.floor(random() * choices.length)];
    }
    const applied = await (manual ? act(action, { force: true }) : act(action));
    if (applied) {
      lastIdle = action;
      if (manual) bubble = null;
      else await maybeSpeakForIdle(action, now());
    }
    return applied;
  }

  async function tick() {
    if (!ready || disposed || isOperating() || bubble || nap) return;
    const time = now();
    syncRhythms(time);
    const { care } = profile();
    const period = greetingCategory(new Date(time));
    if (time >= startup) {
      startup = Infinity;
      if (await send(period, true, false)) lastPeriod = period;
    } else if (time >= napDeadline(time, care)) {
      if (!napNotice) {
        napNotice = true;
        if (!await send('napEntry', true, false)) touch(time);
      } else {
        napNotice = false;
        if (!await changeNap('auto')) touch(time);
      }
    } else if (care.reminders && time >= lastCare + care.reminderMinutes * minute) {
      lastCare = time;
      await send('care');
    } else if (time >= chatAt) {
      const before = chatAt;
      const greet = care.periodGreeting && period !== lastPeriod;
      if (await send(greet ? period : 'chat', true, !greet)) {
        lastPeriod = period;
        if (chatAt === before) {
          unansweredChats += 1;
          chatAt = nextChat(time);
        }
      } else if (chatAt === before) {
        chatAt = time + IDLE_RETRY_MS;
      }
    } else if (time >= idleAt) {
      const applied = await playIdle();
      idleAt = applied ? nextIdle(time) : time + IDLE_RETRY_MS;
    }
  }

  async function interact(action) {
    if (!ready || disposed) return false;
    const time = now();
    if (action === 'click') {
      if (time - lastClick < 800) return true;
      lastClick = time;
    }
    touch(time, { resetChat: RESET_CHAT_ACTIONS.has(action) });
    try {
      switch (action) {
        case 'click':
        case 'chat':
          if (nap) {
            await changeNap(null);
            return await send('wake');
          }
          return await send(action === 'click' && random() < 0.2 ? 'clicked' : 'chat');
        case 'dropped':
          return random() < 0.3 ? await send('dropped') : true;
        case 'happy':
          if (!(await act('happy'))) return false;
          return await send('encouragement', false);
        case 'toggleNap':
          if (nap) return await changeNap(null) && await send('wake');
          return await changeNap('manual');
        case 'testBubble':
          return await show(formatGreeting('{name}，你好呀！气泡可以点一下关闭。', profile().nickname), false);
        case 'randomIdle':
        case 'idle_tiptoe':
        case 'idle_eat':
        case 'idle_grass':
          return await playIdle(action, { manual: true });
        default: return false;
      }
    } finally {
      arm();
    }
  }

  return {
    setReady(enabled, { greet = false } = {}) {
      if (disposed || ready === enabled) return;
      ready = enabled;
      if (enabled) {
        const time = now();
        lastInteraction = lastCare = time;
        lastPeriod = greetingCategory(new Date(time));
        lastIdle = undefined;
        lastClick = -Infinity;
        lastIdleChat = -Infinity;
        chatMode = idleMode = undefined;
        syncRhythms(time);
        startup = greet && profile().care.greeting ? time + 3_000 : Infinity;
        nightGraceUntil = time + profile().care.idleMinutes * minute;
      } else {
        startup = Infinity;
        nap = bubble = null;
        napNotice = false;
      }
      arm();
    },
    async refresh() {
      if (!ready || disposed) return;
      const { care } = profile();
      if (!care.greeting) startup = Infinity;
      if (!care.autoNap) {
        napNotice = false;
        if (nap === 'auto') await changeNap(null);
      }
      syncRhythms(now());
      arm();
    },
    bubbleClosed(interacted = false) {
      bubble = null;
      if (interacted && ready) touch(now(), { resetChat: false });
      arm();
    },
    interact,
    async triggerCelebration(line, { force = false } = {}) {
      if (!ready || disposed || (!force && !profile().care.celebration) || isOperating()) return false;
      if (!(await act('happy'))) return false;
      return line ? show(formatGreeting(line, profile().nickname), false) : send('encouragement', false);
    },
    dispose() {
      disposed = true;
      cancel(timer);
    },
  };
}
