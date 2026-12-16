/* Browser implementation of the console API. No second view/controller lives here. */
(() => {
  const {github, crypto, db} = window.ICS;
  let credentials = null;
  let repository = readJSON('ics_settings', null) || github.detectRepo() || {};
  repository = {owner: repository.owner || '', repo: repository.repo || '', branch: repository.branch || 'data'};
  let ready = false;
  let commitSha = null;
  let syncing = null;
  let syncFailed = false;
  const encryptedCache = new Map();
  function readJSON(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch (_) { return fallback; }
  }
  const scopedKey = name => `icourse:${repository.owner}/${repository.repo}/${repository.branch}:${name}`;
  const readPreference = (name, fallback) => readJSON(scopedKey(name), fallback);
  const savePreference = (name, value) => localStorage.setItem(scopedKey(name), JSON.stringify(value));
  const ids = values => [...new Set((values || []).map(value => String(value).trim()).filter(Boolean))];
  const query = (sql, params = []) => db.queryAll(sql, params);

  async function gh(path, options = {}, allowMissing = false) {
    if (!credentials) throw new Error('请先连接 GitHub 仓库');
    const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}${path}`, {
      ...options,
      headers: {Authorization: `Bearer ${credentials.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json'},
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) {
      let detail = '';
      try { detail = (await response.json()).message || ''; } catch (_) {}
      throw new Error(`GitHub ${response.status}：${detail || response.statusText}`);
    }
    return response.status === 204 ? null : response.json();
  }
  async function blob(entry) {
    if (!encryptedCache.has(entry.sha)) {
      encryptedCache.set(entry.sha, await github.fetchBlobBytes(repository.owner, repository.repo, entry.sha, credentials.token));
    }
    return encryptedCache.get(entry.sha);
  }
  async function gunzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function synchronize() {
    if (syncing) return syncing;
    syncing = (async () => {
      const manifest = await github.fetchShardManifest(repository.owner, repository.repo, repository.branch, credentials.token);
      if (ready && commitSha === manifest.commitSha) return {unchanged: true};
      // Preserve the last usable DB if a shard/network/decryption operation fails.
      const previous = ready ? db.exportDB() : null;
      try {
        if (manifest.format === 'sharded') {
          const password = await crypto.buildPassword(credentials);
          const indexBytes = await crypto.decrypt(await blob(manifest.index), password);
          if (!crypto.isJsonObj(indexBytes)) throw new Error('解密失败，请检查学号和 UIS 密码');
          const index = JSON.parse(new TextDecoder().decode(indexBytes));
          if (!Array.isArray(index.shards)) throw new Error('分片索引格式错误');
          await db.initEmpty();
          for (const shard of index.shards) {
            const entry = manifest.shards.find(item => item.name === shard.name);
            if (!entry) throw new Error(`资料库缺少分片：${shard.name}`);
            const compressed = await crypto.decrypt(await blob(entry), password);
            if (!crypto.isGzip(compressed)) throw new Error(`无法解密分片：${shard.name}`);
            const bytes = await gunzip(compressed);
            if (!crypto.isSqlite(bytes)) throw new Error(`分片不是 SQLite 数据库：${shard.name}`);
            await db.attachShard(bytes);
          }
        } else {
          const result = await crypto.decryptWithFallback(await blob(manifest.legacy), credentials,
            manifest.legacy.compressed ? crypto.isGzip : crypto.isSqlite);
          const bytes = manifest.legacy.compressed ? await gunzip(result.data) : result.data;
          if (!crypto.isSqlite(bytes)) throw new Error('解密结果不是 SQLite 数据库');
          await db.initDB(bytes);
        }
        ready = true;
        commitSha = manifest.commitSha;
        return {unchanged: false};
      } catch (error) {
        if (previous) await db.initDB(previous);
        else db.close();
        throw new Error(error.message || '解密失败，请检查学号、UIS 密码及旧版密钥字段');
      }
    })();
    try {
      const result = await syncing;
      syncFailed = false;
      return result;
    } catch (error) {
      syncFailed = true;
      throw error;
    } finally { syncing = null; }
  }
  function status() {
    const counts = ready ? query(`SELECT COUNT(*) AS lectures,
      MAX(CASE WHEN TRIM(summary, char(9)||char(10)||char(13)||' ') != '' THEN processed_at END) AS latest_note_at,
      COUNT(CASE WHEN TRIM(summary, char(9)||char(10)||char(13)||' ') != '' THEN 1 END) AS ready,
      SUM(error_stage IS NOT NULL AND error_stage != 'no_video') AS failed FROM lectures`)[0] : null;
    let check = null;
    if (ready) {
      try {
        const state = JSON.parse(db.getMeta('subscription_check_round') || 'null');
        if (state?.completed != null) {
          const {run_id, round, used, completed, failed, waiting, remaining, updated_at, final, resume} = state;
          check = {run_id, round, used, completed, failed, waiting, remaining, updated_at, final, resume};
        }
      } catch (_) { /* Progress is optional on older snapshots. */ }
    }
    return {configured: !!credentials, repository, keychain_available: false, database_ready: ready,
      database: ready ? {...counts, courses: db.getCourses().length, commit_sha: commitSha, subscription_check:check} : null,
      update: {state: syncing ? 'checking' : syncFailed ? 'failed' : ready ? 'current' : 'idle'}};
  }
  function subscriptions() {
    const saved = readPreference('subscriptions', null);
    const courseIds = saved === null ? ids((db.getMeta('subscribed_course_ids') || db.getMeta('course_ids') || '').split(',')) : saved;
    const pauses = readPreference('auto-check-pauses', null) ?? parsePauses(db.getMeta('auto_check_pauses'));
    const scans = parsePauses(db.getMeta('auto_check_pause_scans'));
    const finished = parsePauses(db.getMeta('auto_check_finished_terms'));
    const today = window.ICS.courseToday();
    const progress = new Map(query(`SELECT course_id, COUNT(*) total_count,
      SUM(TRIM(COALESCE(summary,''), char(9)||char(10)||char(13)||' ') != '') summary_count,
      SUM(NULLIF(processed_at,'') IS NOT NULL AND TRIM(COALESCE(summary,''), char(9)||char(10)||char(13)||' ') != '') ready_count,
      MAX(date) latest_date,
      SUM(date(date) IS NULL OR date(date) != date) invalid_date_count,
      SUM(processed_at IS NULL AND (retry_after IS NULL OR retry_after <= CAST(strftime('%s','now') AS INTEGER) OR error_stage IN ('no_video','video','video_access','process_timeout'))) pending_count,
      SUM(processed_at IS NULL AND retry_after > CAST(strftime('%s','now') AS INTEGER) AND COALESCE(error_stage,'') NOT IN ('no_video','video','video_access','process_timeout')) blocked_count
      FROM lectures GROUP BY course_id`).map(row => [String(row.course_id), row]));
    const courses = db.getCoursesByIds(courseIds).map(course => {
      const id = String(course.course_id), status = progress.get(id) || {};
      const end = window.ICS.termEndDate(course.term);
      const ended = !!end && today >= end;
      const complete = !!status.total_count && status.ready_count === status.total_count;
      return {...course, ...status, term_end_date:end, term_ended:ended, notes_complete:complete,
        auto_check_stopped:ended && complete && !!status.latest_date && status.latest_date <= today
          && !status.invalid_date_count && finished[id] === end,
        auto_check_paused:Object.hasOwn(pauses, id),
        pause_scan_pending:Object.hasOwn(pauses, id) && scans[id] !== pauses[id]};
    });
    return {course_ids: courseIds, courses, paused_course_ids:courseIds.filter(id => Object.hasOwn(pauses,id)),
      source: saved === null ? 'data-snapshot' : 'browser-save'};
  }
  function parsePauses(raw) {
    const values = raw?.trim() ? JSON.parse(raw) : {};
    if (!values || Array.isArray(values) || typeof values !== 'object' || Object.keys(values).length > 500
        || Object.entries(values).some(([id,token]) => !id || id.length > 100 || /[,\s]/.test(id)
          || typeof token !== 'string' || !token || token.length > 128)) throw new Error('自动检查设置无效');
    return values;
  }
  async function fetchPauses() {
    const variable = await gh('/actions/variables/COURSE_AUTO_CHECK_JSON', {}, true);
    const pauses = parsePauses(variable?.value);
    savePreference('auto-check-pauses', pauses);
    return pauses;
  }
  async function secretNames() {
    const names = new Set();
    for (let page = 1; ; page++) {
      const data = await gh(`/actions/secrets?per_page=100&page=${page}`);
      for (const secret of data.secrets) names.add(secret.name);
      if (data.secrets.length < 100) return names;
    }
  }
  let sodiumPromise;
  async function sodiumReady() {
    if (!sodiumPromise) sodiumPromise = (async () => {
      for (const url of ['libsodium@0.7.15/dist/modules/libsodium.min.js', 'libsodium-wrappers@0.7.15/dist/modules/libsodium-wrappers.min.js']) {
        await new Promise((resolve, reject) => {
          const node = document.createElement('script');
          node.src = `https://cdn.jsdelivr.net/npm/${url}`;
          node.onload = resolve;
          node.onerror = () => reject(new Error('无法加载 Secret 加密组件，请重试'));
          document.head.append(node);
        });
      }
      await window.sodium.ready;
      return window.sodium;
    })().catch(error => { sodiumPromise = null; throw error; });
    return sodiumPromise;
  }
  async function setSecret(name, value) {
    const sodium = await sodiumReady();
    const pub = await github.getRepoPublicKey(repository.owner, repository.repo, credentials.token);
    const cipher = sodium.crypto_box_seal(sodium.from_string(value), sodium.from_base64(pub.key, sodium.base64_variants.ORIGINAL));
    await github.putRepoSecret(repository.owner, repository.repo, credentials.token, name,
      sodium.to_base64(cipher, sodium.base64_variants.ORIGINAL), pub.key_id);
  }
  async function setVariable(name, value) {
    const old = await gh(`/actions/variables/${name}`, {}, true);
    await gh(old ? `/actions/variables/${name}` : '/actions/variables', {
      method: old ? 'PATCH' : 'POST', body: JSON.stringify({name, value}),
    });
  }
  function validateProviders(document) {
    if (Array.isArray(document)) document = {version: 1, providers: document};
    if (![undefined, 1, '1'].includes(document?.version)) throw new Error('不支持的模型配置版本');
    const rows = document?.providers;
    if (!Array.isArray(rows) || !rows.length || rows.length > 20) throw new Error('需要 1–20 个供应商');
    const names = new Set();
    const providers = rows.map(row => {
      const name = String(row.name || '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(name) || names.has(name)) throw new Error(`供应商名称无效或重复：${name}`);
      names.add(name);
      const env = String(row.api_key_env || '').trim().toUpperCase();
      if (!['DASHSCOPE_API_KEY', 'DEEPSEEK_API_KEY', 'GEMINI_API_KEY'].includes(env) && !/^LLM_[A-Z0-9_]{1,80}_API_KEY$/.test(env)) throw new Error(`${name} 的 Secret 名称无效`);
      const base = window.ICourseProviderURLs.normalize(row.base_url || row.default_base_url || '');
      let url;
      try { url = new URL(base); } catch (_) { throw new Error(`${name} 的 Base URL 无效`); }
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || /[?#\\\s]/.test(base)) throw new Error(`${name} 需要无凭据和查询参数的 HTTPS Base URL`);
      if (!Array.isArray(row.models) || row.models.some(model => typeof model !== 'string')) throw new Error(`${name} 的模型列表无效`);
      const models = ids(row.models);
      if (!models.length || models.length > 30 || models.some(model => model.length > 200)) throw new Error(`${name} 需要 1–30 个有效模型`);
      if ((url.hostname === 'openrouter.ai' || name.toLowerCase() === 'openrouter') && models.some(model => ['openrouter/auto','openrouter/free','openrouter/bodybuilder','openrouter/auto-exacto'].includes(model.toLowerCase().split(':')[0]) || /^[@~]/.test(model) || model.includes('*'))) throw new Error('OpenRouter 只允许添加具体模型 ID，不能自动选模或使用预设');
      if (row.enabled !== undefined && typeof row.enabled !== 'boolean') throw new Error('enabled 必须是布尔值');
      const provider = {name, api_key_env: env, default_base_url: base, models, enabled: row.enabled !== false};
      if (row.generation !== undefined) provider.generation = window.ICourseGenerationPolicy.normalize(row.generation);
      if (row.base_url_env) {
        const baseEnv = String(row.base_url_env).trim().toUpperCase();
        if (!['DASHSCOPE_BASE_URL', 'DEEPSEEK_BASE_URL', 'GEMINI_BASE_URL'].includes(baseEnv) && !/^LLM_[A-Z0-9_]{1,80}_BASE_URL$/.test(baseEnv)) throw new Error('Base URL 环境变量名称无效');
        provider.base_url_env = baseEnv;
      }
      return provider;
    });
    if (!providers.some(row => row.enabled)) throw new Error('至少需要启用一个供应商');
    return {version: 1, providers};
  }
  async function providers() {
    const raw = await gh('/actions/variables/MODEL_PROVIDERS_JSON', {}, true);
    const defaults = raw ? null : await fetch('browser/default-providers.json').then(response => {
      if (!response.ok) throw new Error('无法加载默认模型配置');
      return response.json();
    });
    const document = validateProviders(raw ? JSON.parse(raw.value) : defaults);
    const names = await secretNames();
    return {version: 1, source: raw ? 'github-variable' : 'defaults', providers: document.providers.map(row => ({
      ...row, base_url: row.default_base_url, api_key_configured: names.has(row.api_key_env),
    }))};
  }
  async function saveProviders(payload) {
    const document = validateProviders(payload);
    const names = await secretNames();
    const keys = new Map();
    payload.providers.forEach((row, index) => {
      const value = String(row.api_key || '').trim();
      const env = document.providers[index].api_key_env;
      if (value && keys.has(env) && keys.get(env) !== value) throw new Error(`同一 Secret 收到不同的 Key：${env}`);
      if (value) keys.set(env, value);
    });
    for (const row of document.providers) {
      if (row.enabled && !names.has(row.api_key_env) && !keys.has(row.api_key_env)) throw new Error(`${row.name} 尚未配置 API Key`);
    }
    for (const [env, value] of keys) await setSecret(env, value);
    const old = await gh('/actions/variables/MODEL_PROVIDERS_JSON', {}, true);
    await gh(old ? '/actions/variables/MODEL_PROVIDERS_JSON' : '/actions/variables', {
      method: old ? 'PATCH' : 'POST', body: JSON.stringify({name: 'MODEL_PROVIDERS_JSON', value: JSON.stringify(document)}),
    });
    return providers();
  }
  async function dispatch(workflow, payload) {
    if (!['check.yml', 'single_run.yml', 'export.yml', 'delete_course.yml', 'deploy-frontend.yml'].includes(workflow)) throw new Error('不允许触发该 workflow');
    await gh(`/actions/workflows/${workflow}/dispatches`, {method: 'POST', body: JSON.stringify({ref: payload.ref || 'main', inputs: payload.inputs || {}})});
    return {ok: true};
  }
  async function rerun(payload) {
    const subIds = ids(payload.sub_ids);
    for (const courseId of ids(payload.course_ids)) {
      for (const row of db.getLectures(courseId)) if (row.transcript_available && !subIds.includes(String(row.sub_id))) subIds.push(String(row.sub_id));
    }
    if (!subIds.length) throw new Error('请选择至少一个有转录的课次');
    for (const id of subIds) {
      if (id.length > 100 || id.includes(',') || !db.getLecture(id)?.transcript?.trim()) throw new Error(`课次没有可用转录或 ID 无效：${id}`);
    }
    const config = await providers();
    if (!config.providers.some(row => row.enabled && row.api_key_configured)) throw new Error('请先保存已启用模型的 API Key');
    await dispatch('single_run.yml', {inputs: {course_ids: '', resummarize_sub_ids: subIds.join(','), use_official_transcript: 'false'}});
    return {ok: true, sub_ids: subIds, count: subIds.length};
  }

  async function startRun(payload) {
    if (payload.target !== 'github') throw new Error('请在本地控制台启动本机任务');
    const kind = payload.kind;
    const subscription = kind === 'subscription';
    if (subscription) {
      if (payload.course_ids?.length || payload.sub_ids?.length || payload.priority_course_ids?.length) throw new Error('云端订阅检查只读取已保存的订阅');
      const checks = await gh('/actions/workflows/check.yml/runs?branch=main&per_page=30');
      const active = checks.workflow_runs.find(row => !row.conclusion && ['in_progress','queued','pending','requested','waiting'].includes(row.status));
      if (active) return {ok:true,target:'github',existing_run_id:active.id};
    } else if (!['process','rerun','titles'].includes(kind) || !['oldest','newest','api'].includes(payload.lecture_order)) throw new Error('运行选项无效');
    const priority = ids(payload.priority_course_ids), rank = new Map(priority.map((id, i) => [id, i]));
    const courseIds = ids(payload.course_ids).sort((a,b) => (rank.get(a) ?? rank.size) - (rank.get(b) ?? rank.size));
    if (courseIds.some(id => id.length > 100 || /[,\s]/.test(id))) throw new Error('课程 ID 格式不正确');
    const config = await providers();
    if (!config.providers.some(row => row.enabled && row.api_key_configured)) throw new Error('请先保存已启用模型的 GitHub Key');
    if (subscription) {
      await dispatch('check.yml', {inputs:{}});
      return {ok:true,target:'github'};
    }
    const inputs = {course_ids:courseIds.join(','),lecture_order:payload.lecture_order,
      use_official_transcript:String(!!payload.use_official_transcript)};
    let count = courseIds.length;
    if (kind === 'rerun') {
      const selected = ids(payload.sub_ids);
      courseIds.forEach(cid => db.getLectures(cid).forEach(row => {
        if (row.transcript_available && !selected.includes(String(row.sub_id))) selected.push(String(row.sub_id));
      }));
      if (!selected.length) throw new Error('请选择至少一个有转录的课次');
      const rows = selected.map(id => {
        const row = db.getLecture(id);
        if (!row?.transcript?.trim() || id.length > 100 || /[,\s]/.test(id)) throw new Error(`课次没有可用转录：${id}`);
        return row;
      });
      if (payload.lecture_order !== 'api') rows.sort((a,b) => String(a.date || '').localeCompare(String(b.date || '')) * (payload.lecture_order === 'newest' ? -1 : 1));
      rows.sort((a,b) => (rank.get(String(a.course_id)) ?? rank.size) - (rank.get(String(b.course_id)) ?? rank.size));
      inputs.resummarize_sub_ids = rows.map(row => String(row.sub_id)).join(',');
      count = rows.length;
    } else if (!courseIds.length) throw new Error('请选择要运行的课程');
    if (kind === 'titles') inputs.backfill_titles = 'true';
    await dispatch('single_run.yml', {inputs});
    return {ok:true,target:'github',count};
  }
  function plainMarkdown(value) {
    return String(value || '').replace(/\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|\$[^$\n]+\$|\\\([\s\S]*?\\\)/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, ' ').replace(/^\s*\|?[\s:|-]*--[\s:|-]*$/gm, ' ')
      .replace(/[*_`~#>|]/g, '').replace(/\s+/g, ' ').trim();
  }
  function autoTitle(row) {
    if (row.ai_title) return row.ai_title;
    const summary = String(row.summary || '');
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/m.exec(summary);
    const candidates = [heading?.[1], summary.split('\n').find(line => line.trim())];
    for (const candidate of candidates) {
      const clean = plainMarkdown(candidate);
      if (clean) return clean.length > 40 ? clean.slice(0, 39).trimEnd() + '…' : clean;
    }
    return row.sub_title || '';
  }

  async function request(path, options = {}) {
    const url = new URL(path, location.origin);
    const route = url.pathname.replace(/^\/api\/local/, '');
    const method = options.method || 'GET';
    const payload = options.body ? JSON.parse(options.body) : {};
    if (route === '/status') return status();
    if (route === '/configure' && method === 'POST') {
      if (syncing) throw new Error('请等待当前同步完成后再切换仓库');
      const owner = String(payload.owner || '').trim(), repo = String(payload.repo || '').trim();
      if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo) || !payload.token?.trim() || !payload.stuid || !payload.uispsw) throw new Error('请填写仓库、Token、学号和 UIS 密码');
      const old = {credentials, repository, ready, commitSha};
      credentials = {token: payload.token.trim(), stuid: payload.stuid, uispsw: payload.uispsw, dashscope: payload.dashscope || '', smtp: payload.smtp || ''};
      repository = {owner, repo, branch: String(payload.branch || 'data').trim()};
      // Validate both authorization and decryption even if the commit is unchanged.
      ready = false;
      const previous = old.ready ? db.exportDB() : null;
      encryptedCache.clear();
      try { await gh(''); await synchronize(); }
      catch (error) {
        credentials = old.credentials; repository = old.repository; ready = old.ready; commitSha = old.commitSha;
        if (previous) await db.initDB(previous);
        throw error;
      }
      const savedRepository = readJSON('ics_settings', null);
      const oldSubscriptions = readJSON('ics_lastSubscribed', null);
      if (savedRepository?.owner === owner && savedRepository?.repo === repo &&
          (savedRepository.branch || 'data') === repository.branch &&
          readPreference('subscriptions', null) === null && Array.isArray(oldSubscriptions)) {
        savePreference('subscriptions', ids(oldSubscriptions));
      }
      localStorage.setItem('ics_settings', JSON.stringify(repository));
      // Remove credentials left by the former viewer; do not persist the new session.
      localStorage.removeItem('ics_creds');
      return {ok: true};
    }
    if (route === '/credentials/forget' && method === 'POST') {
      if (syncing) throw new Error('请等待同步完成后再退出会话');
      credentials = null; ready = false; commitSha = null; encryptedCache.clear(); db.close();
      localStorage.removeItem('ics_creds');
      return {ok: true};
    }
    if (!credentials) throw new Error('请先连接 GitHub 仓库');
    if (route === '/sync' && method === 'POST') return synchronize();
    if (route === '/run-capabilities') return {local:false,github:true,process_ready:false,summary_ready:false};
    if (route === '/runs') return method === 'POST' ? startRun(payload) : {jobs:[]};
    if (route === '/run-preferences') {
      if (method === 'PUT') {
        const current = ids(subscriptions().course_ids), ordered = ids(payload.course_ids);
        if (ordered.some(id => id.length > 100 || /[,\s]/.test(id))) throw new Error('课程 ID 格式不正确');
        if (current.length !== ordered.length || current.some(id => !ordered.includes(id))) throw new Error('订阅已变化，请重新打开运行页面');
        if (!['oldest','newest','api'].includes(payload.lecture_order)) throw new Error('课次顺序无效');
        await setSecret('COURSE_IDS', ordered.join(','));
        savePreference('subscriptions', ordered);
        await setVariable('LECTURE_ORDER', payload.lecture_order);
        return {course_ids:ordered,lecture_order:payload.lecture_order};
      }
      const variable = await gh('/actions/variables/LECTURE_ORDER', {}, true);
      return {course_ids:subscriptions().course_ids,lecture_order:variable?.value || 'api'};
    }
    if (route === '/workflows') return (await gh('/actions/runs?per_page=10')).workflow_runs;
    const workflow = /^\/workflows\/([^/]+)\/dispatch$/.exec(route);
    if (workflow && method === 'POST') return dispatch(workflow[1], payload);
    if (route === '/model-providers') return method === 'PUT' ? saveProviders(payload) : providers();
    if (route === '/summary-reruns' && method === 'POST') return rerun(payload);
    const singleRerun = /^\/lectures\/([^/]+)\/rerun-summary$/.exec(route);
    if (singleRerun && method === 'POST') return rerun({...payload, sub_ids: [decodeURIComponent(singleRerun[1])]});
    if (route === '/lecture-names') {
      const names = readPreference('lecture-names', {});
      if (method === 'PUT') {
        const id = String(payload.sub_id || '').trim();
        const name = String(payload.name || '').trim();
        if (!id || id.length > 100 || name.length > 200) throw new Error('笔记名称或 ID 无效');
        if (name) names[id] = name; else delete names[id];
        savePreference('lecture-names', names);
      }
      return {names};
    }
    if (route === '/lecture-holidays') {
      const values = new Set(ids(readPreference('lecture-holidays', [])));
      if (method === 'PUT') {
        const id = String(payload.sub_id || '').trim();
        if (!id || id.length > 100 || typeof payload.holiday !== 'boolean') throw new Error('课次放假标记无效');
        if (!ready) throw new Error('请先检查更新，打开资料库');
        if (!db.getLecture(id)) throw new Error('课次不存在');
        if (payload.holiday) values.add(id); else values.delete(id);
        savePreference('lecture-holidays', [...values]);
      }
      return {sub_ids: [...values].sort()};
    }
    if (route === '/course-zones' || route === '/course-sections') {
      const legacy = readPreference('zones', {});
      const state = window.ICS.organization.migrateOrganization(readPreference('organization', {zones: legacy, revision: 0,
        default_zone: Object.keys(legacy).length ? 'organize' : 'unassigned',
        sections: Object.keys(legacy).length ? [{id:'organize',name:'整理区'}, {id:'study',name:'学习区'}, {id:'reference',name:'查阅区'}] : []}));
      if (method === 'PUT' && route === '/course-sections') {
        if (payload.revision !== state.revision) throw new Error('分区已在其他页面更新，请刷新后重试');
        const sections = window.ICS.organization.validateSections(payload.sections);
        const sectionIds = new Set(sections.map(s => s.id));
        const allowed = new Set([...sectionIds, 'archive', 'unassigned']);
        state.sections = sections;
        state.zones = Object.fromEntries(Object.entries(state.zones).map(([id,zone]) => [id, window.ICS.organization.normalizeMemberships(zone, allowed)]));
        state.default_zone = 'unassigned';
        state.revision += 1;
        savePreference('organization', state);
      } else if (method === 'PUT') {
        const id = String(payload.course_id || '').trim();
        if (!id || id.length > 100 || (payload.zone == null) === (payload.zones == null)) throw new Error('未知课程分区');
        const allowed = new Set(['unassigned','archive',...state.sections.map(s => s.id)]);
        state.zones[id] = window.ICS.organization.updateMemberships(state.zones[id], payload.zones ?? [payload.zone], payload.operation ?? 'replace', allowed);
        savePreference('organization', state);
      }
      return state;
    }
    if (syncing) {
      try { await syncing; } catch (error) { if (!ready) throw error; }
    }
    if (!ready) throw new Error('请先检查更新，打开资料库');
    if (route === '/courses') return db.getCourses();
    const course = /^\/courses\/([^/]+)\/lectures$/.exec(route);
    if (course) return db.getLectures(decodeURIComponent(course[1])).map(row => ({...row, auto_title: autoTitle(row)}));
    const lecture = /^\/lectures\/([^/]+)$/.exec(route);
    if (lecture) {
      const row = db.getLecture(decodeURIComponent(lecture[1]));
      if (!row) throw new Error('课次不存在');
      return {...row, auto_title: autoTitle(row), ppt_pages: db.getPptPages(row.sub_id), summary_versions: db.getSummaryVersions(row.sub_id)};
    }
    if (route === '/search') {
      const q = url.searchParams.get('q') || '';
      const terms = q.trim().split(/\s+/).filter(Boolean);
      const selected = (url.searchParams.get('domains') || 'title,summary,transcript,ocr').split(',');
      const domains = Object.fromEntries(['title', 'summary', 'transcript', 'ocr'].map(name => [name, selected.includes(name)]));
      const result = db.searchSummaries(q, ids((url.searchParams.get('course_id') || '').split(',')),
        Number(url.searchParams.get('page') || 1), Number(url.searchParams.get('page_size') || 20), domains);
      const results = result.results.map(row => {
        const value = String(row.hit_field === 'ocr' ? row.ppt_text || '' : row.hit_field === 'title' ? row.ai_title || row.sub_title || '' : row[row.hit_field] || '');
        const plain = plainMarkdown(value);
        const hits = terms.map(term => plain.toLowerCase().indexOf(term.toLowerCase())).filter(index => index >= 0);
        const start = Math.max(0, (hits[0] || 0) - 80);
        return {sub_id: row.sub_id, sub_title: row.sub_title, course_id: row.course_id,
          course_title: row.course_title, auto_title: autoTitle(row),
          hit_field: row.hit_field, snippet: plain.slice(start, start + 240)};
      });
      return {results, total: result.total, page: result.page, has_more: result.hasMore};
    }
    if (route === '/subscriptions/auto-check' && method === 'PUT') {
      const id = String(payload.course_id || '').trim();
      if (!subscriptions().course_ids.includes(id)) throw new Error('课程已不在订阅中，请刷新后重试');
      if (typeof payload.paused !== 'boolean') throw new Error('自动检查选项无效');
      const pauses = await fetchPauses();
      if (payload.paused) {
        if (!Object.hasOwn(pauses,id)) Object.defineProperty(pauses,id,{value:window.crypto.randomUUID().replaceAll('-',''),enumerable:true,configurable:true});
      } else delete pauses[id];
      await setVariable('COURSE_AUTO_CHECK_JSON', JSON.stringify(pauses));
      savePreference('auto-check-pauses', pauses);
      return subscriptions();
    }
    if (route === '/subscriptions') {
      if (method === 'PUT') {
        const courseIds = ids(payload.course_ids);
        if (courseIds.some(id => id.length > 100 || id.includes(','))) throw new Error('课程 ID 格式不正确');
        await setSecret('COURSE_IDS', courseIds.join(','));
        savePreference('subscriptions', courseIds);
      }
      try { await fetchPauses(); } catch (error) {
        if (readPreference('auto-check-pauses', null) === null && !db.getMeta('auto_check_pauses')) throw error;
      }
      return subscriptions();
    }
    if (route === '/subscription-catalog') {
      const q = (url.searchParams.get('q') || '').trim();
      const term = url.searchParams.get('term') || '';
      const page = Math.max(1, Number.parseInt(url.searchParams.get('page'), 10) || 1);
      const requestedLimit = Number.parseInt(url.searchParams.get('limit'), 10);
      const pageSize = Math.max(1, Math.min(Number.isFinite(requestedLimit) ? requestedLimit : 20, 200));
      const filters = {query: q, terms: term ? [term] : []};
      const total = db.countAllCourses(filters);
      return {terms: db.getAllCoursesTerms(),
        courses: db.searchAllCourses(filters, pageSize, (page - 1) * pageSize),
        total, page, page_size: pageSize, has_more: page * pageSize < total};
    }
    throw new Error('这项操作需要启动本地控制台');
  }
  window.ICOURSE_API = request;
})();
