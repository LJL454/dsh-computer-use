/**
 * 「动画设置」面板 —— 宿主管理的客户端分块（`client.js` 的第一刀拆分）。
 *
 * 装载契约（DSH 客户端模块系统）：这是一个**经典脚本**，执行时把自己注册成一格分块；
 * 入口在 factory 内用 `require.async('./client.animation-settings.js')` 取回下面的 exports。
 * 文件名必须匹配 /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/，`client.node.*` 是宿主保留名。
 *
 * 这里**没有** requestEffects / saveEffects 的实现，也不复制它们：读写的唯一权威在入口
 * （宿主的回执说了算），入口把两个函数注入进来，避免两份实现漂移。React 用 `require('react')`
 * 从浏览器模块表拿，不自带一份，也不找 UMD。
 *
 * 分块里的东西是**纯展示 + 本地编辑状态**：没有 DOM 副作用、没有订阅、没有路由。
 * 宿主按入口 `client.js` 的 mtime/ctime/size 生成 rev 并做长缓存 —— 只改分块不改入口会命中
 * 旧缓存，所以发布时入口必须被 touch。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-computer-use',
  chunk: 'client.animation-settings.js',
  factory(require) {
    /** The platform seed may hand back a namespace object; accept both shapes. */
    const reactModule = require('react');
    const React = reactModule !== null && typeof reactModule === 'object' && typeof reactModule.createElement === 'function'
      ? reactModule
      : reactModule?.default;

    const h = React.createElement;
    const EFFECT_ROWS = [
      { key: 'enabled', label: '动画总开关', note: '控制角色和装饰动画' },
      { key: 'edgeBreathing', label: '边缘呼吸', note: '操作时柔和改变边框亮度' },
      { key: 'reducedMotion', label: '减少动态', note: '取消过渡和循环动效' },
      { key: 'bannerDecoration', label: '横幅装饰' },
      { key: 'bannerCharacter', label: '横幅角色' },
    ];
    const CONTROL_CURSOR_ROWS = [
      { key: 'cursorCharacter', label: '光标角色', note: '仅在电脑控制期间生效。日常跟随由上方的「日常鼠标伴随」控制。' },
      { key: 'cursorHalo', label: '光标光晕', note: '仅在电脑控制期间生效。' },
    ];
    const AUTO_FADE_ROW = {
      key: 'cursorAutoFade', label: '打字或静止时自动变淡', note: '减少角色遮挡鼠标附近的内容',
    };
    const GENERAL_ROWS = [
      { key: 'glideBeforeUiaAction', label: 'UIA 操作前滑动鼠标', note: '点击、填写或聚焦前移至控件中心' },
      { key: 'backgroundVirtualCursor', label: '侧边栏虚拟鼠标', note: '在后台画面中显示光标与点击反馈' },
    ];
    const COMPANION_ROW = {
      key: 'cursorCompanion', label: 'DeepSeek Harness 运行时显示鼠标角色',
      note: '让角色跟随真实鼠标。不会开启电脑操作权限。',
    };
    const HEIGHT_ROWS = [
      { key: 'bannerCharacterHeightDip', label: '横幅人物高度', min: 112, max: 176, step: 1 },
      { key: 'cursorCharacterHeightDip', label: '光标人物大小', min: 36, max: 128, step: 1,
        presets: [[36, '迷你'], [48, '紧凑'], [64, '标准'], [96, '大号']] },
      { key: 'cursorCharacterOpacity', label: '人物不透明度', min: 0.25, max: 1, step: 0.01, format: value => Math.round(value * 100) + '%' },
      { key: 'cursorCharacterOffsetDip', label: '与指针的距离', min: 12, max: 44, step: 1 },
    ];
    const THEME_ROW = { key: 'bannerTheme', label: '横幅主题', choices: [['ocean', '海洋胶囊'], ['plain', '基础底板']] };
    const DISPLAY_ROW = { key: 'overlayDisplayMode', label: '边框与横幅显示时机', choices: [['session', '持续显示'], ['active-only', '仅操作时亮起']] };
    const BACKGROUND_ROW = { key: 'backgroundOverlay', label: '后台操作时的边框与横幅', choices: [[false, '不显示'], [true, '显示']],
      note: '选择后台浏览器或后台应用运行时是否在屏幕上提示。主桌面操作始终保留安全提示和 Esc 取消。' };
    const QUADRANT_ROW = { key: 'cursorQuadrantPreference', label: '停靠方向',
      choices: [['auto', '自动'], ['bottomRight', '右下'], ['bottomLeft', '左下'], ['topRight', '右上'], ['topLeft', '左上']] };
    const SPEED_ROW = { key: 'humanMouseMode', label: '鼠标滑动速度', choices: [['off', '关闭'], ['fast', '快速'], ['standard', '标准']] };

    function rowText({ label, note }) {
      return h('span', { className: 'dsh-cu-fx-text' },
        h('span', { className: 'dsh-cu-fx-name' }, label),
        note ? h('span', { className: 'dsh-cu-fx-note' }, note) : null);
    }

    function disabled(editor) {
      return editor.state.phase !== 'ready' || editor.busy !== null;
    }

    function effectRow(row, editor) {
      return h('label', { key: row.key, className: 'dsh-cu-fx-row' }, rowText(row),
        h('input', { type: 'checkbox', role: 'switch', checked: editor.state.values?.[row.key] === true,
          disabled: disabled(editor), onChange: event => { void editor.flip(row.key, event.target.checked); } }));
    }

    function choiceRow(row, editor, segmented = false) {
      const selected = editor.state.values?.[row.key];
      const control = segmented
        ? h('div', { className: 'dsh-cu-segments', role: 'group', 'aria-label': row.label },
          ...row.choices.map(([value, text]) => h('button', { key: String(value), type: 'button',
            'aria-pressed': selected === value, disabled: disabled(editor), onClick: () => { void editor.flip(row.key, value); } }, text)))
        : h('select', { value: selected ?? row.choices[0][0], disabled: disabled(editor),
          onChange: event => { void editor.flip(row.key, event.target.value); } },
          ...row.choices.map(([value, text]) => h('option', { key: value, value }, text)));
      return h(segmented ? 'div' : 'label', { key: row.key, className: 'dsh-cu-fx-row' }, rowText(row), control);
    }

    function group(title, ...rows) {
      return h('section', { className: 'dsh-cu-fx-group' }, h('h3', null, title), ...rows);
    }

    function HeightControl({ row, saved, ready, save }) {
      const [draft, setDraft] = React.useState(null);
      const editRef = React.useRef(null);
      const value = draft ?? (Number.isFinite(saved) ? saved : row.min);
      const formatted = row.format ? row.format(value) : value + ' DIP';
      const percent = (value - row.min) * 100 / (row.max - row.min);

      function commit() {
        const edit = editRef.current;
        if (!edit || edit.committed) return;
        edit.committed = true;
        void save(row.key, edit.value).finally(() => {
          if (editRef.current !== edit) return;
          editRef.current = null;
          setDraft(null);
        });
      }

      return h('div', { className: 'dsh-cu-fx-height' },
        h('label', { className: 'dsh-cu-fx-row' },
          rowText(row),
          h('span', { className: 'dsh-cu-fx-height-value' },
            h('input', { type: 'range', min: row.min, max: row.max, step: row.step, value, disabled: !ready,
              'aria-label': row.label, 'aria-valuetext': formatted, style: { '--dsh-cu-range-progress': percent + '%' },
              onChange: event => {
                const next = event.currentTarget.valueAsNumber;
                editRef.current = { value: next, committed: false };
                setDraft(next);
              },
              onPointerUp: commit, onPointerCancel: commit, onLostPointerCapture: commit, onKeyUp: commit, onBlur: commit,
            }),
            h('output', { 'aria-hidden': 'true' }, formatted))),
        row.presets ? h('div', { className: 'dsh-cu-presets dsh-cu-segments', role: 'group', 'aria-label': row.label + '预设' },
          ...row.presets.map(([size, text]) => h('button', { key: size, type: 'button', 'aria-pressed': value === size,
            disabled: !ready, onClick: () => { void save(row.key, size); } }, text))) : null);
    }

    function renderRows(section, editor) {
      if (section === 'general') return group('鼠标与交互行为',
        choiceRow(SPEED_ROW, editor, true), ...GENERAL_ROWS.map(row => effectRow(row, editor)));
      const size = row => h(HeightControl, {
        key: row.key, row, saved: editor.state.values?.[row.key], ready: editor.state.phase === 'ready', save: editor.flip,
      });
      const display = editor.state.values?.overlayDisplayMode === 'active-only'
        ? '平时隐藏，仅在模型操作时柔和淡入，停歇片刻后自动淡出。'
        : '开启电脑操作后保持柔和显示。执行动作时略微提亮。';
      return [
        group('日常鼠标伴随', effectRow(COMPANION_ROW, editor)),
        group('边框与横幅显示', choiceRow({ ...DISPLAY_ROW, note: display }, editor, true),
          choiceRow(BACKGROUND_ROW, editor, true),
          ...EFFECT_ROWS.map(row => effectRow(row, editor)),
          choiceRow(THEME_ROW, editor), size(HEIGHT_ROWS[0])),
        group('电脑控制期间的光标', ...CONTROL_CURSOR_ROWS.map(row => effectRow(row, editor))),
        group('光标人物防遮挡', effectRow(AUTO_FADE_ROW, editor),
          size(HEIGHT_ROWS[1]), size(HEIGHT_ROWS[2]), choiceRow(QUADRANT_ROW, editor), size(HEIGHT_ROWS[3])),
        h('p', { className: 'dsh-cu-fx-foot' }, '主桌面操作提示、停止与物理 Esc 取消不受这些开关影响。'),
      ];
    }

    /**
     * 面板工厂：入口把两个读写函数注入进来，返回一个**组件**（不是元素）。
     *
     * 组件类型由入口创建一次并缓存 —— 每次渲染新建会让面板重挂载、丢掉正在编辑的状态。
     * 与芯片一样，"显示什么"只由宿主的回复决定：本地不预置开关状态，也不在失败时把开关拨回去
     * 假装成功过 —— 失败就照实说"没能保存"。
     */
    function createAnimationSettingsSection(deps) {
      const requestEffects = deps?.requestEffects;
      const saveEffects = deps?.saveEffects;

      /**
       * 共用一条保存队列，避免前一次保存回执覆盖后一次调整。
       */
      function useEffectsEditor() {
        const [state, setState] = React.useState({ phase: 'loading', values: null, revision: 0 });
        const [busy, setBusy] = React.useState(null);
        const [note, setNote] = React.useState('');
        const saveTail = React.useRef(Promise.resolve());

        React.useEffect(() => {
          const controller = new AbortController();
          let live = true;
          requestEffects(controller.signal)
            .then((payload) => {
              if (!live) return;
              setState({ phase: 'ready', values: payload.values, revision: payload.settingsRevision ?? 0 });
            })
            .catch((error) => {
              if (!live || error?.name === 'AbortError') return;
              setState({ phase: 'error', values: null, revision: 0 });
              setNote(`未能读取设置：${error instanceof Error ? error.message : String(error)}`);
            });
          return () => {
            live = false;
            controller.abort();
          };
        }, []);

        async function persist(key, value) {
          setNote('');
          try {
            const payload = await saveEffects({ [key]: value });
            setState({ phase: 'ready', values: payload.values, revision: payload.settingsRevision ?? 0 });
            const rejected = Array.isArray(payload.rejected) ? payload.rejected : [];
            if (rejected.length > 0) setNote(`宿主拒绝了：${rejected.map((one) => one.key).join('、')}`);
            else if (payload.companion !== null && payload.companion !== undefined && payload.companion.effectiveVisible === false) {
              // 伴随回执是"实际可见"的答案：开关开了但角色没出现时，必须说出原因，而不是显示成功。
              const reason = payload.companion.hiddenReason ?? payload.companion.error ?? 'unknown';
              setNote(`已保存；角色当前没有显示（${reason}）。`);
            } else if (payload.companion?.effectiveVisible === true) setNote('已保存；鼠标旁的角色马上生效。');
            else if (payload.applied !== null && payload.applied !== undefined && payload.applied.applied === false) setNote('已保存；覆盖层下次出现时生效。');
            else if (payload.applyError) setNote(`已保存，但没能推给覆盖层：${payload.applyError}`);
          } catch (error) {
            setNote(`未能保存：${error instanceof Error ? error.message : String(error)}`);
          }
        }

        function flip(key, value) {
          setBusy(key);
          const saving = saveTail.current.then(() => persist(key, value));
          saveTail.current = saving;
          return saving.finally(() => { if (saveTail.current === saving) setBusy(null); });
        }

        return { state, busy, note, flip };
      }

      function AnimationSettingsSection({ section = 'appearance' } = {}) {
        const editor = useEffectsEditor();
        return h('div', { className: 'dsh-cu-settings' },
          renderRows(section, editor),
          editor.note ? h('p', { className: 'dsh-cu-fx-error', role: 'status' }, editor.note) : null);
      }

      return AnimationSettingsSection;
    }

    return { createAnimationSettingsSection, EFFECT_ROWS, GENERAL_ROWS, COMPANION_ROW, HEIGHT_ROWS, THEME_ROW, DISPLAY_ROW, BACKGROUND_ROW, QUADRANT_ROW, SPEED_ROW };
  },
});
