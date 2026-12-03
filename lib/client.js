/**
 * AgentSoul —— browser half: the "personality injection" settings page.
 *
 * Registers one `settings.section` page with four tabs:
 *   - 预设: named personality presets — save the live text as a preset,
 *     activate one, rename or delete it;
 *   - 人格文本: edit the live SOUL / IDENTITY / USER text (the active preset,
 *     or the built-in default backed by the global files);
 *   - 工作区: per-workspace behaviour — inject or not, pin a preset, and
 *     optional per-file overrides that win over both;
 *   - 配置: every remaining plugin setting (switches, memory, context budget,
 *     distillation and its model route), saved into `<data>/settings.json`.
 *
 * Host transport is same-origin HTTP only (`/api/agentsoul/*`), so the page has
 * no RPC dependency and degrades to a single readable error.
 *
 * This is a hand-written `__ModuleLoader__` bundle: `node --check lib/client.js`
 * validates the syntax (the file is an expression, not a module).
 */

window.__ModuleLoader__.load({
  id: '@agentsoul/dsh-agentsoul',
  factory: function (require) {
    // The factory returns a CJS-shaped exports object; `module` must exist in
    // this scope — the host never injects it (a missing declaration surfaces
    // as "import failed: module is not defined" and fails the whole web boot).
    var module = { exports: {} }
    var exports = module.exports

    var React = require('react')
    var h = React.createElement

    var API = '/api/agentsoul'

    /** The three files a workspace may override, in injection order. */
    var FILES = ['SOUL.md', 'IDENTITY.md', 'USER.md']

    var FILE_INFO = {
      'SOUL.md': {
        label: 'SOUL',
        hint: '判断与表达的核心：怎么想、优先级怎么排、怎么说话。最稳定的一份。',
      },
      'IDENTITY.md': {
        label: 'IDENTITY',
        hint: '我是谁：名字、身份、能力。保持简短，不写背景故事。',
      },
      'USER.md': {
        label: 'USER',
        hint: '关于漂泊者：长期偏好、习惯、记忆规则。',
      },
    }

    // ---- transport -------------------------------------------------------

    function readJson(res) {
      return res.text().then(function (text) {
        var data = null
        try {
          data = text === '' ? null : JSON.parse(text)
        } catch (error) {
          data = null
        }
        if (!res.ok) {
          var message = data !== null && data.error ? data.error : 'HTTP ' + res.status
          var failure = new Error(message)
          failure.status = res.status
          throw failure
        }
        return data
      })
    }

    function apiGet(path) {
      return fetch(API + path, { cache: 'no-store', credentials: 'same-origin' }).then(readJson)
    }

    function apiPost(path, body) {
      return fetch(API + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body === undefined ? {} : body),
      }).then(readJson)
    }

    // ---- small helpers ---------------------------------------------------

    /** Session working directory carried by the slot props, in any shape. */
    function readCwd(props) {
      if (props === null || props === undefined) return ''
      var session = props.session
      if (session !== null && typeof session === 'object') {
        if (session.header !== null && typeof session.header === 'object' && typeof session.header.cwd === 'string') {
          return session.header.cwd
        }
        if (typeof session.cwd === 'string') return session.cwd
      }
      if (typeof props.cwd === 'string') return props.cwd
      return ''
    }

    /** Last path segment, for a card title. */
    function baseName(path) {
      if (typeof path !== 'string' || path === '') return '工作区'
      var parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
      return parts.length === 0 ? path : parts[parts.length - 1]
    }

    /** Middle-truncate a long path so the card height stays fixed. */
    function shortPath(path) {
      if (typeof path !== 'string' || path === '') return ''
      if (path.length <= 64) return path
      return path.slice(0, 28) + '…' + path.slice(-32)
    }

    function charLabel(n) {
      return (n || 0) + ' 字'
    }

    // ---- page ------------------------------------------------------------

    function AgentSoulSection(props) {
      var cwd = readCwd(props)

      var [data, setData] = React.useState(null)
      var [loading, setLoading] = React.useState(true)
      var [error, setError] = React.useState('')
      var [notice, setNotice] = React.useState(null)
      var [tab, setTab] = React.useState('presets')
      var [globalDirty, setGlobalDirty] = React.useState({})
      var [expanded, setExpanded] = React.useState({})
      var [wsText, setWsText] = React.useState({})
      var [wsDirty, setWsDirty] = React.useState({})
      var [newPath, setNewPath] = React.useState('')
      var [busy, setBusy] = React.useState('')
      var [presetName, setPresetName] = React.useState('')
      var [renaming, setRenaming] = React.useState({ id: '', value: '' })
      var [configData, setConfigData] = React.useState(null)
      var [cfgDraft, setCfgDraft] = React.useState({})
      var [secretClear, setSecretClear] = React.useState(false)

      var diskRef = React.useRef({})
      var cfgBaseRef = React.useRef({})

      /** Adopt a server payload, keeping edits the user has not saved yet. */
      function adopt(payload) {
        if (payload === null || payload === undefined) return
        var disk = payload.files || {}
        var previousDisk = diskRef.current
        diskRef.current = disk
        setData(payload)
        setGlobalDirty(function (drafts) {
          var next = {}
          FILES.forEach(function (name) {
            var draft = drafts[name]
            var unsaved = draft !== undefined && draft !== previousDisk[name]
            next[name] = unsaved ? draft : (disk[name] || '')
          })
          return next
        })
      }

      function load(options) {
        setLoading(true)
        setError('')
        var query = cwd === '' ? '' : '?cwd=' + encodeURIComponent(cwd)
        apiGet('/state' + query).then(function (payload) {
          adopt(payload)
          if (!(options !== null && options !== undefined && options.keepNotice)) setNotice(null)
        }).catch(function (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
        }).finally(function () {
          setLoading(false)
        })
      }

      React.useEffect(function () {
        load()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [cwd])

      /** The config payload is only fetched once, when its tab is opened. */
      React.useEffect(function () {
        if (tab === 'config' && configData === null) loadConfig()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [tab])

      function toast(kind, text) {
        setNotice({ kind: kind, text: text })
        window.setTimeout(function () {
          setNotice(function (current) {
            return current !== null && current.text === text ? null : current
          })
        }, 4000)
      }

      function run(label, promise, done) {
        setBusy(label)
        setError('')
        return promise.then(function (payload) {
          if (payload !== null && payload !== undefined && done !== undefined) done(payload)
          return payload
        }).catch(function (failure) {
          setError(String(failure && failure.message ? failure.message : failure))
        }).finally(function () {
          setBusy('')
        })
      }

      // ---- global tab --------------------------------------------------

      function saveGlobal(name) {
        var text = globalDirty[name] === undefined ? '' : globalDirty[name]
        void run('global:' + name, apiPost('/global', { file: name, text: text }), function (payload) {
          adopt(payload)
          toast('ok', '已保存 ' + name + '，下一轮请求就生效')
        })
      }

      function resetGlobal(name) {
        setGlobalDirty(function (drafts) {
          var next = Object.assign({}, drafts)
          next[name] = diskRef.current[name] || ''
          return next
        })
      }

      // ---- workspace tab ------------------------------------------------

      function toggleExpanded(workspace) {
        var key = workspace.key
        var next = !expanded[key]
        setExpanded(function (current) {
          var copy = Object.assign({}, current)
          copy[key] = next
          return copy
        })
        if (!next || wsText[key] !== undefined) return
        void run('read:' + key, apiGet('/workspace?path=' + encodeURIComponent(workspace.path)).then(function (payload) {
          var entry = payload && payload.workspace ? payload.workspace : { text: {} }
          setWsText(function (current) {
            var copy = Object.assign({}, current)
            copy[key] = {
              'SOUL.md': (entry.text && entry.text['SOUL.md']) || '',
              'IDENTITY.md': (entry.text && entry.text['IDENTITY.md']) || '',
              'USER.md': (entry.text && entry.text['USER.md']) || '',
            }
            return copy
          })
          setWsDirty(function (current) {
            var copy = Object.assign({}, current)
            copy[key] = false
            return copy
          })
        }))
      }

      function editWorkspace(workspace, name, value) {
        setWsText(function (current) {
          var copy = Object.assign({}, current)
          var entry = Object.assign({}, copy[workspace.key] || {})
          entry[name] = value
          copy[workspace.key] = entry
          return copy
        })
        setWsDirty(function (current) {
          var copy = Object.assign({}, current)
          copy[workspace.key] = true
          return copy
        })
      }

      function saveWorkspace(workspace, files) {
        var body = { path: workspace.path, title: workspace.title }
        if (files !== undefined) body.files = files
        void run('save:' + workspace.key, apiPost('/workspace', body), function (payload) {
          adopt(payload)
          if (files !== undefined) {
            setWsDirty(function (current) {
              var copy = Object.assign({}, current)
              copy[workspace.key] = false
              return copy
            })
            setWsText(function (current) {
              var copy = Object.assign({}, current)
              var entry = Object.assign({}, copy[workspace.key] || {})
              FILES.forEach(function (name) {
                entry[name] = ''
              })
              copy[workspace.key] = entry
              return copy
            })
          }
          toast('ok', files === undefined ? '已更新工作区设置' : '已保存 ' + baseName(workspace.path) + ' 的覆盖')
        })
      }

      function setEnabled(workspace, enabled) {
        void run('enable:' + workspace.key, apiPost('/workspace', { path: workspace.path, title: workspace.title, enabled: enabled }), function (payload) {
          adopt(payload)
          toast('ok', enabled ? '这个工作区恢复注入' : '这个工作区已停用注入')
        })
      }

      function clearWorkspace(workspace) {
        void run('clear:' + workspace.key, apiPost('/workspace', { path: workspace.path, files: { 'SOUL.md': '', 'IDENTITY.md': '', 'USER.md': '' } }), function (payload) {
          adopt(payload)
          setWsText(function (current) {
            var copy = Object.assign({}, current)
            copy[workspace.key] = { 'SOUL.md': '', 'IDENTITY.md': '', 'USER.md': '' }
            return copy
          })
          setWsDirty(function (current) {
            var copy = Object.assign({}, current)
            copy[workspace.key] = false
            return copy
          })
          toast('ok', '已清空该工作区的覆盖，回到全局人格')
        })
      }

      function removeWorkspace(workspace) {
        void run('remove:' + workspace.key, apiPost('/workspace/remove', { path: workspace.path }), function (payload) {
          adopt(payload)
          toast('ok', '已删除该工作区的设置')
        })
      }

      function addWorkspace() {
        var path = newPath.trim()
        if (path === '') return
        void run('add', apiPost('/workspace', { path: path, files: {} }), function (payload) {
          adopt(payload)
          setNewPath('')
          toast('ok', '已加入：' + path)
        })
      }

      // ---- presets ------------------------------------------------------

      function presetRows() {
        return data !== null && Array.isArray(data.presets) ? data.presets : []
      }

      /** True when the editor holds text that differs from what is on disk. */
      function hasDraft() {
        return FILES.some(function (name) {
          var draft = globalDirty[name]
          return draft !== undefined && draft !== (diskRef.current[name] || '')
        })
      }

      /** Replace the editor with the server's live text, dropping drafts. */
      function switchAdopt(payload) {
        var disk = payload.files || {}
        diskRef.current = disk
        setData(payload)
        var next = {}
        FILES.forEach(function (name) { next[name] = disk[name] || '' })
        setGlobalDirty(next)
      }

      function activatePreset(preset) {
        if (hasDraft()) {
          toast('err', '有未保存的修改，先保存或还原再切换')
          return
        }
        void run('preset:activate', apiPost('/preset/activate', { id: preset.id, cwd: cwd }), function (payload) {
          switchAdopt(payload)
          toast('ok', '已切换到「' + preset.name + '」，下一轮请求生效')
        })
      }

      function saveAsPreset() {
        if (hasDraft()) {
          toast('err', '当前有未保存的修改，先保存再存成预设')
          return
        }
        var name = presetName.trim()
        if (name === '') return
        var body = { name: name, cwd: cwd }
        if (data !== null && typeof data.activePreset === 'string') body.from = data.activePreset
        void run('preset:create', apiPost('/preset/save', body), function (payload) {
          adopt(payload)
          setPresetName('')
          var saved = payload !== null && payload.preset ? payload.preset : {}
          toast('ok', '已保存预设「' + (saved.name || name) + '」')
        })
      }

      function startRename(preset) {
        setRenaming({ id: preset.id, value: preset.name })
      }

      function cancelRename() {
        setRenaming({ id: '', value: '' })
      }

      function commitRename(preset) {
        var name = renaming.value.trim()
        if (name === '') {
          cancelRename()
          return
        }
        void run('preset:rename', apiPost('/preset/save', { id: preset.id, name: name, cwd: cwd }), function (payload) {
          adopt(payload)
          cancelRename()
          toast('ok', '已重命名为「' + name + '」')
        })
      }

      function deletePreset(preset) {
        var asked = '删除预设「' + preset.name + '」？里面的文本会一起删掉。'
        if (typeof window.confirm === 'function' && !window.confirm(asked)) return
        void run('preset:delete', apiPost('/preset/delete', { id: preset.id, cwd: cwd }), function (payload) {
          // Only a deleted ACTIVE preset changes what the editor shows; keep
          // the drafts when the target stays the same.
          var sameTarget = data !== null && payload !== null && payload.activePreset === data.activePreset
          if (sameTarget) adopt(payload)
          else switchAdopt(payload)
          toast('ok', '已删除预设「' + preset.name + '」')
        })
      }

      function setWorkspacePreset(workspace, value) {
        void run('pin:' + workspace.key, apiPost('/workspace', {
          path: workspace.path,
          title: workspace.title,
          preset: value,
        }), function (payload) {
          adopt(payload)
          toast('ok', value === '' ? '这个工作区跟随全局预设' : '这个工作区已绑定预设')
        })
      }

      // ---- config ------------------------------------------------------

      /** Editable values as strings/booleans; also the dirty-check baseline. */
      function draftFrom(config) {
        var draft = {}
        if (config === null || config === undefined) return draft
        ;(config.groups || []).forEach(function (group) {
          ;(group.fields || []).forEach(function (field) {
            if (field.type === 'readonly' || field.type === 'secret') return
            draft[field.key] = field.type === 'number' ? String(field.value === undefined ? '' : field.value) : field.value
          })
        })
        return draft
      }

      /** Adopt a config payload (GET /config or the config result of a save). */
      function applyConfig(payload) {
        var config = payload !== null && payload !== undefined && payload.config ? payload.config : null
        setConfigData(config)
        var draft = draftFrom(config)
        cfgBaseRef.current = draft
        setCfgDraft(draft)
        setSecretClear(false)
      }

      function loadConfig() {
        void run('config:load', apiGet('/config'), function (payload) { applyConfig(payload) })
      }

      function setDraft(key, value) {
        setCfgDraft(function (current) {
          var next = Object.assign({}, current)
          next[key] = value
          return next
        })
      }

      function fieldDirty(field) {
        if (field.type === 'readonly') return false
        if (field.type === 'secret') {
          if (secretClear) return true
          var typed = cfgDraft[field.key]
          return typeof typed === 'string' && typed.trim() !== ''
        }
        return cfgDraft[field.key] !== cfgBaseRef.current[field.key]
      }

      function dirtyCount(config) {
        var count = 0
        ;((config !== null && config !== undefined && config.groups) || []).forEach(function (group) {
          ;(group.fields || []).forEach(function (field) {
            if (fieldDirty(field)) count++
          })
        })
        return count
      }

      function saveConfig() {
        if (configData === null) return
        var patch = {}
        ;(configData.groups || []).forEach(function (group) {
          ;(group.fields || []).forEach(function (field) {
            if (!fieldDirty(field)) return
            if (field.type === 'secret') {
              patch[field.key] = secretClear ? '' : String(cfgDraft[field.key]).trim()
              return
            }
            var value = cfgDraft[field.key]
            if (field.type === 'number') {
              var number = Number(value)
              if (!isFinite(number)) return
              patch[field.key] = number
              return
            }
            patch[field.key] = value
          })
        })
        if (Object.keys(patch).length === 0) {
          toast('ok', '没有改动')
          return
        }
        void run('config:save', apiPost('/config', { patch: patch, cwd: cwd }), function (payload) {
          if (payload !== null && payload.files !== undefined) adopt(payload)
          applyConfig(payload)
          var changed = payload !== null && Array.isArray(payload.changed) ? payload.changed.length : 0
          toast('ok', '已保存 ' + changed + ' 项配置，下一轮请求生效')
        })
      }

      function resetConfig() {
        var asked = '恢复为 profile 的默认配置？settings.json 里的覆盖会被删除。'
        if (typeof window.confirm === 'function' && !window.confirm(asked)) return
        void run('config:reset', apiPost('/config/reset', { cwd: cwd }), function (payload) {
          if (payload !== null && payload.files !== undefined) adopt(payload)
          applyConfig(payload)
          toast('ok', '已恢复默认配置')
        })
      }

      var EFFECT_LABEL = { live: '立即生效', rebuild: '保存后重建', restart: '需重启' }

      function renderConfig() {
        if (configData === null) {
          return h('div', { className: 'as-pane' },
            h('div', { className: 'as-loading' }, busy === 'config:load' ? '正在读取配置…' : '配置暂时读不到'))
        }
        var dirty = dirtyCount(configData)
        return h('div', { className: 'as-pane' },
          h('p', { className: 'as-note' }, '配置写在 ' + configData.file + '，叠在 profile 的 cordis.patch.yml 之上。保存即生效：开关下一轮请求就能看到，换后端或换蒸馏模型会当场重建对应引擎。'),
          h('div', { className: 'as-row' },
            h('button', {
              className: 'as-btn as-btn-primary',
              disabled: busy !== '' || dirty === 0,
              onClick: saveConfig,
            }, busy === 'config:save' ? '保存中…' : '保存配置' + (dirty > 0 ? '（' + dirty + '）' : '')),
            h('button', { className: 'as-btn', disabled: busy !== '', onClick: loadConfig }, '重新读取'),
            h('button', {
              className: 'as-btn as-btn-danger',
              disabled: busy !== '' || configData.overrides !== true,
              onClick: resetConfig,
            }, '恢复默认'),
            configData.overrides === true
              ? h('span', { className: 'as-tag as-tag-on' }, '已覆盖 profile 默认')
              : h('span', { className: 'as-tag' }, '跟随 profile 默认')
          ),
          (configData.groups || []).map(renderConfigGroup)
        )
      }

      function renderConfigGroup(group) {
        return h('section', { className: 'as-card', key: group.id },
          h('div', { className: 'as-card-head' },
            h('div', { className: 'as-card-title' }, h('span', null, group.title)),
            h('span', { className: 'as-count' }, (group.fields || []).length + ' 项')
          ),
          group.hint ? h('p', { className: 'as-hint' }, group.hint) : null,
          h('div', { className: 'as-fields' }, (group.fields || []).map(renderConfigField))
        )
      }

      function renderConfigField(field) {
        var label = field.unit !== undefined ? field.label + '（' + field.unit + '）' : field.label
        var control
        if (field.type === 'boolean') {
          control = h('input', {
            type: 'checkbox',
            checked: cfgDraft[field.key] === true,
            disabled: busy !== '',
            onChange: function (event) { setDraft(field.key, event.target.checked) },
          })
        } else if (field.type === 'enum') {
          control = h('select', {
            className: 'as-select as-select-wide',
            value: cfgDraft[field.key],
            disabled: busy !== '',
            onChange: function (event) { setDraft(field.key, event.target.value) },
          }, (field.options || []).map(function (option) {
            return h('option', { key: option.value, value: option.value }, option.label || option.value)
          }))
        } else if (field.type === 'number') {
          control = h('input', {
            className: 'as-input as-input-num',
            type: 'number',
            min: field.min,
            max: field.max,
            step: field.step,
            value: cfgDraft[field.key] === undefined ? '' : cfgDraft[field.key],
            disabled: busy !== '',
            onChange: function (event) { setDraft(field.key, event.target.value) },
          })
        } else if (field.type === 'string') {
          control = h('input', {
            className: 'as-input',
            type: 'text',
            value: cfgDraft[field.key] === undefined ? '' : cfgDraft[field.key],
            placeholder: field.placeholder || '',
            disabled: busy !== '',
            onChange: function (event) { setDraft(field.key, event.target.value) },
          })
        } else if (field.type === 'secret') {
          control = h('div', { className: 'as-row' },
            h('input', {
              className: 'as-input',
              type: 'password',
              autoComplete: 'off',
              value: secretClear ? '' : (cfgDraft[field.key] || ''),
              placeholder: field.configured === true && !secretClear ? '已配置，留空不修改' : '未配置',
              disabled: busy !== '',
              onChange: function (event) { setDraft(field.key, event.target.value) },
            }),
            secretClear
              ? h('button', { className: 'as-btn', onClick: function () { setSecretClear(false) } }, '取消清除')
              : h('button', {
                  className: 'as-btn as-btn-danger',
                  disabled: busy !== '' || field.configured !== true,
                  onClick: function () { setSecretClear(true) },
                }, '清除')
          )
        } else {
          control = h('code', { className: 'as-code' }, field.value)
        }
        var dirty = fieldDirty(field)
        var showDefault = field.type !== 'readonly' && field.default !== undefined
          && String(cfgDraft[field.key]) !== String(field.default)
        return h('div', { className: 'as-field' + (dirty ? ' as-field-dirty' : ''), key: field.key },
          h('label', { className: 'as-field-label' }, label),
          h('div', { className: 'as-field-control' }, control),
          h('div', { className: 'as-field-meta' },
            h('span', { className: 'as-tag' + (field.effect === 'live' ? '' : ' as-tag-off') }, EFFECT_LABEL[field.effect] || '立即生效'),
            showDefault ? h('span', { className: 'as-hint-inline' }, '默认 ' + field.default) : null,
            dirty ? h('span', { className: 'as-dirty' }, '未保存') : null
          )
        )
      }

      // ---- render ------------------------------------------------------

      if (loading && data === null) {
        return h('div', { className: 'as-root' }, h('div', { className: 'as-loading' }, '正在读取人格文件…'))
      }

      var workspaces = data !== null && Array.isArray(data.workspaces) ? data.workspaces : []
      var presetList = presetRows()
      var activeName = '默认'
      presetList.forEach(function (entry) { if (entry.active === true) activeName = entry.name })

      return h('div', { className: 'as-root' },
        h('div', { className: 'as-head' },
          h('div', null,
            h('h3', { className: 'as-title' }, '人格注入'),
            h('p', { className: 'as-sub' }, '预设 = 一套命名的人格文本。切换预设只是选择，不改写任何一份；每个工作区还可以单独绑定一个预设。')
          ),
          h('button', {
            className: 'as-btn',
            disabled: busy !== '' || loading,
            onClick: function () { load() },
            title: '从磁盘重新读取',
          }, '重新读取')
        ),

        error !== '' ? h('div', { className: 'as-error' }, error) : null,
        notice !== null ? h('div', { className: 'as-toast ' + (notice.kind === 'ok' ? 'as-toast-ok' : 'as-toast-err') }, notice.text) : null,

        h('div', { className: 'as-tabs' },
          h('button', {
            className: 'as-tab' + (tab === 'presets' ? ' as-tab-on' : ''),
            onClick: function () { setTab('presets') },
          }, '预设（' + presetList.length + '）'),
          h('button', {
            className: 'as-tab' + (tab === 'global' ? ' as-tab-on' : ''),
            onClick: function () { setTab('global') },
          }, '人格文本'),
          h('button', {
            className: 'as-tab' + (tab === 'workspaces' ? ' as-tab-on' : ''),
            onClick: function () { setTab('workspaces') },
          }, '工作区（' + workspaces.filter(function (entry) { return entry.configured === true }).length + ' 个已设置）'),
          h('button', {
            className: 'as-tab' + (tab === 'config' ? ' as-tab-on' : ''),
            onClick: function () { setTab('config') },
          }, '配置')
        ),

        tab === 'presets'
          ? renderPresets()
          : tab === 'global'
            ? renderGlobal()
            : tab === 'workspaces'
              ? renderWorkspaces()
              : renderConfig(),

        h('div', { className: 'as-foot' },
          h('span', null, '当前预设：'),
          h('code', { className: 'as-code' }, activeName),
          h('span', null, '· 数据目录：'),
          h('code', { className: 'as-code' }, data !== null && data.dataPath ? data.dataPath : '—'),
          h('span', null, '· 改动下一轮请求生效，无需重启')
        )
      )

      function renderPresets() {
        var active = data !== null && typeof data.activePreset === 'string' ? data.activePreset : 'default'
        return h('div', { className: 'as-pane' },
          h('p', { className: 'as-note' }, '「默认」就是全局那三份 SOUL / IDENTITY / USER 文件。启用某个预设后，它成为所有工作区的默认人格（单个工作区可以另外绑定）。切换不改写任何文件，随时切得回来；STATE.md 不随预设走，它始终是当前任务状态。'),

          h('div', { className: 'as-add' },
            h('input', {
              className: 'as-input',
              placeholder: '新预设的名字，例如 爱弥斯 / 冷静模式',
              value: presetName,
              onChange: function (event) { setPresetName(event.target.value) },
              onKeyDown: function (event) { if (event.key === 'Enter') saveAsPreset() },
            }),
            h('button', {
              className: 'as-btn as-btn-primary',
              disabled: busy !== '' || presetName.trim() === '',
              onClick: saveAsPreset,
            }, '把当前文本存成预设')
          ),

          presetList.map(function (preset) { return renderPreset(preset, active) })
        )
      }

      function renderPreset(preset, active) {
        var isActive = preset.active === true || preset.id === active
        var editing = renaming.id === preset.id
        var files = preset.files || {}
        var parts = FILES.map(function (name) { return name.replace('.md', '') + ' ' + (files[name] || 0) })
        return h('section', { className: 'as-card' + (isActive ? ' as-card-current' : ''), key: preset.id },
          h('div', { className: 'as-card-head' },
            h('div', { className: 'as-card-title' },
              editing
                ? h('input', {
                    className: 'as-input as-input-sm',
                    value: renaming.value,
                    onChange: function (event) { setRenaming({ id: preset.id, value: event.target.value }) },
                    onKeyDown: function (event) {
                      if (event.key === 'Enter') commitRename(preset)
                      if (event.key === 'Escape') cancelRename()
                    },
                  })
                : h('span', null, preset.name),
              isActive ? h('span', { className: 'as-tag as-tag-now' }, '当前') : null,
              preset.builtin === true ? h('span', { className: 'as-tag' }, '内置') : null
            ),
            h('span', { className: 'as-count' }, (preset.chars || 0) + ' 字')
          ),
          h('p', { className: 'as-hint' }, parts.join(' · ')),

          h('div', { className: 'as-row' },
            isActive
              ? h('button', { className: 'as-btn', disabled: true }, '已启用')
              : h('button', {
                  className: 'as-btn as-btn-primary',
                  disabled: busy !== '',
                  onClick: function () { activatePreset(preset) },
                }, busy === 'preset:activate' ? '切换中…' : '启用'),
            editing
              ? h('button', {
                  className: 'as-btn as-btn-primary',
                  disabled: busy !== '' || renaming.value.trim() === '',
                  onClick: function () { commitRename(preset) },
                }, '保存名字')
              : h('button', {
                  className: 'as-btn',
                  disabled: busy !== '' || preset.builtin === true,
                  onClick: function () { startRename(preset) },
                }, '重命名'),
            editing ? h('button', { className: 'as-btn', onClick: cancelRename }, '取消') : null,
            preset.builtin === true
              ? h('span', { className: 'as-hint-inline' }, '直接在「人格文本」里改')
              : h('button', {
                  className: 'as-btn as-btn-danger',
                  disabled: busy !== '',
                  onClick: function () { deletePreset(preset) },
                }, '删除')
          )
        )
      }

      function renderGlobal() {
        var editing = data !== null && data.editingPreset !== null && data.editingPreset !== undefined
          ? data.editingPreset.name
          : '默认（全局文件）'
        return h('div', { className: 'as-pane' },
          h('p', { className: 'as-note' }, '正在编辑：' + editing + '。这三份会拼成一段稳定前缀注入每次请求；某一份留空时会沿用全局那三份的对应内容。工作区写了同名覆盖的优先于预设，其次才是当前预设。'),
          FILES.map(function (name) {
            var draft = globalDirty[name] === undefined ? '' : globalDirty[name]
            var dirty = draft !== (diskRef.current[name] || '')
            var info = FILE_INFO[name]
            return h('section', { className: 'as-card', key: name },
              h('div', { className: 'as-card-head' },
                h('div', { className: 'as-card-title' },
                  h('span', { className: 'as-tag' }, name),
                  h('span', null, info.label)
                ),
                h('span', { className: 'as-count' }, charLabel(draft.length) + (dirty ? ' · 未保存' : ''))
              ),
              h('p', { className: 'as-hint' }, info.hint),
              h('textarea', {
                className: 'as-text',
                rows: 12,
                spellCheck: false,
                value: draft,
                onChange: function (event) {
                  var value = event.target.value
                  setGlobalDirty(function (current) {
                    var copy = Object.assign({}, current)
                    copy[name] = value
                    return copy
                  })
                },
              }),
              h('div', { className: 'as-row' },
                h('button', {
                  className: 'as-btn as-btn-primary',
                  disabled: busy !== '' || !dirty,
                  onClick: function () { saveGlobal(name) },
                }, busy === 'global:' + name ? '保存中…' : '保存'),
                h('button', {
                  className: 'as-btn',
                  disabled: busy !== '' || !dirty,
                  onClick: function () { resetGlobal(name) },
                }, '还原'),
                dirty ? h('span', { className: 'as-dirty' }, '有未保存的修改') : null
              )
            )
          })
        )
      }

      function renderWorkspaces() {
        return h('div', { className: 'as-pane' },
          h('p', { className: 'as-note' }, '没单独设置过的工作区跟随全局预设。可以给某个工作区绑定一个预设（比如写作工作区用另外一种人格），再加上按文件的覆盖；停用注入后，该工作区的会话完全不注入人格、状态和记忆。'),

          workspaces.length === 0
            ? h('div', { className: 'as-empty' }, '还没有工作区。先在左侧打开或新建一个工作区，或手动添加路径。')
            : workspaces.map(function (workspace) { return renderWorkspace(workspace) }),

          h('div', { className: 'as-add' },
            h('input', {
              className: 'as-input',
              placeholder: '手动添加工作区路径，例如 F:\\DSHProjects\\Test1',
              value: newPath,
              onChange: function (event) { setNewPath(event.target.value) },
              onKeyDown: function (event) { if (event.key === 'Enter') addWorkspace() },
            }),
            h('button', {
              className: 'as-btn as-btn-primary',
              disabled: busy !== '' || newPath.trim() === '',
              onClick: addWorkspace,
            }, '加入')
          )
        )
      }

      function renderWorkspace(workspace) {
        var key = workspace.key
        var configured = workspace.configured === true
        var enabled = workspace.enabled !== false
        var overridden = Array.isArray(workspace.overridden) ? workspace.overridden : []
        var isOpen = expanded[key] === true
        var isCurrent = cwd !== '' && workspace.path === cwd
        var pinned = typeof workspace.preset === 'string' ? workspace.preset : ''
        // A preset deleted after being pinned degrades to "follow global".
        var pinnedValid = pinned !== '' && presetList.some(function (entry) { return entry.id === pinned })
        var pinnedValue = pinnedValid ? pinned : ''
        var pinnedName = ''
        presetList.forEach(function (entry) { if (pinnedValid && entry.id === pinned) pinnedName = entry.name })
        var tagText = !configured
          ? '跟随全局'
          : enabled
            ? (overridden.length === 0 ? (pinnedName !== '' ? '预设：' + pinnedName : '已设置') : overridden.length + ' 项覆盖')
            : '已停用'
        var draft = wsText[key] || { 'SOUL.md': '', 'IDENTITY.md': '', 'USER.md': '' }

        return h('section', { className: 'as-card' + (isCurrent ? ' as-card-current' : ''), key: key },
          h('div', { className: 'as-card-head' },
            h('div', { className: 'as-card-title' },
              h('span', null, workspace.title ? workspace.title : baseName(workspace.path)),
              isCurrent ? h('span', { className: 'as-tag as-tag-now' }, '当前') : null
            ),
            h('span', { className: 'as-tag' + (enabled ? '' : ' as-tag-off') }, tagText)
          ),
          h('code', { className: 'as-path', title: workspace.path }, shortPath(workspace.path)),

          h('label', { className: 'as-toggle' },
            h('input', {
              type: 'checkbox',
              checked: enabled,
              disabled: busy !== '',
              onChange: function (event) { setEnabled(workspace, event.target.checked) },
            }),
            h('span', { className: 'as-toggle-body' },
              h('span', { className: 'as-toggle-title' }, '在这个工作区注入人格'),
              h('span', { className: 'as-toggle-hint' }, enabled ? '人格 / 状态 / 记忆都会注入' : '全部不注入，会话保持纯工具行为')
            )
          ),

          h('div', { className: 'as-select-row' },
            h('span', { className: 'as-select-label' }, '人格预设'),
            h('select', {
              className: 'as-select',
              value: pinnedValue,
              disabled: busy !== '' || !enabled,
              onChange: function (event) { setWorkspacePreset(workspace, event.target.value) },
            },
              h('option', { value: '' }, '跟随全局（' + activeName + '）'),
              presetList.map(function (entry) {
                return h('option', { key: entry.id, value: entry.id }, entry.name)
              })
            ),
            h('span', { className: 'as-hint-inline' }, '只对这个工作区生效')
          ),

          h('div', { className: 'as-row' },
            h('button', {
              className: 'as-btn',
              disabled: busy !== '',
              onClick: function () { toggleExpanded(workspace) },
            }, isOpen ? '收起覆盖' : '编辑覆盖' + (overridden.length > 0 ? '（' + overridden.length + '）' : '')),
            configured ? h('button', {
              className: 'as-btn',
              disabled: busy !== '' || overridden.length === 0,
              onClick: function () { clearWorkspace(workspace) },
            }, '清空覆盖') : null,
            configured ? h('button', {
              className: 'as-btn as-btn-danger',
              disabled: busy !== '',
              onClick: function () { removeWorkspace(workspace) },
            }, '删除设置') : null
          ),

          isOpen ? h('div', { className: 'as-overrides' },
            FILES.map(function (name) {
              var text = draft[name] === undefined ? '' : draft[name]
              return h('div', { className: 'as-override', key: name },
                h('div', { className: 'as-override-head' },
                  h('span', { className: 'as-tag' }, name),
                  h('span', { className: 'as-hint-inline' }, text.trim() === '' ? '留空 = 沿用全局' : charLabel(text.length)),
                  workspace.files && workspace.files[name] > 0 && wsDirty[key] !== true
                    ? h('span', { className: 'as-tag as-tag-on' }, '覆盖中')
                    : null
                ),
                h('textarea', {
                  className: 'as-text as-text-sm',
                  rows: 6,
                  spellCheck: false,
                  placeholder: '留空 = 沿用全局 ' + name,
                  value: text,
                  onChange: function (event) { editWorkspace(workspace, name, event.target.value) },
                })
              )
            }),
            h('div', { className: 'as-row' },
              h('button', {
                className: 'as-btn as-btn-primary',
                disabled: busy !== '' || wsDirty[key] !== true,
                onClick: function () { saveWorkspace(workspace, draft) },
              }, busy === 'save:' + key ? '保存中…' : '保存覆盖'),
              wsDirty[key] === true ? h('span', { className: 'as-dirty' }, '有未保存的修改') : null
            )
          ) : null
        )
      }
    }

    /** Keep one broken page from blanking the whole settings panel. */
    class AgentSoulBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }

      static getDerivedStateFromError(error) {
        return { error: String(error && error.message ? error.message : error) }
      }

      render() {
        if (this.state.error !== '') {
          return h('div', { className: 'as-root' },
            h('div', { className: 'as-error' }, '设置页渲染失败：' + this.state.error)
          )
        }
        return this.props.children
      }
    }

    // ---- styles ----------------------------------------------------------

    var CSS = [
      '.as-root{display:flex;flex-direction:column;gap:12px;min-height:0;font-size:13px;color:var(--dsw-alias-label-primary,#241f18);}',
      '.as-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;}',
      '.as-title{margin:0;font-size:15px;font-weight:600;}',
      '.as-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary,#6f6558);line-height:1.6;}',
      '.as-tabs{display:flex;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,#f3efe7);border:1px solid var(--dsw-alias-border-l1,#e0d7c8);}',
      '.as-tab{flex:1 1 auto;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#6f6558);font-size:12.5px;padding:7px 10px;border-radius:8px;cursor:pointer;font-family:inherit;}',
      '.as-tab-on{background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#241f18);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.08);}',
      '.as-pane{display:flex;flex-direction:column;gap:10px;min-height:0;}',
      '.as-note{margin:0;font-size:12px;line-height:1.65;color:var(--dsw-alias-label-secondary,#6f6558);}',
      '.as-card{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,#e0d7c8);}',
      '.as-card-current{border-color:var(--dsw-alias-brand-primary,#241f18);}',
      '.as-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0;}',
      '.as-card-title{display:flex;align-items:center;gap:8px;font-weight:600;font-size:13px;min-width:0;}',
      '.as-count,.as-hint,.as-hint-inline,.as-dirty,.as-foot{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6f6558);}',
      '.as-count{flex:0 0 auto;}',
      '.as-hint{margin:0;line-height:1.6;}',
      '.as-text{width:100%;box-sizing:border-box;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.62;padding:10px 11px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);background:var(--dsw-alias-bg-layer-2,#f8f5ef);color:var(--dsw-alias-label-primary,#241f18);resize:vertical;}',
      '.as-text:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#241f18);}',
      '.as-text-sm{font-size:11.5px;line-height:1.55;}',
      '.as-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.as-btn{font-family:inherit;font-size:12px;padding:6px 12px;border-radius:8px;cursor:pointer;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);background:var(--dsw-alias-bg-layer-2,#f6f2ea);color:var(--dsw-alias-label-primary,#241f18);}',
      '.as-btn:hover:not(:disabled){border-color:var(--dsw-alias-border-l2,#cfc5b4);}',
      '.as-btn:disabled{opacity:.45;cursor:not-allowed;}',
      '.as-btn-primary{background:var(--dsw-alias-brand-primary,#241f18);border-color:transparent;color:#fff;}',
      '.as-btn-danger{color:var(--dsw-alias-state-error-primary,#a83a2c);}',
      '.as-tag{font-size:10.5px;padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);color:var(--dsw-alias-label-secondary,#6f6558);white-space:nowrap;font-weight:500;}',
      '.as-tag-on{color:var(--dsw-alias-state-success-primary,#2f6b46);border-color:var(--dsw-alias-state-success-primary,#2f6b46);}',
      '.as-tag-off{color:var(--dsw-alias-state-warn-primary,#8a6a2f);border-color:var(--dsw-alias-state-warn-primary,#8a6a2f);}',
      '.as-tag-now{background:var(--dsw-alias-brand-primary,#241f18);border-color:transparent;color:#fff;}',
      '.as-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary,#6f6558);word-break:break-all;line-height:1.5;}',
      '.as-toggle{display:flex;align-items:flex-start;gap:9px;cursor:pointer;}',
      '.as-toggle input{margin-top:2px;accent-color:var(--dsw-alias-brand-primary,#241f18);cursor:pointer;flex:0 0 auto;}',
      '.as-toggle-body{display:flex;flex-direction:column;gap:2px;}',
      '.as-toggle-title{font-size:12.5px;}',
      '.as-toggle-hint{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6f6558);}',
      '.as-overrides{display:flex;flex-direction:column;gap:10px;padding-top:8px;border-top:1px dashed var(--dsw-alias-border-l1,#e0d7c8);}',
      '.as-override{display:flex;flex-direction:column;gap:5px;}',
      '.as-override-head{display:flex;align-items:center;gap:8px;}',
      '.as-add{display:flex;gap:8px;padding-top:2px;}',
      '.as-input{flex:1 1 auto;min-width:0;font-family:inherit;font-size:12.5px;padding:7px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;}',
      '.as-input:focus{outline:none;border-color:var(--dsw-alias-brand-primary,#241f18);}',
      '.as-input-sm{font-size:12.5px;padding:4px 8px;}',
      '.as-select-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.as-select-label{font-size:12px;color:var(--dsw-alias-label-secondary,#6f6558);}',
      '.as-select{font-family:inherit;font-size:12px;padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;max-width:62%;}',
      '.as-select:disabled{opacity:.5;cursor:not-allowed;}',
      '.as-select-wide{max-width:100%;width:100%;}',
      '.as-fields{display:flex;flex-direction:column;gap:2px;}',
      '.as-field{display:grid;grid-template-columns:minmax(96px,1.1fr) minmax(0,1.6fr) auto;align-items:center;gap:10px;padding:7px 8px;border-radius:8px;}',
      '.as-field+.as-field{border-top:1px dashed var(--dsw-alias-border-l1,#e0d7c8);}',
      '.as-field-dirty{background:var(--dsw-alias-bg-layer-2,#f8f5ef);}',
      '.as-field-label{font-size:12.5px;color:var(--dsw-alias-label-primary,#241f18);}',
      '.as-field-control{display:flex;align-items:center;gap:8px;min-width:0;}',
      '.as-field-control input[type=checkbox]{accent-color:var(--dsw-alias-brand-primary,#241f18);cursor:pointer;}',
      '.as-field-control .as-input{flex:1 1 auto;min-width:0;}',
      '.as-input-num{max-width:160px;}',
      '.as-field-meta{display:flex;align-items:center;gap:6px;justify-content:flex-end;flex-wrap:wrap;}',
      '.as-empty{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6f6558);padding:18px 0;text-align:center;}',
      '.as-loading{font-size:12.5px;color:var(--dsw-alias-label-secondary,#6f6558);padding:22px 0;}',
      '.as-error{font-size:12px;line-height:1.6;padding:10px 12px;border-radius:10px;color:var(--dsw-alias-state-error-primary,#a83a2c);border:1px solid var(--dsw-alias-state-error-primary,#a83a2c);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#a83a2c) 8%,transparent);}',
      '.as-toast{font-size:12px;padding:9px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1,#e0d7c8);background:var(--dsw-alias-bg-layer-2,#f6f2ea);}',
      '.as-toast-ok{color:var(--dsw-alias-state-success-primary,#2f6b46);border-color:var(--dsw-alias-state-success-primary,#2f6b46);}',
      '.as-toast-err{color:var(--dsw-alias-state-error-primary,#a83a2c);border-color:var(--dsw-alias-state-error-primary,#a83a2c);}',
      '.as-foot{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-top:2px;}',
      '.as-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;padding:1px 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f6f2ea);border:1px solid var(--dsw-alias-border-l1,#e0d7c8);max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    ].join('')

    // ---- registration ----------------------------------------------------

    function apply(ctx) {
      ctx.effect(function () {
        var id = 'dsh-agentsoul-styles'
        if (document.getElementById(id) === null) {
          var style = document.createElement('style')
          style.id = id
          style.textContent = CSS
          document.head.appendChild(style)
        }
        return function () {
          var element = document.getElementById(id)
          if (element !== null && element.parentNode !== null) element.parentNode.removeChild(element)
        }
      }, 'agentsoul: settings styles')

      ctx.slots.inject('settings.section', function () {
        return ctx.slots.register({
          name: 'settings.section',
          id: 'agentsoul',
          order: 47,
          label: function () { return '人格注入' },
        }, function (props) {
          var pageProps = props !== null && props !== undefined ? props : {}
          return h(AgentSoulBoundary, null, h(AgentSoulSection, pageProps))
        })
      })
    }

    module.exports = {
      name: 'agentsoul',
      inject: ['slots'],
      apply: apply,
    }
    return module.exports
  },
})
