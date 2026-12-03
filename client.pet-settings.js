window.__ModuleLoader__.load({
  id: 'dsh-computer-use-ljl454',
  chunk: 'client.pet-settings.js',
  factory(require) {
    const reactModule = require('react');
    const React = reactModule?.createElement ? reactModule : reactModule?.default;
    const h = React.createElement;
    const GALLERY_STYLE_ID = 'dsh-cu-blessing-gallery-style';
    const GALLERY_CSS = `
.dsh-cu-bg-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  margin: 6px 0 10px;
}
.dsh-cu-bg-bar-left {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.dsh-cu-bg-summary {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.dsh-cu-bg-summary-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--dsw-alias-bg-module-platform, rgba(127, 127, 127, 0.12));
  color: var(--dsw-alias-label-secondary, currentColor);
}
.dsh-cu-bg-all-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 20%, transparent));
  background: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: transform 140ms ease, border-color 140ms ease, background-color 140ms ease, box-shadow 140ms ease;
}
.dsh-cu-bg-all-btn:hover:not(:disabled) {
  transform: translateY(-1px);
  border-color: var(--dsw-alias-brand-primary, Highlight);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.10);
}
.dsh-cu-bg-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 10px;
  margin-top: 2px;
}
.dsh-cu-bg-card {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 0;
  border-radius: 12px;
  overflow: hidden;
  text-align: left;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent));
  background: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  cursor: pointer;
  transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}
.dsh-cu-bg-card:hover:not(:disabled) {
  transform: translateY(-2px);
  border-color: var(--dsh-bg-accent, #dc2626);
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.14);
}
.dsh-cu-bg-card[data-unlocked="false"] {
  cursor: default;
  opacity: 0.82;
}
.dsh-cu-bg-cover {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 10;
  overflow: hidden;
  background: var(--dsw-alias-bg-module-platform, rgba(15, 23, 42, 0.08));
}
.dsh-cu-bg-cover img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 22%;
  transition: transform 320ms cubic-bezier(0.22, 1, 0.36, 1);
  user-select: none;
  -webkit-user-drag: none;
}
.dsh-cu-bg-card:hover:not(:disabled) .dsh-cu-bg-cover img {
  transform: scale(1.055);
}
.dsh-cu-bg-scrim {
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(15, 23, 42, 0.04) 42%, rgba(15, 23, 42, 0.46) 100%);
  pointer-events: none;
}
.dsh-cu-bg-mystery {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 5px;
  width: 100%;
  height: 100%;
  background:
    radial-gradient(circle at 50% 35%, color-mix(in srgb, var(--dsh-bg-accent, #dc2626) 22%, transparent), transparent 72%),
    var(--dsw-alias-bg-module-platform, rgba(15, 23, 42, 0.06));
  color: var(--dsw-alias-label-secondary, currentColor);
}
.dsh-cu-bg-mystery-seal {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 999px;
  border: 1px dashed color-mix(in srgb, var(--dsh-bg-accent, #dc2626) 45%, transparent);
  background: color-mix(in srgb, var(--dsh-bg-accent, #dc2626) 10%, transparent);
  color: var(--dsh-bg-accent, #dc2626);
  font-size: 13px;
  font-weight: 600;
}
.dsh-cu-bg-mystery-text {
  font-size: 11px;
  letter-spacing: 0.06em;
  opacity: 0.8;
}
.dsh-cu-bg-pill-count {
  position: absolute;
  right: 7px;
  bottom: 7px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  color: #ffffff;
  background: rgba(15, 23, 42, 0.56);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}
.dsh-cu-bg-pill-missed {
  position: absolute;
  left: 7px;
  top: 7px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  color: #fffbeb;
  background: rgba(180, 83, 9, 0.88);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  box-shadow: 0 2px 8px rgba(180, 83, 9, 0.35);
}
.dsh-cu-bg-pill-missed::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: #fde68a;
}
.dsh-cu-bg-meta {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 9px 10px 10px;
}
.dsh-cu-bg-title-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 6px;
}
.dsh-cu-bg-name {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--dsw-alias-label-primary, CanvasText);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-cu-bg-date {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.78;
  white-space: nowrap;
  flex-shrink: 0;
}
.dsh-cu-bg-status-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh-cu-bg-dots {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.dsh-cu-bg-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  border: 1.5px solid var(--dsh-bg-accent, #dc2626);
  background: transparent;
}
.dsh-cu-bg-dot[data-seen="true"] {
  background: var(--dsh-bg-accent, #dc2626);
}
.dsh-cu-bg-status-text {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.82;
}
.dsh-cu-bg-card[data-missed="true"] .dsh-cu-bg-status-text {
  color: var(--dsh-bg-accent, #dc2626);
  font-weight: 500;
  opacity: 1;
}
.dsh-cu-bg-accent-bar {
  height: 2px;
  width: 100%;
  background: linear-gradient(90deg, var(--dsh-bg-accent, #dc2626), color-mix(in srgb, var(--dsh-bg-accent, #dc2626) 35%, transparent));
  opacity: 0.45;
  transition: opacity 160ms ease;
}
.dsh-cu-bg-card:hover:not(:disabled) .dsh-cu-bg-accent-bar {
  opacity: 1;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-cu-bg-card,
  .dsh-cu-bg-cover img,
  .dsh-cu-bg-all-btn {
    transition: none !important;
  }
}
`;

    function ensureGalleryStyle() {
      if (typeof document === 'undefined' || !document.head) return;
      const existing = document.getElementById(GALLERY_STYLE_ID);
      if (existing) {
        existing.textContent = GALLERY_CSS;
        return;
      }
      const style = document.createElement('style');
      style.id = GALLERY_STYLE_ID;
      style.textContent = GALLERY_CSS;
      document.head.appendChild(style);
    }

    const careSwitches = [
      ['greeting', '启动时问候'], ['periodGreeting', '跨时段自动问候'], ['reminders', '久坐喝水与护眼提醒'],
      ['autoNap', '深夜或闲置时打盹'], ['celebration', '电脑操作完成时庆祝'],
    ];
    const actions = [
      ['chat', '聊一句'], ['happy', '开心蹦跳'], ['toggleNap', '切换打盹'], ['testBubble', '测试气泡'],
      ['idle_tiptoe', '踮脚轻跳'], ['idle_eat', '吃白饭'], ['idle_grass', '狗尾巴草'],
    ];
    const frequencies = [['quiet', '安静'], ['normal', '适中'], ['lively', '活泼']];
    const group = (title, ...children) =>
      h('section', { className: 'dsh-cu-fx-group' }, h('h3', null, title), ...children);
    const row = (label, control, key = label) => h('label', { className: 'dsh-cu-fx-row', key },
      h('span', { className: 'dsh-cu-fx-name' }, label), control);
    const button = (label, run, disabled = false, key = label) =>
      h('button', { type: 'button', className: 'dsh-cu-panel-btn', disabled, key, onClick: run }, label);

    function Range({ label, value, min, max, step, format, disabled, save }) {
      const [draft, setDraft] = React.useState(null);
      const pending = React.useRef(null);
      const display = draft ?? value;
      function commit() {
        const next = pending.current;
        if (next === null) return;
        pending.current = null;
        void save(next).finally(() => setDraft(null));
      }
      return row(label, h('span', { className: 'dsh-cu-fx-height-value' },
        h('input', { type: 'range', min, max, step, value: display, disabled,
          'aria-label': label, 'aria-valuetext': format(display),
          style: { '--dsh-cu-range-progress': (display - min) * 100 / (max - min) + '%' },
          onChange(event) {
            pending.current = event.currentTarget.valueAsNumber;
            setDraft(pending.current);
          },
          onPointerUp: commit, onPointerCancel: commit, onKeyUp: commit, onBlur: commit }),
        h('output', null, format(display))));
    }

    function PetSettings({ route, readJson, replyFailure, showBlessingPayload }) {
      const [profile, setProfile] = React.useState(null);
      const [defaults, setDefaults] = React.useState(null);
      const [visible, setVisible] = React.useState(false);
      const [nickname, setNickname] = React.useState('');
      const [phrase, setPhrase] = React.useState('');
      const [busy, setBusy] = React.useState(false);
      const [message, setMessage] = React.useState('');
      const [attempt, setAttempt] = React.useState(0);
      const [gallery, setGallery] = React.useState(null);
      const pending = React.useRef(false);
      const endpoint = route + '/pet';
      const blessingEndpoint = route + '/blessings';

      ensureGalleryStyle();

      async function request(path, body, signal, base = endpoint) {
        const response = await fetch(base + path, body === undefined ? { signal } : {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        });
        const payload = await readJson(response);
        if (!response.ok || payload?.ok !== true) throw replyFailure(response, payload, '桌宠请求失败');
        return payload;
      }

      React.useEffect(() => {
        const controller = new AbortController();
        request('/profile', undefined, controller.signal).then(data => {
          if (controller.signal.aborted) return;
          setProfile(data.values);
          setVisible(data.visible);
          setNickname(data.values.nickname);
          setDefaults(data.defaults);
          if (data.error) setMessage(data.error);
          return request('/gallery', undefined, controller.signal, blessingEndpoint).then(galleryData => {
            if (!controller.signal.aborted && Array.isArray(galleryData?.festivals)) {
              setGallery(galleryData);
            }
          }).catch(() => {});
        }).catch(error => {
          if (!controller.signal.aborted) setMessage(error.message);
        });
        return () => controller.abort();
      }, [endpoint, blessingEndpoint, attempt]);

      async function saveBlessingConfig(patch) {
        if (pending.current) return false;
        pending.current = true;
        setBusy(true);
        setMessage('');
        try {
          const data = await request('/config', patch, undefined, blessingEndpoint);
          setGallery(prev => prev ? {
            ...prev,
            enabled: data.enabled,
            petSync: data.petSync,
          } : prev);
          return true;
        } catch (error) {
          setMessage(error.message);
          return false;
        } finally {
          pending.current = false;
          setBusy(false);
        }
      }

      async function openUnlockedFestival(festival) {
        if (!festival?.unlocked || !Array.isArray(festival.scenes) || festival.scenes.length === 0) return;
        if (typeof showBlessingPayload !== 'function') return;
        const firstScene = festival.scenes.find(scene => !scene.seen) || festival.scenes[0];
        try {
          await showBlessingPayload({
            ok: true,
            pending: true,
            preview: false,
            cycleYear: festival.cycleYear,
            festivalKey: festival.festivalKey || '',
            festival: { id: festival.id, name: festival.name },
            activeSceneId: firstScene.id,
            activeArtId: firstScene.artId,
            scenes: festival.scenes,
          }, {
            onAfterClose() {
              void request('/gallery', undefined, undefined, blessingEndpoint).then(galleryData => {
                if (Array.isArray(galleryData?.festivals)) setGallery(galleryData);
              }).catch(() => {});
            },
          });
        } catch (error) {
          setMessage(error.message);
        }
      }

      async function run(path, body) {
        if (pending.current) return false;
        pending.current = true;
        setBusy(true);
        setMessage('');
        try {
          const data = await request(path, body);
          if (data.values) setProfile(data.values);
          if (typeof data.visible === 'boolean') setVisible(data.visible);
          if (data.error) setMessage(data.error);
          else if (data.applied === false) setMessage('桌宠暂时无法完成这项操作');
          return data.applied !== false;
        } catch (error) {
          setMessage(error.message);
          return false;
        } finally {
          pending.current = false;
          setBusy(false);
        }
      }
      const save = values => run('/profile', { values });
      const act = action => run('/action', { action });
      if (!profile) return h('div', { role: 'status', className: 'dsh-cu-settings-hint' },
        message || '正在读取桌宠设置…', message ? button('重试', () => {
          setMessage('');
          setAttempt(value => value + 1);
        }) : null);

      const toggle = (checked, change) => h('input', { type: 'checkbox', role: 'switch', checked,
        disabled: busy, onChange: event => void change(event.target.checked) });
      const rhythm = (key, label, frequencyLabel) => {
        const settings = profile[key];
        return [
          row(label, toggle(settings.enabled, enabled => save({ [key]: { enabled } }))),
          row(frequencyLabel, h('select', { value: settings.frequency, disabled: busy || !settings.enabled,
            onChange: event => void save({ [key]: { frequency: event.currentTarget.value } }) },
          ...frequencies.map(([value, name]) => h('option', { key: value, value }, name)))),
        ];
      };
      const careNumber = (key, label, min, max, disabled) => row(label,
        h('input', { type: 'number', min, max, step: 1, defaultValue: profile.care[key], disabled: busy || disabled,
          onBlur: event => {
            const value = event.currentTarget.valueAsNumber;
            if (Number.isFinite(value) && value !== profile.care[key]) {
              event.currentTarget.value = Math.min(max, Math.max(min, Math.round(value)));
              void save({ care: { [key]: value } });
            } else if (!Number.isFinite(value)) event.currentTarget.value = profile.care[key];
          } }));
      async function addPhrase() {
        const line = phrase.trim();
        if (!line || profile.customPhrases.includes(line)) return;
        if (await save({ customPhrases: [...profile.customPhrases, line] })) setPhrase('');
      }

      const unlockedCount = gallery ? gallery.festivals.filter(f => f.unlocked).length : 0;
      const totalFestivals = gallery ? gallery.festivals.length : 0;
      const unlockedScenes = gallery
        ? (typeof gallery.unlockedScenes === 'number'
          ? gallery.unlockedScenes
          : gallery.festivals.reduce((sum, f) => sum + (f.unlocked && Array.isArray(f.scenes) ? f.scenes.length : 0), 0))
        : 0;
      const totalScenes = gallery?.totalScenes ?? (gallery ? gallery.festivals.reduce((sum, f) => sum + (f.sceneCount || 0), 0) : 0);

      return h('div', { className: 'dsh-cu-settings' },
        group('显示与位置',
          row('显示桌面宠物', toggle(profile.enabled, enabled => save({ enabled }))),
          profile.enabled && !visible ? h('p', { className: 'dsh-cu-fx-note' }, '桌宠当前未显示。') : null,
          h(Range, { label: '大小', value: profile.heightDip, min: 84, max: 180, step: 1,
            disabled: busy, format: value => value + ' DIP', save: heightDip => save({ heightDip }) }),
          h('div', { className: 'dsh-cu-segments', role: 'group', 'aria-label': '大小预设' },
            ...[[96, '小'], [128, '标准'], [160, '大']].map(([heightDip, label]) =>
              h('button', { type: 'button', key: heightDip, disabled: busy,
                'aria-pressed': profile.heightDip === heightDip, onClick: () => void save({ heightDip }) }, label))),
          h(Range, { label: '不透明度', value: profile.opacity, min: 0.45, max: 1, step: 0.01,
            disabled: busy, format: value => Math.round(value * 100) + '%', save: opacity => save({ opacity }) }),
          button('重置到右下角', () => void save({ position: defaults.position }), busy)),
        group('快捷互动', h('div', { className: 'dsh-cu-segments' },
          ...actions.map(([action, label]) => button(label, () => void act(action), busy || !profile.enabled, action)))),
        group('称呼与关怀',
          h('form', { className: 'dsh-cu-fx-row', onSubmit: event => {
            event.preventDefault();
            if (nickname.trim() !== profile.nickname) void save({ nickname });
          } },
          h('label', { className: 'dsh-cu-fx-text' }, h('span', null, '称呼'),
            h('input', { type: 'text', maxLength: 32, value: nickname, disabled: busy,
              onChange: event => setNickname(event.target.value) })),
          h('button', { type: 'submit', className: 'dsh-cu-panel-btn',
            disabled: busy || nickname.trim() === profile.nickname }, '保存称呼')),
          h('p', { className: 'dsh-cu-fx-note' }, '预览　' + (nickname.trim() ? nickname.trim() + '，' : '') + '今天也一起慢慢来吧。'),
          ...rhythm('idleMotion', '待机小动作（平时呼吸眨眼）', '待机小动作频率'),
          ...rhythm('spontaneousChat', '主动日常闲聊', '主动日常闲聊频率'),
          ...careSwitches.map(([key, label]) => row(label,
            toggle(profile.care[key], enabled => save({ care: { [key]: enabled } })), key)),
          careNumber('reminderMinutes', '关怀间隔（分钟）', 1, 180, !profile.care.reminders),
          careNumber('idleMinutes', '打盹前闲置时间（分钟）', 1, 120, !profile.care.autoNap),
          careNumber('nightHour', '深夜开始时间（整点）', 18, 23, !profile.care.autoNap)),
        gallery ? group('节日插画祝福',
          row('开启节日精装插画祝福', toggle(gallery.enabled !== false, enabled => saveBlessingConfig({ enabled }))),
          row('收下祝福后桌宠欢跳联动', toggle(gallery.petSync !== false, petSync => saveBlessingConfig({ petSync }))),
          h('div', { className: 'dsh-cu-bg-bar' },
            h('div', { className: 'dsh-cu-bg-bar-left' },
              h('div', { className: 'dsh-cu-bg-summary' },
                h('span', null, '节日典藏画册'),
                h('span', { className: 'dsh-cu-bg-summary-pill' }, `已解锁 ${unlockedCount}/${totalFestivals} 节 · ${unlockedScenes}/${totalScenes} 张`)),
              h('span', { className: 'dsh-cu-fx-note' }, '节日到来当天自动揭晓并珍藏，支持重温与补看当天错过时段；未解锁节日保持神秘。'))),
          h('div', { className: 'dsh-cu-bg-grid', role: 'group', 'aria-label': '节日祝福画廊' },
            ...gallery.festivals.map(festival => {
              const scenes = Array.isArray(festival.scenes) ? festival.scenes : [];
              const cover = scenes.find(scene => !scene.seen) || scenes[0] || null;
              const hasMissed = festival.unlocked && scenes.some(scene => !scene.seen);
              const accent = festival.theme?.accent || cover?.theme?.accent || '#c8232c';
              const seenCount = scenes.filter(scene => scene.seen).length;
              const statusText = !festival.unlocked
                ? '节日到来后自动揭晓'
                : (hasMissed ? '点击补看未赏插画' : (seenCount === scenes.length && scenes.length > 0 ? '已珍藏 · 点击重温' : '点击打开贺卡'));
              return h('button', {
                type: 'button',
                key: festival.id,
                className: 'dsh-cu-bg-card',
                disabled: busy || !festival.unlocked,
                'data-unlocked': String(Boolean(festival.unlocked)),
                'data-missed': String(Boolean(hasMissed)),
                style: { '--dsh-bg-accent': accent },
                onClick: () => void openUnlockedFestival(festival),
              },
              h('div', { className: 'dsh-cu-bg-cover' },
                festival.unlocked && cover?.artUrl
                  ? [
                    h('img', { key: 'img', src: cover.artUrl, alt: festival.name, loading: 'lazy' }),
                    h('div', { key: 'scrim', className: 'dsh-cu-bg-scrim', 'aria-hidden': 'true' }),
                    hasMissed ? h('span', { key: 'missed', className: 'dsh-cu-bg-pill-missed' }, '有未看') : null,
                    h('span', { key: 'count', className: 'dsh-cu-bg-pill-count' }, `${scenes.length} 张`),
                  ]
                  : h('div', { className: 'dsh-cu-bg-mystery' },
                    h('span', { className: 'dsh-cu-bg-mystery-seal', 'aria-hidden': 'true' }, '✦'),
                    h('span', { className: 'dsh-cu-bg-mystery-text' }, '待解锁'))),
              h('div', { className: 'dsh-cu-bg-meta' },
                h('div', { className: 'dsh-cu-bg-title-row' },
                  h('span', { className: 'dsh-cu-bg-name' }, festival.name),
                  festival.dateLabel ? h('span', { className: 'dsh-cu-bg-date' }, festival.dateLabel) : null),
                h('div', { className: 'dsh-cu-bg-status-row' },
                  festival.unlocked && scenes.length > 0
                    ? h('span', { className: 'dsh-cu-bg-dots', 'aria-hidden': 'true' },
                      ...scenes.map(scene => h('span', {
                        key: scene.artId,
                        className: 'dsh-cu-bg-dot',
                        'data-seen': String(Boolean(scene.seen)),
                      })))
                    : null,
                  h('span', { className: 'dsh-cu-bg-status-text' }, statusText))),
              h('div', { className: 'dsh-cu-bg-accent-bar', 'aria-hidden': 'true' }));
            }))) : null,
        group('自定义句库',
          row('优先使用自定义句子', toggle(profile.preferCustomPhrases, preferCustomPhrases => save({ preferCustomPhrases }))),
          h('form', { className: 'dsh-cu-fx-row', onSubmit: event => { event.preventDefault(); void addPhrase(); } },
            h('label', { className: 'dsh-cu-fx-text' }, h('span', null, '新句子'),
              h('input', { type: 'text', value: phrase, maxLength: 160, disabled: busy,
                placeholder: '可以用 {name} 插入称呼', onChange: event => setPhrase(event.target.value) })),
            h('button', { type: 'submit', className: 'dsh-cu-panel-btn',
              disabled: busy || !phrase.trim() || profile.customPhrases.length >= 100 }, '添加')),
          ...profile.customPhrases.map(line => h('div', { className: 'dsh-cu-fx-row', key: line },
            h('span', { className: 'dsh-cu-fx-text', style: { overflowWrap: 'anywhere' } }, line),
            button('删除', () => void save({ customPhrases: profile.customPhrases.filter(item => item !== line) }), busy)))),
        message ? h('p', { role: 'status', className: 'dsh-cu-fx-error' }, message) : null);
    }

    return { PetSettings };
  },
});
