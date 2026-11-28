/**
 * Declarative catalog of illustrated holiday blessings.
 *
 * Adding a new illustration or holiday only requires editing this catalog and running:
 *   node tools/blessing-pack.mjs --source "<refined-png-dir>"
 *
 * No changes are needed in index.js, client.js, client.blessing-card.js, or the calendar engine.
 */

export const BLESSING_THEMES = Object.freeze({
  'starlight-blue': Object.freeze({
    isDark: true,
    accent: '#60a5fa',
    badgeBg: 'rgba(96, 165, 250, 0.16)',
    badgeText: '#dbeafe',
    surface: '#0d1527',
    surfaceGradient: 'linear-gradient(155deg, #13203d 0%, #0d1527 58%, #101b33 100%)',
    backdropGlow: 'radial-gradient(circle at 50% 44%, rgba(56, 189, 248, 0.22), rgba(8, 13, 28, 0.80) 68%)',
    frame: 'rgba(147, 197, 253, 0.28)',
    sealBg: 'rgba(59, 130, 246, 0.18)',
    sealText: '#93c5fd',
    sealBorder: 'rgba(147, 197, 253, 0.54)',
    text: '#f1f5f9',
    muted: '#94a3b8',
    border: 'rgba(147, 197, 253, 0.28)',
    buttonBg: 'linear-gradient(135deg, #3b82f6 0%, #6366f1 100%)',
    buttonText: '#ffffff',
    buttonShadow: 'rgba(59, 130, 246, 0.38)',
  }),
  'dawn-sea': Object.freeze({
    isDark: false,
    accent: '#d97706',
    badgeBg: 'rgba(245, 158, 11, 0.14)',
    badgeText: '#b45309',
    surface: '#fffbf4',
    surfaceGradient: 'linear-gradient(155deg, #fffdf8 0%, #fff8eb 56%, #fef2de 100%)',
    backdropGlow: 'radial-gradient(circle at 50% 44%, rgba(251, 191, 36, 0.22), rgba(20, 18, 28, 0.70) 68%)',
    frame: 'rgba(217, 119, 6, 0.26)',
    sealBg: 'rgba(217, 119, 6, 0.10)',
    sealText: '#b45309',
    sealBorder: 'rgba(217, 119, 6, 0.52)',
    text: '#231f1a',
    muted: '#746758',
    border: 'rgba(217, 119, 6, 0.26)',
    buttonBg: 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)',
    buttonText: '#ffffff',
    buttonShadow: 'rgba(234, 88, 12, 0.34)',
  }),
  'festive-red': Object.freeze({
    isDark: false,
    accent: '#c8232c',
    badgeBg: 'rgba(200, 35, 44, 0.10)',
    badgeText: '#a81c24',
    surface: '#fffaf5',
    surfaceGradient: 'linear-gradient(155deg, #fffdfb 0%, #fff7f0 55%, #fceee6 100%)',
    backdropGlow: 'radial-gradient(circle at 50% 44%, rgba(220, 38, 38, 0.22), rgba(28, 10, 12, 0.74) 68%)',
    frame: 'rgba(196, 134, 62, 0.34)',
    sealBg: 'rgba(198, 36, 44, 0.08)',
    sealText: '#b91c1c',
    sealBorder: 'rgba(185, 28, 28, 0.60)',
    text: '#2b1613',
    muted: '#7c5d54',
    border: 'rgba(200, 35, 44, 0.22)',
    buttonBg: 'linear-gradient(135deg, #d92d20 0%, #b41d1d 100%)',
    buttonText: '#fffbeb',
    buttonShadow: 'rgba(185, 28, 28, 0.34)',
  }),
  'festive-gold': Object.freeze({
    isDark: false,
    accent: '#c97a10',
    badgeBg: 'rgba(201, 122, 16, 0.13)',
    badgeText: '#9a5806',
    surface: '#fffcf3',
    surfaceGradient: 'linear-gradient(155deg, #fffef9 0%, #fff9e8 55%, #fbf0d3 100%)',
    backdropGlow: 'radial-gradient(circle at 50% 44%, rgba(245, 158, 11, 0.24), rgba(28, 20, 10, 0.74) 68%)',
    frame: 'rgba(201, 122, 16, 0.36)',
    sealBg: 'rgba(201, 122, 16, 0.09)',
    sealText: '#b45309',
    sealBorder: 'rgba(180, 83, 9, 0.56)',
    text: '#2c1c0f',
    muted: '#7a6144',
    border: 'rgba(201, 122, 16, 0.28)',
    buttonBg: 'linear-gradient(135deg, #d97706 0%, #b45309 100%)',
    buttonText: '#fffbeb',
    buttonShadow: 'rgba(180, 83, 9, 0.34)',
  }),
});

