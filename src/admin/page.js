const adminPage = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>PersonalRSS 管理</title>
  <link rel="stylesheet" href="/admin/app.css">
</head>
<body>
  <main id="loginView" class="shell">
    <section class="card login-card">
      <h1>PersonalRSS</h1>
      <p class="muted">管理令牌只保存在这次页面的内存里。刷新后需要重新登录。</p>
      <form id="loginForm" method="post" action="/admin" autocomplete="off">
        <label for="tokenInput">管理令牌</label>
        <input id="tokenInput" type="password" autocomplete="off" required>
        <button id="loginButton" class="btn" type="submit">登录</button>
        <p id="loginError" class="error" role="alert"></p>
      </form>
    </section>
  </main>
  <main id="dashboard" class="shell hidden">
    <header class="topbar">
      <div>
        <h1>订阅管理</h1>
        <p class="muted">单用户控制台</p>
      </div>
      <button id="logoutButton" class="btn btn-secondary" type="button">退出</button>
    </header>
    <section class="stats" aria-label="概览">
      <article class="card"><span>活跃</span><strong id="activeCount">0</strong></article>
      <article class="card"><span>暂停</span><strong id="pausedCount">0</strong></article>
      <article class="card"><span>异常</span><strong id="attentionCount">0</strong></article>
    </section>
    <section class="card">
      <h2>新建订阅</h2>
      <form id="createForm" class="form-grid"></form>
      <p id="createMessage" class="muted"></p>
      <div id="preview" class="preview"></div>
    </section>
    <section class="card">
      <div class="toolbar">
        <h2>订阅列表</h2>
        <input id="queryInput" type="search" placeholder="按名称筛选" aria-label="按名称筛选">
        <select id="platformFilter" aria-label="按平台筛选"><option value="">全部平台</option></select>
        <select id="statusFilter" aria-label="按状态筛选">
          <option value="">全部状态</option>
          <option value="active">活跃</option>
          <option value="paused">暂停</option>
          <option value="attention">异常</option>
        </select>
        <select id="sortSelect" aria-label="排序">
          <option value="id">按编号</option>
          <option value="name">按名称</option>
          <option value="status">按状态</option>
        </select>
      </div>
      <div id="generatorList" class="list"></div>
    </section>
  </main>
  <div id="toasts" class="toasts" aria-live="polite"></div>
  <script src="/admin/app.js"></script>
</body>
</html>`;

export default adminPage;
