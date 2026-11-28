import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const PET_DEFAULT_POSITION = Object.freeze({ monitorDevice: '', xRatio: 1, yRatio: 1 });
const DEFAULT_RHYTHM = Object.freeze({ enabled: true, frequency: 'normal' });
const FREQUENCIES = ['quiet', 'normal', 'lively'];

export const PET_DEFAULTS = Object.freeze({
  enabled: false,
  heightDip: 128,
  opacity: 0.96,
  nickname: '',
  position: PET_DEFAULT_POSITION,
  care: Object.freeze({
    greeting: true, periodGreeting: true, reminders: true, reminderMinutes: 45,
    autoNap: true, idleMinutes: 15, nightHour: 22, celebration: true,
  }),
  spontaneousChat: DEFAULT_RHYTHM,
  idleMotion: DEFAULT_RHYTHM,
  customPhrases: Object.freeze([]),
  preferCustomPhrases: false,
  birthday: Object.freeze({ month: null, day: null }),
});

const number = (value, fallback, min, max) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
const bool = (value, fallback) => typeof value === 'boolean' ? value : fallback;
const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : null;

function applyRhythm(patch, previous) {
  return {
    enabled: bool(patch?.enabled, previous.enabled),
    frequency: FREQUENCIES.includes(patch?.frequency) ? patch.frequency : previous.frequency,
  };
}

function applyProfile(patch, prior = PET_DEFAULTS) {
  const { care, position, birthday } = prior;
  return {
    enabled: bool(patch.enabled, prior.enabled),
    heightDip: number(patch.heightDip, prior.heightDip, 84, 180),
    opacity: number(patch.opacity, prior.opacity, 0.45, 1),
    nickname: clean(patch.nickname, 32) ?? prior.nickname,
    position: {
      monitorDevice: clean(patch.position?.monitorDevice, 128) ?? position.monitorDevice,
      xRatio: number(patch.position?.xRatio, position.xRatio, 0, 1),
      yRatio: number(patch.position?.yRatio, position.yRatio, 0, 1),
    },
    care: {
      greeting: bool(patch.care?.greeting, care.greeting),
      periodGreeting: bool(patch.care?.periodGreeting, care.periodGreeting),
      reminders: bool(patch.care?.reminders, care.reminders),
      reminderMinutes: Math.round(number(patch.care?.reminderMinutes, care.reminderMinutes, 1, 180)),
      autoNap: bool(patch.care?.autoNap, care.autoNap),
      idleMinutes: Math.round(number(patch.care?.idleMinutes, care.idleMinutes, 1, 120)),
      nightHour: Math.round(number(patch.care?.nightHour, care.nightHour, 18, 23)),
      celebration: bool(patch.care?.celebration, care.celebration),
    },
    spontaneousChat: applyRhythm(patch.spontaneousChat, prior.spontaneousChat),
    idleMotion: applyRhythm(patch.idleMotion, prior.idleMotion),
    customPhrases: Array.isArray(patch.customPhrases)
      ? [...new Set(patch.customPhrases.map(line => clean(line, 160)).filter(Boolean))].slice(0, 100)
      : prior.customPhrases,
    preferCustomPhrases: bool(patch.preferCustomPhrases, prior.preferCustomPhrases),
    birthday: {
      month: patch.birthday?.month === null ? null : Math.round(number(patch.birthday?.month, birthday.month, 1, 12)) || null,
      day: patch.birthday?.day === null ? null : Math.round(number(patch.birthday?.day, birthday.day, 1, 31)) || null,
    },
  };
}

export function createPetStore(filePath) {
  let current = applyProfile({});
  try {
    const document = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!document || typeof document !== 'object' || Array.isArray(document)) {
      throw new SyntaxError('Invalid desktop pet profile');
    }
    current = applyProfile(document);
  } catch (error) {
    if (error instanceof SyntaxError) renameSync(filePath, filePath + '.corrupt-' + Date.now());
    else if (error?.code !== 'ENOENT') throw error;
  }

  return {
    get current() { return structuredClone(current); },
    get enabled() { return current.enabled; },
    save(patch) {
      const next = applyProfile(patch ?? {}, current);
      if (JSON.stringify(next) === JSON.stringify(current)) return structuredClone(current);
      const temporary = filePath + '.' + process.pid + '.tmp';
      mkdirSync(dirname(filePath), { recursive: true });
      try {
        writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', 'utf8');
        renameSync(temporary, filePath);
      } catch (error) {
        try { rmSync(temporary, { force: true }); } catch { /* retain the original write error */ }
        throw error;
      }
      current = next;
      return structuredClone(current);
    },
  };
}