/**
 * Each festival defines:
 * - `id`: unique festival slug
 * - `name`: display name for the gallery
 * - `rule`: calendar match rule:
 *     { type: 'solar', month, day }
 *     { type: 'lunar', month, day }
 *     { type: 'lunarEve' }
 *     { type: 'solarTerm', term }
 *     { type: 'floating', kind: 'easter' | 'mothersDay' | 'fathersDay' | 'thanksgiving' }
 *     { type: 'birthday' }
 * - `scenes`: ordered list of scenes; each scene specifies its time window relative to the festival anchor day:
 *     window: { offsetDay = 0, startHour, endOffsetDay = 0, endHour }
 *   where [anchor + offsetDay @ startHour, anchor + endOffsetDay @ endHour) is half-open in local time.
 */
export const BLESSING_FESTIVALS = Object.freeze([
  Object.freeze({
    id: 'new-year',
    name: '元旦',
    dateLabel: '公历 1月1日',
    seal: '新',
    theme: 'dawn-sea',
    rule: Object.freeze({ type: 'solar', month: 1, day: 1 }),
    scenes: Object.freeze([
      Object.freeze({
        id: 'eve',
        source: '蓝发少女与霓虹河景.png',
        file: 'new-year-eve.jpg',
        theme: 'starlight-blue',
        seal: '星',
        window: Object.freeze({ offsetDay: -1, startHour: 14, endOffsetDay: 0, endHour: 5 }),
        tabLabel: '跨年倒计时',
        badge: '岁末跨年 · 元旦前夕',
        title: '零点共赴',
        body: '万家灯火映江潮，零点星河入画来；跨年快乐，愿旧岁遗憾尽散，新程处处皆惊喜。',
        petLine: '{name}，跨年倒计时亮起来啦，今晚一起迎接全新的开始吧！',
      }),
      Object.freeze({
        id: 'day',
        source: '海边元旦，鲸尾少女写下1.1.png',
        file: 'new-year-day.jpg',
        theme: 'dawn-sea',
        seal: '新',
        window: Object.freeze({ offsetDay: 0, startHour: 5, endOffsetDay: 0, endHour: 24 }),
        tabLabel: '新年日出',
        badge: '公历一月一日 · 元旦',
        title: '新年启程',
        body: '海天初染晨曦色，万象新开一岁春；元旦快乐，愿你新的一年步履生风、万事可期。',
        petLine: '{name}，新年的第一页已经翻开啦，今年我也在桌角陪你一起慢慢写。',
      }),
    ]),
  }),
  Object.freeze({
    id: 'lunar-eve',
    name: '除夕',
    dateLabel: '腊月岁末',
    seal: '岁',
    theme: 'festive-red',
    rule: Object.freeze({ type: 'lunarEve' }),
    scenes: Object.freeze([
      Object.freeze({
        id: 'paper',
        source: '少女轻捏红鲸剪纸.png',
        file: 'lunar-eve-paper.jpg',
        seal: '福',
        window: Object.freeze({ offsetDay: 0, startHour: 5, endOffsetDay: 0, endHour: 14 }),
        tabLabel: '剪纸迎年',
        badge: '岁末良辰 · 除夕',
        title: '窗花映雪',
        body: '红纸裁鲸添喜气，雪窗映梅报岁新；除夕安暖，愿这一年收梢顺遂、处处皆明朗。',
        petLine: '{name}，小鲸鱼窗花贴好啦！今天准备轻轻松松迎接新年吧。',
      }),
      Object.freeze({
        id: 'dumpling',
        source: '蓝发女仆捧着鲸形饺子.png',
        file: 'lunar-eve-dumpling.jpg',
        seal: '圆',
        window: Object.freeze({ offsetDay: 0, startHour: 14, endOffsetDay: 0, endHour: 19 }),
        tabLabel: '围桌包饺',
        badge: '岁末团圆 · 除夕',
        title: '暖桌团圆',
        body: '斜阳满院香初起，巧手轻捏一岁安；除夕快乐，愿热气腾腾的团圆饭，慰藉你一整年的辛劳。',
        petLine: '{name}，我悄悄包了一只小鲸鱼饺子，今晚年夜饭一定要吃得暖暖饱饱的哦！',
      }),
      Object.freeze({
        id: 'vigil',
        source: '暖灯下的青花盘橘子堆.png',
        file: 'lunar-eve-vigil.jpg',
        seal: '岁',
        window: Object.freeze({ offsetDay: 0, startHour: 19, endOffsetDay: 1, endHour: 5 }),
        tabLabel: '围炉守岁',
        badge: '岁末良夜 · 除夕',
        title: '围炉守岁',
        body: '炉火渐温除岁夜，星河低照团圆窗；除夕安暖，愿你卸下一年疲惫，今宵尽享团圆与欢喜。',
        petLine: '窗外烟花亮起来啦，{name}，今晚安心守岁，电脑的事先放一边吧。',
      }),
    ]),
  }),
  Object.freeze({
    id: 'spring-day1',
    name: '春节 · 初一',
    dateLabel: '农历正月初一',
    seal: '吉',
    theme: 'festive-red',
    rule: Object.freeze({ type: 'lunar', month: 1, day: 1 }),
    scenes: Object.freeze([
      Object.freeze({
        id: 'visit',
        source: '雪院门前拜年的红袄少女.png',
        file: 'spring-day1-visit.jpg',
        seal: '春',
        window: Object.freeze({ offsetDay: 0, startHour: 5, endOffsetDay: 0, endHour: 12 }),
        tabLabel: '登门拜年',
        badge: '农历正月初一 · 春节',
        title: '新春大吉',
        body: '烟花落尽旧岁霜，千家灯火映春来；春节快乐，愿这一年温暖相随、所愿皆成真。',
        petLine: '{name}，过年好！祝你新的一年好运连连，天天都有好心情！',
      }),
      Object.freeze({
        id: 'lion',
        source: '蓝发少女与鼓上狮头.png',
        file: 'spring-day1-lion.jpg',
        seal: '吉',
        window: Object.freeze({ offsetDay: 0, startHour: 12, endOffsetDay: 0, endHour: 24 }),
        tabLabel: '醒狮送吉',
        badge: '农历正月初一 · 春节',
        title: '大吉大利',
        body: '锣鼓喧天祥狮舞，一捧青橘寄吉安；新春大吉，愿你新岁诸事顺意、好消息接踵而来。',
        petLine: '{name}，大年初一送你一颗大橘子，祝你一整年都大吉大利！',
      }),
    ]),
  }),
  Object.freeze({
    id: 'spring-day2',
    name: '大年初二',
    dateLabel: '农历正月初二',
    seal: '喜',
    theme: 'festive-red',
    rule: Object.freeze({ type: 'lunar', month: 1, day: 2 }),
    scenes: Object.freeze([
      Object.freeze({
        id: 'fair',
        source: '红狮张口迎糖葫芦.png',
        file: 'spring-day2-fair.jpg',
        seal: '喜',
        window: Object.freeze({ offsetDay: 0, startHour: 0, endOffsetDay: 0, endHour: 24 }),
        tabLabel: '逛新春庙会',
        badge: '农历正月初二 · 迎春',
        title: '喜乐常伴',
        body: '桃枝映日红狮跃，长街糖香年味浓；初二安喜，愿你走亲访友皆逢欢笑，岁岁常有热闹与温柔。',
        petLine: '{name}，初二的庙会好热闹呀，连红狮子都被糖葫芦吸引过来啦！',
      }),
    ]),
  }),
  Object.freeze({
    id: 'spring-day5',
    name: '大年初五',
    dateLabel: '农历正月初五',
    seal: '财',
    theme: 'festive-gold',
    rule: Object.freeze({ type: 'lunar', month: 1, day: 5 }),
    scenes: Object.freeze([
      Object.freeze({
        id: 'wealth',
        source: '木刻工坊里的女孩与小神.png',
        file: 'spring-day5-wealth.jpg',
        seal: '财',
        window: Object.freeze({ offsetDay: 0, startHour: 0, endOffsetDay: 0, endHour: 24 }),
        tabLabel: '破五迎财神',
        badge: '农历正月初五 · 破五',
        title: '财源广进',
        body: '木刻朱红迎五路，金车满载福门开；初五迎财神，愿你新岁灵感泉涌、事事丰盈、财福双至。',
        petLine: '{name}，小财神推着金元宝从年画里蹦出来啦，祝你今年钱包和好运一起鼓鼓的！',
      }),
    ]),
  }),
]);

export function sceneKey(festivalId, sceneId) {
  return `${festivalId}:${sceneId}`;
}

export function findBlessingScene(key) {
  const text = String(key ?? '');
  const split = text.indexOf(':');
  if (split <= 0) return null;
  const festivalId = text.slice(0, split);
  const sceneId = text.slice(split + 1);
  const festival = BLESSING_FESTIVALS.find(entry => entry.id === festivalId);
  if (!festival) return null;
  const scene = festival.scenes.find(entry => entry.id === sceneId);
  if (!scene) return null;
  return { festival, scene };
}

export function listAllBlessingScenes() {
  const out = [];
  for (const festival of BLESSING_FESTIVALS) {
    for (const scene of festival.scenes) {
      out.push({ key: sceneKey(festival.id, scene.id), festival, scene });
    }
  }
  return out;
}
