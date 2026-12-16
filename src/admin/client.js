export const adminScript = `
(function () {
  var storageKey = 'personalrss_admin_token';
  try { localStorage.removeItem(storageKey); } catch (e) {}
  try { sessionStorage.removeItem(storageKey); } catch (e) {}
  var token = '';
  var session = 0;
  var providers = [];
  var generators = [];
  var busyRefresh = {};

  var loginView = document.getElementById('loginView');
  var dashboard = document.getElementById('dashboard');
  var loginError = document.getElementById('loginError');
  var createForm = document.getElementById('createForm');
  var createMessage = document.getElementById('createMessage');
  var preview = document.getElementById('preview');
  var list = document.getElementById('generatorList');

  function toast(message) {
    var item = document.createElement('div');
    item.className = 'toast';
    item.textContent = message;
    document.getElementById('toasts').appendChild(item);
    setTimeout(function () { item.remove(); }, 3500);
  }

  function showLogin() {
    session += 1;
    token = '';
    generators = [];
    var input = document.getElementById('tokenInput');
    if (input) input.value = '';
    if (list) list.replaceChildren();
    if (preview) preview.replaceChildren();
    if (createMessage) createMessage.textContent = '';
    if (createForm) createForm.reset();
    dashboard.classList.add('hidden');
    loginView.classList.remove('hidden');
  }

  function showDashboard() {
    loginView.classList.add('hidden');
    dashboard.classList.remove('hidden');
  }

  async function api(path, options) {
    var stamp = session;
    var config = options || {};
    config.headers = Object.assign({}, config.headers, { Authorization: 'Bearer ' + token });
    if (config.body) config.headers['Content-Type'] = 'application/json';
    var response = await fetch(path, config);
    if (stamp !== session) throw new Error('已退出');
    var data = await response.json().catch(function () { return {}; });
    if (stamp !== session) throw new Error('已退出');
    if (response.status === 401) {
      showLogin();
      throw new Error('登录已失效');
    }
    if (!response.ok) {
      var error = new Error(data.error || '请求失败');
      error.status = response.status;
      error.code = data.code || '';
      throw error;
    }
    return data;
  }

  function field(label, control) {
    var wrap = document.createElement('div');
    var name = document.createElement('label');
    name.textContent = label;
    wrap.appendChild(name);
    wrap.appendChild(control);
    return wrap;
  }

  function providerByType(value) {
    for (var i = 0; i < providers.length; i += 1) {
      if (providers[i].type === value) return providers[i];
    }
    return providers[0] || null;
  }

  function selectedProvider() {
    var type = document.getElementById('typeInput');
    return providerByType(type ? type.value : '');
  }

  function renderCreateForm() {
    var previousType = document.getElementById('typeInput') ? document.getElementById('typeInput').value : '';
    createForm.replaceChildren();
    var type = document.createElement('select');
    type.id = 'typeInput';
    providers.forEach(function (provider) {
      var option = document.createElement('option');
      option.value = provider.type;
      option.textContent = provider.displayName;
      type.appendChild(option);
    });
    if (previousType) type.value = previousType;
    type.addEventListener('change', renderCreateForm);
    var provider = providerByType(type.value);
    var fieldsHost = document.createElement('div');
    fieldsHost.id = 'dynamicFields';
    (provider && provider.fields ? provider.fields : []).forEach(function (spec) {
      if (spec.editable === false && spec.key !== 'instanceKey') return;
      var input = document.createElement('input');
      input.id = spec.key === 'instanceKey' ? 'keyInput' : ('field-' + spec.key);
      input.required = !!spec.required;
      input.placeholder = spec.label || spec.key;
      input.autocomplete = 'off';
      fieldsHost.appendChild(field(spec.label || spec.key, input));
    });
    var name = document.createElement('input');
    name.id = 'nameInput';
    name.placeholder = '显示名称';
    name.autocomplete = 'off';
    var interval = document.createElement('input');
    interval.id = 'intervalInput';
    interval.type = 'number';
    interval.min = String((provider && provider.intervalMin) || 1);
    interval.max = String((provider && provider.intervalMax) || 1440);
    interval.value = String((provider && provider.defaultIntervalMinutes) || 1);
    var confirm = document.createElement('input');
    confirm.id = 'publicConfirm';
    confirm.type = 'checkbox';
    var confirmLabel = document.createElement('label');
    confirmLabel.appendChild(confirm);
    confirmLabel.appendChild(document.createTextNode(' 我确认：任何拿到链接的人都可以访问这个公开 feed'));
    var validate = document.createElement('button');
    validate.className = 'btn btn-secondary';
    validate.type = 'button';
    validate.textContent = '验证预览';
    validate.addEventListener('click', validateDraft);
    var submit = document.createElement('button');
    submit.className = 'btn';
    submit.type = 'submit';
    submit.textContent = '创建';
    createForm.appendChild(field('平台', type));
    createForm.appendChild(fieldsHost);
    createForm.appendChild(field('名称', name));
    createForm.appendChild(field('轮询间隔（分钟）', interval));
    createForm.appendChild(confirmLabel);
    createForm.appendChild(validate);
    createForm.appendChild(submit);
  }

  async function validateDraft() {
    createMessage.textContent = '正在验证，不会写入数据库。';
    preview.replaceChildren();
    try {
      var result = await api('/api/generators/validate', {
        method: 'POST',
        body: JSON.stringify({
          type: document.getElementById('typeInput').value,
          instanceKey: document.getElementById('keyInput').value,
          config: collectConfig()
        })
      });
      var lines = (result.preview || []).map(function (item) { return item.title || '（无标题）'; });
      preview.textContent = lines.length ? lines.join('\\n') : '没有可预览的新条目。验证没有落库。';
      createMessage.textContent = result.emptyClass === 'legitimate'
        ? '上游确认目前没有新条目。验证没有落库。'
        : '验证完成，未创建订阅。';
    } catch (error) {
      createMessage.textContent = error.message;
    }
  }

  function matches(generator) {
    var query = document.getElementById('queryInput').value.trim().toLowerCase();
    var platform = document.getElementById('platformFilter').value;
    var status = document.getElementById('statusFilter').value;
    if (platform && generator.providerType !== platform) return false;
    if (status && generator.status !== status) return false;
    if (!query) return true;
    return (generator.displayName || '').toLowerCase().indexOf(query) !== -1
      || (generator.instanceKey || '').toLowerCase().indexOf(query) !== -1;
  }

  function sortRows(rows) {
    var mode = document.getElementById('sortSelect').value;
    return rows.slice().sort(function (a, b) {
      if (mode === 'name') return String(a.displayName).localeCompare(String(b.displayName));
      if (mode === 'status') return String(a.status).localeCompare(String(b.status));
      return a.id - b.id;
    });
  }

  function line(label, value) {
    var row = document.createElement('div');
    var name = document.createElement('span');
    name.textContent = label;
    row.appendChild(name);
    row.appendChild(document.createTextNode(value || '未知'));
    return row;
  }

  function renderList() {
    list.replaceChildren();
    sortRows(generators.filter(matches)).forEach(function (generator) {
      var card = document.createElement('article');
      card.className = 'generator';
      var title = document.createElement('h3');
      title.textContent = generator.displayName || generator.instanceKey;
      card.appendChild(title);
      var meta = document.createElement('div');
      meta.className = 'meta';
      var statusLabel = { active: '活跃', paused: '暂停', attention: '异常' };
      meta.appendChild(line('平台', generator.providerType));
      meta.appendChild(line('状态', statusLabel[generator.status] || generator.status));
      meta.appendChild(line('间隔', String(generator.intervalMinutes) + ' 分钟'));
      meta.appendChild(line('最近发现', generator.lastDiscoveredAt));
      meta.appendChild(line('最后成功', generator.lastSuccessAt));
      meta.appendChild(line('下次刷新', generator.nextRefreshAt));
      meta.appendChild(line('失败原因', generator.lastError));
      meta.appendChild(line('凭据', generator.credentialHealth === 'unknown' ? '未知' : generator.credentialHealth));
      card.appendChild(meta);
      var actions = document.createElement('div');
      actions.className = 'row-actions';
      actions.appendChild(action('编辑', function () { editGenerator(generator); }));
      actions.appendChild(action(generator.status === 'active' ? '暂停' : '恢复', function () { return toggle(generator); }));
      actions.appendChild(action('刷新', function (button) { return refresh(generator, button); }, busyRefresh[generator.id]));
      actions.appendChild(action('复制 RSS', function () { return copyFeed(generator); }));
      var open = document.createElement('a');
      open.className = 'btn btn-secondary';
      open.textContent = '打开 RSS';
      open.href = '/feeds/' + generator.id + '.xml';
      open.target = '_blank';
      open.rel = 'noopener noreferrer';
      actions.appendChild(open);
      actions.appendChild(action('条目预览', function () { return showItems(generator, card); }));
      actions.appendChild(action('删除', function () { return removeGenerator(generator); }, false, true));
      card.appendChild(actions);
      list.appendChild(card);
    });
  }

  function action(label, handler, disabled, danger) {
    var button = document.createElement('button');
    button.type = 'button';
    button.className = danger ? 'btn btn-danger' : 'btn btn-secondary';
    button.textContent = label;
    button.disabled = !!disabled;
    button.addEventListener('click', function () { handler(button); });
    return button;
  }

  async function load() {
    var providerData = await api('/api/providers');
    providers = providerData.providers || [];
    var platform = document.getElementById('platformFilter');
    platform.replaceChildren();
    var all = document.createElement('option');
    all.value = '';
    all.textContent = '全部平台';
    platform.appendChild(all);
    providers.forEach(function (provider) {
      var option = document.createElement('option');
      option.value = provider.type;
      option.textContent = provider.displayName;
      platform.appendChild(option);
    });
    renderCreateForm();
    var data = await api('/api/generators');
    generators = data.generators || [];
    document.getElementById('activeCount').textContent = String((data.summary && data.summary.active) || 0);
    document.getElementById('pausedCount').textContent = String((data.summary && data.summary.paused) || 0);
    document.getElementById('attentionCount').textContent = String((data.summary && data.summary.attention) || 0);
    renderList();
  }

  function collectConfig() {
    var config = {};
    var provider = selectedProvider();
    (provider && provider.fields ? provider.fields : []).forEach(function (spec) {
      if (spec.key === 'instanceKey' || spec.config !== true) return;
      var input = document.getElementById('field-' + spec.key);
      if (input && input.value !== '') config[spec.key] = input.value;
    });
    return config;
  }

  async function editGenerator(generator) {
    var provider = providerByType(generator.providerType);
    var name = window.prompt('显示名称（平台和账号不能修改）', generator.displayName || '');
    if (name === null) return;
    var interval = window.prompt('轮询间隔（1-1440 分钟）', String(generator.intervalMinutes || (provider && provider.defaultIntervalMinutes) || 1));
    if (interval === null) return;
    var config = {};
    var fields = provider && provider.fields ? provider.fields : [];
    for (var i = 0; i < fields.length; i += 1) {
      var spec = fields[i];
      if (spec.key === 'instanceKey' || spec.config !== true || spec.editable === false) continue;
      var current = generator.config && generator.config[spec.key] != null ? String(generator.config[spec.key]) : '';
      var next = window.prompt(spec.label || spec.key, current);
      if (next === null) return;
      config[spec.key] = next;
    }
    var body = { displayName: name, intervalMinutes: Number(interval) };
    if (Object.keys(config).length) body.config = config;
    try {
      await api('/api/generators/' + generator.id, {
        method: 'PATCH',
        body: JSON.stringify(body)
      });
      toast('已保存。账号和 feed 地址没有改变。');
      await load();
    } catch (error) {
      toast(error.message || '保存失败，原配置没有改动');
    }
  }

  async function toggle(generator) {
    var path = generator.status === 'active' ? '/pause' : '/resume';
    await api('/api/generators/' + generator.id + path, { method: 'POST' });
    await load();
  }

  async function refresh(generator, button) {
    if (busyRefresh[generator.id]) return;
    busyRefresh[generator.id] = true;
    button.disabled = true;
    button.textContent = '处理中';
    try {
      await api('/api/generators/' + generator.id + '/refresh', { method: 'POST' });
      toast('刷新成功');
    } catch (error) {
      if (error.code === 'lease_held') toast('已有任务正在刷新');
      else if (error.status === 429) toast('限流，未当作成功');
      else toast('刷新失败，已保留旧内容');
    } finally {
      busyRefresh[generator.id] = false;
      await load();
    }
  }

  async function copyFeed(generator) {
    var url = new URL('/feeds/' + generator.id + '.xml', window.location.origin).href;
    if (navigator.clipboard) await navigator.clipboard.writeText(url);
    toast(url);
  }

  async function showItems(generator, card) {
    var data = await api('/api/generators/' + generator.id + '/items');
    var box = document.createElement('div');
    box.className = 'preview';
    var lines = (data.items || []).map(function (item) {
      return (item.title || '（无标题）') + ' ' + (item.publishedAt || '时间未知');
    });
    box.textContent = lines.length ? lines.join('\\n') : '还没有入库条目。';
    card.appendChild(box);
  }

  async function removeGenerator(generator) {
    if (!window.confirm('删除这个订阅？已入库内容会一起删除。')) return;
    await api('/api/generators/' + generator.id, { method: 'DELETE' });
    toast('已删除');
    await load();
  }

  document.getElementById('loginForm').addEventListener('submit', async function (event) {
    event.preventDefault();
    token = document.getElementById('tokenInput').value;
    loginError.textContent = '';
    try {
      await load();
      showDashboard();
    } catch (error) {
      token = '';
      loginError.textContent = error.message;
    }
  });

  document.getElementById('logoutButton').addEventListener('click', function () {
    showLogin();
    toast('已退出，令牌已从内存清除');
  });

  createForm.addEventListener('submit', async function (event) {
    event.preventDefault();
    createMessage.textContent = '';
    if (!document.getElementById('publicConfirm').checked) {
      createMessage.textContent = '未确认公开访问，不会创建。';
      return;
    }
    try {
      await api('/api/generators', {
        method: 'POST',
        body: JSON.stringify({
          type: document.getElementById('typeInput').value,
          instanceKey: document.getElementById('keyInput').value,
          displayName: document.getElementById('nameInput').value,
          intervalMinutes: Number(document.getElementById('intervalInput').value),
          publicAccessConfirmed: true,
          config: collectConfig()
        })
      });
      createMessage.textContent = '已创建。';
      await load();
    } catch (error) {
      createMessage.textContent = error.message;
    }
  });

  ['queryInput', 'platformFilter', 'statusFilter', 'sortSelect'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', renderList);
    document.getElementById(id).addEventListener('change', renderList);
  });
})();
`;
