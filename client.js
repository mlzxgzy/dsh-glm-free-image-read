/**
 * Browser half: the settings page for the GLM vision reader.
 *
 * Hand-written in the lazy-CJS bundle protocol (`window.__ModuleLoader__.load`
 * with a factory returning cordis-plugin exports), so there is no build step
 * and no import of a DSH client package. The page talks to its own Host routes
 * (`/glm-free-image-read/config`, `/glm-free-image-read/test`); the API key travels one way only
 * and is never rendered back.
 */
window.__ModuleLoader__.load({
  id: 'dsh-glm-free-image-read',
  factory(require) {
    var module = { exports: {} };
    var exports = module.exports;

    /** Copy, in the two languages this page speaks. */
    var TEXT = {
      zh: {
        section: '图片识图',
        title: '图片识图（GLM 免费视觉模型）',
        subtitle:
          '给智能体一个读取图片的工具：截图、照片、图表、扫描件。免费模型 glm-4.6v-flash 优先，繁忙时自动改用 glm-4v-flash。',
        caution:
          '这个工具默认不该被主动使用：免费模型会排队（1305），版式判断实测误报很多。只有你明确要求用它识图时才值得调用；图片已经贴在对话里时，智能体自己看更快。',
        baseUrl: '接口地址',
        baseUrlHint: '智谱开放平台的 OpenAI 兼容地址，一般不用改。',
        apiKey: 'API Key',
        apiKeyHint: '在 bigmodel.cn 控制台创建。填写后只保存在本机，页面只会显示掩码。',
        keyStored: '已保存',
        keyFromEnv: '来自环境变量',
        keyMissing: '未配置',
        keyReplace: '留空表示不修改',
        keyClear: '清除',
        model: '模型',
        fallback: '备用模型',
        fallbackHint: '主模型排队（1305）时自动改用这个；留空表示不重试。',
        thinking: '返回思考过程',
        thinkingHint: '仅 glm-4.6v-flash 支持。开启后更慢，但复杂图表更准。',
        timeout: '超时（秒）',
        toolName: '工具名',
        toolNameHint: '智能体看到的工具名称，改名后立即生效。',
        systemPrompt: '附加指令',
        systemPromptHint: '每次识图都会附带的背景要求，可留空。',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        reset: '恢复默认',
        testTitle: '试一下',
        testPath: '图片路径或 URL',
        testPrompt: '想问什么（可留空）',
        testRun: '开始识图',
        testing: '识图中…',
        testEmpty: '请先填写图片路径或 URL',
        loadFailed: '读取设置失败',
        saveFailed: '保存失败',
        testFailed: '识图失败',
        configPath: '配置文件',
        advanced: '高级',
        optional: '可选',
        never: '不重试',
        retries: '排队重试次数',
        retriesHint: '主模型排队（1305）时先退避重试几次，再降级。设为 0 表示直接降级。',
        cache: '复用相同识图结果',
        cacheHint: '同一张图、同一个问题、同一个模型，第二次直接返回上次结果，不再排队。',
        privateUrls: '允许读取本机/内网 URL',
        privateUrlsHint: '默认拒绝 http://127.0.0.1 与内网地址，防止被诱导访问本机服务。读本机图片请直接给文件路径。',
        mode: '模式',
        modeDescribe: '描述 / 提问',
        modeOcr: '只转录文字',
        modeAudit: '版式检查',
        modeHint: '版式检查按缺陷类别逐个提问，默认 4 个类别需要 4 次请求，较慢但能定位问题。',
        counterCheck: '反问校验',
        votes: '重复投票',
        counterCheckHint: '每条结论再问一次「假设它错了」，两次不一致的丢弃。更慢，但结论更可信。',
        defects: '发现的问题',
        noDefects: '没有发现可以指出位置的问题。',
        uncertainty: '不确定',
        degraded: '已降级到备用模型',
        cached: '来自缓存',
        auditNote: '免费模型对细小缺陷会漏检；把重复投票设为 3 能减少偶然结论，重要页面仍建议人工过一遍。',
        statusLine: '状态',
        ready: '可用',
        notReady: '缺少 API Key',
        cacheEntries: '缓存条数',
      },
      en: {
        section: 'Image reading',
        title: 'Image reading (free GLM vision models)',
        subtitle:
          'Gives the agent a tool that reads images: screenshots, photos, charts, scans. Tries the free glm-4.6v-flash first and falls back to glm-4v-flash while it is busy.',
        caution:
          'The agent is told not to reach for this tool on its own: the free models queue (1305) and their layout judgement is mostly wrong in practice. Call it when you explicitly ask for it; an image already pasted into the conversation is faster to look at directly.',
        baseUrl: 'Endpoint',
        baseUrlHint: 'The OpenAI-compatible base URL of the Zhipu platform; usually unchanged.',
        apiKey: 'API key',
        apiKeyHint:
          'Create one in the bigmodel.cn console. It is stored on this machine only, and this page shows a mask.',
        keyStored: 'stored',
        keyFromEnv: 'from an environment variable',
        keyMissing: 'not configured',
        keyReplace: 'leave empty to keep it',
        keyClear: 'Clear',
        model: 'Model',
        fallback: 'Fallback model',
        fallbackHint: 'Used automatically while the primary model is queued (1305). Leave empty to skip retrying.',
        thinking: 'Return the reasoning trace',
        thinkingHint: 'Only glm-4.6v-flash supports it. Slower, but better on dense charts.',
        timeout: 'Timeout (seconds)',
        toolName: 'Tool name',
        toolNameHint: 'The name the agent sees. A rename takes effect immediately.',
        systemPrompt: 'Extra instruction',
        systemPromptHint: 'Background added to every read. Optional.',
        save: 'Save',
        saving: 'Saving…',
        saved: 'Saved',
        reset: 'Restore defaults',
        testTitle: 'Try it',
        testPath: 'Image path or URL',
        testPrompt: 'Question (optional)',
        testRun: 'Read the image',
        testing: 'Reading…',
        testEmpty: 'Enter an image path or URL first',
        loadFailed: 'Settings could not be loaded',
        saveFailed: 'Save failed',
        testFailed: 'The read failed',
        configPath: 'Config file',
        advanced: 'Advanced',
        optional: 'optional',
        never: 'never',
        retries: 'Retries while queued',
        retriesHint: 'Back off and retry the primary model a few times before falling back. 0 falls back at once.',
        cache: 'Reuse identical readings',
        cacheHint: 'The same image, question and model returns the previous answer instead of queueing again.',
        privateUrls: 'Allow loopback and private URLs',
        privateUrlsHint:
          'By default http://127.0.0.1 and private ranges are refused, so a URL cannot reach local services. Use a file path for local images.',
        mode: 'Mode',
        modeDescribe: 'Describe / ask',
        modeOcr: 'Transcribe only',
        modeAudit: 'Layout check',
        modeHint:
          'The layout check asks one question per defect class: four requests by default, slower but able to point at the problem.',
        counterCheck: 'Counter-check each finding',
        votes: 'Votes',
        counterCheckHint:
          'Re-asks each finding as "what if this were wrong" and drops what does not survive. Slower, more trustworthy.',
        defects: 'Findings',
        noDefects: 'Nothing it could point at was found.',
        uncertainty: 'Uncertain',
        degraded: 'fell back to the secondary model',
        cached: 'from cache',
        auditNote:
          'The free model misses small defects; three votes cut out the lucky answers, but a human pass on important pages is still worth it.',
        statusLine: 'Status',
        ready: 'ready',
        notReady: 'no API key',
        cacheEntries: 'Cached readings',
      },
    };

    /**
     * Pick the copy for the interface language.
     * @param {string} active locale id from the host's locale service, when present.
     * @returns {object} the dictionary.
     */
    function labels(active) {
      var lang = (active || document.documentElement.lang || navigator.language || 'en').toLowerCase();
      return lang.indexOf('zh') === 0 ? TEXT.zh : TEXT.en;
    }

    /** Theme-token-only styles: the page must follow light and dark. */
    var css = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 18, maxWidth: 720 },
      card: {
        background: 'var(--dsw-alias-bg-layer-1, #fff)',
        border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
        borderRadius: 12,
        padding: '16px 18px',
      },
      headTitle: { fontSize: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary, inherit)', lineHeight: 1.4 },
      headSub: {
        marginTop: 4,
        fontSize: 12.5,
        lineHeight: 1.6,
        color: 'var(--dsw-alias-label-secondary, #6b7280)',
      },
      row: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 14 },
      caution: {
        marginTop: 10,
        padding: '8px 10px',
        borderRadius: 8,
        fontSize: 12,
        lineHeight: 1.6,
        border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
        background: 'var(--dsw-alias-bg-l1, #f9fafb)',
        color: 'var(--dsw-alias-label-secondary, #6b7280)',
      },
      label: { fontSize: 13, fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' },
      hint: { fontSize: 12, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary, #6b7280)' },
      input: {
        font: 'inherit',
        fontSize: 13,
        width: '100%',
        boxSizing: 'border-box',
        height: 34,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
        background: 'var(--dsw-alias-bg-base, #fff)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        outline: 'none',
      },
      area: {
        font: 'inherit',
        fontSize: 13,
        width: '100%',
        boxSizing: 'border-box',
        minHeight: 62,
        padding: '8px 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
        background: 'var(--dsw-alias-bg-base, #fff)',
        color: 'var(--dsw-alias-label-primary, inherit)',
        resize: 'vertical',
      },
      inline: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      primary: {
        font: 'inherit',
        cursor: 'pointer',
        border: 'none',
        background: 'var(--dsw-alias-brand-primary, #4f6ef7)',
        color: '#fff',
        height: 34,
        padding: '0 16px',
        borderRadius: 999,
        fontSize: 13,
        fontWeight: 500,
      },
      ghost: {
        font: 'inherit',
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-l2, #d1d5db)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, inherit)',
        height: 34,
        padding: '0 14px',
        borderRadius: 999,
        fontSize: 13,
      },
      status: { fontSize: 12.5, lineHeight: 1.6 },
      ok: { color: 'var(--dsw-alias-state-success-primary, #15803d)' },
      bad: { color: 'var(--dsw-alias-state-error-primary, #b91c1c)' },
      muted: { color: 'var(--dsw-alias-label-secondary, #6b7280)' },
      code: {
        fontFamily: 'ui-monospace, Menlo, monospace',
        fontSize: 11.5,
        color: 'var(--dsw-alias-label-secondary, #6b7280)',
        wordBreak: 'break-all',
      },
      result: {
        marginTop: 12,
        padding: '10px 12px',
        borderRadius: 8,
        background: 'var(--dsw-alias-bg-layer-2, #f6f7f9)',
        border: '1px solid var(--dsw-alias-border-l1, #e5e7eb)',
        fontSize: 13,
        lineHeight: 1.65,
        color: 'var(--dsw-alias-label-primary, inherit)',
        whiteSpace: 'pre-wrap',
        maxHeight: 320,
        overflow: 'auto',
      },
      foot: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 16, flexWrap: 'wrap' },
    };

    /**
     * One fetch against this plugin's own route.
     * @param {string} path route path.
     * @param {object} [init] fetch init.
     * @returns {Promise<object>} parsed JSON.
     */
    async function call(path, init) {
      var response = await fetch(path, Object.assign({ headers: { 'content-type': 'application/json' } }, init));
      var text = await response.text();
      var body;
      try {
        body = text === '' ? {} : JSON.parse(text);
      } catch (error) {
        throw new Error('HTTP ' + response.status + ': ' + text.slice(0, 200));
      }
      if (!response.ok) throw new Error(body && body.error ? body.error : 'HTTP ' + response.status);
      return body;
    }

    /**
     * The page. Renders the same form in both hosts (Settings section and the
     * bundle page).
     * @param {object} react the browser's React.
     * @param {() => object} useCopy a hook returning the current copy.
     * @returns {Function} a React component.
     */
    function makePage(react, useCopy) {
      var h = react.createElement;
      var useEffect = react.useEffect;
      var useState = react.useState;

      return function VisionSettingsPage() {
        var t = useCopy();
        var [loaded, setLoaded] = useState(false);
        var [error, setError] = useState('');
        var [note, setNote] = useState('');
        var [busy, setBusy] = useState(false);
        var [view, setView] = useState(null);
        var [draft, setDraft] = useState(null);
        var [keyDraft, setKeyDraft] = useState('');
        var [test, setTest] = useState({ path: '', prompt: '', mode: 'describe', counterCheck: false, votes: 1 });
        var [testState, setTestState] = useState({ busy: false, result: null, error: '' });

        async function load() {
          try {
            var next = await call('/glm-free-image-read/config');
            setView(next);
            setDraft(Object.assign({}, next.settings));
            setError('');
          } catch (failure) {
            setError(t.loadFailed + '：' + failure.message);
          } finally {
            setLoaded(true);
          }
        }

        useEffect(function () {
          void load();
        }, []);

        function field(key, value) {
          setDraft(function (current) {
            var next = Object.assign({}, current);
            next[key] = value;
            return next;
          });
        }

        async function save() {
          setBusy(true);
          setNote('');
          try {
            var payload = Object.assign({}, draft);
            if (keyDraft !== '') payload.apiKey = keyDraft;
            var next = await call('/glm-free-image-read/config', { method: 'POST', body: JSON.stringify(payload) });
            setView(next);
            setDraft(Object.assign({}, next.settings));
            setKeyDraft('');
            setNote(t.saved);
            setError('');
          } catch (failure) {
            setError(t.saveFailed + '：' + failure.message);
          } finally {
            setBusy(false);
          }
        }

        async function clearKey() {
          setBusy(true);
          try {
            var next = await call('/glm-free-image-read/config', { method: 'POST', body: JSON.stringify({ apiKey: '' }) });
            setView(next);
            setKeyDraft('');
            setNote(t.saved);
          } catch (failure) {
            setError(t.saveFailed + '：' + failure.message);
          } finally {
            setBusy(false);
          }
        }

        async function reset() {
          if (view === null) return;
          setDraft(Object.assign({}, view.settings, view.defaults));
          setNote('');
        }

        async function runTest() {
          if (test.path.trim() === '') {
            setTestState({ busy: false, result: null, error: t.testEmpty });
            return;
          }
          setTestState({ busy: true, result: null, error: '' });
          try {
            var result = await call('/glm-free-image-read/test', {
              method: 'POST',
              body: JSON.stringify({
                path: test.path,
                prompt: test.prompt,
                mode: test.mode,
                counterCheck: test.counterCheck === true,
                votes: test.votes === undefined ? 1 : test.votes,
              }),
            });
            if (result.ok === false) {
              setTestState({ busy: false, result: null, error: (result.code ? result.code + '：' : '') + result.message });
            } else {
              setTestState({ busy: false, result: result, error: '' });
            }
          } catch (failure) {
            setTestState({ busy: false, result: null, error: t.testFailed + '：' + failure.message });
          }
        }

        if (!loaded) return h('div', { style: Object.assign({}, css.hint, { padding: 4 }) }, '…');
        if (draft === null) {
          return h('div', { style: Object.assign({}, css.card) }, h('div', { style: css.bad }, error || t.loadFailed));
        }

        var key = view && view.key ? view.key : { configured: false, source: 'none', masked: '' };
        var models = (view && view.models) || [];

        function option(entry) {
          return h('option', { key: entry.id, value: entry.id }, entry.label || entry.id);
        }

        return h(
          'div',
          { style: css.wrap },

          h(
            'div',
            { style: css.card },
            h('div', { style: css.headTitle }, t.title),
            h('div', { style: css.headSub }, t.subtitle),
            h('div', { style: css.caution }, t.caution),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.baseUrl),
              h('input', {
                style: css.input,
                value: draft.baseUrl,
                spellCheck: false,
                onChange: function (event) {
                  field('baseUrl', event.target.value);
                },
              }),
              h('span', { style: css.hint }, t.baseUrlHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.apiKey),
              h(
                'div',
                { style: css.inline },
                h('input', {
                  style: Object.assign({}, css.input, { flex: 1, minWidth: 220 }),
                  type: 'password',
                  autoComplete: 'off',
                  placeholder: key.configured ? key.masked + '（' + t.keyReplace + '）' : t.keyMissing,
                  value: keyDraft,
                  onChange: function (event) {
                    setKeyDraft(event.target.value);
                  },
                }),
                key.configured
                  ? h(
                      'button',
                      {
                        type: 'button',
                        style: css.ghost,
                        disabled: busy,
                        onClick: function () {
                          void clearKey();
                        },
                      },
                      t.keyClear,
                    )
                  : null,
              ),
              h(
                'span',
                { style: Object.assign({}, css.hint, key.configured ? css.ok : css.muted) },
                key.configured
                  ? t.keyStored + (key.source === 'env' ? '（' + t.keyFromEnv + (key.envName ? '：' + key.envName : '') + '）' : '')
                  : t.keyMissing,
              ),
              h('span', { style: css.hint }, t.apiKeyHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.model),
              h(
                'select',
                {
                  style: css.input,
                  value: draft.model,
                  onChange: function (event) {
                    field('model', event.target.value);
                  },
                },
                models.map(option),
              ),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.fallback),
              h(
                'select',
                {
                  style: css.input,
                  value: draft.fallbackModel || '',
                  onChange: function (event) {
                    field('fallbackModel', event.target.value);
                  },
                },
                h('option', { key: '__none', value: '' }, t.never),
                models.map(option),
              ),
              h('span', { style: css.hint }, t.fallbackHint),
            ),

            h(
              'div',
              { style: css.row },
              h(
                'label',
                { style: Object.assign({}, css.inline, { cursor: 'pointer' }) },
                h('input', {
                  type: 'checkbox',
                  checked: draft.thinking === true,
                  onChange: function (event) {
                    field('thinking', event.target.checked);
                  },
                }),
                h('span', { style: css.label }, t.thinking),
              ),
              h('span', { style: css.hint }, t.thinkingHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.timeout),
              h('input', {
                style: Object.assign({}, css.input, { width: 120 }),
                type: 'number',
                min: 5,
                max: 300,
                step: 5,
                value: String(Math.round((draft.timeoutMs || 60000) / 1000)),
                onChange: function (event) {
                  var seconds = Number(event.target.value);
                  if (Number.isFinite(seconds) && seconds > 0) field('timeoutMs', Math.round(seconds * 1000));
                },
              }),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.toolName),
              h('input', {
                style: css.input,
                value: draft.toolName || '',
                spellCheck: false,
                onChange: function (event) {
                  field('toolName', event.target.value);
                },
              }),
              h('span', { style: css.hint }, t.toolNameHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.systemPrompt),
              h('textarea', {
                style: css.area,
                value: draft.systemPrompt || '',
                onChange: function (event) {
                  field('systemPrompt', event.target.value);
                },
              }),
              h('span', { style: css.hint }, t.systemPromptHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.retries),
              h('input', {
                style: Object.assign({}, css.input, { width: 100 }),
                type: 'number',
                min: 0,
                max: 3,
                step: 1,
                value: String(draft.retries === undefined ? 2 : draft.retries),
                onChange: function (event) {
                  var count = Number(event.target.value);
                  if (Number.isFinite(count) && count >= 0) field('retries', Math.round(count));
                },
              }),
              h('span', { style: css.hint }, t.retriesHint),
            ),

            h(
              'div',
              { style: css.row },
              h(
                'label',
                { style: Object.assign({}, css.inline, { cursor: 'pointer' }) },
                h('input', {
                  type: 'checkbox',
                  checked: draft.cache !== false,
                  onChange: function (event) {
                    field('cache', event.target.checked);
                  },
                }),
                h('span', { style: css.label }, t.cache),
              ),
              h('span', { style: css.hint }, t.cacheHint),
            ),

            h(
              'div',
              { style: css.row },
              h(
                'label',
                { style: Object.assign({}, css.inline, { cursor: 'pointer' }) },
                h('input', {
                  type: 'checkbox',
                  checked: draft.allowPrivateUrls === true,
                  onChange: function (event) {
                    field('allowPrivateUrls', event.target.checked);
                  },
                }),
                h('span', { style: css.label }, t.privateUrls),
              ),
              h('span', { style: css.hint }, t.privateUrlsHint),
            ),

            h(
              'div',
              { style: css.foot },
              h(
                'button',
                {
                  type: 'button',
                  style: css.primary,
                  disabled: busy,
                  onClick: function () {
                    void save();
                  },
                },
                busy ? t.saving : t.save,
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: css.ghost,
                  disabled: busy,
                  onClick: function () {
                    void reset();
                  },
                },
                t.reset,
              ),
              note ? h('span', { style: Object.assign({}, css.status, css.ok) }, note) : null,
              error ? h('span', { style: Object.assign({}, css.status, css.bad) }, error) : null,
            ),

            view && view.configPath ? h('div', { style: Object.assign({}, css.code, { marginTop: 12 }) }, t.configPath + '：' + view.configPath) : null,
          ),

          h(
            'div',
            { style: css.card },
            h('div', { style: css.headTitle }, t.testTitle),
            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.testPath),
              h('input', {
                style: css.input,
                value: test.path,
                spellCheck: false,
                placeholder: '/path/to/image.png  ·  https://example.com/a.png  ·  sha256:…',
                onChange: function (event) {
                  setTest(function (current) {
                    return Object.assign({}, current, { path: event.target.value });
                  });
                },
              }),
            ),
            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.mode),
              h(
                'select',
                {
                  style: css.input,
                  value: test.mode,
                  onChange: function (event) {
                    setTest(function (current) {
                      return Object.assign({}, current, { mode: event.target.value });
                    });
                  },
                },
                h('option', { key: 'describe', value: 'describe' }, t.modeDescribe),
                h('option', { key: 'ocr', value: 'ocr' }, t.modeOcr),
                h('option', { key: 'audit', value: 'audit' }, t.modeAudit),
              ),
              test.mode === 'audit'
                ? h(
                    'label',
                    { style: Object.assign({}, css.inline, { cursor: 'pointer' }) },
                    h('input', {
                      type: 'checkbox',
                      checked: test.counterCheck === true,
                      onChange: function (event) {
                        setTest(function (current) {
                          return Object.assign({}, current, { counterCheck: event.target.checked });
                        });
                      },
                    }),
                    h('span', { style: css.hint }, t.counterCheck),
                  )
                : null,
              test.mode === 'audit'
                ? h(
                    'label',
                    { style: css.inline },
                    h('span', { style: css.hint }, t.votes),
                    h('input', {
                      type: 'number',
                      min: 1,
                      max: 3,
                      step: 1,
                      style: Object.assign({}, css.input, { width: 70 }),
                      value: String(test.votes === undefined ? 1 : test.votes),
                      onChange: function (event) {
                        var count = Number(event.target.value);
                        setTest(function (current) {
                          return Object.assign({}, current, {
                            votes: Number.isFinite(count) ? Math.min(3, Math.max(1, Math.round(count))) : 1,
                          });
                        });
                      },
                    }),
                  )
                : null,
              h('span', { style: css.hint }, t.modeHint),
            ),

            h(
              'div',
              { style: css.row },
              h('span', { style: css.label }, t.testPrompt),
              h('input', {
                style: css.input,
                value: test.prompt,
                onChange: function (event) {
                  setTest(function (current) {
                    return Object.assign({}, current, { prompt: event.target.value });
                  });
                },
              }),
            ),
            h(
              'div',
              { style: css.foot },
              h(
                'button',
                {
                  type: 'button',
                  style: css.primary,
                  disabled: testState.busy,
                  onClick: function () {
                    void runTest();
                  },
                },
                testState.busy ? t.testing : t.testRun,
              ),
              testState.error
                ? h('span', { style: Object.assign({}, css.status, css.bad) }, testState.error)
                : null,
            ),
            testState.result ? renderTestResult(h, t, css, testState.result) : null,
          ),
        );
      };
    }

    /**
     * The "try it" result: the answer, any audit findings, and the call metadata.
     * @param {Function} h React.createElement.
     * @param {object} t copy.
     * @param {object} css styles.
     * @param {object} result a successful read.
     * @returns {object} a React node.
     */
    function renderTestResult(h, t, css, result) {
      var meta = [result.model || ''];
      if (result.mode && result.mode !== 'describe') meta.push(result.mode);
      var image = result.images && result.images[0];
      if (image) {
        if (image.width && image.height) meta.push(image.width + '×' + image.height);
        if (image.bytes) meta.push(Math.round(image.bytes / 1024) + ' KB');
      }
      if (result.elapsedMs) meta.push((result.elapsedMs / 1000).toFixed(1) + ' s');
      if (result.cacheHit === true) meta.push(t.cached);
      if (result.degraded === true) meta.push(t.degraded);

      var defects = Array.isArray(result.defects) ? result.defects.slice() : [];
      // Findings that only some votes reported are shown too, marked as such:
      // hiding them would make a flip-flopping model look decisive.
      if (Array.isArray(result.candidates)) {
        for (var index = 0; index < result.candidates.length; index += 1) {
          defects.push(Object.assign({}, result.candidates[index], { severity: 'possible' }));
        }
      }

      return h(
        'div',
        null,
        h('div', { style: css.result }, result.text),
        defects.length > 0
          ? h(
              'div',
              { style: { marginTop: 12 } },
              h('div', { style: Object.assign({}, css.label, { marginBottom: 6 }) }, t.defects + '（' + defects.length + '）'),
              defects.map(function (defect, index) {
                var box = Array.isArray(defect.bbox) ? ' @ ' + defect.bbox.join(', ') : '';
                return h(
                  'div',
                  { key: 'd' + index, style: Object.assign({}, css.code, { marginBottom: 6 }) },
                  '[' + defect.severity + '] ' + defect.type + '：' + defect.element + box + '\n' + (defect.evidence || ''),
                );
              }),
              h('div', { style: Object.assign({}, css.hint, { marginTop: 6 }) }, t.auditNote),
            )
          : null,
        Array.isArray(result.uncertainty) && result.uncertainty.length > 0
          ? h(
              'div',
              { style: { marginTop: 10 } },
              h('div', { style: css.label }, t.uncertainty),
              result.uncertainty.map(function (note, index) {
                return h('div', { key: 'u' + index, style: css.hint }, note);
              }),
            )
          : null,
        h('div', { style: Object.assign({}, css.code, { marginTop: 8 }) }, meta.filter(Boolean).join(' · ')),
      );
    }

    /**
     * One-line summary for the bundle page's collapsed view.
     * @param {object} view host view.
     * @param {object} t copy.
     * @returns {object} a React node.
     */
    function summaryLine(react, view, t) {
      if (view === null || view === undefined) return react.createElement('span', null, '…');
      var key = view.key || {};
      return react.createElement(
        'span',
        { style: { color: 'var(--dsw-alias-label-secondary, #6b7280)', fontSize: 12.5 } },
        (view.settings && view.settings.model ? view.settings.model : '') +
          ' · ' +
          (key.configured ? t.keyStored : t.keyMissing) +
          ' · ' +
          (view.settings && view.settings.toolName ? view.settings.toolName : ''),
      );
    }

    /**
     * Register both seats: the Settings page and the bundle page's form.
     * @param {object} ctx client plugin context.
     */
    function register(ctx) {
      var localeRef = { current: null };
      if (typeof ctx.inject === 'function') {
        ctx.inject(['locale'], function (scope) {
          localeRef.current = scope.locale;
          if (typeof scope.effect === 'function') {
            scope.effect(function () {
              return function () {
                localeRef.current = null;
              };
            }, 'glm-free-image-read: locale handle');
          }
        });
      }

      function active() {
        try {
          var snapshot = localeRef.current && localeRef.current.getSnapshot();
          return snapshot ? snapshot.active : '';
        } catch (error) {
          return '';
        }
      }

      var react;
      try {
        react = require('react');
      } catch (error) {
        console.error('[glm-free-image-read] settings page skipped: ' + error);
        return;
      }

      /**
       * The copy for the current locale, re-read on every render and
       * re-rendered whenever the host's locale changes.
       * @returns {object} the dictionary.
       */
      function useCopy() {
        var forced = react.useState(0)[1];
        react.useEffect(
          function () {
            var service = localeRef.current;
            if (!service || typeof service.subscribe !== 'function') return undefined;
            return service.subscribe(function () {
              forced(function (value) {
                return value + 1;
              });
            });
          },
          [localeRef.current],
        );
        return labels(active());
      }

      /** The page component, built once: state must survive re-renders. */
      var Page = makePage(react, useCopy);

      /** The bundle page: a summary line in the collapsed view, the form when expanded. */
      function BundlePage(props) {
        var t = useCopy();
        var [view, setView] = react.useState(null);
        var collapsed = props && props.view === 'summary';
        react.useEffect(
          function () {
            if (!collapsed) return undefined;
            var live = true;
            call('/glm-free-image-read/config')
              .then(function (next) {
                if (live) setView(next);
              })
              .catch(function () {});
            return function () {
              live = false;
            };
          },
          [collapsed],
        );
        if (collapsed) return summaryLine(react, view, t);
        return react.createElement(Page);
      }

      ctx.slots.inject('settings.section', function* () {
        yield ctx.slots.register(
          {
            name: 'settings.section',
            id: 'glm-free-image-read',
            order: 26,
            label: function () {
              return labels(active()).section;
            },
          },
          Page,
        );
      });

      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-glm-free-image-read' }, BundlePage);
      });
    }

    exports.apply = register;
    exports.inject = ['slots'];
    exports.__page = { labels: labels, TEXT: TEXT };
    return module.exports;
  },
});
