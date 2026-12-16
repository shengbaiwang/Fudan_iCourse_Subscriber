const $ = (selector) => document.querySelector(selector);
let statusState = null;
let modelProviders = [];
let selectedProvider = null;
let modelsDirty = false;
let modelsSaving = false;

function markModelsDirty() {
  modelsDirty = true;
  $("#model-save-status").textContent = "有未保存的修改 · 切换服务商会保留草稿";
  $("#model-save-button").disabled = modelsSaving;
}
window.addEventListener("beforeunload", (event) => {
  if (modelsDirty) { event.preventDefault(); event.returnValue = ""; }
});

let obsidianPlan = null;
let messageTimer = null;
const personalLibrary = !window.ICOURSE_RUNTIME?.includes("pages") && (window.SEA_DESKTOP || localStorage.getItem("sea-personal-library") === "1");
let activeView = personalLibrary ? "notes" : "courses";
let setupRequested = false;
let currentCourse = null;
let courseLectures = [];
let lectureHolidays = new Set();
let lectureHolidaySaving = false;
let lectureMenu = null;
let currentLecture = null;
let switchingLecture = false;
let detailTab = "summary";
let courseRows = [];
let searchTimer = null;
let subscribedCourseIds = [];
let pausedCourseIds = new Set();
let autoCheckSaving = false;
let subscriptionCourses = [];
let subscriptionTerms = [];
let subscriptionTimer = null;
let catalogRows = [];
const RESULTS_PAGE_SIZE = 20;
let subscriptionPage = 1;
let catalogPage = 1;
let catalogTotal = 0;
let catalogLoading = false;
let catalogError = false;
let catalogFailedPage = 1;
let catalogRequest = 0;
let courseZones = {};
let lectureNames = {};
let updatePollTimer = null;
let rerunModelOptions = [];
let selectedSummaryVersionKeys = new Set();
let blindCompare = null;
let blindRefreshTimer = null;
const courseZoneRequests = new Map();
let courseDrag = null;
let courseRenderPending = false;
let loadedLibraryIdentity = "";
const isPages = window.ICOURSE_RUNTIME === "pages";
const STARRED_KEY = isPages ? "ics_starred" : "icourse-local-starred-courses";
const COURSE_FILTER_KEY = "icourse-local-course-filter";
const SIDEBAR_COLLAPSED_KEY = "icourse-local-sidebar-collapsed";

/* 课程页侧栏的过滤选择：{kind:'all'|'star'|'zone'|'term'|'dept', value}。
   借鉴 Notability——侧栏是导航而非整理：选中即过滤，主列表始终只呈现
   一个集合；分区/学期/院系只是同一份课程列表的不同视角。 */
function loadCourseFilter() {
  try {
    const f = JSON.parse(localStorage.getItem(COURSE_FILTER_KEY));
    if (f && ["all", "star", "zone", "term", "dept"].includes(f.kind)) {
      const value = f.kind === "dept" ? window.ICS.normalizeDepartment(f.value)
        : f.kind === "term" ? window.ICS.normalizeTerm(f.value) : String(f.value || "");
      const filter = {kind: f.kind, value};
      if (value !== f.value) localStorage.setItem(COURSE_FILTER_KEY, JSON.stringify(filter));
      return filter;
    }
  } catch (_) {}
  return {kind: "all", value: ""};
}
function loadSidebarCollapsed() {
  try { return JSON.parse(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)) || {}; }
  catch (_) { return {}; }
}
let courseFilter = loadCourseFilter();
let sidebarCollapsed = loadSidebarCollapsed();
let courseSections = [];
let courseSectionsRevision = 0;
let sectionsSaving = false;
let inlineSectionEdit = null;
let sectionMenu = null;
let courseMenu = null;
let sectionDragId = null;
let sectionTouchInProgress = false;
let sidebarRenderPending = false;
const organization = window.ICS.organization;

function courseZoneLabels() {
  return Object.fromEntries([["unassigned", "待整理"], ...organization.sectionTree(courseSections).map(({section, path}) => [section.id, path])]);
}
const RUN_STATUS_LABELS = {
  success: "成功", failure: "失败", cancelled: "已取消", timed_out: "超时",
  in_progress: "进行中", queued: "排队中", requested: "已请求", waiting: "等待中",
  pending: "排队中", completed: "已完成", neutral: "已完成", skipped: "已跳过",
  stale: "已过期", action_required: "需在 GitHub 处理", startup_failure: "启动失败",
};

function loadStarred() {
  try { return new Set(JSON.parse(localStorage.getItem(STARRED_KEY)) || []); }
  catch (_) { return new Set(); }
}
const starredCourses = loadStarred();

async function api(path, options = {}) {
  if (window.ICOURSE_API) return window.ICOURSE_API(path, options);
  const response = await fetch(path, {
    ...options,
    headers: {"Content-Type": "application/json", ...(options.headers || {})},
  });
  if (!response.ok) {
    let detail = `${response.status} ${response.statusText}`;
    try {
      const payload = await response.json();
      detail = typeof payload.detail === "string"
        ? payload.detail
        : JSON.stringify(payload.detail || payload);
    } catch (_) {}
    throw new Error(detail);
  }
  return response.status === 204 ? null : response.json();
}

function message(value, error = false) {
  const node = $("#message");
  node.textContent = value;
  node.className = `message${error ? " error" : ""}`;
  // Restart the entrance animation for consecutive messages.
  node.classList.remove("pop");
  void node.offsetWidth;
  node.classList.add("pop");
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => node.classList.add("hidden"), 5000);
}

function text(value) {
  return value == null || value === "" ? "—" : String(value);
}

function relativeTime(iso) {
  if (!iso) return "";
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const minutes = Math.floor((Date.now() - time) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(time).toLocaleDateString();
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function safeMarkdownHref(value) {
  try {
    const url = new URL(String(value).replace(/&amp;/g, "&"), window.location.origin);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : "";
  } catch (_) {
    return "";
  }
}

function markdownInline(value) {
  const tokens = [];
  let output = escapeHtml(value);
  output = output.replace(/`([^`\n]+)`/g, (_match, code) => {
    const token = `\u0000${tokens.length}\u0000`;
    tokens.push(`<code>${code}</code>`);
    return token;
  });
  output = output.replace(/\[([^\]]+)\]\(([^\s)]+)(?:\s+&quot;[^)]*&quot;)?\)/g, (_match, label, href) => {
    const safeHref = safeMarkdownHref(href);
    return safeHref ? `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noreferrer">${label}</a>` : label;
  });
  output = output
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_]+)__/g, "<strong>$1</strong>")
    .replace(/~~([^~]+)~~/g, "<del>$1</del>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/(^|[^_])_([^_\n]+)_/g, "$1<em>$2</em>");
  return output.replace(/\u0000(\d+)\u0000/g, (_match, index) => tokens[Number(index)] || "");
}

function _splitTableRow(line) {
  // GFM pipe-table row → cell array; escaped \| stays inside a cell.
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function _isTableDelimiter(line) {
  // e.g. | --- | :---: | ---: |
  const cells = _splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function _tableAlignments(delimiterLine) {
  return _splitTableRow(delimiterLine).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    if (left) return "left";
    return "";
  });
}

function _stashFormulas(mdText) {
  // Stash $...$ / $$...$$ / \(...\) / \[...\] before markdown processing so
  // characters like * and _ inside LaTeX (P_n, D^*) aren't treated as emphasis.
  const formulas = [];
  const stash = (replacement) => {
    const token = `\u0001${formulas.length}\u0002`;
    formulas.push(replacement);
    return token;
  };
  let text = String(mdText || "");
  text = text.replace(/(\\\([\s\S]*?\\\))|(\\\[[\s\S]*?\\\])/g, (match) => stash(match));
  text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_match, formula) => stash(`\\[${formula}\\]`));
  text = text.replace(/\$([^$\n]+?)\$/g, (_match, formula) => stash(`\\(${formula}\\)`));
  return { text, formulas };
}

function _restoreFormulas(html, formulas) {
  return html.replace(/\u0001(\d+)\u0002/g, (_match, index) => escapeHtml(formulas[Number(index)] || ""));
}

function activateMath(element) {
  // The plain-text fallback remains usable if the bundled renderer fails.
  if (typeof renderMathInElement !== "function" || !element) return;
  renderMathInElement(element, {
    delimiters: [
      { left: "\\[", right: "\\]", display: true },
      { left: "\\(", right: "\\)", display: false },
    ],
    throwOnError: false,
  });
}

function renderMarkdown(value) {
  if (window.ICS?.render && window.marked && window.DOMPurify) {
    return window.ICS.render.renderMarkdown(String(value || "暂无摘要"));
  }
  const stashed = _stashFormulas(value);
  const lines = stashed.text.replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(markdownInline).join("<br>")}</p>`);
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    const isTable = line.includes("|")
      && index + 1 < lines.length
      && _isTableDelimiter(lines[index + 1])
      && _splitTableRow(line).length === _splitTableRow(lines[index + 1]).length;
    if (/^\s*```/.test(line)) {
      flushParagraph();
      const language = line.trim().slice(3).trim();
      const code = [];
      index += 1;
      while (index < lines.length && !/^\s*```/.test(lines[index])) code.push(lines[index++]);
      html.push(`<pre${language ? ` data-language="${escapeHtml(language)}"` : ""}><code>${escapeHtml(code.join("\n"))}</code></pre>`);
    } else if (isTable) {
      flushParagraph();
      const aligns = _tableAlignments(lines[index + 1]);
      const alignAttr = (cellIndex) => aligns[cellIndex] ? ` style="text-align:${aligns[cellIndex]}"` : "";
      const headCells = _splitTableRow(line)
        .map((cell, cellIndex) => `<th${alignAttr(cellIndex)}>${markdownInline(cell)}</th>`)
        .join("");
      index += 2; // skip header + delimiter
      const bodyRows = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        const cells = _splitTableRow(lines[index])
          .map((cell, cellIndex) => `<td${alignAttr(cellIndex)}>${markdownInline(cell)}</td>`)
          .join("");
        bodyRows.push(`<tr>${cells}</tr>`);
        index += 1;
      }
      index -= 1; // while 停在下一条非表格行，交还给外层 for 处理
      html.push(
        `<div class="table-wrap"><table><thead><tr>${headCells}</tr></thead>`
        + `<tbody>${bodyRows.join("")}</tbody></table></div>`
      );
    } else if (heading) {
      flushParagraph();
      const level = heading[1].length;
      html.push(`<h${level}>${markdownInline(heading[2])}</h${level}>`);
    } else if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      flushParagraph(); html.push("<hr>");
    } else if (/^\s*>\s?/.test(line)) {
      flushParagraph();
      const quote = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) quote.push(lines[index++].replace(/^\s*>\s?/, ""));
      index -= 1;
      html.push(`<blockquote>${quote.map(markdownInline).join("<br>")}</blockquote>`);
    } else if (unordered || ordered) {
      flushParagraph();
      const tag = unordered ? "ul" : "ol";
      const items = [];
      const pattern = unordered ? /^\s*[-*+]\s+(.+)$/ : /^\s*\d+[.)]\s+(.+)$/;
      while (index < lines.length) {
        const item = pattern.exec(lines[index]);
        if (!item) break;
        items.push(`<li>${markdownInline(item[1])}</li>`);
        index += 1;
      }
      index -= 1;
      html.push(`<${tag}>${items.join("")}</${tag}>`);
    } else if (!line.trim()) {
      flushParagraph();
    } else {
      paragraph.push(line);
    }
  }
  flushParagraph();
  const rendered = html.join("");
  return rendered ? _restoreFormulas(rendered, stashed.formulas) : "<p>暂无摘要</p>";
}

function createButton(label, onClick, className = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.className = className;
  button.addEventListener("click", onClick);
  return button;
}

function createField(labelText, input, hint = "", className = "") {
  const label = document.createElement("label");
  label.className = className;
  label.append(document.createTextNode(labelText), input);
  if (hint) {
    const note = document.createElement("span");
    note.className = "field-hint";
    note.textContent = hint;
    label.append(note);
  }
  return label;
}

async function refreshStatus() {
  statusState = await api("/api/local/status");
  const repo = statusState.repository;
  const updateState = statusState.update?.state || "idle";
  const connectionLabel = {
    checking: "正在检查更新",
    updated: "本地资料已更新",
    current: "本地资料已是最新",
    failed: statusState.database_ready ? "正在使用本地资料" : "更新失败",
  }[updateState] || (statusState.configured ? "本地会话已配置" : "等待配置");
  $("#connection").textContent = isPages ? connectionLabel.replaceAll("本地", "浏览器") : statusState.configured ? connectionLabel : "本机资料";
  $("#settings-repository").textContent = statusState.configured ? `${repo.owner}/${repo.repo} · ${repo.branch}` : "尚未连接课程资料";
  $("#forget-credentials-button").disabled = !statusState.configured;
  const rememberField = $("#remember-field");
  const rememberInput = rememberField.querySelector("input");
  rememberField.classList.toggle("hidden", !statusState.keychain_available);
  rememberInput.disabled = !statusState.keychain_available;
  if (!statusState.keychain_available) rememberInput.checked = false;
  for (const name of ["owner", "repo", "branch"]) {
    $("#setup-form").elements[name].value = repo[name] || "";
  }
  const workspaceOpen = (statusState.configured || personalLibrary || localStorage.getItem("sea-personal-library") === "1") && !setupRequested;
  $("#setup").classList.toggle("hidden", workspaceOpen);
  for (const id of ["dashboard", "app-header", "app-sidebar", "mobile-nav"]) $("#" + id)?.classList.toggle("hidden", !workspaceOpen);
  document.body.classList.toggle("workspace-open", workspaceOpen);
  if (statusState.unlock_percent != null) {
    $("#connection").textContent = `正在解锁课程资料 · ${statusState.unlock_percent}%`;
    $("#note-count").textContent = "正在读取笔记…";
  }
  renderStats(statusState.database);
  renderRunLibraryStatus();
  $("#stats").classList.toggle("hidden", !statusState.database_ready);
  if (workspaceOpen && !statusState.configured && !isPages) {
    const list = $("#course-list");
    list.replaceChildren();
    const text = document.createElement("p"); text.textContent = "把课程资料汇入这里。";
    list.append(text, createButton("连接课程资料", () => $("#configure-button").click()));
    list.classList.add("empty");
  }
  const libraryIdentity = statusState.database_ready
    ? `${repo.owner}/${repo.repo}/${repo.branch}:${statusState.database?.commit_sha || "local"}:${statusState.database?.revision || 0}`
    : "";
  // While the background update is running this function polls every 1.2s.
  // Rebuild the library only on first load or when the data commit changes,
  // so background polling does not interrupt editing or dragging.
  if (statusState.database_ready && loadedLibraryIdentity !== libraryIdentity) {
    await Promise.all([loadCourseZones(), loadLectureNames(), loadLectureHolidays()]);
    await loadCourses();
    await refreshVisibleNotes();
    loadedLibraryIdentity = libraryIdentity;
  }
  if (workspaceOpen) {
    // A status poll updates the current view without interrupting sidebar gestures.
    showView(activeView, {preserveDrawer: true});
  }
  clearTimeout(updatePollTimer);
  if (statusState.configured && (statusState.unlock_percent != null || updateState === "checking")) {
    updatePollTimer = setTimeout(() => refreshStatus().catch((error) => message(error.message, true)), 1200);
  }
}

function renderStats(db) {
  const values = db ? [
    [db.courses, "课程"], [db.lectures, "课次"], [db.ready, "笔记"],
  ] : [["—", "课程"], ["—", "课次"], ["—", "笔记"]];
  const root = $("#stats");
  root.replaceChildren();
  values.forEach(([value, label]) => {
    const card = document.createElement("div");
    card.className = "stat";
    const strong = document.createElement("strong");
    strong.textContent = value;
    const span = document.createElement("span");
    span.textContent = label;
    card.append(strong, span);
    root.append(card);
  });
}

function courseZone(courseId) {
  const zones = courseMemberships(courseId);
  return zones.includes("archive") ? "archive" : zones[0] || "unassigned";
}

function courseMemberships(courseId) {
  return organization.normalizeMemberships(courseZones[String(courseId)], new Set(["archive", ...courseSections.map(s => s.id)]));
}

function courseMatchesZones(courseId, zones) {
  const memberships = courseMemberships(courseId);
  return memberships.length ? memberships.some(zone => zones.has(zone)) : zones.has("unassigned");
}

async function loadCourseZones() {
  const result = await api("/api/local/course-zones");
  applyCourseOrganization(result);
}

function applyCourseOrganization(result) {
  const pendingZones = courseZones;
  courseSections = result.sections || [];
  const allowed = new Set(["archive", ...courseSections.map(s => s.id)]);
  courseZones = Object.fromEntries(Object.entries(result.zones || {}).map(([id, values]) =>
    [id, organization.normalizeMemberships(values, allowed)]));
  courseZoneRequests.forEach((_, id) => { courseZones[id] = pendingZones[id] || []; });
  courseSectionsRevision = result.revision || 0;
  if (courseFilter.kind === "zone" && courseFilter.value !== "archive"
      && !Object.hasOwn(courseZoneLabels(), courseFilter.value)) {
    courseFilter = {kind: "all", value: ""};
    localStorage.setItem(COURSE_FILTER_KEY, JSON.stringify(courseFilter));
  }
}

/* ── 课程页侧栏 ── */

function visibleCourseRows() {
  const f = courseFilter;
  const query = $("#course-query")?.value.trim().toLowerCase() || "";
  const matching = courseRows.filter(c => !query || [c.title,c.teacher,c.dept,c.course_id].join(" ").toLowerCase().includes(query));
  if (f.kind === "zone" && f.value === "archive") return matching.filter(c => courseZone(c.course_id) === "archive");
  const rows = matching.filter(c => courseZone(c.course_id) !== "archive");
  if (f.kind === "star") return rows.filter((c) => starredCourses.has(String(c.course_id)));
  if (f.kind === "zone") {
    const zones = organization.descendantIds(courseSections, f.value);
    return rows.filter((c) => courseMatchesZones(c.course_id, zones));
  }
  if (f.kind === "term") return rows.filter((c) => window.ICS.normalizeTerm(c.term) === f.value);
  if (f.kind === "dept") return rows.filter((c) => (c.dept || "") === f.value);
  return rows;
}

function courseFilterCaption() {
  const f = courseFilter;
  if (f.kind === "star") return "星标";
  if (f.kind === "zone") return f.value === "archive" ? "归档" : courseZoneLabels()[f.value] || "分区";
  if (f.kind === "term") return window.ICS.formatTerm(f.value) || "未知学期";
  if (f.kind === "dept") return f.value || "未知院系";
  return "全部课程";
}

function selectCourseFilter(kind, value, keepSidebar = false) {
  if (courseDrag) return;
  courseFilter = {kind, value: kind === "dept" ? window.ICS.normalizeDepartment(value)
    : kind === "term" ? window.ICS.normalizeTerm(value) : value || ""};
  localStorage.setItem(COURSE_FILTER_KEY, JSON.stringify(courseFilter));
  closeCourseDrawer();
  if (keepSidebar) {
    document.querySelectorAll('.sidebar-item[data-filter-kind]').forEach(button => {
      const active = button.dataset.filterKind === kind && button.dataset.filterValue === (value || "");
      button.classList.toggle("active", active);
      if (active) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
  } else renderCourseSidebar();
  // Filtering uses the loaded library immediately; polling refreshes its data.
  // Avoid replacing a course again just as the user begins to drag it.
  renderCourses({keepSidebar: true});
}

function renderCourseSidebar(force = false) {
  if (!force && (inlineSectionEdit || sectionTouchInProgress || sectionMenu || sectionDragId || courseDrag)) { sidebarRenderPending = true; return; }
  sidebarRenderPending = false;
  closeSectionMenu(false);
  if (inlineSectionEdit) inlineSectionEdit.input = null;
  const activeRows = courseRows.filter(c => courseZone(c.course_id) !== "archive");
  const displaySections = inlineSectionEdit?.newSection ? [...courseSections, inlineSectionEdit.newSection] : courseSections;
  const zoneItems = organization.sectionTree(displaySections).map(({section, depth}) => {
    const zones = organization.descendantIds(courseSections, section.id);
    return {value: section.id, label: section.name, parent: section.parent_id, depth,
      count: activeRows.filter(c => courseMatchesZones(c.course_id, zones)).length};
  });
  // Dynamic sections aggregate the already-loaded course rows; items with
  // empty values trail the section as 未知*.
  const dynItems = (field, unknownLabel) => {
    const counts = {};
    activeRows.forEach((c) => {
      const v = field === "term" ? window.ICS.normalizeTerm(c[field]) : c[field] || "";
      counts[v] = (counts[v] || 0) + 1;
    });
    return Object.keys(counts)
      .sort((a, b) => {
        if (a === "") return 1;  // unknown always last
        if (b === "") return -1;
        return field === "term" ? window.ICS.compareTerms(b, a) : a.localeCompare(b, "zh");
      })
      .map((v) => ({value: v, label: (field === "term" ? window.ICS.formatTerm(v) : v) || unknownLabel, count: counts[v]}));
  };
  const sections = [
    {key: "zone", label: "分区", items: zoneItems},
    {key: "term", label: "学期", items: dynItems("term", "未知学期")},
    {key: "dept", label: "院系", items: dynItems("dept", "未知院系")},
  ];
  const starredCount = activeRows.filter((c) => starredCourses.has(String(c.course_id))).length;
  // The same nav renders into the desktop aside and the mobile drawer.
  [$("#course-sidebar"), $("#course-drawer-sidebar")].filter(Boolean).forEach((root) => {
    const nav = document.createElement("nav");
    nav.className = "sidebar-nav";
    const addItem = (parent, kind, value, label, count, sub) => {
      const active = courseFilter.kind === kind
        && (kind === "all" || kind === "star" || courseFilter.value === value);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `sidebar-item${sub ? " sidebar-subitem" : ""}${active ? " active" : ""}`;
      const name = document.createElement("span");
      name.className = "sidebar-label";
      name.textContent = label;
      const num = document.createElement("span");
      num.className = "sidebar-count";
      num.textContent = count;
      btn.append(name, num);
      btn.dataset.filterKind = kind;
      btn.dataset.filterValue = value;
      if (active) btn.setAttribute("aria-current", "page");
      btn.onclick = () => selectCourseFilter(kind, value);
      parent.append(btn);
      if (kind === "zone" && value !== "unassigned") bindCourseDropTarget(btn, value);
      return btn;
    };
    addItem(nav, "all", "", "全部课程", activeRows.length, false);
    addItem(nav, "star", "", "星标", starredCount, false);
    addItem(nav, "zone", "unassigned", "待整理", activeRows.filter(c => courseZone(c.course_id) === "unassigned").length, false);
    addItem(nav, "zone", "archive", "归档", courseRows.length - activeRows.length, false);
    sections.forEach((sec) => {
      const secEl = document.createElement("div");
      secEl.className = "sidebar-section";
      const collapsed = !!sidebarCollapsed[sec.key];
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(!collapsed));
      toggle.className = `sidebar-section-toggle${collapsed ? " collapsed" : ""}`;
      const chevron = document.createElement("span");
      chevron.className = "chevron";
      chevron.textContent = "▾";
      const name = document.createElement("span");
      name.textContent = sec.label;
      toggle.append(chevron, name);
      toggle.onclick = () => {
        sidebarCollapsed = {...sidebarCollapsed, [sec.key]: !collapsed};
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify(sidebarCollapsed));
        renderCourseSidebar();
      };
      const heading = document.createElement("div");
      heading.className = "sidebar-section-heading";
      heading.append(toggle);
      if (sec.key === "zone") {
        heading.dataset.courseExpand = "zone";
        bindSectionRootDrop(heading);
      }
      secEl.append(heading);
      if (!collapsed) {
        const items = document.createElement("div");
        items.className = "sidebar-section-items";
        if (sec.key === "zone") {
          const hidden = new Set();
          sec.items.forEach(it => {
            const key = `section:${it.value}`, hasChildren = courseSections.some(s => s.parent_id === it.value);
            if (it.parent && hidden.has(it.parent)) { hidden.add(it.value); return; }
            if (hasChildren && sidebarCollapsed[key]) hidden.add(it.value);
            const row = document.createElement("div");
            row.className = "sidebar-tree-row";
            row.dataset.sectionId = it.value;
            row.style.setProperty("--depth", it.depth);
            if (hasChildren) {
              const expand = document.createElement("button");
              expand.type = "button";
              expand.className = "sidebar-tree-toggle";
              expand.textContent = sidebarCollapsed[key] ? "▸" : "▾";
              expand.setAttribute("aria-label", `${sidebarCollapsed[key] ? "展开" : "折叠"}${it.label}`);
              expand.setAttribute("aria-expanded", String(!sidebarCollapsed[key]));
              expand.onclick = () => {
                sidebarCollapsed = {...sidebarCollapsed, [key]: !sidebarCollapsed[key]};
                localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify(sidebarCollapsed));
                renderCourseSidebar();
              };
              row.append(expand);
            } else {
              const spacer = document.createElement("span");
              spacer.className = "sidebar-tree-spacer";
              row.append(spacer);
            }
            const button = addItem(row, "zone", it.value, it.label, it.count, false);
            bindSectionInteractions(row, button, it, root);
            items.append(row);
          });
        } else sec.items.forEach((it) => addItem(items, sec.key, it.value, it.label, it.count, true));
        if (sec.key === "zone") {
          const add = document.createElement("button");
          add.type = "button";
          add.className = "sidebar-item sidebar-subitem sidebar-add";
          add.textContent = "+ 新建分区";
          add.onclick = () => beginSectionCreate(null, root);
          add.disabled = sectionsSaving || courseSections.length >= 100;
          items.append(add);
        }
        secEl.append(items);
      }
      nav.append(secEl);
    });
    const scrollTop = root.querySelector(".sidebar-nav")?.scrollTop || 0;
    root.replaceChildren(nav);
    nav.scrollTop = scrollTop;
    if (courseDrag?.sourceZone) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "course-remove-target";
      remove.dataset.courseRemove = courseDrag.sourceZone;
      const label = document.createElement("strong");
      label.textContent = "移出本分区";
      const hint = document.createElement("span");
      hint.textContent = courseZoneLabels()[courseDrag.sourceZone];
      remove.append(label, hint);
      remove.setAttribute("aria-label", `移出本分区：${hint.textContent}`);
      bindCourseDropTarget(remove, courseDrag.sourceZone);
      root.append(remove);
    }
  });
  if (inlineSectionEdit) renderInlineSectionName();
}

async function persistSectionChange(sections) {
  if (sectionsSaving || courseZoneRequests.size) throw new Error("正在保存，请稍后再操作");
  const clean = organization.validateSections(sections);
  sectionsSaving = true;
  try {
    const result = await api("/api/local/course-sections", {method: "PUT", body: JSON.stringify({
      sections: clean, revision: courseSectionsRevision,
    })});
    applyCourseOrganization(result);
    return result;
  } catch (error) {
    if (/其他|刷新/.test(error.message)) await loadCourseZones().catch(() => {});
    throw error;
  } finally { sectionsSaving = false; }
}

async function changeSections(sections, success) {
  const before = courseSections.map(section => ({...section}));
  try {
    await persistSectionChange(sections);
    const revision = courseSectionsRevision;
    await loadCourses();
    message(success || "分区已移动");
    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "section-undo";
    undo.textContent = "撤销";
    undo.setAttribute("aria-label", "撤销分区移动");
    undo.onclick = async () => {
      undo.disabled = true;
      try {
        if (courseSectionsRevision !== revision) throw new Error("分区已更新，请重新整理");
        await persistSectionChange(before);
        await loadCourses();
        message("已恢复分区位置");
      } catch (error) { message(error.message, true); }
    };
    $("#message").append(undo);
    clearTimeout(messageTimer);
    messageTimer = setTimeout(() => $("#message").classList.add("hidden"), 8000);
  } catch (error) { message(error.message, true); }
}

function beginSectionCreate(parentId, root) {
  if (sectionsSaving || inlineSectionEdit || courseSections.length >= 100) return;
  closeSectionMenu(false);
  const section = {id: `section-${crypto.randomUUID().replaceAll("-", "")}`, name: "",
    ...(parentId ? {parent_id: parentId} : {})};
  inlineSectionEdit = {id: section.id, name: "", newSection: section, root};
  sidebarCollapsed = {...sidebarCollapsed, zone: false, ...(parentId ? {[`section:${parentId}`]: false} : {})};
  renderCourseSidebar(true);
}

function beginSectionRename(id, root) {
  if (sectionsSaving || inlineSectionEdit) return;
  const section = courseSections.find(s => s.id === id);
  if (!section) return;
  closeSectionMenu(false);
  inlineSectionEdit = {id, name: section.name, root};
  renderInlineSectionName();
}

function cancelSectionName() {
  if (!inlineSectionEdit || inlineSectionEdit.saving) return;
  const {id, root} = inlineSectionEdit;
  inlineSectionEdit = null;
  renderCourseSidebar();
  (root.querySelector(`[data-section-id="${id}"] .sidebar-item`) || root.querySelector(".sidebar-add"))?.focus();
}

function renderInlineSectionName() {
  const edit = inlineSectionEdit;
  if (!edit) return;
  const row = edit.root.querySelector(`[data-section-id="${edit.id}"]`);
  if (!row) { inlineSectionEdit = null; return; }
  const button = row.querySelector(".sidebar-item");
  if (!button) return;
  row.classList.add("renaming");
  const field = document.createElement("div");
  field.className = "section-inline-field";
  const input = document.createElement("input");
  input.className = "section-name-input";
  input.value = edit.name;
  input.maxLength = 40;
  input.placeholder = "分区名称";
  input.setAttribute("aria-label", edit.newSection ? "新分区名称" : "重命名分区");
  input.disabled = !!edit.saving;
  edit.input = input;
  input.oninput = () => {
    edit.name = input.value;
    edit.error = "";
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
    field.querySelector(".section-inline-error")?.remove();
  };
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); commitSectionName(); }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelSectionName(); }
  };
  input.onblur = () => {
    if (inlineSectionEdit === edit && edit.input === input && !edit.saving) commitSectionName();
  };
  field.append(input);
  if (edit.error) {
    input.setAttribute("aria-invalid", "true");
    const error = document.createElement("span");
    error.className = "section-inline-error";
    error.id = `section-name-error-${edit.id}`;
    input.setAttribute("aria-describedby", error.id);
    error.setAttribute("role", "alert");
    error.textContent = edit.error;
    field.append(error);
  }
  button.replaceWith(field);
  input.focus();
  input.select();
}

async function commitSectionName() {
  const edit = inlineSectionEdit;
  if (!edit || edit.saving || sectionsSaving) return;
  const name = edit.name.trim();
  if (!name && edit.newSection) { cancelSectionName(); return; }
  const original = courseSections.find(s => s.id === edit.id);
  if (original?.name === name) { cancelSectionName(); return; }
  const sections = edit.newSection ? [...courseSections, {...edit.newSection, name}]
    : courseSections.map(s => s.id === edit.id ? {...s, name} : s);
  edit.saving = true;
  edit.input.disabled = true;
  try {
    await persistSectionChange(sections);
    inlineSectionEdit = null;
    await loadCourses();
    edit.root.querySelector(`[data-section-id="${edit.id}"] .sidebar-item`)?.focus();
  } catch (error) {
    if (inlineSectionEdit !== edit) { message(error.message, true); renderCourseSidebar(); return; }
    edit.saving = false;
    edit.error = error.message;
    renderCourseSidebar(true);
  }
}

function closeSectionMenu(restoreFocus = true) {
  if (!sectionMenu) return;
  const {node, anchor, id, root} = sectionMenu;
  sectionMenu = null;
  node.remove();
  if (sidebarRenderPending && !inlineSectionEdit && !sectionTouchInProgress) renderCourseSidebar();
  if (restoreFocus) (anchor.isConnected ? anchor : root.querySelector(`[data-section-id="${id}"] .sidebar-item`))?.focus();
}

function openSectionMenu(id, root, anchor, point, moving = false) {
  if (sectionsSaving || inlineSectionEdit) return;
  const section = courseSections.find(s => s.id === id);
  if (!section) return;
  closeCourseMenu(false);
  closeSectionMenu(false);
  if (!anchor.isConnected) anchor = root.querySelector(`[data-section-id="${id}"] .sidebar-item`);
  if (!anchor) return;
  const menu = document.createElement("div");
  menu.className = "section-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", moving ? "移动分区" : `${section.name} 的操作`);
  const item = (label, action, {danger = false, disabled = false} = {}) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    button.title = label;
    button.disabled = disabled;
    if (danger) button.className = "danger";
    button.onclick = () => { closeSectionMenu(false); action(); };
    menu.append(button);
  };
  const siblings = courseSections.filter(s => (s.parent_id || null) === (section.parent_id || null));
  const index = siblings.findIndex(s => s.id === id);
  if (moving) {
    item("‹ 返回", () => openSectionMenu(id, root, anchor, point));
    item("移到顶层", () => changeSections(organization.reparentSections(courseSections, id, null)), {disabled: !section.parent_id});
    organization.sectionTree(courseSections).forEach(({section: target, path}) => {
      if (organization.canParent(courseSections, id, target.id)) {
        item(`移入 ${path}`, () => changeSections(organization.reparentSections(courseSections, id, target.id)), {disabled: section.parent_id === target.id});
      }
    });
  } else {
    item("重命名", () => beginSectionRename(id, root));
    const depth = organization.sectionTree(courseSections).find(row => row.section.id === id).depth;
    item("新建子分区", () => beginSectionCreate(id, root), {disabled: depth + 1 >= organization.MAX_DEPTH || courseSections.length >= 100});
    item("移动到…", () => openSectionMenu(id, root, anchor, point, true));
    item("上移", () => changeSections(organization.reorderSections(courseSections, id, siblings[index - 1].id)), {disabled: index === 0});
    item("下移", () => changeSections(organization.reorderSections(courseSections, id, siblings[index + 1].id, true)), {disabled: index === siblings.length - 1});
    item("删除分区", () => deleteSection(id), {danger: true});
  }
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth, height = menu.offsetHeight;
  menu.style.left = `${Math.max(8, Math.min(point?.x ?? rect.left, innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(point?.y ?? rect.bottom + 4, innerHeight - height - 8))}px`;
  sectionMenu = {node: menu, anchor, id, root};
  menu.onkeydown = event => {
    const buttons = [...menu.querySelectorAll("button:not(:disabled)")];
    const current = buttons.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeSectionMenu(); }
    if (event.key === "Tab") closeSectionMenu(false);
  };
  menu.querySelector("button:not(:disabled)")?.focus();
}

document.addEventListener("pointerdown", event => {
  if (sectionMenu && !sectionMenu.node.contains(event.target) && !sectionMenu.anchor.contains(event.target)) closeSectionMenu(false);
});
window.addEventListener("resize", () => closeSectionMenu(false));
document.addEventListener("scroll", event => {
  if (sectionMenu && !sectionMenu.node.contains(event.target)) closeSectionMenu(false);
}, true);

async function deleteSection(id) {
  if (sectionsSaving) return;
  const deleted = courseSections.find(s => s.id === id);
  if (!deleted) return;
  const before = courseSections.map(s => ({...s}));
  const members = Object.keys(courseZones).filter(courseId => courseMemberships(courseId).includes(id));
  const next = courseSections.filter(s => s.id !== id).map(s => {
    if (s.parent_id !== id) return s;
    const child = {...s};
    delete child.parent_id;
    if (deleted.parent_id) child.parent_id = deleted.parent_id;
    return child;
  });
  try {
    await persistSectionChange(next);
    const revision = courseSectionsRevision;
    await loadCourses();
    message(`已删除「${deleted.name}」，笔记保留`);
    const undo = document.createElement("button");
    undo.type = "button";
    undo.className = "section-undo";
    undo.textContent = "撤销";
    undo.setAttribute("aria-label", "撤销删除分区");
    undo.onclick = async () => {
      if (sectionsSaving) return;
      undo.disabled = true;
      try {
        if (courseSectionsRevision !== revision) throw new Error("分类已更新，请刷新后重新整理");
        await persistSectionChange(before);
        for (const courseId of members) {
          if (courseZone(courseId) !== "archive") await api("/api/local/course-zones", {method: "PUT", body: JSON.stringify({course_id: courseId, zone: id, operation: "add"})});
        }
        await loadCourseZones();
        await loadCourses();
        message("已恢复分区和课程归属");
      } catch (error) { message(error.message, true); }
    };
    $("#message").append(undo);
    clearTimeout(messageTimer);
    messageTimer = setTimeout(() => $("#message").classList.add("hidden"), 8000);
  } catch (error) { message(error.message, true); }
}

function bindSectionInteractions(row, button, item, root) {
  let pressTimer = null, pressStart = null, suppressClickUntil = 0, longPress = false;
  const cancelPress = () => {
    clearTimeout(pressTimer);
    pressTimer = null;
    sectionTouchInProgress = false;
    if (sidebarRenderPending && !sectionMenu && !inlineSectionEdit) requestAnimationFrame(() => renderCourseSidebar());
  };
  button.title = "双击改名；右键或长按显示操作；拖动排序或移入分区";
  button.setAttribute("aria-haspopup", "menu");
  button.onclick = event => {
    if (Date.now() < suppressClickUntil || event.detail > 1) return;
    selectCourseFilter("zone", item.value, true);
  };
  button.ondblclick = event => { event.preventDefault(); beginSectionRename(item.value, root); };
  button.oncontextmenu = event => {
    event.preventDefault();
    if (sectionTouchInProgress) { longPress = true; suppressClickUntil = Date.now() + 900; }
    cancelPress();
    openSectionMenu(item.value, root, button, {x: event.clientX, y: event.clientY});
  };
  button.onpointerdown = event => {
    if (event.pointerType === "mouse") return;
    sectionTouchInProgress = true;
    longPress = false;
    pressStart = {x: event.clientX, y: event.clientY};
    pressTimer = setTimeout(() => {
      longPress = true;
      suppressClickUntil = Date.now() + 900;
      openSectionMenu(item.value, root, button, pressStart);
    }, 500);
  };
  button.onpointermove = event => {
    if (pressStart && Math.hypot(event.clientX - pressStart.x, event.clientY - pressStart.y) > 10) cancelPress();
  };
  button.onpointerup = button.onpointercancel = button.onpointerleave = cancelPress;
  button.addEventListener("touchend", event => {
    if (longPress) event.preventDefault();
  }, {passive: false});
  button.onkeydown = event => {
    if (event.key === "F2") { event.preventDefault(); beginSectionRename(item.value, root); }
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault(); openSectionMenu(item.value, root, button);
    }
    if (event.key === "Delete") { event.preventDefault(); deleteSection(item.value); }
  };
  button.draggable = true;
  button.ondragstart = event => {
    cancelPress();
    if (sectionsSaving || inlineSectionEdit) { event.preventDefault(); return; }
    closeSectionMenu(false);
    sectionDragId = item.value;
    event.dataTransfer.setData("application/x-icourse-section", item.value);
    event.dataTransfer.effectAllowed = "move";
    row.classList.add("dragging");
  };
  button.ondragend = clearSectionDrop;
  row.ondragover = event => {
    if (!sectionDragId || !event.dataTransfer.types.includes("application/x-icourse-section")) return;
    const ratio = (event.clientY - row.getBoundingClientRect().top) / row.offsetHeight;
    const position = ratio < .25 ? "before" : ratio > .75 ? "after" : "inside";
    try {
      const next = position === "inside" ? organization.reparentSections(courseSections, sectionDragId, item.value)
        : organization.reorderSections(courseSections, sectionDragId, item.value, position === "after");
      organization.validateSections(next);
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      row.dataset.dropPosition = position;
    } catch (_) { delete row.dataset.dropPosition; event.dataTransfer.dropEffect = "none"; }
  };
  row.ondragleave = event => { if (!row.contains(event.relatedTarget)) delete row.dataset.dropPosition; };
  row.ondrop = event => {
    if (!sectionDragId || !row.dataset.dropPosition) return;
    event.preventDefault();
    const position = row.dataset.dropPosition, source = sectionDragId;
    clearSectionDrop();
    const next = position === "inside" ? organization.reparentSections(courseSections, source, item.value)
      : organization.reorderSections(courseSections, source, item.value, position === "after");
    if (position === "inside") sidebarCollapsed = {...sidebarCollapsed, [`section:${item.value}`]: false};
    changeSections(next);
  };
}

function clearSectionDrop() {
  sectionDragId = null;
  document.querySelectorAll(".sidebar-tree-row.dragging, [data-drop-position]").forEach(row => {
    row.classList.remove("dragging");
    delete row.dataset.dropPosition;
  });
}

function bindSectionRootDrop(heading) {
  heading.ondragover = event => {
    if (!sectionDragId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    heading.dataset.dropPosition = "inside";
  };
  heading.ondragleave = () => { delete heading.dataset.dropPosition; };
  heading.ondrop = event => {
    if (!sectionDragId) return;
    event.preventDefault();
    const source = sectionDragId;
    clearSectionDrop();
    changeSections(organization.reparentSections(courseSections, source, null));
  };
}

function openCourseDrawer() {
  renderCourseSidebar();
  $("#course-drawer").classList.remove("hidden");
}

function closeCourseDrawer() {
  $("#course-drawer").classList.add("hidden");
}

const COURSE_DROP_SELECTOR = '.sidebar-item[data-filter-kind="zone"]:not([data-filter-value="unassigned"]), .course-remove-target';

function courseDropTargets() {
  return [...document.querySelectorAll(COURSE_DROP_SELECTOR)]
    .filter(node => node.getClientRects().length && !node.closest(".hidden"));
}

function courseDropFromPoint(x, y) {
  const hit = document.elementFromPoint(x, y);
  return hit?.closest(COURSE_DROP_SELECTOR)
    || hit?.closest(".sidebar-tree-row")?.querySelector('.sidebar-item[data-filter-kind="zone"]') || null;
}

function clearCourseDropHighlight() {
  document.querySelectorAll(".drop-target, .drop-member").forEach(node => node.classList.remove("drop-target", "drop-member"));
}

function queueCourseHoverExpand(key) {
  const held = courseDrag;
  if (!held || held.hoverKey === key) return;
  clearTimeout(held.hoverTimer);
  held.hoverKey = key;
  if (!key || !sidebarCollapsed[key]) return;
  held.hoverTimer = setTimeout(() => {
    if (courseDrag !== held) return;
    const root = held.target?.closest("#course-sidebar, #course-drawer-sidebar");
    const zone = held.target?.dataset.filterValue;
    sidebarCollapsed = {...sidebarCollapsed, [key]: false};
    renderCourseSidebar(true);
    // The old row was replaced. Resolve the destination at the same pointer.
    if (held.point) highlightCourseDrop(courseDropFromPoint(held.point.x, held.point.y));
    else {
      const target = root?.querySelector(`[data-filter-value="${CSS.escape(zone || "")}"]`);
      target?.focus();
    }
  }, 600);
}

function highlightCourseDrop(target) {
  const held = courseDrag;
  if (!held) return;
  clearCourseDropHighlight();
  held.target = target;
  const zone = target?.dataset.courseRemove || target?.dataset.filterValue;
  const removal = !!target?.dataset.courseRemove;
  const existing = !removal && zone && courseMemberships(held.id).includes(zone);
  const row = target?.closest(".sidebar-tree-row") || target;
  row?.classList.add("drop-target");
  target?.classList.add("drop-target");
  if (existing) row?.classList.add("drop-member");
  const label = zone === "archive" ? "归档" : courseZoneLabels()[zone];
  const feedback = !zone ? "拖到左侧分区"
    : removal ? `移出「${label}」`
    : existing ? `已在此分区 · ${label}`
    : zone === "archive" ? "移入归档" : `加入「${label}」`;
  if (held.status.textContent !== feedback) held.status.textContent = feedback;
  held.ghost.classList.toggle("is-removal", removal);
  const hit = held.point && document.elementFromPoint(held.point.x, held.point.y);
  queueCourseHoverExpand(target?.closest(".sidebar-tree-row")
    ? `section:${target.dataset.filterValue}` : hit?.closest("[data-course-expand]")?.dataset.courseExpand || null);
}

function beginCourseDrag(handle, card, course, mode) {
  if (courseDrag || inlineSectionEdit || sectionsSaving || courseZoneRequests.has(String(course.course_id))) return false;
  closeSectionMenu(false);
  closeCourseMenu(false);
  const id = String(course.course_id);
  const sourceZone = courseFilter.kind === "zone" && courseSections.some(s => s.id === courseFilter.value)
    && courseMemberships(id).includes(courseFilter.value) ? courseFilter.value : null;
  const ghost = document.createElement("div");
  ghost.className = "course-drag-ghost";
  const title = document.createElement("strong");
  title.textContent = course.title || id;
  const meta = createCourseMetadata(course);
  meta.classList.add("course-drag-meta");
  const count = document.createElement("span");
  count.className = "course-meta-id";
  count.textContent = `笔记 ${course.summary_count}/${course.total_count}`;
  meta.append(" ", count);
  const status = document.createElement("span");
  status.className = "course-drag-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.textContent = "拖到左侧分区";
  ghost.append(title, meta, status);
  document.body.append(ghost);
  courseDrag = {id, handle, card, mode, sourceZone, ghost, status, collapsed: {...sidebarCollapsed},
    drawerWasOpen: !$("#course-drawer").classList.contains("hidden")};
  card.classList.add("dragging");
  handle.setAttribute("aria-pressed", "true");
  document.body.classList.add("course-drag-active");
  document.body.dataset.courseDragMode = mode;
  renderCourseSidebar(true);
  return true;
}

function revealCourseDropSidebar() {
  if (matchMedia("(max-width:700px)").matches) $("#course-drawer").classList.remove("hidden");
}

function finishCourseDrag(target, cancelled = false) {
  const held = courseDrag;
  if (!held) return;
  const removal = !!target?.dataset.courseRemove;
  const zone = removal ? held.sourceZone : target?.dataset.filterValue;
  cancelAnimationFrame(held.scrollFrame);
  clearTimeout(held.hoverTimer);
  held.ghost.remove();
  held.dragImage?.remove();
  held.card.classList.remove("dragging");
  held.handle.removeAttribute("aria-pressed");
  courseDrag = null;
  if (held.pointerId != null && held.card.hasPointerCapture(held.pointerId)) held.card.releasePointerCapture(held.pointerId);
  document.body.classList.remove("course-drag-active");
  delete document.body.dataset.courseDragMode;
  clearCourseDropHighlight();
  sidebarCollapsed = held.collapsed;
  if (!held.drawerWasOpen) closeCourseDrawer();
  if (courseRenderPending) renderCourses();
  else renderCourseSidebar();
  const restoreFocus = () => {
    if (held.mode !== "keyboard") return;
    const handle = document.querySelector(`.course-card[data-course-id="${CSS.escape(held.id)}"] .course-drag-handle`);
    const root = matchMedia("(max-width:700px)").matches ? $("#course-sidebar-open") : $("#course-sidebar .sidebar-item.active");
    (handle || root)?.focus();
  };
  if (!cancelled && zone && zone !== "unassigned") {
    saveCourseMemberships(held.id, [zone], removal ? "remove" : zone === "archive" ? "replace" : "add")
      .then(restoreFocus).catch(error => { message(error.message, true); restoreFocus(); });
  } else {
    if (cancelled) message("已取消拖动");
    restoreFocus();
  }
}

function bindCourseDropTarget(button, zone) {
  // A whole tree row is a drop target, including its disclosure arrow.
  const surface = button.closest(".sidebar-tree-row") || button;
  surface.addEventListener("dragover", event => {
    if (!courseDrag || courseDrag.mode !== "native" || !event.dataTransfer.types.includes("application/x-icourse-course")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = button.dataset.courseRemove || zone === "archive" ? "move" : "copy";
    courseDrag.point = {x: event.clientX, y: event.clientY};
    highlightCourseDrop(button);
  });
  surface.addEventListener("dragleave", event => {
    if (courseDrag?.target === button && !surface.contains(event.relatedTarget)) highlightCourseDrop(null);
  });
  surface.addEventListener("drop", event => {
    if (!courseDrag || courseDrag.mode !== "native") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer.getData("application/x-icourse-course") === courseDrag.id) finishCourseDrag(button);
  });
  button.addEventListener("focus", () => {
    if (courseDrag?.mode !== "keyboard") return;
    highlightCourseDrop(button);
    const rect = button.getBoundingClientRect();
    courseDrag.ghost.style.left = `${Math.min(rect.right + 12, innerWidth - courseDrag.ghost.offsetWidth - 8)}px`;
    courseDrag.ghost.style.top = `${Math.max(8, Math.min(rect.top, innerHeight - courseDrag.ghost.offsetHeight - 8))}px`;
  });
  button.addEventListener("keydown", event => {
    if (courseDrag?.mode !== "keyboard") return;
    if (["Enter", " ", "ArrowDown", "ArrowUp", "ArrowRight", "Home", "End", "Escape"].includes(event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (["Enter", " "].includes(event.key)) finishCourseDrag(button);
      else if (event.key === "Escape") finishCourseDrag(null, true);
      else if (event.key === "ArrowRight") {
        const key = `section:${zone}`;
        if (sidebarCollapsed[key]) {
          sidebarCollapsed = {...sidebarCollapsed, [key]: false};
          const root = button.closest("#course-sidebar, #course-drawer-sidebar");
          renderCourseSidebar(true);
          root.querySelector(`[data-filter-value="${CSS.escape(zone)}"]`)?.focus();
        }
      } else {
        const targets = courseDropTargets(), current = targets.indexOf(button);
        const index = event.key === "Home" ? 0 : event.key === "End" ? targets.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + targets.length) % targets.length;
        targets[index]?.focus();
      }
    }
  }, true);
}

function updateCourseDrop() {
  const held = courseDrag;
  if (!held || held.mode === "keyboard" || !held.point) return;
  const {x, y} = held.point;
  held.ghost.style.left = `${Math.max(8, Math.min(x + 18, innerWidth - held.ghost.offsetWidth - 8))}px`;
  // Keep the preview clear of the destination and the finger holding the course.
  const previewTop = y - held.ghost.offsetHeight - 48;
  held.ghost.style.top = `${Math.max(8, Math.min(previewTop >= 8 ? previewTop : y + 48, innerHeight - held.ghost.offsetHeight - 8))}px`;
  highlightCourseDrop(courseDropFromPoint(x, y));
  const hit = document.elementFromPoint(x, y);
  const sidebar = hit?.closest("#course-sidebar, #course-drawer-sidebar");
  const scroller = sidebar?.querySelector(".sidebar-nav");
  if (scroller && !hit.closest(".course-remove-target")) {
    const rect = scroller.getBoundingClientRect();
    const edge = 44;
    const delta = y < rect.top + edge ? -10 * Math.min(1, (rect.top + edge - y) / edge)
      : y > rect.bottom - edge ? 10 * Math.min(1, (y - rect.bottom + edge) / edge) : 0;
    scroller.scrollTop += delta;
  } else if (!sidebar && y > 0 && y < innerHeight) {
    // Keep the sidebar anchored while the course list scrolls at viewport edges.
    window.scrollBy(0, y < 52 ? -10 : y > innerHeight - 52 ? 10 : 0);
  }
  held.scrollFrame = requestAnimationFrame(updateCourseDrop);
}

function bindCourseDrag(handle, card, course) {
  let press = null, pressTimer = null, suppressClickUntil = 0;
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = null; press = null; };
  const eligible = target => !target.closest("button, input, select, textarea, a")
    || !!target.closest(".course-open, .course-drag-handle");
  card.draggable = !handle.disabled;
  card.ondragstart = event => {
    cancelPress();
    if (!eligible(event.target) || !beginCourseDrag(handle, card, course, "native")) { event.preventDefault(); return; }
    courseDrag.point = {x: event.clientX, y: event.clientY};
    event.dataTransfer.setData("application/x-icourse-course", String(course.course_id));
    event.dataTransfer.effectAllowed = "copyMove";
    // A live HTML preview shows the destination as the pointer moves.
    const blank = document.createElement("canvas");
    blank.width = blank.height = 1;
    blank.style.position = "fixed";
    blank.style.left = "-10px";
    document.body.append(blank);
    courseDrag.dragImage = blank;
    event.dataTransfer.setDragImage(blank, 0, 0);
    revealCourseDropSidebar();
    updateCourseDrop();
  };
  card.ondragend = () => { if (courseDrag?.mode === "native") finishCourseDrag(null); };
  handle.onkeydown = event => {
    if (![" ", "Enter"].includes(event.key) || courseDrag) return;
    event.preventDefault();
    if (!beginCourseDrag(handle, card, course, "keyboard")) return;
    // Opening the section group keeps keyboard destinations reachable.
    sidebarCollapsed = {...sidebarCollapsed, zone: false};
    renderCourseSidebar(true);
    revealCourseDropSidebar();
    message("已拿起课程，用方向键选择分区，回车放下，Esc 取消");
    courseDropTargets()[0]?.focus();
  };
  card.addEventListener("click", event => {
    if (Date.now() < suppressClickUntil || courseDrag) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  card.oncontextmenu = event => {
    event.preventDefault();
    if (press || courseDrag || Date.now() < suppressClickUntil) return;
    openCourseMenu(course, card.querySelector(".course-more-button"), {x: event.clientX, y: event.clientY});
  };
  card.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault();
      openCourseMenu(course, card.querySelector(".course-more-button"));
    }
  });
  card.onpointerdown = event => {
    if (event.pointerType === "mouse" || !event.isPrimary || !eligible(event.target) || handle.disabled) return;
    cancelPress();
    press = {pointerId: event.pointerId, point: {x: event.clientX, y: event.clientY}};
    pressTimer = setTimeout(() => {
      const pending = press;
      cancelPress();
      if (!pending || !card.isConnected || !beginCourseDrag(handle, card, course, "touch")) return;
      suppressClickUntil = Date.now() + 1000;
      courseDrag.pointerId = pending.pointerId;
      courseDrag.point = pending.point;
      card.setPointerCapture(pending.pointerId);
      revealCourseDropSidebar();
      updateCourseDrop();
    }, 450);
  };
  card.onpointermove = event => {
    if (press?.pointerId === event.pointerId
        && Math.hypot(event.clientX - press.point.x, event.clientY - press.point.y) > 10) cancelPress();
    if (courseDrag?.pointerId !== event.pointerId) return;
    event.preventDefault();
    courseDrag.point = {x: event.clientX, y: event.clientY};
  };
  card.addEventListener("touchmove", event => {
    if (courseDrag?.card === card && courseDrag.mode === "touch") event.preventDefault();
  }, {passive: false});
  card.onpointerup = event => {
    cancelPress();
    if (courseDrag?.pointerId !== event.pointerId) return;
    suppressClickUntil = Date.now() + 1000;
    finishCourseDrag(courseDropFromPoint(event.clientX, event.clientY));
  };
  card.onpointercancel = card.onlostpointercapture = event => {
    cancelPress();
    if (courseDrag?.pointerId === event.pointerId) finishCourseDrag(null, true);
  };
}

document.addEventListener("dragover", event => {
  if (courseDrag?.mode === "native") courseDrag.point = {x: event.clientX, y: event.clientY};
});

document.addEventListener("keydown", event => {
  if (event.key === "Tab" && courseDrag?.mode === "keyboard") finishCourseDrag(null, true);
  if (event.key === "Escape" && courseDrag) {
    event.preventDefault();
    event.stopPropagation();
    finishCourseDrag(null, true);
  }
}, true);
document.addEventListener("pointerdown", () => {
  if (courseDrag?.mode === "keyboard") finishCourseDrag(null, true);
}, true);
window.addEventListener("blur", () => { if (courseDrag) finishCourseDrag(null, true); });

async function loadLectureNames() {
  const result = await api("/api/local/lecture-names");
  lectureNames = result.names || {};
}

async function loadLectureHolidays() {
  const result = await api("/api/local/lecture-holidays");
  lectureHolidays = new Set((result.sub_ids || []).map(String));
}

function isLectureHoliday(lecture) {
  return lectureHolidays.has(String(lecture?.sub_id));
}

async function saveLectureHoliday(lecture, holiday, announce = true) {
  if (lectureHolidaySaving) throw new Error("正在保存，请稍后再操作");
  const id = String(lecture.sub_id);
  const previous = lectureHolidays.has(id);
  lectureHolidaySaving = true;
  renderLectureList();
  try {
    const result = await api("/api/local/lecture-holidays", {
      method: "PUT", body: JSON.stringify({sub_id: id, holiday}),
    });
    lectureHolidays = new Set((result.sub_ids || []).map(String));
  } finally {
    lectureHolidaySaving = false;
    renderLectureList();
    document.querySelector(`.lecture-card[data-sub-id="${CSS.escape(id)}"] .lecture-more-button`)?.focus({preventScroll: true});
  }
  if (!announce) return;
  message(holiday ? "已标记放假" : "已取消放假标记");
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "section-undo";
  undo.textContent = "撤销";
  undo.setAttribute("aria-label", "撤销放假标记修改");
  undo.onclick = async () => {
    undo.disabled = true;
    try {
      if (lectureHolidays.has(id) !== holiday) throw new Error("课次标记已更新，请重新操作");
      await saveLectureHoliday(lecture, previous, false);
      message("已恢复课次状态");
    } catch (error) { message(error.message, true); }
  };
  $("#message").append(undo);
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => $("#message").classList.add("hidden"), 8000);
}

function closeLectureMenu(restoreFocus = true) {
  if (!lectureMenu) return;
  const {node, anchor} = lectureMenu;
  lectureMenu = null;
  node.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (restoreFocus && anchor.isConnected) anchor.focus({preventScroll: true});
}

function openLectureMenu(lecture, anchor, point) {
  if (!anchor || anchor.disabled) return;
  if (lectureMenu?.anchor === anchor && !point) { closeLectureMenu(); return; }
  closeCourseMenu(false);
  closeSectionMenu(false);
  closeLectureMenu(false);
  const menu = document.createElement("div");
  menu.className = "course-context-menu lecture-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `${lecture.sub_title || lecture.sub_id} 的操作`);
  const action = document.createElement("button");
  action.type = "button";
  action.setAttribute("role", "menuitem");
  action.textContent = isLectureHoliday(lecture) ? "取消放假标记" : "标记放假";
  action.onclick = () => {
    closeLectureMenu(false);
    saveLectureHoliday(lecture, !isLectureHoliday(lecture)).catch(error => message(error.message, true));
  };
  menu.append(action);
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(point?.x ?? rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(point?.y ?? rect.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
  lectureMenu = {node: menu, anchor};
  anchor.setAttribute("aria-expanded", "true");
  menu.onkeydown = event => {
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault(); action.focus();
    }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeLectureMenu(); }
    if (event.key === "Tab") closeLectureMenu(false);
  };
  action.focus({preventScroll: true});
}

function bindLectureMenu(card, lecture, anchor) {
  let press = null, timer = null, suppressClickUntil = 0;
  const cancel = () => { clearTimeout(timer); timer = null; press = null; };
  card.oncontextmenu = event => {
    event.preventDefault(); cancel();
    openLectureMenu(lecture, anchor, {x: event.clientX, y: event.clientY});
  };
  card.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || event.key === "F10" && event.shiftKey) {
      event.preventDefault(); openLectureMenu(lecture, anchor);
    }
  });
  card.addEventListener("click", event => {
    if (Date.now() < suppressClickUntil) { event.preventDefault(); event.stopImmediatePropagation(); }
  }, true);
  card.onpointerdown = event => {
    if (event.pointerType === "mouse" || !event.isPrimary || event.target.closest(".lecture-more-button")) return;
    cancel();
    press = {x: event.clientX, y: event.clientY};
    timer = setTimeout(() => {
      const point = press; cancel();
      if (!point || !card.isConnected) return;
      suppressClickUntil = Date.now() + 1000;
      openLectureMenu(lecture, anchor, point);
    }, 450);
  };
  card.onpointermove = event => {
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) cancel();
  };
  card.onpointerup = card.onpointercancel = card.onlostpointercapture = cancel;
}

document.addEventListener("pointerdown", event => {
  if (lectureMenu && !lectureMenu.node.contains(event.target) && !lectureMenu.anchor.contains(event.target)) closeLectureMenu(false);
});
window.addEventListener("resize", () => closeLectureMenu(false));
window.addEventListener("blur", () => closeLectureMenu(false));
document.addEventListener("scroll", event => {
  if (lectureMenu && !lectureMenu.node.contains(event.target)) closeLectureMenu(false);
}, true);

// Display name for a lecture note: custom rename > auto-derived from the
// summary > the raw sub_title (date/period label).
function lectureDisplayName(lecture) {
  if (!lecture) return "";
  const custom = lectureNames[String(lecture.sub_id)];
  return custom || lecture.auto_title || lecture.sub_title || String(lecture.sub_id);
}

async function saveCourseMemberships(courseId, values, operation = "replace", announce = true) {
  const id = String(courseId);
  if (courseZoneRequests.has(id) || sectionsSaving) throw new Error("正在保存，请稍后再操作");
  const previous = courseMemberships(id);
  const next = organization.updateMemberships(previous, values, operation, new Set(["archive", "unassigned", ...courseSections.map(s => s.id)]));
  if (JSON.stringify(previous) === JSON.stringify(next)) {
    if (announce) message(next.length ? "已在此分区" : "课程已在待整理");
    return;
  }
  courseZoneRequests.set(id, true);
  courseZones = {...courseZones, [id]: next};
  renderCourses();
  try {
    const result = await api("/api/local/course-zones", {
      method: "PUT", body: JSON.stringify({course_id: id, zones: values, operation}),
    });
    courseZones = {...courseZones, [id]: organization.normalizeMemberships(result.zones[id])};
  } catch (error) {
    courseZones = {...courseZones, [id]: previous};
    throw error;
  } finally {
    courseZoneRequests.delete(id);
    renderCourses();
  }
  if (!announce) return;
  const saved = courseMemberships(id);
  const label = values[0] === "archive" ? "已归档"
    : operation === "remove" ? `已移出「${courseZoneLabels()[values[0]] || "分区"}」${saved.length ? "" : "，已进入待整理"}`
    : !saved.length ? "已进入待整理" : `已加入「${courseZoneLabels()[values[0]] || "分区"}」，保留其他分区`;
  message(label);
  const undo = document.createElement("button");
  undo.type = "button";
  undo.className = "section-undo";
  undo.textContent = "撤销";
  undo.setAttribute("aria-label", "撤销课程分区修改");
  undo.onclick = async () => {
    undo.disabled = true;
    try {
      if (JSON.stringify(courseMemberships(id)) !== JSON.stringify(saved)) throw new Error("课程归属已更新，请重新整理");
      await saveCourseMemberships(id, previous, "replace", false);
      message("已恢复课程分区");
    } catch (error) { message(error.message, true); }
  };
  $("#message").append(undo);
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => $("#message").classList.add("hidden"), 8000);
}

async function loadCourses({keepSidebar = false} = {}) {
  courseRows = (await api("/api/local/courses")).map(course => ({
    ...course, dept: window.ICS.normalizeDepartment(course.dept),
  }));
  courseRows.sort((a, b) => Number(starredCourses.has(String(b.course_id))) - Number(starredCourses.has(String(a.course_id))));
  renderCourses({keepSidebar});
}

function createCourseMetadata(course, {includeId = false} = {}) {
  const meta = document.createElement("span");
  meta.className = "course-meta";
  [
    ["teacher", course.teacher],
    ["department", window.ICS.normalizeDepartment(course.dept)],
    ["term", window.ICS.formatTerm(course.term)],
    ["id", includeId && course.course_id ? `课程号 ${course.course_id}` : ""],
  ].forEach(([kind, value]) => {
    if (!value) return;
    const item = document.createElement("span");
    item.className = `course-meta-${kind}`;
    item.textContent = String(value);
    if (meta.childElementCount) meta.append(" ");
    meta.append(item);
  });
  return meta;
}

function closeCourseMenu(restoreFocus = true) {
  if (!courseMenu) return;
  const {node, anchor, id} = courseMenu;
  courseMenu = null;
  node.remove();
  anchor.setAttribute("aria-expanded", "false");
  if (courseRenderPending && !courseDrag) renderCourses();
  if (restoreFocus) (anchor.isConnected ? anchor
    : document.querySelector(`.course-card[data-course-id="${CSS.escape(id)}"] .course-more-button`))?.focus();
}

function openCourseMenu(course, anchor, point) {
  if (!course || !anchor || anchor.disabled || courseDrag) return;
  if (courseMenu?.anchor === anchor && !point) { closeCourseMenu(); return; }
  closeSectionMenu(false);
  closeCourseMenu(false);
  const id = String(course.course_id);
  if (!anchor.isConnected) anchor = document.querySelector(`.course-card[data-course-id="${CSS.escape(id)}"] .course-more-button`);
  if (!anchor) return;
  const menu = document.createElement("div");
  menu.className = "course-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `${course.title || id} 的操作`);
  const item = (label, action, danger = false) => {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.textContent = label;
    if (danger) button.className = "danger";
    button.onclick = () => {
      closeCourseMenu(false);
      Promise.resolve().then(action).catch(error => message(error.message, true));
    };
    menu.append(button);
  };
  const archived = courseZone(id) === "archive";
  item(archived ? "移出归档" : "归档", async () => {
    await saveCourseMemberships(id, [archived ? "unassigned" : "archive"]);
    if (activeView === "courses") (document.querySelector(`.course-card[data-course-id="${CSS.escape(id)}"] .course-more-button`)
      || document.querySelector(".course-more-button"))?.focus();
  });
  item("导出…", () => openDataActions(course, null, "export"));
  const separator = document.createElement("div");
  separator.className = "course-menu-separator";
  separator.setAttribute("role", "separator");
  menu.append(separator);
  item("删除…", () => openDataActions(course, null, "delete"), true);
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(point?.x ?? rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(point?.y ?? rect.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
  courseMenu = {node: menu, anchor, id};
  anchor.setAttribute("aria-expanded", "true");
  menu.onkeydown = event => {
    const buttons = [...menu.querySelectorAll("button")];
    const current = buttons.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeCourseMenu(); }
    if (event.key === "Tab") closeCourseMenu(false);
  };
  menu.querySelector("button")?.focus();
}

document.addEventListener("pointerdown", event => {
  if (courseMenu && !courseMenu.node.contains(event.target) && !courseMenu.anchor.contains(event.target)) closeCourseMenu(false);
});
window.addEventListener("resize", () => closeCourseMenu(false));
document.addEventListener("scroll", event => {
  if (courseMenu && !courseMenu.node.contains(event.target)) closeCourseMenu(false);
}, true);

function renderCourses({keepSidebar = false} = {}) {
  if (courseDrag || courseMenu) { courseRenderPending = true; return; }
  courseRenderPending = false;
  const list = $("#course-list");
  list.replaceChildren();
  list.classList.remove("empty");
  const visibleCourses = visibleCourseRows();
  $("#course-filter-caption").textContent = `${courseFilterCaption()} · ${visibleCourses.length} 门`;
  if (!keepSidebar) renderCourseSidebar();
  if (!visibleCourses.length) {
    list.textContent = courseFilter.kind === "all" ? "数据库中还没有课程。" : "这个分类暂时没有课程。";
    list.classList.add("empty");
    syncSearchCourseOptions();
    return;
  }
  visibleCourses.forEach((course) => {
    const card = document.createElement("article");
    card.className = "course-card";
    card.dataset.courseId = course.course_id;
    card.setAttribute("aria-busy", String(courseZoneRequests.has(String(course.course_id))));
    const row = document.createElement("div");
    row.className = "course-row";
    const titleRow = document.createElement("div");
    titleRow.className = "course-title-row";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "course-open";
    open.onclick = () => openCourse(course);
    open.title = course.title || course.course_id;
    const star = document.createElement("button");
    star.type = "button";
    star.className = `star-button${starredCourses.has(String(course.course_id)) ? " starred" : ""}`;
    star.textContent = starredCourses.has(String(course.course_id)) ? "★" : "☆";
    star.title = starredCourses.has(String(course.course_id)) ? "取消置顶" : "置顶";
    star.onclick = (event) => {
      event.stopPropagation();
      const id = String(course.course_id);
      if (starredCourses.has(id)) starredCourses.delete(id); else starredCourses.add(id);
      localStorage.setItem(STARRED_KEY, JSON.stringify([...starredCourses]));
      loadCourses();
    };
    const textBlock = document.createElement("div");
    const title = document.createElement("strong");
    title.className = "course-title";
    title.textContent = course.title || course.course_id;
    textBlock.append(title);
    const meta = createCourseMetadata(course);
    if (meta.childElementCount) textBlock.append(meta);
    open.append(textBlock);
    const drag = document.createElement("button");
    drag.type = "button";
    drag.className = "course-drag-handle";
    drag.textContent = "⠿";
    drag.draggable = true;
    drag.title = "拖到分区可添加归属；触屏长按拖动；按空格拿起，方向键选择分区，回车放下，Esc 取消";
    drag.setAttribute("aria-label", `拖动课程：${course.title || course.course_id}`);
    drag.setAttribute("aria-describedby", "course-organize-hint");
    drag.disabled = courseZoneRequests.has(String(course.course_id)) || sectionsSaving;
    bindCourseDrag(drag, card, course);
    titleRow.append(drag, open);
    const updated = document.createElement("span");
    updated.className = "course-updated";
    const updatedTime = relativeTime(course.last_updated);
    if (updatedTime) {
      updated.textContent = `${updatedTime}更新`;
      updated.title = `最后更新：${course.last_updated}`;
    }
    const aside = document.createElement("div");
    aside.className = "course-aside";
    const count = document.createElement("span");
    const summaries = Number(course.summary_count) || 0, total = Number(course.total_count) || 0;
    count.className = `course-note-count${summaries < total ? " is-incomplete" : ""}`;
    count.textContent = `笔记 ${summaries}/${total}`;
    const more = document.createElement("button");
    more.type = "button";
    more.className = "course-more-button";
    more.textContent = "⋯";
    more.title = "更多操作";
    more.setAttribute("aria-label", `更多操作：${course.title || course.course_id}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.disabled = drag.disabled;
    more.onclick = () => openCourseMenu(course, more);
    aside.append(count, star, more);
    row.append(titleRow, updated, aside);
    card.append(row);
    card.addEventListener("click", event => {
      if (!event.target.closest("button, input, a") && window.getSelection()?.isCollapsed !== false) openCourse(course);
    });
    list.append(card);
  });
  syncSearchCourseOptions();
}

async function openCourse(course) {
  currentCourse = course;
  courseLectures = await api(`/api/local/courses/${encodeURIComponent(course.course_id)}/lectures`);
  $("#course-title").textContent = course.title || course.course_id;
  $("#course-teacher").replaceChildren(createCourseMetadata(course));
  courseLectures.sort(compareLectures);
  renderLectureList();
  showView("lectures");
}

function renderLectureList() {
  closeLectureMenu(false);
  const list = $("#lecture-list");
  list.replaceChildren();
  courseLectures.forEach((lecture) => {
    const card = document.createElement("article");
    card.className = "lecture-card";
    card.dataset.subId = lecture.sub_id;
    const row = document.createElement("div");
    row.className = "lecture-row";
    const left = document.createElement("div");
    const displayName = lectureDisplayName(lecture);
    const title = document.createElement("strong");
    title.textContent = displayName;
    left.append(title);
    // Original date/period label demoted to a small caption — shown only
    // when the display name differs (a real name was derived or renamed).
    const timeLabel = lecture.sub_title || String(lecture.sub_id);
    if (displayName !== timeLabel) {
      const time = document.createElement("p");
      time.textContent = timeLabel;
      left.append(time);
    }
    if (lecture.error_msg && !isLectureHoliday(lecture)) {
      const error = document.createElement("p");
      error.textContent = lecture.error_msg === "no playable video URL"
        ? "尚未取得录播地址；更新后将自动复查，并尝试可用的官方转录"
        : lecture.error_msg;
      left.append(error);
    }
    if (lecture.transcript_source === "official" || lecture.ppt_warning) {
      const material = document.createElement("p");
      material.textContent = [
        lecture.transcript_source === "official"
          ? "官方转录 · 直接采用平台文字" : "",
        lecture.ppt_warning ? `课件提示：${lecture.ppt_warning}` : "",
      ].filter(Boolean).join(" · ");
      left.append(material);
    }
    const state = document.createElement("span");
    state.className = `state-badge ${lectureState(lecture)}`;
    state.textContent = lectureStateLabel(lecture);
    row.append(left, state);
    const open = document.createElement("button");
    open.type = "button";
    open.className = "lecture-open";
    open.append(row);
    open.onclick = () => openLecture(lecture.sub_id);
    card.append(open);
    const more = document.createElement("button");
    more.type = "button";
    more.className = "course-more-button lecture-more-button";
    more.textContent = "⋯";
    more.title = "课次操作：标记放假或取消标记";
    more.setAttribute("aria-label", `课次操作：${timeLabel}`);
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.disabled = lectureHolidaySaving;
    more.onclick = () => openLectureMenu(lecture, more);
    card.append(more);
    bindLectureMenu(card, lecture, more);
    list.append(card);
  });
}

async function openLecture(subId, options = {}) {
  closeLectureMenu(false);
  const lecture = await api(`/api/local/lectures/${encodeURIComponent(subId)}`);
  if (options.fromLecture && (activeView !== "detail" || currentLecture !== options.fromLecture)) return;
  currentLecture = lecture;
  if (!currentCourse || String(currentCourse.course_id) !== String(currentLecture.course_id)) {
    currentCourse = courseRows.find((course) => String(course.course_id) === String(currentLecture.course_id)) || {
      course_id: currentLecture.course_id,
      title: currentLecture.course_title,
      teacher: currentLecture.teacher,
    };
    courseLectures = await api(`/api/local/courses/${encodeURIComponent(currentLecture.course_id)}/lectures`);
  }
  courseLectures.sort(compareLectures);
  renderLectureHeading();
  // 搜索结果可指定落地 tab（命中转录/OCR 时直接打开对应内容）。
  detailTab = ["summary", "transcript", "ppt"].includes(options.tab) ? options.tab : "summary";
  // Empty on purpose — renderSummaryVersions auto-selects the latest version.
  selectedSummaryVersionKeys = new Set();
  renderDetail();
  showView("detail", {restoreReading: !options.terms?.length && !options.fromLecture});
  if (options.fromLecture) {
    $("#detail-title").focus({preventScroll: true});
    window.scrollTo(0, 0);
  }
  // 搜索定位：高亮关键词并滚动到首个命中处。
  if (Array.isArray(options.terms) && options.terms.length) {
    const root = $("#detail-content");
    applySearchHits(root, options.terms);
    const first = root.querySelector("mark.search-hit");
    if (first) first.scrollIntoView({ block: "center" });
  }
}

function renderLectureHeading() {
  $("#detail-title").textContent = lectureDisplayName(currentLecture);
  const detailSubtitle = currentLecture.sub_title || "";
  $("#detail-subtitle").textContent = detailSubtitle;
  $("#detail-subtitle").classList.toggle(
    "hidden", !detailSubtitle || lectureDisplayName(currentLecture) === detailSubtitle
  );
  $("#detail-course").textContent = currentLecture.course_title || "";
}

function compareLectures(a, b) {
  const key = row => {
    const value = String(row.sub_title || "");
    const date = value.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    const period = value.match(/第\s*(\d+)/);
    return [date ? Number(date[1]) * 10000 + Number(date[2]) * 100 + Number(date[3]) : Infinity, Number(period?.[1] || 0), value];
  };
  const left = key(a), right = key(b);
  return (left[0] === right[0] ? 0 : left[0] < right[0] ? -1 : 1) || left[1] - right[1] || left[2].localeCompare(right[2]);
}

function lectureState(lecture) {
  if (isLectureHoliday(lecture)) return "holiday";
  if (lecture.error_stage === "no_video") return "novideo";
  if (lecture.error_stage) return "failed";
  if (lecture.has_summary || lecture.summary) return "ready";
  if (lecture.processed_at) return "skipped";
  if (lecture.transcript_available || lecture.transcript) return "processing";
  return "waiting";
}

function lectureStateLabel(lecture) {
  if (isLectureHoliday(lecture)) return "放假";
  if (lecture.error_stage === "video_access") return "录播无权限";
  if (lecture.error_stage === "video") return "录播准备待重试";
  if (lecture.error_stage === "process_timeout") return "处理待重试";
  const state = lectureState(lecture);
  return state === "failed" ? `失败 · ${lecture.error_stage}` : {
    ready: "笔记已生成", novideo: "暂无录播", skipped: "已跳过", processing: "处理中", waiting: "等待处理",
  }[state];
}

function formatTimestamp(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minute = Math.floor(total / 60);
  const second = Math.floor(total % 60);
  return `${String(minute).padStart(2, "0")}:${String(second).padStart(2, "0")}`;
}

function renderDetail() {
  if (!currentLecture) return;
  renderLectureHeading();
  const root = $("#detail-content");
  root.replaceChildren();
  if (detailTab === "summary") {
    renderSummaryVersions(root);
  } else if (detailTab === "transcript") {
    $("#summary-version-controls").classList.add("hidden");
    const transcript = document.createElement("div");
    transcript.className = "transcript";
    transcript.textContent = currentLecture.transcript || "暂无转录文本";
    root.append(transcript);
  } else {
    $("#summary-version-controls").classList.add("hidden");
    const pages = currentLecture.ppt_pages || [];
    if (!pages.length) root.textContent = "暂无 PPT OCR 数据。";
    pages.forEach((page) => {
      const item = document.createElement("div");
      item.className = "ppt-item";
      const time = document.createElement("span");
      time.className = "ppt-time";
      time.textContent = `[第 ${page.page_num} 页 · ${formatTimestamp(page.created_sec)}]`;
      const content = document.createElement("div");
      content.className = "ppt";
      content.textContent = page.text || "";
      item.append(time, content);
      root.append(item);
    });
  }
  document.querySelectorAll(".detail-tab").forEach((button) => {
    const active = button.dataset.detailTab === detailTab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  updateLectureNavigation();
  applyStoredHighlights(root);
}

/* ── 笔记选中高亮 ─────────────────────────────────────────
   选中正文 → 浮动“高亮”按钮 → 用 <mark> 包裹；高亮片段按
   sub_id 存入 localStorage，重新渲染后按原文找回并复原。
   点击已高亮文本会浮出“取消高亮”按钮，再点一次确认取消。 */
const HIGHLIGHTS_KEY = "icourse-local-highlights";

function loadHighlightStore() {
  try { return JSON.parse(localStorage.getItem(HIGHLIGHTS_KEY)) || {}; }
  catch (_) { return {}; }
}

function highlightsFor(subId) {
  return loadHighlightStore()[String(subId)] || [];
}

function storeHighlights(subId, list) {
  const store = loadHighlightStore();
  if (list.length) store[String(subId)] = list;
  else delete store[String(subId)];
  localStorage.setItem(HIGHLIGHTS_KEY, JSON.stringify(store));
}

// 收集 root 下的文本节点；skipHighlights 时跳过已高亮 mark 内部，
// 避免重复包裹同一片段。
function _textNodes(root, skipHighlights = false) {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
    skipHighlights
      ? {
        acceptNode(node) {
          return node.parentElement && node.parentElement.closest("mark.user-highlight, mark.search-hit")
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        },
      }
      : null,
  );
  const nodes = [];
  let node;
  while ((node = walker.nextNode())) nodes.push(node);
  return nodes;
}

// 把跨节点的 [start, end) 区间（按文本节点拼接偏移）逐段包进 <mark>。
// 倒序处理：splitText 只影响当前节点之后的部分，前面节点的偏移保持有效。
// className 区分持久化的用户高亮（user-highlight）与搜索定位的临时高亮（search-hit）。
function _wrapOffsets(nodes, start, end, className = "user-highlight") {
  let offset = 0;
  const segments = [];
  nodes.forEach((node) => {
    const nodeStart = offset;
    offset += node.data.length;
    const overlapStart = Math.max(start, nodeStart);
    const overlapEnd = Math.min(end, offset);
    if (overlapStart < overlapEnd) {
      segments.push([node, overlapStart - nodeStart, overlapEnd - nodeStart]);
    }
  });
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const [node, segStart, segEnd] = segments[i];
    if (segEnd < node.data.length) node.splitText(segEnd);
    const mid = segStart > 0 ? node.splitText(segStart) : node;
    const mark = document.createElement("mark");
    mark.className = className;
    if (className === "user-highlight") mark.title = "点击后可取消高亮";
    mid.parentNode.replaceChild(mark, mid);
    mark.appendChild(mid);
  }
}

// 选区起止点换算为文本节点拼接偏移（与 _textNodes 的顺序一致）。
function _rangeOffsets(root, range) {
  const nodes = _textNodes(root);
  let offset = 0;
  let start = -1;
  let end = -1;
  for (const node of nodes) {
    if (start === -1 && node === range.startContainer) start = offset + range.startOffset;
    if (node === range.endContainer) { end = offset + range.endOffset; break; }
    offset += node.data.length;
  }
  if (start === -1 || end === -1 || end <= start) return null;
  return [start, end];
}

// 按原文找回一个已存片段并包裹所有尚未高亮的出现。
function _applyHighlightSnippet(root, snippet) {
  if (!snippet) return;
  for (let guard = 0; guard < 500; guard += 1) {
    const nodes = _textNodes(root, true);
    let full = "";
    nodes.forEach((node) => { full += node.data; });
    const index = full.indexOf(snippet);
    if (index === -1) return;
    _wrapOffsets(nodes, index, index + snippet.length);
  }
}

function applyStoredHighlights(root) {
  if (!currentLecture) return;
  highlightsFor(currentLecture.sub_id).forEach((snippet) => {
    _applyHighlightSnippet(root, snippet);
  });
}

/* 搜索定位：把关键词在正文中的所有出现包成临时 <mark class="search-hit">
   （不落盘、不参与用户高亮逻辑，重新渲染即消失），大小写不敏感。 */
function applySearchHits(root, terms) {
  terms.forEach((term) => {
    const needle = String(term || "").toLowerCase();
    if (!needle) return;
    for (let guard = 0; guard < 200; guard += 1) {
      const nodes = _textNodes(root, true);
      let full = "";
      nodes.forEach((node) => { full += node.data; });
      const index = full.toLowerCase().indexOf(needle);
      if (index === -1) break;
      _wrapOffsets(nodes, index, index + needle.length, "search-hit");
    }
  });
}

const highlightToolbar = document.createElement("button");
highlightToolbar.type = "button";
highlightToolbar.className = "highlight-toolbar hidden";
highlightToolbar.textContent = "高亮";
document.body.append(highlightToolbar);

// 点击已高亮文本时不立即取消，先记录待取消片段并浮出“取消高亮”按钮，
// 再点一次该按钮才真正移除——避免阅读时误触。
let pendingUnhighlight = null;

function hideHighlightToolbar() {
  highlightToolbar.classList.add("hidden");
}

function clearPendingUnhighlight() {
  pendingUnhighlight = null;
  highlightToolbar.textContent = "高亮";
  hideHighlightToolbar();
}

function _positionToolbar(rect) {
  highlightToolbar.style.top = `${Math.max(8, rect.top - 40)}px`;
  highlightToolbar.style.left = `${Math.min(
    window.innerWidth - 70,
    Math.max(8, rect.left + rect.width / 2 - 28),
  )}px`;
}

function _detailSelectionRange() {
  const selection = window.getSelection();
  if (!selection.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const root = $("#detail-content");
  if (!root.contains(range.commonAncestorContainer)) return null;
  if (!range.toString().trim()) return null;
  return range;
}

function updateHighlightToolbar() {
  const range = _detailSelectionRange();
  if (!range) {
    // 选区塌陷：若正处于“待确认取消”状态则保留工具条，否则隐藏。
    if (!pendingUnhighlight) hideHighlightToolbar();
    return;
  }
  // 新选区出现：回到“高亮”模式。
  pendingUnhighlight = null;
  highlightToolbar.textContent = "高亮";
  _positionToolbar(range.getBoundingClientRect());
  highlightToolbar.classList.remove("hidden");
}

document.addEventListener("selectionchange", () => {
  window.requestAnimationFrame(updateHighlightToolbar);
});
document.addEventListener("scroll", () => clearPendingUnhighlight(), true);

// 点击其他位置（非高亮文本、非工具条）时，放弃待确认的取消操作。
document.addEventListener("click", (event) => {
  if (!pendingUnhighlight) return;
  if (event.target.closest("mark.user-highlight") || event.target === highlightToolbar) return;
  clearPendingUnhighlight();
});

// mousedown 阻止默认行为，点击按钮时选区不会丢失。
highlightToolbar.addEventListener("mousedown", (event) => event.preventDefault());
highlightToolbar.addEventListener("click", () => {
  const root = $("#detail-content");
  // 二次确认分支：工具条处于“取消高亮”模式时执行移除。
  if (pendingUnhighlight) {
    const snippet = pendingUnhighlight;
    clearPendingUnhighlight();
    removeHighlightSnippet(snippet);
    return;
  }
  const range = _detailSelectionRange();
  hideHighlightToolbar();
  if (!range || !currentLecture) return;
  const offsets = _rangeOffsets(root, range);
  if (!offsets) {
    message("该选区无法高亮", true);
    return;
  }
  const [start, end] = offsets;
  let full = "";
  _textNodes(root).forEach((node) => { full += node.data; });
  const snippet = full.slice(start, end);
  if (!snippet.trim()) return;
  _wrapOffsets(_textNodes(root), start, end);
  const list = highlightsFor(currentLecture.sub_id);
  if (!list.includes(snippet)) list.push(snippet);
  storeHighlights(currentLecture.sub_id, list);
  window.getSelection().removeAllRanges();
  message("已高亮");
});

// 移除某一片段的全部高亮（二次确认后由工具条调用）。
function removeHighlightSnippet(snippet) {
  if (!currentLecture) return;
  const root = $("#detail-content");
  root.querySelectorAll("mark.user-highlight").forEach((item) => {
    if (item.textContent === snippet) {
      item.replaceWith(document.createTextNode(item.textContent));
    }
  });
  root.normalize();
  storeHighlights(
    currentLecture.sub_id,
    highlightsFor(currentLecture.sub_id).filter((item) => item !== snippet),
  );
  message("已取消高亮");
}

// 点击已高亮文本：不立即取消，浮出“取消高亮”按钮等待二次确认。
$("#detail-content").addEventListener("click", (event) => {
  const mark = event.target.closest("mark.user-highlight");
  if (!mark || !currentLecture) return;
  pendingUnhighlight = mark.textContent;
  highlightToolbar.textContent = "取消高亮";
  _positionToolbar(mark.getBoundingClientRect());
  highlightToolbar.classList.remove("hidden");
});

function summaryVersions() {
  // One entry per rerun — the backend keys versions by (model, generated_at),
  // so same-model reruns all survive.  Returned latest first.
  const versions = [];
  const seen = new Set();
  (currentLecture?.summary_versions || []).forEach((version) => {
    if (!String(version?.summary || "").trim()) return;
    const key = `${version.model || "unknown"}@${version.generated_at || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    versions.push({
      key,
      model: String(version.model || "unknown"),
      summary: version.summary,
      generated_at: version.generated_at || "",
    });
  });
  // The lecture row's active summary is authoritative — list it even when
  // the versions table predates the feature (legacy databases).
  if (String(currentLecture?.summary || "").trim()) {
    const activeModel = String(currentLecture.summary_model || "unknown");
    const listed = versions.some(
      (version) => version.model === activeModel && version.summary === currentLecture.summary
    );
    if (!listed) {
      versions.push({
        key: "__active__",
        model: activeModel,
        summary: currentLecture.summary,
        generated_at: currentLecture.processed_at || "",
      });
    }
  }
  versions.sort((a, b) => String(b.generated_at || "").localeCompare(String(a.generated_at || "")));
  return versions;
}

function formatVersionDate(value) {
  if (!value) return "生成时间未记录";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

function renderSummaryVersions(root) {
  const versions = summaryVersions();
  const controls = $("#summary-version-controls");
  controls.replaceChildren();
  if (!versions.length) {
    controls.classList.add("hidden");
    root.innerHTML = `<div class="summary">${renderMarkdown(currentLecture.summary)}</div>`;
    activateMath(root);
    return;
  }
  if (!selectedSummaryVersionKeys.size) selectedSummaryVersionKeys.add(versions[0].key);
  controls.classList.remove("hidden");
  const title = document.createElement("strong");
  title.textContent = versions.length > 1 ? "版本对比（可多选）" : "当前笔记版本";
  controls.append(title);
  const choices = document.createElement("div");
  choices.className = "summary-version-choices";
  const activeModel = String(currentLecture.summary_model || "unknown");
  versions.forEach((version) => {
    const label = document.createElement("label");
    label.className = "summary-version-choice";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = selectedSummaryVersionKeys.has(version.key);
    input.onchange = () => {
      if (input.checked) selectedSummaryVersionKeys.add(version.key);
      else selectedSummaryVersionKeys.delete(version.key);
      renderDetail();
    };
    const name = document.createElement("span");
    name.textContent = version.model;
    const timestamp = document.createElement("small");
    timestamp.textContent = formatVersionDate(version.generated_at);
    label.append(input, name, timestamp);
    // Mark the version that matches the lecture's active summary.
    if (version.model === activeModel && version.summary === currentLecture.summary) {
      const current = document.createElement("small");
      current.className = "summary-version-current";
      current.textContent = "当前";
      label.append(current);
    }
    choices.append(label);
  });
  controls.append(choices);
  const selected = versions.filter((version) => selectedSummaryVersionKeys.has(version.key));
  if (!selected.length) {
    root.textContent = "请选择至少一个版本。";
    activateMath(root);
    return;
  }
  const grid = document.createElement("div");
  grid.className = `summary-version-grid${selected.length > 1 ? " compare" : ""}`;
  selected.forEach((version) => {
    const panel = document.createElement("section");
    panel.className = "summary-version-panel";
    const model = document.createElement("div");
    model.className = "detail-model available";
    model.textContent = `生成模型 · ${version.model}`;
    const summary = document.createElement("div");
    summary.className = "summary";
    // Model output is escaped by renderMarkdown before it becomes HTML.
    summary.innerHTML = renderMarkdown(version.summary);
    panel.append(model, summary);
    grid.append(panel);
  });
  root.append(grid);
  activateMath(root);
}

/* ── 盲测对比：同一课堂/讲座的多份笔记随机匿名对照 ──
   进入时洗牌并隐藏模型名；只有点击「揭示模型」后才能看到身份。
   「公开对比」用于非盲测的并排阅读。 */
const BLIND_SLOT_LABELS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

function shuffleKeys(keys) {
  const list = keys.slice();
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function collectBlindVersions() {
  if (activeView === "detail" && currentLecture) {
    return {
      source: "lecture",
      sourceId: String(currentLecture.sub_id || ""),
      versions: summaryVersions(),
      title: lectureDisplayName(currentLecture),
      course: currentLecture.course_title || "",
      subtitle: currentLecture.sub_title || "",
      backView: "detail",
      backLabel: "返回笔记",
    };
  }
  if (activeView === "talkDetail" && currentTalk) {
    return {
      source: "talk",
      sourceId: String(currentTalk.id || ""),
      versions: talkVersions(),
      title: talkDisplayName(currentTalk),
      course: "本机讲座",
      subtitle: currentTalk.custom_title && currentTalk.ai_title && currentTalk.custom_title !== currentTalk.ai_title
        ? `AI 标题：${currentTalk.ai_title}` : "",
      backView: "talkDetail",
      backLabel: "返回讲座",
    };
  }
  return null;
}

function openBlindCompare() {
  const payload = collectBlindVersions();
  if (!payload || !payload.sourceId) {
    message("请先打开一篇课次或讲座笔记。", true);
    return;
  }
  $("#blind-api-key").value = "";
  rerunModelOptions = [];
  $("#blind-model-list").replaceChildren();
  // 单版本也可进入：选择模型生成新版本，再与历史笔记比较。
  blindCompare = {
    ...payload,
    revealed: new Set(),
    preferredKey: null,
    mode: "blind",
    generating: false,
    target: "local",
    selectedModels: new Set(),
    includedKeys: new Set(payload.versions.map(version => version.key)),
    jobs: [],
    order: shuffleKeys(payload.versions.map((version) => version.key)),
  };
  renderBlindCompare();
  showView("blindCompare");
  ensureBlindModelOptions().catch((error) => {
    if (blindCompare) blindCompare.modelError = error.message;
  }).finally(() => renderBlindGeneratePanel());
  scheduleBlindRefresh();
  refreshBlindVersions().catch(error => message(error.message, true));
}

async function ensureBlindModelOptions() {
  const session = blindCompare;
  if (session) session.modelError = "";
  if (isPages) {
    await loadGenerationOrder("#blind-model-list", true);
    $("#blind-generate-description").textContent = "网页版按已保存的模型顺序生成；桌面版可选择本轮对比模型。";
  } else {
    const result = await api("/api/local/model-providers");
    if (!session || session !== blindCompare) return;
    session.canCloud = session.source === "lecture" && statusState?.repository?.branch === "data";
    session.cloudProviders = new Set(result.providers.filter(p => p.api_key_configured).map(p => p.name));
    if (!session.targetChosen && session.canCloud && session.cloudProviders.size) session.target = "cloud";
    rerunModelOptions = (result.providers || []).filter(p => p.enabled)
      .flatMap(p => (p.models || []).map(model => ({provider: String(p.name), model: String(model)})));
    if (!rerunModelOptions.length) throw new Error("请先在模型与 API 中添加并启用模型。");
    if (blindCompare) {
      const available = new Set(rerunModelOptions.map(option => JSON.stringify(option)));
      blindCompare.selectedModels = new Set([...blindCompare.selectedModels].filter(key => available.has(key)));
    }
    renderBlindModelChoices();
  }
  renderBlindGeneratePanel();
}

function renderBlindModelChoices() {
  if (!blindCompare || isPages) return;
  const list = $("#blind-model-list");
  list.replaceChildren();
  rerunModelOptions.forEach(option => {
    const key = JSON.stringify(option);
    const label = document.createElement("label");
    label.className = "blind-model-choice";
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = blindCompare.selectedModels.has(key);
    check.onchange = () => {
      const previous = [...blindCompare.selectedModels][0];
      if (check.checked) blindCompare.selectedModels.add(key);
      else blindCompare.selectedModels.delete(key);
      if (previous !== [...blindCompare.selectedModels][0]) $("#blind-api-key").value = "";
      blindCompare.submitError = "";
      renderBlindGeneratePanel();
    };
    label.append(check, document.createTextNode(`${option.provider} / ${option.model}`));
    list.append(label);
  });
}

function blindJobsBusy() {
  return Boolean(blindCompare?.jobs.some(job => ["queued", "running"].includes(job.status)));
}

function renderBlindGeneratePanel() {
  const button = $("#blind-generate-button");
  const talkBusy = blindCompare?.source === "talk" && currentTalk
    && ["summarizing", "transcribing", "uploading", "dispatching"].includes(currentTalk.status);
  const busy = Boolean(blindCompare?.generating) || talkBusy || blindJobsBusy();
  const selected = blindCompare?.selectedModels.size || 0;
  button.disabled = !rerunModelOptions.length || (!isPages && !selected) || busy;
  button.textContent = busy ? "生成中…" : isPages ? "按模型顺序重新生成" : `生成所选模型的笔记${selected ? `（${selected}）` : ""}`;
  const cloud = blindCompare?.target === "cloud";
  $("#blind-target-field").classList.toggle("hidden", !blindCompare?.canCloud);
  $("#blind-target").value = cloud ? "cloud" : "local";
  $("#blind-target").disabled = Boolean(busy);
  $("#blind-api-keys").classList.toggle("hidden", isPages || cloud || !selected);
  const missing = cloud ? [...blindCompare.selectedModels].map(key => JSON.parse(key).provider)
    .find(name => !blindCompare.cloudProviders.has(name)) : null;
  if (missing) button.disabled = true;
  const error = $("#blind-error");
  error.textContent = blindCompare?.submitError || (missing ? `${missing} 未配置 GitHub 密钥。请切换到本机或在模型管理中保存密钥。` : "");
  error.classList.toggle("hidden", !error.textContent);
  const first = blindCompare && [...blindCompare.selectedModels][0];
  $("#blind-key-label").textContent = `${first ? JSON.parse(first).provider : "所选首个供应商"} API Key（未存本机钥匙串时必填，仅本轮使用）`;
  $("#blind-refresh-versions").disabled = Boolean(blindCompare?.generating);
  $("#blind-generate-hint").textContent = blindCompare?.modelError || (talkBusy
    ? "正在按模型设置顺序生成，完成后自动载入。"
    : isPages ? "每次生成一份笔记，历史版本会保留。" : blindJobsBusy()
      ? "正在后台生成。本轮完成后统一匿名洗牌，可切换页面继续使用。"
      : cloud ? "使用云端已有的课次转写和课件，每个选中模型调用一次。保留原笔记，结果同步后自动加入盲测。"
      : "本机无法读取 GitHub 密钥。临时密钥仅用于第一家服务商，其他服务商需已在本机配置。");
  const jobs = $("#blind-job-list");
  jobs.replaceChildren();
  (blindCompare?.jobs || []).forEach(job => {
    const row = document.createElement("div");
    row.className = "blind-job";
    const text = document.createElement("span");
    text.textContent = `${job.provider} / ${job.model} · ${{queued:"排队中",running:"生成中",completed:"已完成",failed:"失败",cancelled:"已停止"}[job.status] || job.status}`;
    if (job.target === "cloud") text.textContent += job.run_id ? ` · 云端任务 #${job.run_id}` : " · 云端";
    if (job.sync_pending) text.textContent += " · 云端已生成，请检查更新以同步，无需重新生成";
    row.append(text);
    if (job.status === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "重试此模型";
      retry.disabled = busy;
      retry.onclick = () => {
        if (job.target !== blindCompare.target || job.provider !== (first && JSON.parse(first).provider)) $("#blind-api-key").value = "";
        blindCompare.target = job.target || "local";
        submitBlindGenerate([{provider:job.provider, model:job.model}]);
      };
      row.append(retry);
      const error = document.createElement("p");
      error.className = "meta";
      error.textContent = job.error;
      row.append(error);
    }
    jobs.append(row);
  });
}

async function refreshBlindVersions(options = {}) {
  if (!blindCompare) return null;
  const session = blindCompare;
  const refresh = session.refreshSerial = (session.refreshSerial || 0) + 1;
  const stale = () => blindCompare !== session || session.refreshSerial !== refresh;
  if (!isPages) {
    const result = await api(`/api/local/comparisons/${session.source}/${encodeURIComponent(session.sourceId)}`);
    if (stale()) return null;
    session.jobs = result.jobs || [];
    if (blindJobsBusy()) {
      renderBlindCompare();
      scheduleBlindRefresh();
      return session;
    }
  }
  const previousCount = blindCompare.versions.length;
  if (blindCompare.source === "lecture") {
    const lecture = await api(`/api/local/lectures/${encodeURIComponent(session.sourceId)}`);
    if (stale()) return null;
    currentLecture = lecture;
    if (!currentCourse || String(currentCourse.course_id) !== String(currentLecture.course_id)) {
      currentCourse = courseRows.find((course) => String(course.course_id) === String(currentLecture.course_id)) || {
        course_id: currentLecture.course_id,
        title: currentLecture.course_title,
        teacher: currentLecture.teacher,
      };
    }
    blindCompare.versions = summaryVersions();
  } else {
    const talk = await api(`/api/local/talks/${encodeURIComponent(session.sourceId)}`);
    if (stale()) return null;
    currentTalk = talk;
    blindCompare.versions = talkVersions();
    blindCompare.subtitle = currentTalk.custom_title && currentTalk.ai_title && currentTalk.custom_title !== currentTalk.ai_title
      ? `AI 标题：${currentTalk.ai_title}` : "";
  }
  const nextKeys = new Set(blindCompare.versions.map((version) => version.key));
  blindCompare.versions.forEach(version => {
    if (!blindCompare.order.includes(version.key)) blindCompare.includedKeys.add(version.key);
  });
  blindCompare.includedKeys = new Set([...blindCompare.includedKeys].filter(key => nextKeys.has(key)));
  blindCompare.revealed = new Set([...blindCompare.revealed].filter((key) => nextKeys.has(key)));
  if (blindCompare.preferredKey && !nextKeys.has(blindCompare.preferredKey)) {
    blindCompare.preferredKey = null;
  }
  const grew = blindCompare.versions.length > previousCount;
  if (grew || options.reshuffle) {
    blindCompare.order = shuffleKeys(blindCompare.versions.map((version) => version.key));
    if (grew) {
      blindCompare.revealed = new Set();
      blindCompare.preferredKey = null;
      blindCompare.mode = "blind";
    }
  } else {
    blindCompare.order = blindCompare.order.filter((key) => nextKeys.has(key));
    blindCompare.versions.forEach((version) => {
      if (!blindCompare.order.includes(version.key)) blindCompare.order.push(version.key);
    });
  }
  renderBlindCompare();
  if (grew) message("已载入新版本，顺序已重新洗牌，可开始盲测。");
  scheduleBlindRefresh();
  return blindCompare;
}


function scheduleBlindRefresh() {
  clearTimeout(blindRefreshTimer);
  if (!blindCompare || activeView !== "blindCompare") return;
  const talkBusy = blindCompare.source === "talk" && currentTalk
    && ["summarizing", "transcribing", "uploading", "dispatching"].includes(currentTalk.status);
  // 讲座生成由此轮询；课次由资料库自动同步后更新版本。
  if (!talkBusy && !blindJobsBusy()) return;
  blindRefreshTimer = setTimeout(() => {
    refreshBlindVersions().catch(() => scheduleBlindRefresh());
  }, talkBusy && currentTalk?.status === "transcribing" ? 15000 : 2000);
}

async function submitBlindGenerate(retryModels = null) {
  if (!blindCompare || !rerunModelOptions.length) return;
  const session = blindCompare;
  const selected = retryModels || [...session.selectedModels].map(key => JSON.parse(key));
  if (!isPages && !selected.length) return;
  session.refreshSerial = (session.refreshSerial || 0) + 1;
  session.submitError = "";
  blindCompare.generating = true;
  renderBlindGeneratePanel();
  try {
    if (!isPages) {
      const result = await api(`/api/local/comparisons/${session.source}/${encodeURIComponent(session.sourceId)}`, {
        method: "POST", body: JSON.stringify({models:selected, target:session.target, api_key:session.target === "cloud" ? "" : $("#blind-api-key").value.trim()}),
      });
      if (blindCompare !== session) return;
      session.jobs = result.jobs || [];
      $("#blind-api-key").value = "";
    } else if (blindCompare.source === "talk") {
      await api(`/api/local/talks/${encodeURIComponent(blindCompare.sourceId)}/summarize`, {
        method: "POST", body: JSON.stringify({api_key: $("#blind-api-key").value.trim()}),
      });
      $("#blind-api-key").value = "";
    } else {
      await api("/api/local/summary-reruns", {method: "POST", body: JSON.stringify({
        sub_ids: [blindCompare.sourceId], course_ids: [],
      })});
    }
    message(isPages ? "已提交，新笔记会自动载入。" : "已加入后台任务，每个所选模型各生成一份笔记。");
    await refreshBlindVersions();
  } catch (error) { session.submitError = error.message; }
  finally {
    session.generating = false;
    if (blindCompare !== session) return;
    renderBlindGeneratePanel();
    scheduleBlindRefresh();
  }
}

function reshuffleBlindCompare() {
  if (!blindCompare) return;
  blindCompare.order = shuffleKeys(blindCompare.versions.map((version) => version.key));
  blindCompare.revealed = new Set();
  blindCompare.preferredKey = null;
  blindCompare.mode = "blind";
  message("已重新洗牌，模型身份再次隐藏。");
  renderBlindCompare();
}

function setBlindMode(mode) {
  if (!blindCompare) return;
  // 公开对比只改变展示方式，不写入 revealed，避免来回切换时丢掉盲测进度。
  blindCompare.mode = mode === "open" ? "open" : "blind";
  renderBlindCompare();
}

function revealBlindVersion(key) {
  if (!blindCompare || blindCompare.mode !== "blind") return;
  blindCompare.revealed.add(key);
  renderBlindCompare();
}

function revealAllBlindVersions() {
  if (!blindCompare) return;
  blindCompare.includedKeys.forEach(key => blindCompare.revealed.add(key));
  renderBlindCompare();
}

function setBlindPreferred(key) {
  if (!blindCompare) return;
  blindCompare.preferredKey = blindCompare.preferredKey === key ? null : key;
  renderBlindCompare();
}

function blindVersionByKey(key) {
  return blindCompare?.versions.find((version) => version.key === key);
}

function renderBlindCompare(keepHistory = false) {
  if (!blindCompare) return;
  const isBlind = blindCompare.mode === "blind";
  const versionCount = blindCompare.includedKeys.size;
  $("#blind-compare-course").textContent = blindCompare.course || "";
  $("#blind-compare-title").textContent = isBlind ? "盲测对比" : "公开对比";
  $("#blind-compare-back").textContent = blindCompare.backLabel || "返回";
  const subtitle = $("#blind-compare-subtitle");
  subtitle.textContent = blindCompare.subtitle || "";
  subtitle.classList.toggle("hidden", !blindCompare.subtitle);

  document.querySelectorAll(".blind-mode").forEach((button) => {
    const active = button.dataset.blindMode === blindCompare.mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const revealAll = $("#blind-reveal-all");
  revealAll.classList.toggle("hidden", !isBlind || versionCount < 2);
  $("#blind-reshuffle").classList.toggle("hidden", !isBlind || versionCount < 2);
  const revealedCount = [...blindCompare.includedKeys].filter(key => blindCompare.revealed.has(key)).length;
  revealAll.disabled = !isBlind || versionCount < 1 || revealedCount >= versionCount;

  renderBlindGeneratePanel();
  $("#blind-history").classList.toggle("hidden", !blindCompare.versions.length);
  const history = $("#blind-history-list");
  if (!keepHistory) {
    history.replaceChildren();
    blindCompare.order.forEach((key, index) => {
      const version = blindVersionByKey(key);
      if (!version) return;
      const label = document.createElement("label");
      const check = document.createElement("input");
      check.type = "checkbox";
      check.checked = blindCompare.includedKeys.has(version.key);
      check.onchange = () => {
        if (check.checked) blindCompare.includedKeys.add(version.key);
        else blindCompare.includedKeys.delete(version.key);
        if (!check.checked && blindCompare.preferredKey === version.key) blindCompare.preferredKey = null;
        renderBlindCompare(true);
      };
      const identity = !isBlind || blindCompare.revealed.has(version.key)
        ? `${version.model} · ${formatVersionDate(version.generated_at)}` : "模型未揭示";
      label.append(check, document.createTextNode(`方案 ${BLIND_SLOT_LABELS[index] || index + 1} · ${identity}`));
      history.append(label);
    });
  }

  const hint = $("#blind-hint");
  if (versionCount < 2 && isBlind) {
    hint.textContent = versionCount === 0
      ? "还没有选中可对比的笔记。可选择历史版本，或生成新的对照笔记。"
      : "目前选中 1 个版本。可选择其他历史版本，或生成新的对照笔记后再盲测。";
  } else if (isBlind) {
    const left = versionCount - revealedCount;
    hint.textContent = left > 0
      ? `同一课堂的 ${versionCount} 份笔记已随机匿名排布。先盲读对比，点「揭示模型」才能看到生成模型（还有 ${left} 份未揭示）。`
      : "全部模型已揭示。可点「重新洗牌」再测一轮，或切换到公开对比。";
  } else if (versionCount < 2) {
    hint.textContent = "公开对比：版本不足时可先在下方生成对照笔记。";
  } else {
    hint.textContent = "公开对比：直接显示各版本的生成模型，适合对照检查结构与细节差异。";
  }

  const preference = $("#blind-preference");
  preference.replaceChildren();
  if (isBlind && versionCount >= 2) {
    preference.classList.remove("hidden");
    const title = document.createElement("strong");
    title.textContent = "盲测偏好";
    const note = document.createElement("p");
    note.className = "meta";
    if (blindCompare.preferredKey) {
      const slotIndex = blindCompare.order.indexOf(blindCompare.preferredKey);
      const slot = BLIND_SLOT_LABELS[slotIndex] || String(slotIndex + 1);
      const preferred = blindVersionByKey(blindCompare.preferredKey);
      const revealed = blindCompare.revealed.has(blindCompare.preferredKey);
      note.textContent = revealed
        ? `你更喜欢方案 ${slot} · 生成模型 ${preferred?.model || "unknown"}`
        : `你更喜欢方案 ${slot} · 模型尚未揭示，点该栏「揭示模型」查看。`;
    } else {
      note.textContent = "读完后点选「更喜欢这份」，再揭示模型，避免先入为主。";
    }
    preference.append(title, note);
  } else {
    preference.classList.add("hidden");
  }

  const grid = $("#blind-grid");
  grid.replaceChildren();
  if (blindJobsBusy()) {
    hint.textContent = "正在生成对照笔记。完成后会随机排列并隐藏模型身份，可以离开页面，稍后回来。";
    $("#blind-history").classList.add("hidden");
    $("#blind-preference").classList.add("hidden");
    return;
  }
  grid.classList.toggle("compare", versionCount > 1);
  if (!versionCount) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "请选择历史版本，或勾选模型生成对照笔记。";
    grid.append(empty);
    return;
  }
  blindCompare.order.forEach((key, index) => {
    if (!blindCompare.includedKeys.has(key)) return;
    const version = blindVersionByKey(key);
    if (!version) return;
    const slot = BLIND_SLOT_LABELS[index] || String(index + 1);
    const revealed = !isBlind || blindCompare.revealed.has(key);
    const panel = document.createElement("section");
    panel.className = `blind-panel${blindCompare.preferredKey === key ? " preferred" : ""}`;

    const head = document.createElement("div");
    head.className = "blind-panel-head";
    const slotBadge = document.createElement("div");
    slotBadge.className = "blind-slot";
    slotBadge.textContent = `方案 ${slot}`;
    head.append(slotBadge);

    const identity = document.createElement("div");
    identity.className = "blind-identity";
    if (revealed) {
      const model = document.createElement("div");
      model.className = "detail-model available";
      model.textContent = `生成模型 · ${version.model}`;
      const time = document.createElement("small");
      time.className = "meta";
      time.textContent = formatVersionDate(version.generated_at);
      identity.append(model, time);
    } else {
      const hidden = document.createElement("div");
      hidden.className = "detail-model";
      hidden.textContent = "模型未揭示";
      const reveal = document.createElement("button");
      reveal.type = "button";
      reveal.className = "blind-reveal";
      reveal.textContent = "揭示模型";
      reveal.onclick = () => revealBlindVersion(key);
      identity.append(hidden, reveal);
    }
    head.append(identity);
    panel.append(head);

    const summary = document.createElement("div");
    summary.className = "summary";
    summary.innerHTML = renderMarkdown(version.summary);
    panel.append(summary);

    const foot = document.createElement("div");
    foot.className = "blind-panel-foot";
    const prefer = document.createElement("button");
    prefer.type = "button";
    prefer.className = `blind-prefer${blindCompare.preferredKey === key ? " active" : ""}`;
    prefer.textContent = blindCompare.preferredKey === key ? "已选为更喜欢" : "更喜欢这份";
    prefer.onclick = () => setBlindPreferred(key);
    foot.append(prefer);
    if (isBlind && !revealed) {
      const tip = document.createElement("small");
      tip.className = "meta";
      tip.textContent = "建议先选偏好再揭示";
      foot.append(tip);
    }
    panel.append(foot);
    grid.append(panel);
  });
  activateMath(grid);
}

async function loadGenerationOrder(selector, refresh = false) {
  if (refresh || !rerunModelOptions.length) {
    const result = await api("/api/local/model-providers");
    rerunModelOptions = [];
    (result.providers || []).forEach((provider) => {
      if (!provider.enabled) return;
      (provider.models || []).forEach((model) => {
        rerunModelOptions.push({provider: String(provider.name), model: String(model)});
      });
    });
  }
  if (!rerunModelOptions.length) throw new Error("请先在模型与 API 中启用模型并保存 API Key。");
  $(selector).textContent = rerunModelOptions.map(option => `${option.provider} / ${option.model}`).join(" → ");
}

function renderPagination(root, page, total, loading, onChange) {
  root.replaceChildren();
  root.classList.toggle("hidden", !total);
  if (!total) return;
  const pages = Math.ceil(total / RESULTS_PAGE_SIZE);
  const previous = createButton("上一页", () => onChange(page - 1));
  previous.disabled = loading || page <= 1;
  const label = document.createElement("label");
  const input = document.createElement("input");
  input.type = "number";
  input.min = "1";
  input.max = String(pages);
  input.value = String(page);
  input.disabled = loading;
  input.setAttribute("aria-label", "跳转页码");
  const jump = () => {
    const target = Number(input.value);
    if (input.value && Number.isInteger(target) && target >= 1 && target <= pages) {
      if (target !== page) onChange(target);
    } else {
      input.value = String(page);
    }
  };
  input.onchange = jump;
  input.onkeydown = (event) => {
    if (event.key === "Enter") { event.preventDefault(); jump(); }
  };
  label.append("第", input, ` / ${pages} 页`);
  const next = createButton("下一页", () => onChange(page + 1));
  next.disabled = loading || page >= pages;
  root.append(previous, label, next);
}

function resultRange(page, count, total, unit) {
  if (!total) return `共 0 ${unit}`;
  const start = (page - 1) * RESULTS_PAGE_SIZE + 1;
  return `共 ${total} ${unit} · 第 ${start}–${start + count - 1} 条`;
}

function renderSubscriptionCourse(course, action, label) {
  const row = document.createElement("div");
  row.className = "subscription-row";
  const content = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = course.title || course.course_id;
  const meta = createCourseMetadata(course, {includeId: true});
  meta.classList.add("meta");
  content.append(title, meta);
  const button = createButton(label, action, `subscription-action ${label === "移除" ? "remove" : "add"}`);
  button.setAttribute("aria-label", `${label}${course.title || course.course_id}`);
  row.append(content, button);
  return row;
}

// 已订阅排序：time = 订阅时间（course_ids 列表顺序，新订阅追加在末尾）；
// term = 课程学期。正/倒序与字段选择都持久化在本机 localStorage。
const SUBSCRIPTION_SORT_KEY = "icourse-local-subscription-sort";
const SUBSCRIPTION_SORT_DIR_KEY = "icourse-local-subscription-sort-dir";
let subscriptionSort = localStorage.getItem(SUBSCRIPTION_SORT_KEY) || "time";
let subscriptionSortDir = localStorage.getItem(SUBSCRIPTION_SORT_DIR_KEY) || "asc";

function orderedSubscriptionCourses() {
  const ordered = [...subscriptionCourses];
  if (subscriptionSort === "term") {
    ordered.sort((a, b) =>
      window.ICS.compareTerms(a.term, b.term)
      || String(a.title || a.course_id).localeCompare(String(b.title || b.course_id), "zh")
    );
  } else {
    const position = new Map(subscribedCourseIds.map((id, index) => [String(id), index]));
    ordered.sort((a, b) =>
      (position.get(String(a.course_id)) ?? Number.MAX_SAFE_INTEGER)
      - (position.get(String(b.course_id)) ?? Number.MAX_SAFE_INTEGER)
    );
  }
  if (subscriptionSortDir === "desc") ordered.reverse();
  return ordered;
}

function renderSubscriptions() {
  const current = $("#subscription-list");
  const catalog = $("#subscription-catalog");
  current.replaceChildren();
  catalog.replaceChildren();
  $("#subscription-count").textContent = String(subscribedCourseIds.length);
  const stoppedIds = new Set(subscriptionCourses.filter(course => course.auto_check_stopped)
    .map(course => String(course.course_id)));
  const pausedCount = subscribedCourseIds.filter(id => pausedCourseIds.has(String(id))
    && !stoppedIds.has(String(id))).length;
  $("#subscription-check-status").textContent = `${subscribedCourseIds.length - pausedCount - stoppedIds.size} 门自动检查 · ${pausedCount} 门已暂停`
    + (stoppedIds.size ? ` · ${stoppedIds.size} 门已自动停止` : "");
  current.classList.toggle("empty", !subscriptionCourses.length);
  if (!subscriptionCourses.length) current.textContent = "尚未订阅课程。";
  subscriptionPage = Math.max(1, Math.min(subscriptionPage, Math.ceil(subscriptionCourses.length / RESULTS_PAGE_SIZE)));
  orderedSubscriptionCourses().slice((subscriptionPage - 1) * RESULTS_PAGE_SIZE, subscriptionPage * RESULTS_PAGE_SIZE).forEach((course) => {
    const row = renderSubscriptionCourse(course, () => {
      subscribedCourseIds = subscribedCourseIds.filter((id) => String(id) !== String(course.course_id));
      subscriptionCourses = subscriptionCourses.filter((item) => String(item.course_id) !== String(course.course_id));
      pausedCourseIds.delete(String(course.course_id));
      renderSubscriptions();
      queueSubscriptionSave();
    }, "移除");
    const paused = pausedCourseIds.has(String(course.course_id));
    const stopped = course.auto_check_stopped;
    const status = document.createElement("span");
    status.className = `meta subscription-check-state${paused || stopped ? " paused" : ""}`;
    status.textContent = stopped ? "已结课 · 笔记齐全 · 自动停止检查" : paused
      ? course.pause_scan_pending ? "已暂停 · 下次核对并补齐已有课次"
        : `已暂停${course.pending_count ? ` · 待补齐 ${course.pending_count} 节` : " · 已停止新课次检查"}${course.blocked_count ? ` · ${course.blocked_count} 节等待重试` : ""}`
      : `自动检查${course.pending_count ? ` · 待处理 ${course.pending_count} 节` : ""}`;
    if (course.total_count) status.textContent += ` · ${course.summary_count || 0}/${course.total_count} 篇笔记`;
    row.firstElementChild.append(status);
    const toggle = createButton(stopped ? "检查一次" : paused ? "恢复自动检查" : "暂停自动检查",
      () => stopped ? addCourseToRun(course) : toggleAutoCheck(course), "subscription-action");
    toggle.disabled = autoCheckSaving || subscriptionSaving;
    toggle.setAttribute("aria-label", stopped ? `检查一次${course.title || course.course_id}`
      : `${paused ? "恢复" : "暂停"}${course.title || course.course_id}的自动检查`);
    row.append(toggle);
    current.append(row);
  });
  renderPagination($("#subscription-pagination"), subscriptionPage, subscriptionCourses.length, false, (page) => {
    subscriptionPage = page;
    renderSubscriptions();
  });
  catalog.classList.toggle("empty", !catalogRows.length);
  if (!catalogRows.length) catalog.textContent = catalogLoading ? "正在搜索课程…"
    : catalogError ? "课程目录加载失败，请重试。" : "没有匹配的课程。";
  catalog.setAttribute("aria-busy", String(catalogLoading));
  $("#subscription-catalog-status").textContent = catalogLoading ? "正在搜索课程…"
    : catalogError ? "课程目录加载失败，请重试。" : resultRange(catalogPage, catalogRows.length, catalogTotal, "门课程");
  renderPagination($("#subscription-catalog-pagination"), catalogPage, catalogTotal, catalogLoading, loadSubscriptionCatalog);
  $("#subscription-catalog-retry").classList.toggle("hidden", !catalogError);
  catalogRows.forEach((course) => {
    const subscribed = subscribedCourseIds.includes(String(course.course_id));
    const catalogItem = renderSubscriptionCourse(course, () => {
      if (subscribed) {
        subscribedCourseIds = subscribedCourseIds.filter((id) => String(id) !== String(course.course_id));
        subscriptionCourses = subscriptionCourses.filter((item) => String(item.course_id) !== String(course.course_id));
      } else {
        subscribedCourseIds = [...subscribedCourseIds, String(course.course_id)];
        subscriptionCourses = [...subscriptionCourses, course];
      }
      renderSubscriptions();
      // 点击“订阅/移除”立即保存，无需再按保存按钮。
      queueSubscriptionSave();
    }, subscribed ? "移除" : "订阅");
    catalogItem.append(createButton("单次运行", () => addCourseToRun(course)));
    catalog.append(catalogItem);
  });
  if (autoCheckSaving) {
    current.querySelectorAll("button").forEach(button => { button.disabled = true; });
    catalog.querySelectorAll("button").forEach(button => { button.disabled = true; });
  }
}

function addCourseToRun(course) {
  showView("run");
  setRunKind("process");
  const id = String(course.course_id);
  runManualCourses.set(id, course);
  rerunSelectedCourseIds.add(id);
  setRunCustomOpen(true);
  setRunFilter(true);
  $("#run-course-query").value = "";
  renderRerunView();
  focusRunCourse(id);
  loadRunView();
}

async function loadSubscriptionCatalog(page = 1) {
  clearTimeout(subscriptionTimer);
  const request = ++catalogRequest;
  const query = $("#subscription-query").value.trim();
  const term = $("#subscription-term").value;
  if (page === 1) {
    catalogRows = [];
    catalogPage = 1;
    catalogTotal = 0;
  }
  catalogLoading = true;
  catalogError = false;
  renderSubscriptions();
  try {
    const result = await api(`/api/local/subscription-catalog?q=${encodeURIComponent(query)}&term=${encodeURIComponent(term)}&page=${page}&limit=${RESULTS_PAGE_SIZE}`);
    if (request !== catalogRequest) return;
    const lastPage = Math.max(1, Math.ceil(result.total / RESULTS_PAGE_SIZE));
    if (page > lastPage) return await loadSubscriptionCatalog(lastPage);
    catalogRows = result.courses || [];
    catalogPage = result.page || page;
    catalogTotal = result.total ?? catalogRows.length;
    const select = $("#subscription-term");
    const terms = [...new Set((result.terms || []).map(window.ICS.normalizeTerm))]
      .sort((a, b) => window.ICS.compareTerms(b, a));
    if (JSON.stringify(subscriptionTerms) !== JSON.stringify(terms)) {
      subscriptionTerms = terms;
      select.replaceChildren(new Option("全部学期", ""));
      subscriptionTerms.forEach((item) => select.append(new Option(window.ICS.formatTerm(item), item)));
      select.value = subscriptionTerms.includes(term) ? term : "";
    }
  } catch (error) {
    if (request !== catalogRequest) return;
    catalogError = true;
    catalogFailedPage = page;
    message(error.message, true);
  } finally {
    if (request === catalogRequest) {
      catalogLoading = false;
      renderSubscriptions();
    }
  }
}

async function loadSubscriptions() {
  const state = await api("/api/local/subscriptions");
  applySubscriptionState(state);
  subscriptionPage = 1;
  await loadSubscriptionCatalog();
}

function applySubscriptionState(state) {
  subscribedCourseIds = (state.course_ids || []).map(String);
  subscriptionCourses = state.courses || [];
  pausedCourseIds = new Set((state.paused_course_ids || []).map(String));
}

async function toggleAutoCheck(course) {
  if (autoCheckSaving || subscriptionSaving) return;
  const id = String(course.course_id), paused = !pausedCourseIds.has(id);
  autoCheckSaving = true;
  renderSubscriptions();
  try {
    const state = await api("/api/local/subscriptions/auto-check", {method:"PUT", body:JSON.stringify({course_id:id, paused})});
    applySubscriptionState(state);
    message(paused ? "已暂停自动检查；下次核对并继续补齐已有课次，资料保留。" : "已恢复自动检查。");
    renderRerunView();
  } catch (error) { message(error.message, true); }
  finally { autoCheckSaving = false; renderSubscriptions(); }
}

let subscriptionSaving = false;
let subscriptionSaveQueued = false;

// 点击“订阅/移除”后立即落盘：快速连续点击时合并为一次最终保存。
function queueSubscriptionSave() {
  subscriptionSaveQueued = true;
  if (!subscriptionSaving) saveSubscriptions();
}

async function saveSubscriptions() {
  if (subscriptionSaving) return;
  subscriptionSaving = true;
  try {
    while (subscriptionSaveQueued) {
      subscriptionSaveQueued = false;
      const state = await api("/api/local/subscriptions", {
        method: "PUT",
        body: JSON.stringify({course_ids: subscribedCourseIds}),
      });
      applySubscriptionState(state);
      renderSubscriptions();
      message(`已保存 ${subscribedCourseIds.length} 门课程的订阅`);
    }
  } catch (error) {
    message(error.message, true);
    // 保存失败时重新拉取远端状态，避免界面与 Secret 不一致。
    try { await loadSubscriptions(); } catch (_) {}
  } finally {
    subscriptionSaving = false;
  }
}

function setModelView(open) {
  if (open) showView("models"); else showView("settings", {keepScroll: true});
}

function setObsidianView(open) {
  if (open) showView("obsidian"); else showView("settings", {keepScroll: true});
}

function showView(view, options = {}) {
  if (["rerun", "automation"].includes(view)) view = "run";
  const changed = view !== activeView;
  activeView = view;
  if (!options.preserveDrawer) {
    closeSectionMenu(false);
    closeCourseMenu(false);
    closeCourseDrawer();
  }
  const paneIds = {
    notes: "view-notes",
    courses: "view-courses", lectures: "view-lectures", detail: "view-detail",
    talks: "view-talks", talkDetail: "view-talk-detail",
    search: "view-search", subscriptions: "view-subscriptions", run: "view-run", settings: "view-settings",
    models: "model-management", obsidian: "obsidian-sync",
    blindCompare: "view-blind-compare",
  };
  Object.entries(paneIds).forEach(([name, id]) => $("#" + id).classList.toggle("hidden", name !== view));
  const title = {
    notes: "笔记", courses: "课程", lectures: currentCourse?.title || "课程", detail: currentLecture ? lectureDisplayName(currentLecture) : "笔记",
    talks: "讲座", talkDetail: currentTalk ? talkDisplayName(currentTalk) : "讲座",
    search: "搜索", subscriptions: "订阅",
    run: "运行", settings: "设置", models: "模型与 API", obsidian: "同步到 Obsidian",
    blindCompare: blindCompare?.mode === "open" ? "公开对比" : "盲测对比",
  }[view] || "丰饶之海";
  $("#page-title").textContent = title;
  document.title = `${title} · 丰饶之海`;
  document.body.dataset.view = view;
  window.dispatchEvent(new CustomEvent("sea-view", {detail: {view, changed, options}}));
  $("#back-button").classList.toggle("hidden", !["lectures", "detail", "talkDetail", "models", "obsidian", "rerun", "automation", "blindCompare"].includes(view));
  // Lectures/detail are depths of the courses path — keep 课程 highlighted;
  // Run and Talks each have a top-level entry.
  // Blind compare inherits the source path (course notes vs talks).
  const blindNav = blindCompare?.source === "talk" ? "talks" : "courses";
  const navView = ["lectures", "detail"].includes(view) ? "courses"
    : ["talkDetail"].includes(view) ? "talks"
    : view === "blindCompare" ? blindNav
    : ["rerun", "automation", "models", "obsidian"].includes(view) ? "settings" : view;
  document.querySelectorAll(".nav-button").forEach((button) => {
    const active = button.dataset.view === navView;
    button.classList.toggle("active", active);
    button.toggleAttribute("aria-current", active);
  });
  // Forward navigation starts at the top; explicit back actions keep the
  // previous scroll position (callers pass {keepScroll: true}).
  if (changed && !options.keepScroll) window.scrollTo(0, 0);
  if (view !== "blindCompare") clearTimeout(blindRefreshTimer);
}

function normalizeProvider(item) {
  const apiKeyEnv = String(item.api_key_env || "");
  return {
    enabled: item.enabled !== false,
    name: String(item.name || ""),
    base_url: String(item.base_url || item.default_base_url || ""),
    api_key_env: apiKeyEnv,
    models: Array.isArray(item.models) ? item.models.map(String) : [],
    generation: window.ICourseGenerationPolicy.normalize(item.generation),
    api_key: "",
    api_key_configured: Boolean(item.api_key_configured),
    configured_api_key_env: item.api_key_configured ? apiKeyEnv.toUpperCase() : "",
  };
}

function modelSourceLabel(source) {
  return {
    "github-variable": "配置来源：GitHub Actions Variable",
    "local-cache": "配置来源：本地缓存（GitHub 尚未保存）",
    defaults: "配置来源：项目默认值（保存后写入 GitHub）",
  }[source] || `配置来源：${source || "未知"}`;
}

async function loadModelProviders() {
  const list = $("#model-provider-list");
  list.replaceChildren();
  const loading = document.createElement("p");
  loading.className = "empty";
  loading.textContent = "正在读取 GitHub 中的模型配置…";
  list.append(loading);
  const result = await api("/api/local/model-providers");
  const selectedName = selectedProvider?.name;
  modelProviders = (result.providers || []).map(normalizeProvider);
  selectedProvider = modelProviders.find(item => item.name === selectedName) || modelProviders[0];
  modelsDirty = false;
  $("#model-save-status").textContent = "配置已载入";
  $("#model-save-button").disabled = true;
  const source = $("#model-source");
  source.textContent = modelSourceLabel(result.source);
  source.classList.remove("hidden");
  renderModelProviders();
  if (result.source !== "github-variable") markModelsDirty();
}

function moveProvider(index, offset) {
  const destination = index + offset;
  if (destination < 0 || destination >= modelProviders.length) return;
  const [provider] = modelProviders.splice(index, 1);
  modelProviders.splice(destination, 0, provider);
  markModelsDirty();
  renderModelProviders();
}

function secretStatus(provider, node) {
  const currentEnv = provider.api_key_env.trim().toUpperCase();
  node.className = "secret-status";
  if (provider.api_key.trim()) {
    node.classList.add("pending");
    node.textContent = "已输入新 Key，保存后将覆盖对应 Secret";
  } else if (
    provider.api_key_configured
    && currentEnv === provider.configured_api_key_env
  ) {
    node.classList.add("configured");
    node.textContent = "GitHub Secret 已配置；留空将保留";
  } else {
    node.textContent = "尚未配置；启用前需要输入 API Key";
  }
}

async function testModelProvider(index, button, resultNode) {
  const provider = modelProviders[index];
  const apiKey = provider.api_key.trim();
  const model = provider.models.map((item) => item.trim()).find(Boolean);
  if (!apiKey) {
    message("测试只能使用本次重新输入的 API Key；GitHub 不允许读取已有 Secret。", true);
    return;
  }
  if (!model) {
    message("请至少填写一个模型，测试会使用首选模型。", true);
    return;
  }
  if (!confirm(`测试 ${provider.name || "该供应商"} 的首个模型 ${model}？这会消耗极少量 token。`)) return;
  button.disabled = true;
  resultNode.textContent = "正在连接…";
  try {
    const result = await api("/api/local/model-providers/test", {
      method: "POST",
      body: JSON.stringify({
        name: provider.name,
        base_url: window.ICourseProviderURLs.normalize(provider.base_url),
        api_key_env: provider.api_key_env,
        model,
        api_key: apiKey,
        generation: provider.generation,
      }),
    });
    resultNode.textContent = `连接成功 · ${text(result.model)} · ${result.latency_ms} ms`;
    resultNode.className = "meta status-success";
    message("模型 API 连接测试成功");
  } catch (error) {
    resultNode.textContent = `测试失败 · ${error.message}`;
    resultNode.className = "meta status-failure";
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
}

function renderProviderNavigation() {
  const root = $("#provider-navigation");
  root.replaceChildren();
  $("#provider-count").textContent = `${modelProviders.length} 个`;
  const query = $("#provider-search").value.trim().toLowerCase();
  modelProviders.forEach((provider, index) => {
    if (!provider.name.toLowerCase().includes(query)) return;
    const button = createButton("", () => {
      selectedProvider = provider;
      renderModelProviders();
      $(".provider-nav-item.active")?.focus();
    }, `provider-nav-item${provider === selectedProvider ? " active" : ""}`);
    button.setAttribute("aria-pressed", String(provider === selectedProvider));
    const name = document.createElement("strong");
    name.textContent = provider.name || "未命名服务商";
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${provider.enabled ? "● 已启用" : "○ 已停用"} · ${provider.models.length} 个模型 · 优先级 ${index + 1}`;
    button.append(name, meta);
    root.append(button);
  });
  if (!root.children.length) {
    const empty = document.createElement("p");
    empty.className = "meta";
    empty.textContent = "没有匹配的服务商";
    root.append(empty);
  }
}

async function openModelDirectory(provider, refreshModels) {
  if (!provider.api_key.trim()) {
    message("请先重新输入 API Key。GitHub 不允许读回已保存的密钥。", true);
    $("#model-provider-list [aria-label='API Key']")?.focus();
    return;
  }
  if (!provider.base_url.trim()) { message("请先填写 API 地址。", true); return; }
  const dialog = document.createElement("dialog");
  dialog.className = "model-directory-dialog";
  dialog.setAttribute("aria-labelledby", "model-directory-title");
  const head = document.createElement("div");
  head.className = "section-title";
  const title = document.createElement("h2");
  title.id = "model-directory-title";
  title.textContent = `${provider.name || "服务商"} · 模型目录`;
  const close = createButton("完成", () => dialog.close());
  head.append(title, close);
  const status = document.createElement("p");
  status.className = "meta";
  status.setAttribute("role", "status");
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "搜索模型 ID";
  search.setAttribute("aria-label", "搜索模型目录");
  const list = document.createElement("div");
  list.className = "model-directory-list";
  let models = [];
  const render = () => {
    list.replaceChildren();
    const filtered = models.filter(id => id.toLowerCase().includes(search.value.trim().toLowerCase()));
    for (const id of filtered) {
      const row = document.createElement("div");
      row.className = "provider-model-row";
      const label = document.createElement("span");
      label.className = "model-id";
      label.textContent = id;
      const added = provider.models.includes(id);
      const add = createButton(added ? "已添加" : "＋ 添加", () => {
        if (provider.models.length >= 30) { message("每个服务商最多添加 30 个模型。", true); return; }
        if (!provider.models.includes(id)) provider.models.push(id);
        markModelsDirty(); refreshModels(); renderProviderNavigation(); render();
      });
      add.disabled = added;
      add.setAttribute("aria-label", `${added ? "已添加" : "添加"}目录模型 ${id}`);
      row.append(label, add); list.append(row);
    }
    if (!filtered.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = models.length ? "没有匹配的模型" : "目录为空，可以关闭此窗口后手动添加模型 ID。";
      list.append(empty);
    }
  };
  const retry = createButton("重新获取", () => fetchModels());
  const fetchModels = async () => {
    retry.disabled = true; search.disabled = true; list.replaceChildren();
    status.textContent = "正在获取模型目录…";
    try {
      const result = await api("/api/local/model-providers/models", {
        method: "POST", body: JSON.stringify({base_url: window.ICourseProviderURLs.normalize(provider.base_url), api_key: provider.api_key.trim()}),
      });
      if (!dialog.open) return;
      models = result.models || [];
      status.textContent = `获取到 ${models.length} 个模型。点击添加后加入草稿，关闭窗口后保存到 GitHub。目录包含的模型不一定都适合摘要任务。`;
      search.disabled = false;
      render(); search.focus();
    } catch (error) {
      if (dialog.open) status.textContent = `${error.message} 也可以关闭窗口后手动添加模型。`;
    } finally { retry.disabled = false; }
  };
  search.oninput = render;
  dialog.append(head, status, search, list, retry);
  dialog.addEventListener("close", () => dialog.remove(), {once:true});
  document.body.append(dialog); dialog.showModal();
  await fetchModels();
}

function renderProviderModels(provider, container) {
  const heading = document.createElement("h2");
  heading.textContent = "模型";
  const hint = document.createElement("p");
  hint.className = "meta";
  hint.textContent = "优先调用首项，失败后按顺序回退。思考强度按模型保存，请仅选择模型支持的档位。";
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "搜索已添加的模型";
  search.setAttribute("aria-label", "搜索已添加的模型");
  const list = document.createElement("div");
  list.className = "provider-model-list";
  const render = () => {
    list.replaceChildren();
    let host = "";
    try { host = new URL(provider.base_url).hostname; } catch {}
    const mimo = ["api.xiaomimimo.com", "token-plan-cn.xiaomimimo.com"].includes(host);
    const levels = mimo ? [["", "默认（关闭）"], ["enabled", "开启"], ["none", "关闭"]]
      : [["", "服务商默认"], ["none", "关闭"], ["minimal", "极低"], ["low", "低"],
        ["medium", "中"], ["high", "高"], ["xhigh", "极高"], ["max", "最高"]];
    const efforts = provider.generation.reasoning_efforts;
    provider.models.forEach((model, index) => {
      if (!model.toLowerCase().includes(search.value.trim().toLowerCase())) return;
      const row = document.createElement("div");
      row.className = "provider-model-row";
      const label = document.createElement("span");
      label.textContent = model;
      label.className = "model-id";
      const priority = document.createElement("span");
      priority.className = "priority";
      priority.textContent = index === 0 ? "首选" : `#${index + 1}`;
      const effort = document.createElement("label");
      effort.className = "model-effort";
      const select = document.createElement("select");
      select.setAttribute("aria-label", `思考强度 ${model}`);
      for (const [value, name] of levels) select.add(new Option(name, value));
      if (efforts[model] && !levels.some(([value]) => value === efforts[model])) {
        select.add(new Option("请重新选择", efforts[model]));
      }
      select.value = efforts[model] || "";
      select.onchange = () => {
        if (select.value) efforts[model] = select.value;
        else delete efforts[model];
        markModelsDirty();
      };
      effort.append("思考强度", select);
      const actions = document.createElement("div");
      actions.className = "provider-controls";
      [-1, 1].forEach(offset => {
        const button = createButton(offset === -1 ? "↑" : "↓", () => {
          const destination = index + offset;
          [provider.models[index], provider.models[destination]] = [provider.models[destination], provider.models[index]];
          markModelsDirty(); render();
        });
        button.setAttribute("aria-label", `${offset === -1 ? "上移" : "下移"}模型 ${model}`);
        button.disabled = index + offset < 0 || index + offset >= provider.models.length;
        actions.append(button);
      });
      const remove = createButton("移除", () => {
        provider.models.splice(index, 1);
        delete efforts[model];
        markModelsDirty(); render(); renderProviderNavigation();
      });
      remove.setAttribute("aria-label", `移除模型 ${model}`);
      actions.append(remove);
      row.append(priority, label, effort, actions);
      list.append(row);
    });
    if (!list.children.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = provider.models.length ? "没有匹配的模型" : "还没有模型，请在下方添加模型 ID。";
      list.append(empty);
    }
  };
  search.oninput = render;
  const form = document.createElement("form");
  form.className = "model-add-form";
  const input = document.createElement("input");
  input.placeholder = "输入模型 ID，例如 deepseek-chat";
  input.setAttribute("aria-label", "添加模型 ID");
  input.required = true;
  input.maxLength = 200;
  input.autocomplete = "off";
  const add = document.createElement("button");
  add.type = "submit";
  add.textContent = "＋ 添加模型";
  form.onsubmit = event => {
    event.preventDefault();
    const id = input.value.trim();
    if (!id) return;
    if (provider.models.includes(id)) { message("该模型已添加。", true); return; }
    if (provider.models.length >= 30) { message("每个服务商最多添加 30 个模型。", true); return; }
    provider.models.push(id);
    input.value = ""; search.value = "";
    markModelsDirty(); render(); renderProviderNavigation(); input.focus();
  };
  form.append(input, add);
  const toolbar = document.createElement("div");
  toolbar.className = "section-title";
  const discover = createButton("获取模型", () => openModelDirectory(provider, render));
  if (window.ICOURSE_CAPABILITIES?.providerTest === false) {
    discover.disabled = true;
    discover.title = "请在本地控制台获取模型目录";
  }
  toolbar.append(heading, discover);
  container.append(toolbar, hint, search, list, form);
  render();
  return render;
}

function renderModelProviders() {
  renderProviderNavigation();
  const root = $("#model-provider-list");
  root.replaceChildren();
  if (!modelProviders.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "尚未添加供应商。";
    root.append(empty);
    return;
  }

  modelProviders.forEach((provider, index) => {
    if (provider !== selectedProvider) return;
    const card = document.createElement("section");
    card.className = `provider-card${provider.enabled ? "" : " is-disabled"}`;

    const head = document.createElement("div");
    head.className = "provider-head";
    const titleGroup = document.createElement("div");
    titleGroup.className = "provider-title";
    const priority = document.createElement("span");
    priority.className = "priority";
    priority.textContent = `#${index + 1}`;
    const title = document.createElement("strong");
    title.textContent = provider.name || "未命名供应商";
    const toggle = document.createElement("label");
    toggle.className = "toggle";
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.setAttribute("role", "switch");
    enabled.checked = provider.enabled;
    enabled.addEventListener("change", () => {
      provider.enabled = enabled.checked;
      markModelsDirty(); renderProviderNavigation();
      card.classList.toggle("is-disabled", !provider.enabled);
    });
    toggle.append(enabled, document.createTextNode("启用"));
    titleGroup.append(priority, title, toggle);

    const controls = document.createElement("div");
    controls.className = "provider-controls";
    const up = createButton("↑ 上移", () => moveProvider(index, -1));
    up.disabled = index === 0;
    const down = createButton("↓ 下移", () => moveProvider(index, 1));
    down.disabled = index === modelProviders.length - 1;
    const remove = createButton("删除", () => {
      if (modelProviders.length === 1) {
        message("至少需要保留一个模型供应商。", true);
        return;
      }
      if (!confirm(`删除供应商 ${provider.name || `#${index + 1}`}？已保存的 GitHub Secret 不会被删除。`)) return;
      modelProviders.splice(index, 1);
      selectedProvider = modelProviders[Math.min(index, modelProviders.length - 1)];
      markModelsDirty();
      renderModelProviders();
    }, "danger");
    controls.append(up, down, remove);
    head.append(titleGroup, controls);

    const fields = document.createElement("div");
    fields.className = "provider-fields";

    const nameInput = document.createElement("input");
    nameInput.setAttribute("aria-label", "供应商名称");
    nameInput.value = provider.name;
    nameInput.required = true;
    nameInput.maxLength = 50;
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    nameInput.placeholder = "例如 deepseek";
    nameInput.addEventListener("input", () => {
      provider.name = nameInput.value;
      markModelsDirty(); renderProviderNavigation();
      title.textContent = provider.name || "未命名供应商";
    });
    fields.append(createField("供应商名称", nameInput, "仅使用字母、数字、下划线或连字符"));

    const baseUrlInput = document.createElement("input");
    baseUrlInput.setAttribute("aria-label", "Base URL");
    baseUrlInput.type = "url";
    baseUrlInput.value = provider.base_url;
    baseUrlInput.required = true;
    baseUrlInput.autocomplete = "off";
    baseUrlInput.spellcheck = false;
    baseUrlInput.placeholder = "https://api.example.com/v1";
    baseUrlInput.addEventListener("input", () => { provider.base_url = baseUrlInput.value; markModelsDirty(); });
    baseUrlInput.addEventListener("change", () => {
      provider.base_url = window.ICourseProviderURLs.normalize(baseUrlInput.value);
      baseUrlInput.value = provider.base_url;
    });
    fields.append(createField("Base URL", baseUrlInput, "兼容 OpenAI Chat Completions 的 HTTPS 地址。小米 MiMo：https://api.xiaomimimo.com/v1（根地址会自动补全）；Token Plan 使用控制台提供的专属 OpenAI 地址与配套 Key。"));

    const secretInput = document.createElement("input");
    secretInput.value = provider.api_key_env;
    secretInput.required = true;
    secretInput.maxLength = 100;
    secretInput.autocomplete = "off";
    secretInput.spellcheck = false;
    secretInput.placeholder = "LLM_MY_PROVIDER_API_KEY";
    const status = document.createElement("span");
    secretInput.addEventListener("input", () => {
      provider.api_key_env = secretInput.value;
      markModelsDirty();
      secretStatus(provider, status);
    });
    const secretField = createField("API Key Secret 名称", secretInput, "自定义名称需符合 LLM_*_API_KEY");
    secretStatus(provider, status);

    const advanced = document.createElement("details");
    advanced.className = "provider-advanced";
    const summary = document.createElement("summary");
    summary.textContent = "高级设置";
    advanced.append(summary, secretField);
    const generationFields = [
      ["timeout_seconds", "笔记请求等待（秒）", 1, 86400],
      ["title_timeout_seconds", "标题请求等待（秒）", 1, 86400],
      ["max_retries", "临时故障重试次数", 0, 10],
      ["retry_delay_seconds", "初始重试间隔（秒）", 0, 3600],
      ["retry_max_delay_seconds", "退避等待上限（秒）", 0, 3600],
      ["output_tokens", "初始输出预算（tokens）", 1, 2147483647],
      ["max_output_tokens", "截断扩容上限（tokens）", 1, 2147483647],
    ];
    for (const [key, label, minimum, maximum] of generationFields) {
      const input = document.createElement("input");
      input.type = "number"; input.min = minimum; input.max = maximum; input.step = 1;
      input.setAttribute("aria-label", label);
      input.value = provider.generation[key];
      input.addEventListener("input", () => {
        provider.generation[key] = input.value === "" ? null : Number(input.value);
        markModelsDirty();
      });
      advanced.append(createField(label, input));
    }
    const tokenParameter = document.createElement("select");
    tokenParameter.setAttribute("aria-label", "输出预算参数");
    for (const [value, label] of [["auto", "自动选择"], ["max_tokens", "max_tokens"], ["max_completion_tokens", "max_completion_tokens"]]) {
      const option = document.createElement("option"); option.value = value; option.textContent = label;
      tokenParameter.append(option);
    }
    tokenParameter.value = provider.generation.token_parameter;
    tokenParameter.addEventListener("change", () => { provider.generation.token_parameter = tokenParameter.value; markModelsDirty(); });
    advanced.append(createField("输出预算参数", tokenParameter,
      "按供应商支持的预算范围设置；遇到截断会扩大预算重新生成，仍不完整时保留原笔记。"));

    const apiKeyInput = document.createElement("input");
    apiKeyInput.setAttribute("aria-label", "API Key");
    apiKeyInput.type = "password";
    apiKeyInput.value = provider.api_key;
    apiKeyInput.autocomplete = "new-password";
    apiKeyInput.spellcheck = false;
    apiKeyInput.placeholder = provider.api_key_configured ? "已配置；留空不修改" : "输入 API Key";
    apiKeyInput.addEventListener("input", () => {
      provider.api_key = apiKeyInput.value;
      markModelsDirty();
      secretStatus(provider, status);
    });
    const keyField = createField("API Key", apiKeyInput, isPages ? "在浏览器加密后写入 GitHub Secret" : "仅发送给本地服务；保存时加密写入 GitHub Secret");
    keyField.append(status);
    fields.append(keyField);

    const modelSection = document.createElement("section");
    modelSection.className = "provider-models";
    const refreshModels = renderProviderModels(provider, modelSection);
    baseUrlInput.addEventListener("change", refreshModels);

    const testRow = document.createElement("div");
    testRow.className = "provider-test-row";
    const testResult = document.createElement("p");
    testResult.className = "meta";
    testResult.textContent = "测试使用首选模型；需要重新输入 Key。";
    const testButton = createButton("测试首个模型", () => testModelProvider(index, testButton, testResult));
    if (window.ICOURSE_CAPABILITIES?.providerTest === false) {
      testButton.disabled = true;
      testResult.textContent = "连接测试请在本地控制台进行。这里可以保存模型和 API Key。";
    }
    testRow.append(testButton, testResult);

    card.append(head, fields, testRow, advanced, modelSection);
    root.append(card);
  });
}

function addModelProvider() {
  if (modelProviders.length >= 20) { message("最多添加 20 个服务商。", true); return; }
  const usedNames = new Set(modelProviders.map((item) => item.name));
  let suffix = 1;
  while (usedNames.has(`custom-${suffix}`)) suffix += 1;
  modelProviders.push({
    enabled: true,
    name: `custom-${suffix}`,
    base_url: "",
    api_key_env: `LLM_CUSTOM_${suffix}_API_KEY`,
    models: [],
    generation: window.ICourseGenerationPolicy.normalize(),
    api_key: "",
    api_key_configured: false,
    configured_api_key_env: "",
  });
  selectedProvider = modelProviders[modelProviders.length - 1];
  $("#provider-search").value = "";
  markModelsDirty();
  renderModelProviders();
  const cards = $("#model-provider-list").querySelectorAll(".provider-card");
  cards[cards.length - 1]?.scrollIntoView({behavior: "smooth", block: "center"});
}

async function saveModelProviders() {
  if (!modelProviders.length) {
    message("至少需要一个模型供应商。", true);
    return;
  }
  const invalid = modelProviders.find(item => !/^[A-Za-z0-9][A-Za-z0-9_-]{0,49}$/.test(item.name.trim()) || !item.models.length || !item.base_url.trim());
  if (invalid) {
    selectedProvider = invalid; renderModelProviders();
    message("请补全服务商名称、API 地址，并至少添加一个模型。", true); return;
  }
  if (!modelProviders.some(item => item.enabled)) { message("至少需要启用一个服务商。", true); return; }
  try { modelProviders.forEach(item => window.ICourseGenerationPolicy.normalize(item.generation)); }
  catch (error) { message(error.message, true); return; }
  if (!confirm("保存会更新 GitHub Actions 的模型配置，并写入本次填写的 API Key。继续吗？")) return;
  const button = $("#model-save-button");
  modelsSaving = true;
  $(".model-workspace").inert = true;
  button.disabled = true;
  try {
    const providers = modelProviders.map((provider) => {
      const result = {
        enabled: provider.enabled,
        name: provider.name.trim(),
        base_url: window.ICourseProviderURLs.normalize(provider.base_url),
        api_key_env: provider.api_key_env.trim().toUpperCase(),
        models: provider.models.map((item) => item.trim()).filter(Boolean),
        generation: window.ICourseGenerationPolicy.normalize(provider.generation),
      };
      if (provider.api_key.trim()) result.api_key = provider.api_key.trim();
      return result;
    });
    await api("/api/local/model-providers", {
      method: "PUT",
      body: JSON.stringify({providers}),
    });
    modelsDirty = false;
    modelProviders.forEach(provider => {
      if (provider.api_key.trim()) {
        provider.api_key_configured = true;
        provider.configured_api_key_env = provider.api_key_env.trim().toUpperCase();
      }
      provider.api_key = "";
    });
    renderModelProviders();
    $("#model-save-status").textContent = "已保存到 GitHub";
    message("模型配置已保存到 GitHub；正在重新加载…");
    try { await loadModelProviders(); }
    catch (error) {
      renderModelProviders();
      $("#model-save-status").textContent = "已保存；重新读取失败，请稍后重新打开";
      message(error.message, true);
    }
  } catch (error) {
    message(error.message, true);
  } finally {
    modelsSaving = false;
    $(".model-workspace").inert = false;
    button.disabled = !modelsDirty;
  }
}

const OBSIDIAN_STATUS = {
  create: {label: "新建", className: "create"},
  update: {label: "更新", className: "update"},
  unchanged: {label: "无变化", className: "unchanged"},
  conflict: {label: "冲突（不覆盖）", className: "conflict"},
};

function obsidianSettingsFromForm() {
  return {
    vault_path: $("#obsidian-vault-path").value.trim(),
    include_transcript: $("#obsidian-include-transcript").checked,
    include_ocr: $("#obsidian-include-ocr").checked,
  };
}

function obsidianCount(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function resetObsidianPreview() {
  obsidianPlan = null;
  $("#obsidian-preview").classList.add("hidden");
  $("#obsidian-sync-confirm-button").disabled = true;
  $("#obsidian-sync-confirm-button").textContent = "确认同步";
  $("#obsidian-preview-counts").replaceChildren();
  $("#obsidian-preview-list").replaceChildren();
}

function invalidateObsidianPreview() {
  if (!obsidianPlan && $("#obsidian-preview").classList.contains("hidden")) return;
  resetObsidianPreview();
}

function renderObsidianCounts(counts, completed = false) {
  const root = $("#obsidian-preview-counts");
  root.replaceChildren();
  const items = completed
    ? [
      ["created", "已新建", "create"],
      ["updated", "已更新", "update"],
      ["unchanged", "无变化", "unchanged"],
      ["conflict", "未覆盖冲突", "conflict"],
    ]
    : [
      ["create", "将新建", "create"],
      ["update", "将更新", "update"],
      ["unchanged", "无变化", "unchanged"],
      ["conflict", "冲突不覆盖", "conflict"],
    ];
  items.forEach(([key, label, className]) => {
    const item = document.createElement("div");
    item.className = `preview-count ${className}`;
    const count = document.createElement("strong");
    count.textContent = obsidianCount(counts?.[key]);
    const name = document.createElement("span");
    name.textContent = label;
    item.append(count, name);
    root.append(item);
  });
}

function renderObsidianPreviewItems(items) {
  const root = $("#obsidian-preview-list");
  root.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "没有可导出的笔记。请等待自动更新完成，或确认课程已经生成摘要。";
    root.append(empty);
    return;
  }
  items.forEach((item) => {
    const status = OBSIDIAN_STATUS[item.status] || {label: "待确认", className: "unknown"};
    const row = document.createElement("article");
    row.className = `obsidian-preview-item ${status.className}`;
    const badge = document.createElement("span");
    badge.className = "obsidian-item-status";
    badge.textContent = status.label;
    const content = document.createElement("div");
    content.className = "obsidian-item-content";
    const title = document.createElement("strong");
    title.textContent = text(item.title);
    const path = document.createElement("span");
    path.className = "meta obsidian-item-path";
    path.textContent = text(item.path);
    content.append(title, path);
    if (item.reason) {
      const reason = document.createElement("p");
      reason.className = "obsidian-item-reason";
      reason.textContent = String(item.reason);
      content.append(reason);
    }
    row.append(badge, content);
    root.append(row);
  });
}

function renderObsidianPreview(preview) {
  const counts = preview.counts || {};
  const total = ["create", "update", "unchanged", "conflict"]
    .reduce((sum, key) => sum + obsidianCount(counts[key]), 0);
  $("#obsidian-preview-title").textContent = `${text(preview.vault_name)} 的变更预览`;
  $("#obsidian-preview-meta").textContent = `${total} 篇笔记 · 输出目录：${text(preview.output_folder)}`;
  renderObsidianCounts(counts);
  renderObsidianPreviewItems(Array.isArray(preview.items) ? preview.items : []);
  const syncButton = $("#obsidian-sync-confirm-button");
  syncButton.disabled = !obsidianPlan;
  const changed = obsidianCount(counts.create) + obsidianCount(counts.update);
  syncButton.textContent = changed ? `确认同步 ${changed} 篇笔记` : "确认同步（无写入）";
  $("#obsidian-preview").classList.remove("hidden");
}

async function loadObsidianSettings() {
  resetObsidianPreview();
  const settings = await api("/api/local/obsidian/settings");
  $("#obsidian-vault-path").value = String(settings.vault_path || "");
  $("#obsidian-include-transcript").checked = Boolean(settings.include_transcript);
  $("#obsidian-include-ocr").checked = Boolean(settings.include_ocr);
}

async function previewObsidianSync() {
  const settings = obsidianSettingsFromForm();
  if (!settings.vault_path) {
    message("请先填写 Obsidian Vault 路径。", true);
    $("#obsidian-vault-path").focus();
    return;
  }
  const button = $("#obsidian-preview-button");
  button.disabled = true;
  button.textContent = "正在生成预览…";
  resetObsidianPreview();
  try {
    const preview = await api("/api/local/obsidian/preview", {
      method: "POST",
      body: JSON.stringify(settings),
    });
    if (!preview.plan_id) throw new Error("本地服务未返回同步计划，请重新预览。");
    obsidianPlan = String(preview.plan_id);
    renderObsidianPreview(preview);
    const changed = obsidianCount(preview.counts?.create) + obsidianCount(preview.counts?.update);
    message(changed ? `预览完成：将写入 ${changed} 篇笔记。` : "预览完成：没有需要写入的笔记。");
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
    button.textContent = "预览变更";
  }
}

async function syncObsidianPlan() {
  if (!obsidianPlan) {
    message("请先生成同步预览。", true);
    return;
  }
  if (!confirm("确认将预览中的新建和更新笔记写入本机 Obsidian Vault？冲突文件仍会保留原样。")) return;
  const planId = obsidianPlan;
  const button = $("#obsidian-sync-confirm-button");
  button.disabled = true;
  button.textContent = "正在同步…";
  try {
    const result = await api("/api/local/obsidian/sync", {
      method: "POST",
      body: JSON.stringify({plan_id: planId}),
    });
    obsidianPlan = null;
    $("#obsidian-preview-title").textContent = "Obsidian 同步完成";
    $("#obsidian-preview-meta").textContent = `输出目录：${text(result.output_folder)}`;
    renderObsidianCounts(result.counts || {}, true);
    const list = $("#obsidian-preview-list");
    list.replaceChildren();
    const completed = document.createElement("p");
    completed.className = "empty";
    completed.textContent = "已完成本次同步。若课程数据之后有变化，请重新预览。";
    list.append(completed);
    button.textContent = "已同步";
    const created = obsidianCount(result.counts?.created);
    const updated = obsidianCount(result.counts?.updated);
    const conflict = obsidianCount(result.counts?.conflict);
    message(`Obsidian 同步完成：新建 ${created}，更新 ${updated}，保留冲突 ${conflict}。`);
  } catch (error) {
    obsidianPlan = null;
    button.textContent = "请重新预览";
    message(`同步未完成：${error.message}。请重新预览后再试。`, true);
  } finally {
    button.disabled = true;
  }
}

/* ── 日间/夜间模式 ──
   data-theme 已在 <head> 内联脚本中早于首屏设置，这里只负责按钮状态与切换。 */
const THEME_KEY = "icourse-local-theme";

const THEME_ICONS = {
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
};

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const button = $("#theme-toggle");
  const dark = theme === "dark";
  button.innerHTML = dark ? THEME_ICONS.sun : THEME_ICONS.moon;
  const label = dark ? "切换到日间模式" : "切换到夜间模式";
  button.setAttribute("aria-label", label);
  button.title = label;
}

applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
$("#theme-toggle").onclick = () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem(THEME_KEY, next); } catch (_) {}
  applyTheme(next);
};

$("#setup-form").onsubmit = async (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.currentTarget));
  const submit = event.currentTarget.querySelector("button[type=submit]");
  submit.disabled = true;
  submit.textContent = "正在连接…";
  try {
    await api("/api/local/configure", {method: "POST", body: JSON.stringify(data)});
    resetRunView();
    message("本地会话已配置");
    setupRequested = false;
    activeView = "courses";
    await refreshStatus();
  } catch (error) {
    message(error.message, true);
  } finally {
    submit.disabled = false;
    submit.textContent = isPages ? "连接并打开资料库" : "连接并打开本地资料库";
  }
};

$("#configure-button").onclick = () => {
  setupRequested = true;
  $("#dashboard").classList.add("hidden");
  $("#app-header").classList.add("hidden");
  $("#mobile-nav").classList.add("hidden");
  $("#app-sidebar").classList.add("hidden");
  document.body.classList.remove("workspace-open");
  $("#setup").classList.remove("hidden");
  window.scrollTo({top: 0, behavior: "smooth"});
};

$("#forget-credentials-button").onclick = async () => {
  if (!confirm(isPages ? "退出当前浏览器会话？下次需要重新输入凭据。" : "忘记这台 Mac 上保存的登录信息？本地加密资料库会保留，但再次打开需要重新登录。")) return;
  try {
    await api("/api/local/credentials/forget", {method: "POST", body: "{}"});
    resetRunView();
    message(isPages ? "已退出当前会话" : "已忘记本机登录信息");
    if (isPages) {
      loadedLibraryIdentity = ""; currentCourse = null; currentLecture = null; courseLectures = []; courseRows = []; rerunModelOptions = []; modelProviders = [];
      for (const selector of ["#course-list", "#lecture-list", "#detail-content", "#summary-version-controls", "#search-results", "#model-provider-list", "#blind-grid", "#blind-preference"]) $(selector).replaceChildren();
      blindCompare = null;
    }
    activeView = "courses";
    await refreshStatus();
  } catch (error) {
    message(error.message, true);
  }
};

$("#model-button").onclick = async () => {
  const button = $("#model-button");
  button.disabled = true;
  $(".model-workspace").inert = true;
  setModelView(true);
  try {
    if (modelsDirty) renderModelProviders();
    else await loadModelProviders();
  } catch (error) {
    const source = $("#model-source");
    source.textContent = "配置读取失败";
    $("#model-save-status").textContent = "读取失败，请返回设置后重试";
    $("#model-save-button").disabled = true;
    source.classList.remove("hidden");
    const root = $("#model-provider-list");
    root.replaceChildren();
    const detail = document.createElement("p");
    detail.className = "empty status-failure";
    detail.textContent = `${error.message}。请确认 Token 已授予 Variables 与 Secrets 权限。`;
    root.append(detail);
    message(error.message, true);
  } finally {
    button.disabled = false;
    $(".model-workspace").inert = false;
  }
};

$("#model-close-button").onclick = () => setModelView(false);
$("#provider-search").oninput = renderProviderNavigation;
$("#model-add-button").onclick = addModelProvider;
$("#model-save-button").onclick = saveModelProviders;

$("#settings-obsidian-button").onclick = async () => {
  const button = $("#settings-obsidian-button");
  button.disabled = true;
  try {
    const shared = await api("/api/local/shared-notes/status");
    if (shared.enabled) {
      showView("notes");
      message(shared.error || `共享目录：${shared.path} · 两端修改自动更新`, Boolean(shared.error));
      return;
    }
    setObsidianView(true);
    await loadObsidianSettings();
  } catch (error) {
    message(`无法读取 Obsidian 设置：${error.message}`, true);
  } finally {
    button.disabled = false;
  }
};

$("#obsidian-close-button").onclick = () => setObsidianView(false);
$("#obsidian-form").onsubmit = (event) => {
  event.preventDefault();
  previewObsidianSync();
};
$("#obsidian-sync-confirm-button").onclick = syncObsidianPlan;
["#obsidian-vault-path", "#obsidian-include-transcript", "#obsidian-include-ocr"].forEach((selector) => {
  $(selector).addEventListener("input", invalidateObsidianPreview);
  $(selector).addEventListener("change", invalidateObsidianPreview);
});

async function syncDatabase() {
  const button = $("#header-sync-button");
  try {
    button.disabled = true;
    button.classList.add("syncing");
    message("正在检查并更新本地资料库…");
    const result = await api("/api/local/sync", {method: "POST", body: "{}"});
    message(result.unchanged ? "本地资料已是最新" : `资料库已更新：${result.courses} 门课程`);
    await refreshStatus();
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
    button.classList.remove("syncing");
  }
}

$("#header-sync-button").onclick = syncDatabase;

$("#course-back-button").onclick = () => showView("courses", {keepScroll: true});
$("#detail-back").onclick = () => showView("lectures", {keepScroll: true});
$("#talk-back").onclick = () => showView("talks", {keepScroll: true});
// 笔记改名：双击详情页标题触发，不再单设按钮。
async function renameCurrentLecture() {
  if (!currentLecture) return;
  const subId = String(currentLecture.sub_id);
  const input = prompt(
    "修改笔记名称（清空并确定则恢复自动命名）",
    lectureNames[subId] || lectureDisplayName(currentLecture),
  );
  if (input === null) return;
  const name = input.trim();
  try {
    const result = await api("/api/local/lecture-names", {
      method: "PUT",
      body: JSON.stringify({sub_id: subId, name}),
    });
    lectureNames = result.names || {};
    const displayName = lectureDisplayName(currentLecture);
    $("#detail-title").textContent = displayName;
    const subtitle = currentLecture.sub_title || "";
    $("#detail-subtitle").classList.toggle("hidden", !subtitle || displayName === subtitle);
    renderLectureList();
    message(name ? "已保存笔记名称" : "已恢复自动命名");
  } catch (error) {
    message(error.message, true);
  }
}
$("#detail-title").ondblclick = renameCurrentLecture;
$("#back-button").onclick = () => {
  if (activeView === "detail") showView("lectures", {keepScroll: true});
  else if (activeView === "lectures") showView("courses", {keepScroll: true});
  else if (activeView === "talkDetail") showView("talks", {keepScroll: true});
  else if (activeView === "blindCompare") showView(blindCompare?.backView || "detail", {keepScroll: true});
  else showView("settings", {keepScroll: true});
};
function adjacentLecture(step) {
  const index = courseLectures.findIndex((lecture) => String(lecture.sub_id) === String(currentLecture?.sub_id));
  return index < 0 ? null : courseLectures[index + step];
}
const lectureStepButtons = document.querySelectorAll("[data-lecture-step]");
function updateLectureNavigation() {
  lectureStepButtons.forEach(button => {
    button.disabled = switchingLecture || !adjacentLecture(Number(button.dataset.lectureStep));
  });
}
async function stepLecture(step) {
  const target = adjacentLecture(step);
  if (!target || switchingLecture) return;
  switchingLecture = true;
  updateLectureNavigation();
  try {
    await openLecture(target.sub_id, {fromLecture: currentLecture});
  } catch (error) {
    message(error.message, true);
  } finally {
    switchingLecture = false;
    updateLectureNavigation();
  }
}
lectureStepButtons.forEach(button => {
  button.onclick = () => stepLecture(Number(button.dataset.lectureStep));
});
document.querySelectorAll(".detail-tab").forEach((button) => {
  button.onclick = () => {
    detailTab = button.dataset.detailTab;
    renderDetail();
  };
});
$("#course-sidebar-open").onclick = openCourseDrawer;
$("#course-drawer-backdrop").onclick = closeCourseDrawer;
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeCourseDrawer();
});
document.querySelectorAll(".nav-button").forEach((button) => {
  button.onclick = async () => {
    const view = button.dataset.view;
    if (!isPages && !statusState?.configured && ["subscriptions", "run"].includes(view)) {
      $("#configure-button").click();
      return;
    }
    showView(view);
    if (view === "subscriptions") {
      try { await loadSubscriptions(); }
      catch (error) { message(error.message, true); }
    } else if (view === "run" || view === "rerun") {
      await loadRunView();
    } else if (view === "talks") {
      try { await loadTalks(); }
      catch (error) { message(error.message, true); }
    } else if (view === "notes") {
      window.SeaNotebook?.load();
    }
  };
});
$("#subscription-sort").value = subscriptionSort;
$("#subscription-sort").onchange = () => {
  subscriptionSort = $("#subscription-sort").value;
  localStorage.setItem(SUBSCRIPTION_SORT_KEY, subscriptionSort);
  subscriptionPage = 1;
  renderSubscriptions();
};

function renderSubscriptionSortDir() {
  $("#subscription-sort-dir").textContent = subscriptionSortDir === "asc" ? "↑" : "↓";
  $("#subscription-sort-dir").title = subscriptionSortDir === "asc" ? "当前正序，点击切换倒序" : "当前倒序，点击切换正序";
}
renderSubscriptionSortDir();
$("#subscription-sort-dir").onclick = () => {
  subscriptionSortDir = subscriptionSortDir === "asc" ? "desc" : "asc";
  localStorage.setItem(SUBSCRIPTION_SORT_DIR_KEY, subscriptionSortDir);
  subscriptionPage = 1;
  renderSubscriptionSortDir();
  renderSubscriptions();
};
$("#subscription-term").onchange = () => loadSubscriptionCatalog().catch((error) => message(error.message, true));
$("#subscription-query").oninput = () => {
  clearTimeout(subscriptionTimer);
  // Invalidate in-flight pages immediately, before the debounce starts a new search.
  ++catalogRequest;
  catalogRows = [];
  catalogPage = 1;
  catalogTotal = 0;
  catalogError = false;
  catalogLoading = true;
  renderSubscriptions();
  subscriptionTimer = setTimeout(() => loadSubscriptionCatalog().catch((error) => message(error.message, true)), 240);
};
$("#subscription-catalog-retry").onclick = () => loadSubscriptionCatalog(catalogFailedPage);
$("#settings-rerun-button").onclick = () => {
  showView("run");
  setRunKind("rerun");
  setRunCustomOpen(true);
  $("#run-kind").focus();
  loadRunView();
};
$("#settings-automation-button").onclick = () => {
  showView("run");
  loadRunView();
};

/* ── 搜索：多关键词 AND、域/课程过滤、分页 ── */
const SEARCH_DOMAIN_LABELS = { title: "标题", summary: "摘要", transcript: "转录", ocr: "OCR" };
const searchActiveDomains = new Set(Object.keys(SEARCH_DOMAIN_LABELS));
let searchPage = 1;
let searchRequestId = 0;
let searchTotal = 0;
let searchLoading = false;
let searchFailedPage = 1;

function searchTerms() {
  return $("#search").value.trim().split(/\s+/).filter(Boolean);
}

function resetSearchResults(messageText) {
  const root = $("#search-results");
  root.replaceChildren();
  root.className = "search-results empty";
  root.textContent = messageText;
  $("#search-meta").classList.add("hidden");
  $("#search-pagination").classList.add("hidden");
  $("#search-retry").classList.add("hidden");
  searchPage = 1;
  searchTotal = 0;
}

function renderSearchPagination() {
  renderPagination($("#search-pagination"), searchPage, searchTotal, searchLoading, runSearch);
  $("#search-results").setAttribute("aria-busy", String(searchLoading));
}

// 片段与关键词都先转义 HTML 再插 <mark>，正则特殊字符需二次转义。
function highlightSearchSnippet(snippet, terms) {
  let html = escapeHtml(snippet);
  terms.forEach((term) => {
    const safe = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (safe) html = html.replace(new RegExp("(" + safe + ")", "gi"), "<mark>$1</mark>");
  });
  return html;
}

function renderSearchResultItem(item, terms) {
  const button = document.createElement("button");
  button.className = "search-card";
  const row = document.createElement("div");
  row.className = "search-row";
  const left = document.createElement("div");
  const course = document.createElement("p");
  course.textContent = item.course_title || item.course_id;
  const title = document.createElement("h2");
  // 与课次列表一致：自定义改名 > AI/派生标题 > 原始节次
  title.textContent = lectureNames[String(item.sub_id)]
    || item.auto_title || item.sub_title || item.sub_id;
  const snippet = document.createElement("p");
  snippet.innerHTML = highlightSearchSnippet(item.snippet || "", terms);
  left.append(course, title, snippet);
  const hit = document.createElement("span");
  hit.className = "count-badge";
  hit.textContent = SEARCH_DOMAIN_LABELS[item.hit_field] || "摘要";
  row.append(left, hit);
  button.append(row);
  // 命中哪里就打开哪个 tab，并定位到关键词在原文中的位置。
  const tab = { transcript: "transcript", ocr: "ppt" }[item.hit_field] || "summary";
  button.onclick = () => openLecture(item.sub_id, { tab, terms });
  return button;
}

async function runSearch(page = 1) {
  clearTimeout(searchTimer);
  const requestId = ++searchRequestId;
  const query = $("#search").value.trim();
  window.SeaNotebook?.search(query, Boolean($("#search-course").value));
  if (!query) {
    searchLoading = false;
    resetSearchResults("输入关键词后开始搜索。");
    renderSearchPagination();
    return;
  }
  if (page === 1) resetSearchResults("正在搜索…");
  if (!isPages && !statusState?.configured) {
    searchLoading = false;
    resetSearchResults("");
    renderSearchPagination();
    return;
  }
  searchLoading = true;
  $("#search-meta").textContent = "正在搜索…";
  $("#search-meta").classList.remove("hidden");
  $("#search-retry").classList.add("hidden");
  renderSearchPagination();
  const terms = searchTerms();
  const params = new URLSearchParams({ q: query, page: String(page), page_size: String(RESULTS_PAGE_SIZE) });
  const courseId = $("#search-course").value;
  if (courseId) params.set("course_id", courseId);
  params.set("domains", [...searchActiveDomains].join(","));
  try {
    const result = await api(`/api/local/search?${params}`);
    if (requestId !== searchRequestId) return;
    if (!result.total) {
      resetSearchResults("没有找到匹配内容。");
      return;
    }
    const lastPage = Math.ceil(result.total / RESULTS_PAGE_SIZE);
    if (page > lastPage) return await runSearch(lastPage);
    const root = $("#search-results");
    root.replaceChildren();
    root.classList.remove("empty");
    result.results.forEach((item) => root.append(renderSearchResultItem(item, terms)));
    searchPage = result.page || page;
    searchTotal = result.total;
    const meta = $("#search-meta");
    meta.textContent = resultRange(searchPage, result.results.length, searchTotal, "条结果");
    meta.classList.remove("hidden");
  } catch (error) {
    if (requestId !== searchRequestId) return;
    searchFailedPage = page;
    $("#search-meta").textContent = "搜索失败，请重试。";
    if (!searchTotal) $("#search-results").textContent = "搜索失败，请重试。";
    $("#search-retry").classList.remove("hidden");
    message(error.message, true);
  } finally {
    if (requestId === searchRequestId) {
      searchLoading = false;
      renderSearchPagination();
    }
  }
}

// 课程下拉的选项跟随课程列表重建，保留当前选择。
function syncSearchCourseOptions() {
  const select = $("#search-course");
  const selected = select.value;
  select.replaceChildren(new Option("全部课程", ""));
  courseRows.forEach((course) => {
    select.append(new Option(course.title || course.course_id, String(course.course_id)));
  });
  select.value = courseRows.some((c) => String(c.course_id) === selected) ? selected : "";
}

$("#search").oninput = () => {
  clearTimeout(searchTimer);
  searchRequestId += 1;
  searchLoading = Boolean($("#search").value.trim());
  resetSearchResults(searchLoading ? "正在搜索…" : "输入关键词后开始搜索。");
  renderSearchPagination();
  searchTimer = setTimeout(() => runSearch(1), 300);
};
$("#search-course").onchange = () => runSearch(1);
document.querySelectorAll(".search-domain").forEach((button) => {
  button.onclick = () => {
    const domain = button.dataset.domain;
    // 至少保留一个搜索域
    if (searchActiveDomains.has(domain) && searchActiveDomains.size === 1) return;
    if (searchActiveDomains.has(domain)) searchActiveDomains.delete(domain);
    else searchActiveDomains.add(domain);
    button.classList.toggle("active", searchActiveDomains.has(domain));
    runSearch(1);
  };
});
$("#search-retry").onclick = () => runSearch(searchFailedPage);

/* ── 讲座：本机粘贴转写 → 云端模型生成笔记 ──
   独立于课程库（课程库是 data 分支的只读镜像）；转写文本只在本机
   SQLite 与本次摘要请求中出现，不上 GitHub。 */
let talkRows = [];
const talkIntake = [];
let talkIntakeWork = null;
let currentTalk = null;
let talkTab = "summary";
let talkDetailTimer = null;
let talkSelectedVersionKeys = new Set();

function talkDisplayName(talk) {
  return talk?.display_title || talk?.custom_title || talk?.ai_title || talk?.id || "讲座";
}

function talkErrorText(talk) {
  const error = talk.error || "";
  if (talk.source === "upload" && /^GitHub API 0:/i.test(error)) {
    if (talk.error_stage === "dispatch") return "启动转写时与 GitHub 的连接中断，录音已上传。";
    if (/could not resolve|couldn't resolve/i.test(error)) return "无法解析 GitHub 或代理服务器的地址。";
    if (/failed to connect|connection timed out|couldn't connect/i.test(error)) return "连接 GitHub 或代理服务器超时。";
    if (/operation timed out|write operation timed out/i.test(error)) return "等待 GitHub 确认上传时超时。";
    return "与 GitHub 的连接中断。";
  }
  if (talk.error_stage === "upload" && /^GitHub API 400: Bad Request$/i.test(error)) {
    return "上传请求收到 HTTP 400，未取得 GitHub 确认，可稍后重试";
  }
  return error;
}

function talkStateLabel(talk) {
  if (talk?.upload_phase === "pausing") return "正在暂停";
  if (talk?.status === "paused") return "已暂停";
  if (talk?.queue_state === "queued") return `排队中 · ${talk.queue_position}`;
  if (talk?.error_stage === "approval") return "等待 GitHub 批准";
  if (talk?.status === "ready") return "已生成";
  if (talk?.status === "summarizing") return "生成中";
  if (talk?.status === "uploading") return "上传中";
  if (talk?.status === "dispatching") return "等待云端启动";
  if (talk?.status === "transcribing") return "转写中";
  if (talk?.status === "transcribed") return "待生成";
  if (talk?.status === "failed") {
    return talk?.error_stage === "transcribe" ? "转写失败"
      : talk?.error_stage === "upload" ? "上传失败"
      : talk?.error_stage === "dispatch" ? "启动失败" : "笔记生成失败";
  }
  return "待生成";
}

function talkStateClass(talk) {
  if (talk?.status === "ready") return "ready";
  if (talk?.status === "failed") return "failed";
  return "waiting";
}

async function loadTalks() {
  talkRows = await api("/api/local/talks");
  renderTalkList();
}

function renderTalkList() {
  const list = $("#talk-list");
  list.replaceChildren();
  list.classList.remove("empty");
  if (!talkRows.length && !talkIntake.length) {
    list.textContent = "还没有讲座。点击「上传录音」开始，也可以粘贴已有转写。";
    list.classList.add("empty");
    return;
  }
  talkIntake.forEach(item => {
    const card = document.createElement("article");
    card.className = "lecture-card talk-intake-card";
    const content = document.createElement("div");
    content.className = "talk-intake-content";
    const title = document.createElement("strong");
    title.textContent = item.title;
    const status = document.createElement("p");
    status.textContent = item.error || (item.state === "staging" ? "正在本机加密暂存，完成后可退出应用" : "等待本机暂存");
    content.append(title, status);
    if (item.state === "staging") {
      const progress = document.createElement("progress");
      progress.setAttribute("aria-label", `${item.title} 本机暂存中`);
      content.append(progress);
    }
    const actions = document.createElement("div");
    actions.className = "talk-row-actions";
    if (item.state === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "重试暂存";
      retry.onclick = () => { item.state = "queued"; item.error = ""; startTalkIntake(); renderTalkList(); };
      actions.append(retry);
    }
    // Once the HTTP request has started, its durable server receipt must be
    // allowed to finish; aborting it could leave an unnoticed uploaded copy.
    if (item.state !== "staging") {
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "取消";
      cancel.onclick = () => { talkIntake.splice(talkIntake.indexOf(item), 1); renderTalkList(); };
      actions.append(cancel);
    }
    card.append(content, actions);
    list.append(card);
  });
  talkRows.forEach((talk) => {
    const card = document.createElement("article");
    card.className = "lecture-card";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "lecture-open";
    const row = document.createElement("div");
    row.className = "lecture-row";
    const left = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = talkDisplayName(talk);
    left.append(title);
    const meta = document.createElement("p");
    const parts = [];
    if (talk.source === "upload" && talk.audio_bytes) {
      parts.push(`录音 ${(talk.audio_bytes / 1024 / 1024).toFixed(1)} MB`);
    }
    if (talk.source === "upload" && talk.status === "uploading") {
      const done = String(talk.uploaded_chunks || "").split(",").filter(Boolean).length;
      parts.push(talkUploadPhaseText(talk), uploadProgressText({done, total:talk.upload_total_chunks}));
    }
    if ((talk.status === "paused" || (talk.status === "failed" && talk.error_stage === "upload")) && talk.upload_total_chunks) {
      const done = String(talk.uploaded_chunks || "").split(",").filter(Boolean).length;
      parts.push(`已确认 ${done}/${talk.upload_total_chunks} 片`);
    }
    if (talk.transcript_chars) parts.push(`转写 ${talk.transcript_chars} 字`);
    if (talk.summary_model) parts.push(talk.summary_model);
    if (talk.error && (talk.status === "failed" || talk.error_stage === "approval")) parts.push(talkErrorText(talk));
    if (!parts.length && talk.status === "transcribing") parts.push("云端转写中，稍后自动同步");
    if (parts.length) {
      meta.textContent = parts.join(" · ");
      left.append(meta);
    }
    const state = document.createElement("span");
    state.className = `state-badge ${talkStateClass(talk)}`;
    state.textContent = talkStateLabel(talk);
    row.append(left, state);
    open.append(row);
    if (talk.status === "uploading") {
      const progress = document.createElement("progress");
      progress.max = Math.max(1, Number(talk.upload_total_chunks || 0));
      progress.value = String(talk.uploaded_chunks || "").split(",").filter(Boolean).length;
      progress.setAttribute("aria-label", `${talkDisplayName(talk)} 上传进度`);
      open.append(progress);
    }
    open.onclick = () => openTalk(talk.id);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "course-archive-button";
    remove.textContent = "删除";
    remove.setAttribute("aria-label", `删除讲座 ${talkDisplayName(talk)}`);
    remove.onclick = async (event) => {
      event.stopPropagation();
      if (!confirm(`删除讲座「${talkDisplayName(talk)}」？本机数据将移除，不可恢复。`)) return;
      try {
        await api(`/api/local/talks/${encodeURIComponent(talk.id)}`, {method: "DELETE"});
        message("已删除讲座");
        await loadTalks();
      } catch (error) {
        message(error.message, true);
      }
    };
    const actions = document.createElement("div");
    actions.className = "talk-row-actions";
    if (talk.source === "upload" && ["uploading", "paused", "failed"].includes(talk.status)) {
      const control = document.createElement("button");
      control.type = "button";
      control.textContent = talk.status === "uploading" ? "暂停" : talk.status === "paused" ? "继续" : "重试";
      control.disabled = talk.upload_phase === "pausing";
      control.onclick = async () => {
        control.disabled = true;
        try {
          await api(`/api/local/talks/${encodeURIComponent(talk.id)}/${talk.status === "uploading" ? "pause-upload" : "retry-upload"}`, {method:"POST", body:"{}"});
          await loadTalks();
        } catch (error) { message(error.message, true); }
        finally { control.disabled = false; }
      };
      actions.append(control);
    }
    remove.disabled = talk.upload_phase === "pausing"
      || ["uploading", "dispatching", "transcribing", "summarizing"].includes(talk.status);
    actions.append(remove);
    card.append(open, actions);
    list.append(card);
  });
}

async function openTalk(talkId, options = {}) {
  currentTalk = await api(`/api/local/talks/${encodeURIComponent(talkId)}`);
  talkTab = options.tab === "transcript" ? "transcript" : "summary";
  talkSelectedVersionKeys = new Set();
  renderTalkDetail();
  showView("talkDetail", {restoreReading: !options.terms?.length});
  scheduleTalkRefresh(talkId);
}

function scheduleTalkRefresh(talkId) {
  clearTimeout(talkDetailTimer);
  const busy = currentTalk
    && (["summarizing", "transcribing", "uploading", "dispatching"].includes(currentTalk.status)
      || currentTalk.upload_phase === "pausing");
  if (!busy) return;
  talkDetailTimer = setTimeout(async () => {
    if (activeView !== "talkDetail" || !currentTalk || String(currentTalk.id) !== String(talkId)) return;
    try {
      // 转写+摘要都在云端跑（和 iCourse 课次一样）：先尝试把已生成的
      // 结果同步回本机，再刷新状态。
      if (["transcribing", "summarizing"].includes(currentTalk.status) && currentTalk.source === "upload") {
        const synced = await api(`/api/local/talks/${encodeURIComponent(talkId)}/sync-transcript`, {method: "POST", body: "{}"});
        if (synced && synced.ok) {
          message(synced.detail || "转写完成，已同步结果");
          talkTab = "summary";
        }
      }
    } catch (_) {
      // 同步失败（转写中/网络抖动）不打扰用户，继续轮询即可。
    }
    try {
      await openTalk(talkId, {tab: talkTab});
    } catch (_) {}
  }, currentTalk.status === "transcribing" ? 15000 : 4000);
}

function talkVersions() {
  const versions = [];
  (currentTalk?.versions || []).forEach((version) => {
    if (!String(version?.summary || "").trim()) return;
    const key = `${version.model || "unknown"}@${version.generated_at || ""}`;
    versions.push({
      key,
      model: String(version.model || "unknown"),
      summary: version.summary,
      generated_at: version.generated_at || "",
    });
  });
  if (String(currentTalk?.summary || "").trim()) {
    const activeModel = String(currentTalk.summary_model || "unknown");
    const listed = versions.some(
      (version) => version.model === activeModel && version.summary === currentTalk.summary
    );
    if (!listed) {
      versions.push({
        key: "__active__",
        model: activeModel,
        summary: currentTalk.summary,
        generated_at: currentTalk.updated_at || "",
      });
    }
  }
  versions.sort((a, b) => String(b.generated_at || "").localeCompare(String(a.generated_at || "")));
  return versions;
}

async function ensureTalkModelOptions() {
  try {
    await loadGenerationOrder("#talk-model-order", true);
  } catch (error) {
    $("#talk-generate-hint").textContent = error.message;
  }
}

function renderTalkDetail() {
  if (!currentTalk) return;
  $("#talk-title").textContent = talkDisplayName(currentTalk);
  const subtitle = currentTalk.custom_title && currentTalk.ai_title && currentTalk.custom_title !== currentTalk.ai_title
    ? `AI 标题：${currentTalk.ai_title}`
    : (currentTalk.created_at ? `创建于 ${new Date(currentTalk.created_at).toLocaleString()}` : "");
  $("#talk-subtitle").textContent = subtitle;
  $("#talk-subtitle").classList.toggle("hidden", !subtitle);
  document.querySelectorAll(".talk-detail-tab").forEach((button) => {
    const active = button.dataset.talkTab === talkTab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  const root = $("#talk-content");
  root.replaceChildren();
  const controls = $("#talk-summary-controls");
  controls.replaceChildren();
  if (talkTab === "transcript") {
    controls.classList.add("hidden");
    const transcript = document.createElement("div");
    transcript.className = "transcript";
    transcript.textContent = currentTalk.transcript || "暂无转写文本";
    root.append(transcript);
  } else {
    const versions = talkVersions();
    if (currentTalk.status === "uploading") {
      controls.classList.add("hidden");
      const done = String(currentTalk.uploaded_chunks || "").split(",").filter(Boolean).length;
      const progress = {done, total: currentTalk.upload_total_chunks};
      root.innerHTML = `<div class="summary"><p>${escapeHtml(talkUploadPhaseText(currentTalk))}</p><div class="talk-upload-progress"><div class="talk-upload-progress-bar"><div style="width:${uploadPercent(progress)}%"></div></div><p class="meta">${uploadProgressText(progress)}</p></div></div>`;
    } else if (["failed", "paused"].includes(currentTalk.status) && currentTalk.source === "upload") {
      controls.classList.add("hidden");
      const pausing = currentTalk.upload_phase === "pausing";
      const status = pausing ? "正在等待当前请求结束" : currentTalk.status === "paused" ? "录音已暂停" : talkErrorText(currentTalk) || "处理失败，请重试";
      const count = String(currentTalk.uploaded_chunks || "").split(",").filter(Boolean).length;
      const total = Number(currentTalk.upload_total_chunks || 0);
      const resume = total && (currentTalk.error_stage === "upload" || currentTalk.status === "paused")
        ? `GitHub 已确认 ${count}/${total} 片。继续处理时会复用已上传的分片。`
        : "录音与已完成的转写会被复用，无需重新选择文件。";
      root.innerHTML = `<div class="summary"><p>${escapeHtml(status)}</p><p>${escapeHtml(resume)}</p><p><button id="talk-detail-retry-upload" class="primary" type="button" ${pausing ? "disabled" : ""}>继续处理</button></p></div>`;
      $("#talk-detail-retry-upload").onclick = retryCurrentTalkUpload;
    } else if (currentTalk.status === "dispatching") {
      controls.classList.add("hidden");
      root.innerHTML = '<div class="summary"><p>录音已上传，正在启动云端转写…</p></div>';
    } else if (!versions.length && !String(currentTalk.transcript || "").trim()) {
      // 上传后云端处理尚未完成：和 iCourse 课次一样，转写+摘要都在
      // Actions 里跑，完成后自动同步，无需手动生成。
      controls.classList.add("hidden");
      root.innerHTML = `<div class="summary"><p>云端处理中…转写（与 iCourse 同款 ASR）完成后会自动生成笔记，约 15 秒刷新一次，无需手动操作。</p></div>`;
    } else if (!versions.length) {
      controls.classList.add("hidden");
      root.innerHTML = `<div class="summary">${renderMarkdown(currentTalk.summary)}</div>`;
    } else {
      if (!talkSelectedVersionKeys.size) talkSelectedVersionKeys.add(versions[0].key);
      controls.classList.remove("hidden");
      const title = document.createElement("strong");
      title.textContent = versions.length > 1 ? "版本对比（可多选）" : "当前笔记版本";
      controls.append(title);
      const choices = document.createElement("div");
      choices.className = "summary-version-choices";
      versions.forEach((version) => {
        const label = document.createElement("label");
        label.className = "summary-version-choice";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = talkSelectedVersionKeys.has(version.key);
        input.onchange = () => {
          if (input.checked) talkSelectedVersionKeys.add(version.key);
          else talkSelectedVersionKeys.delete(version.key);
          renderTalkDetail();
        };
        const name = document.createElement("span");
        name.textContent = version.model;
        const timestamp = document.createElement("small");
        timestamp.textContent = formatVersionDate(version.generated_at);
        label.append(input, name, timestamp);
        choices.append(label);
      });
      controls.append(choices);
      const selected = versions.filter((version) => talkSelectedVersionKeys.has(version.key));
      if (!selected.length) {
        root.textContent = "请选择至少一个版本。";
      } else {
        const grid = document.createElement("div");
        grid.className = `summary-version-grid${selected.length > 1 ? " compare" : ""}`;
        selected.forEach((version) => {
          const panel = document.createElement("section");
          panel.className = "summary-version-panel";
          const model = document.createElement("div");
          model.className = "detail-model available";
          model.textContent = `生成模型 · ${version.model}`;
          const summary = document.createElement("div");
          summary.className = "summary";
          summary.innerHTML = renderMarkdown(version.summary);
          panel.append(model, summary);
          grid.append(panel);
        });
        root.append(grid);
      }
    }
  }
  activateMath(root);
  applyStoredHighlights(root);
  const generate = $("#talk-generate");
  const showGenerate = Boolean(String(currentTalk.transcript || "").trim())
    && !["uploading", "dispatching", "transcribing", "summarizing"].includes(currentTalk.status)
    && (!String(currentTalk.summary || "").trim() || currentTalk.status === "failed");
  generate.classList.toggle("hidden", !showGenerate);
  if (showGenerate) {
    ensureTalkModelOptions().catch(() => {});
    const hint = $("#talk-generate-hint");
    const button = $("#talk-generate-button");
    if (currentTalk.status === "uploading") {
      hint.textContent = "录音上传完成后才能转写、生成笔记。请稍候，进度在上方自动刷新。";
      button.disabled = true;
    } else if (currentTalk.status === "transcribing") {
      // 云端转写+摘要进行中：和 iCourse 课次一样自动完成，无需手动生成。
      hint.textContent = "云端转写与笔记生成中（约 15 秒刷新一次），完成后自动同步，无需手动操作。";
      button.disabled = true;
    } else {
      button.disabled = false;
      if (currentTalk.status === "summarizing") {
        hint.textContent = "正在生成中…每 4 秒自动刷新一次，也可手动返回列表查看。";
      } else if (currentTalk.status === "failed" && currentTalk.error) {
        const stage = currentTalk.error_stage === "transcribe" ? "转写"
          : currentTalk.error_stage === "upload" ? "上传" : "生成";
        const retryHint = currentTalk.error_stage === "upload" && currentTalk.source === "upload"
          ? "点“继续处理”可从上次确认的分片续传。"
          : "可以点击“继续处理”恢复云端任务，或使用下方模型生成笔记。";
        hint.textContent = `${stage}失败：${talkErrorText(currentTalk)}。${retryHint}`;
      }
    }
  }
}

async function retryCurrentTalkUpload() {
  if (!currentTalk) return;
  try {
    currentTalk = await api(`/api/local/talks/${encodeURIComponent(currentTalk.id)}/retry-upload`, {method: "POST", body: "{}"});
    renderTalkDetail();
    scheduleTalkRefresh(currentTalk.id);
    message("已恢复处理，完成的步骤会自动复用");
  } catch (error) {
    message(error.message, true);
  }
}

async function renameCurrentTalk() {
  if (!currentTalk) return;
  const input = prompt("修改讲座名称（清空并确定则恢复自动命名）", currentTalk.custom_title || talkDisplayName(currentTalk));
  if (input === null) return;
  try {
    currentTalk = await api(`/api/local/talks/${encodeURIComponent(currentTalk.id)}/title`, {
      method: "PUT",
      body: JSON.stringify({name: input.trim()}),
    });
    renderTalkDetail();
    await loadTalks();
    message(input.trim() ? "已保存讲座名称" : "已恢复自动命名");
  } catch (error) {
    message(error.message, true);
  }
}

function uploadPercent(progress) {
  const total = Number(progress?.total || 0);
  const done = Number(progress?.done || 0);
  if (!total) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

function uploadProgressText(progress) {
  const total = Number(progress?.total || 0);
  const done = Number(progress?.done || 0);
  return total ? `已上传 ${done}/${total} 片（${uploadPercent(progress)}%）` : "准备上传…";
}

function talkUploadPhaseText(talk) {
  const index = Number(talk.upload_index || 0);
  switch (talk.upload_phase) {
    case "queued": return "录音已暂存，等待后台处理";
    case "connecting": return "正在连接 GitHub";
    case "sending": return `正在上传第 ${index} 片`;
    case "retrying": {
      const retry = Number(talk.upload_retry || 1);
      return index ? `第 ${index} 片上传失败，等待第 ${retry} 次重试` : "网络请求失败，等待重试";
    }
    case "manifest": return "正在提交录音清单";
    default: return "录音已暂存，等待上传";
  }
}

function enqueueTalkFiles(files, title = "") {
  const accepted = Array.from(files || []);
  if (!accepted.length) return false;
  const invalid = accepted.find(file => !/\.(mp3|m4a|aac|wav|flac|ogg|opus|mp4|mov|webm)$/i.test(file.name) || file.size > 500 * 1024 * 1024 || !file.size);
  if (invalid) {
    message(`「${invalid.name}」格式不支持、内容为空或超过 500 MB，请调整选择。`, true);
    return false;
  }
  accepted.forEach(file => talkIntake.push({file, token:crypto.randomUUID(), title: accepted.length === 1 && title ? title : file.name.replace(/\.[^.]+$/, ""), state:"queued", error:""}));
  showView("talks");
  renderTalkList();
  message(`已加入 ${accepted.length} 个录音，可继续浏览；本机暂存和上传进度见讲座列表。`);
  startTalkIntake();
  return true;
}

function startTalkIntake() {
  if (talkIntakeWork) return;
  talkIntakeWork = (async () => {
    for (let item; (item = talkIntake.find(row => row.state === "queued"));) {
      item.state = "staging";
      renderTalkList();
      try {
        const form = new FormData();
        form.append("title", item.title);
        form.append("file", item.file, item.file.name);
        form.append("upload_token", item.token);
        const response = await fetch("/api/local/talks/upload", {method:"POST", body:form});
        const payload = await response.json();
        if (!response.ok) throw new Error(typeof payload.detail === "string" ? payload.detail : "本机暂存失败，请重试");
        talkRows = [payload, ...talkRows.filter(row => row.id !== payload.id)];
        talkIntake.splice(talkIntake.indexOf(item), 1);
      } catch (error) {
        item.state = "failed";
        item.error = error.message;
        message(`「${item.title}」暂存失败，可在讲座列表重试。`, true);
      }
      renderTalkList();
    }
  })().finally(() => { talkIntakeWork = null; });
}

window.SeaTalkUploads = {
  async flush() {
    await talkIntakeWork;
    if (talkIntake.length) throw new Error("还有录音尚未保存到本机");
  },
};
window.addEventListener("beforeunload", event => {
  if (talkIntake.length) { event.preventDefault(); event.returnValue = ""; }
});
const talkDropTarget = $("#view-talks");
talkDropTarget.addEventListener("dragover", event => {
  if (!Array.from(event.dataTransfer.types).includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  talkDropTarget.classList.add("file-drag-over");
});
talkDropTarget.addEventListener("dragleave", event => {
  if (!talkDropTarget.contains(event.relatedTarget)) talkDropTarget.classList.remove("file-drag-over");
});
talkDropTarget.addEventListener("drop", event => {
  event.preventDefault();
  talkDropTarget.classList.remove("file-drag-over");
  enqueueTalkFiles(event.dataTransfer.files);
});

$("#talk-title").ondblclick = renameCurrentTalk;
document.querySelectorAll(".talk-detail-tab").forEach((button) => {
  button.onclick = () => {
    talkTab = button.dataset.talkTab;
    renderTalkDetail();
  };
});
$("#talk-new-button").onclick = () => {
  $("#talk-editor-title-input").value = "";
  $("#talk-editor-transcript").value = "";
  $("#talk-editor-error").textContent = "";
  $("#talk-editor").showModal();
  $("#talk-editor-title-input").focus();
};
$("#talk-editor-cancel").onclick = () => $("#talk-editor").close();
$("#talk-editor-form").onsubmit = async (event) => {
  event.preventDefault();
  $("#talk-editor-error").textContent = "";
  const title = $("#talk-editor-title-input").value.trim();
  const transcript = $("#talk-editor-transcript").value.trim();
  if (!transcript) {
    $("#talk-editor-error").textContent = "转写文本不能为空";
    return;
  }
  const save = $("#talk-editor-save");
  save.disabled = true;
  try {
    const created = await api("/api/local/talks", {
      method: "POST",
      body: JSON.stringify({title, transcript}),
    });
    $("#talk-editor").close();
    await loadTalks();
    await openTalk(created.id);
    message("讲座已保存，可按模型设置顺序生成笔记");
  } catch (error) {
    $("#talk-editor-error").textContent = error.message;
    if (!$("#talk-editor").open) message(error.message, true);
  } finally {
    save.disabled = false;
  }
};
$("#talk-upload-cancel").onclick = () => $("#talk-upload").close();
$("#talk-upload-button").onclick = () => {
  $("#talk-upload-title-input").value = "";
  $("#talk-upload-file").value = "";
  $("#talk-upload-error").textContent = "";
  $("#talk-upload").showModal();
  $("#talk-upload-file").focus();
};
$("#talk-upload-form").onsubmit = event => {
  event.preventDefault();
  const files = $("#talk-upload-file").files;
  if (!files?.length) {
    $("#talk-upload-error").textContent = "请选择录音文件";
    return;
  }
  if (enqueueTalkFiles(files, $("#talk-upload-title-input").value.trim())) $("#talk-upload").close();
};
$("#talk-generate-button").onclick = async () => {
  if (!currentTalk) return;
  if (!String(currentTalk.transcript || "").trim()) {
    message("转写文本还没回来，请等待转写完成后再生成。", true);
    return;
  }
  const apiKey = $("#talk-api-key").value.trim();
  const button = $("#talk-generate-button");
  button.disabled = true;
  try {
    await api(`/api/local/talks/${encodeURIComponent(currentTalk.id)}/summarize`, {
      method: "POST",
      body: JSON.stringify({api_key: apiKey}),
    });
    $("#talk-api-key").value = "";
    message("已开始生成，每 4 秒自动刷新");
    talkTab = "summary";
    await openTalk(currentTalk.id);
  } catch (error) {
    message(error.message, true);
  } finally {
    button.disabled = false;
  }
};

refreshStatus().catch((error) => message(`无法连接本地服务：${error.message}`, true));

let talkListRefreshBusy = false;
setInterval(async () => {
  if (activeView !== "talks" || talkListRefreshBusy || document.hidden) return;
  talkListRefreshBusy = true;
  try { await loadTalks(); } catch (_) {}
  finally { talkListRefreshBusy = false; }
}, 5000);
window.addEventListener("icourse-render-ready", () => { if (currentLecture) renderDetail(); });
// Shared workflow actions, available through either transport.
let dataActionCourse = null;
async function openDataActions(course, subId = null, action = "all") {
  const lectures = await api(`/api/local/courses/${encodeURIComponent(course.course_id)}/lectures`);
  dataActionCourse = course;
  $("#data-actions-dialog").dataset.action = action;
  $("#data-actions-title").textContent = `${action === "export" ? "导出 · " : action === "delete" ? "删除 · " : ""}${course.title || course.course_id}`;
  const deletionDescription = isPages ? "删除会清除远端对应资料；运行完成后检查更新。"
    : "提交成功后立即清除本机对应资料，并在远端执行删除。";
  $("#data-actions-description").textContent = action === "delete"
    ? deletionDescription
    : action === "export" ? "选择整门课程或指定课次，导出为 PDF、Markdown 或 HTML。"
      : `选择整门课程或指定课次导出或删除。${deletionDescription}`;
  const root = $("#data-actions-lectures");
  root.replaceChildren();
  lectures.sort(compareLectures).forEach(lecture => {
    const label = document.createElement("label");
    label.className = "check-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox"; checkbox.value = String(lecture.sub_id);
    checkbox.checked = subId !== null && String(lecture.sub_id) === String(subId);
    label.append(checkbox, document.createTextNode(lecture.sub_title || lecture.sub_id));
    root.append(label);
  });
  $("#data-actions-all").checked = subId === null;
  $("#data-actions-all").onchange();
  $("#data-actions-dialog").showModal();
}
$("#data-actions-all").onchange = () => {
  const all = $("#data-actions-all").checked;
  $("#data-actions-lectures").querySelectorAll("input").forEach(input => { input.disabled = all; });
};
async function submitDataAction(deleting) {
  if (!dataActionCourse) return;
  const all = $("#data-actions-all").checked;
  const subIds = [...$("#data-actions-lectures").querySelectorAll("input:checked")].map(input => input.value);
  if (!all && !subIds.length) { message("请至少选择一个课次。", true); return; }
  const scope = all ? "整门课程" : `${subIds.length} 个课次`;
  const notice = deleting ? `${isPages ? "远端" : "本机和远端"}资料将被清除，无法通过本页面撤销。`
    : "完成后可在运行页打开运行记录，从 Artifacts 下载文件。";
  if (!confirm(`${deleting ? "删除" : "导出"}「${dataActionCourse.title || dataActionCourse.course_id}」的${scope}？${notice}`)) return;
  const buttons = [$("#data-delete-button"), $("#data-export-button")];
  buttons.forEach(button => { button.disabled = true; });
  try {
    const inputs = deleting ? {course_ids: String(dataActionCourse.course_id)} : {course_id: String(dataActionCourse.course_id), export_type: $("#data-export-type").value};
    inputs.sub_ids = all ? "" : subIds.join(",");
    const result = await api(`/api/local/workflows/${deleting ? "delete_course.yml" : "export.yml"}/dispatch`, {method: "POST", body: JSON.stringify({ref: "main", inputs})});
    $("#data-actions-dialog").close();
    if (deleting && result.local_deleted) {
      const deletedIds = all ? [...$("#data-actions-lectures").querySelectorAll("input")].map(input => input.value) : subIds;
      window.dispatchEvent(new CustomEvent("sea-course-data-deleted", {detail: {subIds: deletedIds}}));
      if (deletedIds.includes(String(currentLecture?.sub_id))) currentLecture = null;
      await loadCourses();
      if (String(currentCourse?.course_id) === String(dataActionCourse.course_id)) {
        const remaining = courseRows.find(course => String(course.course_id) === String(dataActionCourse.course_id));
        if (!remaining) {
          currentCourse = null;
          currentLecture = null;
          courseLectures = [];
          showView("courses");
        } else if (["lectures", "detail"].includes(activeView)) {
          await openCourse(remaining);
        }
      }
      await refreshStatus();
    }
    if (deleting) message(result.local_deleted ? "本机所选资料已删除；远端删除可在运行页查看状态。"
      : "已提交删除；可在运行页查看运行状态。");
    else message("已提交导出；完成后在运行页打开运行记录，从 Artifacts 下载文件（保留 7 天）。");
  } catch (error) { message(error.message, true); }
  finally { buttons.forEach(button => { button.disabled = false; }); }
}
$("#data-export-button").onclick = () => submitDataAction(false);
$("#data-delete-button").onclick = () => submitDataAction(true);
$("#course-data-actions").onclick = () => openCourseMenu(currentCourse, $("#course-data-actions"));
$("#detail-data-actions").onclick = () => openDataActions(currentCourse, currentLecture.sub_id).catch(error => message(error.message, true));
$("#detail-blind-compare").onclick = () => openBlindCompare();
$("#talk-blind-compare").onclick = () => openBlindCompare();
$("#blind-compare-back").onclick = () => {
  clearTimeout(blindRefreshTimer);
  showView(blindCompare?.backView || "detail", {keepScroll: true});
};
$("#blind-reshuffle").onclick = () => reshuffleBlindCompare();
$("#blind-reveal-all").onclick = () => revealAllBlindVersions();
$("#blind-target").onchange = event => {
  blindCompare.target = event.target.value;
  blindCompare.targetChosen = true;
  blindCompare.submitError = "";
  $("#blind-api-key").value = "";
  renderBlindGeneratePanel();
};
$("#blind-api-key").oninput = () => {
  blindCompare.submitError = "";
  renderBlindGeneratePanel();
};
$("#blind-generate-button").onclick = () => submitBlindGenerate();
$("#blind-refresh-models").onclick = async () => {
  try { await ensureBlindModelOptions(); }
  catch (error) { if (blindCompare) blindCompare.modelError = error.message; }
  renderBlindGeneratePanel();
};
$("#blind-refresh-versions").onclick = async () => {
  try {
    await refreshBlindVersions();
    message("已刷新版本列表。");
  } catch (error) {
    message(error.message, true);
  }
};
document.querySelectorAll(".blind-mode").forEach((button) => {
  button.onclick = () => setBlindMode(button.dataset.blindMode);
});
async function refreshVisibleNotes() {
  if (activeView === "run" && !$("#run-custom").hidden) {
    await Promise.allSettled([...rerunOpenCourseIds].map(id => loadRunLectures(id, true)));
    renderRerunView();
  }
  if (currentCourse && ["lectures", "detail"].includes(activeView)) {
    const courseId = currentCourse.course_id, lectureId = currentLecture?.sub_id;
    const lectures = await api(`/api/local/courses/${encodeURIComponent(courseId)}/lectures`);
    if (currentCourse?.course_id !== courseId || !["lectures", "detail"].includes(activeView)) return;
    courseLectures = lectures;
    courseLectures.sort(compareLectures);
    renderLectureList();
    if (activeView === "detail" && currentLecture) {
      const updated = await api(`/api/local/lectures/${encodeURIComponent(lectureId)}`);
      if (currentLecture?.sub_id !== lectureId || activeView !== "detail") return;
      const followLatest = updated.summary !== currentLecture.summary && selectedSummaryVersionKeys.size <= 1;
      currentLecture = updated;
      if (followLatest) {
        selectedSummaryVersionKeys.clear();
        const active = summaryVersions().find(version => version.summary === updated.summary && version.model === updated.summary_model);
        if (active) selectedSummaryVersionKeys.add(active.key);
      }
      renderDetail();
    }
  }
  if (activeView === "blindCompare" && blindCompare?.source === "lecture") await refreshBlindVersions();
  if (activeView === "search" && $("#search").value.trim()) await runSearch(1);
}

/* ── Run page ── */
const rerunSelectedCourseIds = new Set();
const rerunSelectedSubIds = new Set();
const rerunOpenCourseIds = new Set();
const rerunLectureCache = new Map();
const runLectureRequests = new Map();
const runLectureErrors = new Map();
const runManualCourses = new Map();
const runCourseNodes = new Map();
const runTaskNodes = new Map();
const runKindLabels = {subscription: "更新订阅课程", process: "处理新课次", rerun: "重新生成笔记", titles: "补齐笔记标题"};
const activeRunStatuses = new Set(["queued", "in_progress", "requested", "waiting", "pending"]);
let runPriorityIds = [];
let runPreferencesLoaded = false;
let runSubmitting = "";
let runSelectedOnly = false;
let runKind = "process";
let runDragId = null;
let runUndo = null;
let localRunRows = [];
let cloudRunRows = [];
let pendingCloudRuns = [];
let runHistoryErrors = new Map();
let runHistoryRequests = new Map();
let runViewRequest = null;
let runViewEpoch = 0;
let liveRefreshBusy = false;
let lastCloudCheck = 0;

function runTargetKey() {
  const {owner, repo} = statusState?.repository || {};
  return `icourse-run-target:${isPages ? "pages" : "local"}:${owner}/${repo}`;
}

function resetRunView() {
  runViewEpoch++;
  runViewRequest = null;
  runDragId = null;
  runHistoryRequests = new Map();
  runHistoryErrors = new Map();
  runLectureRequests.clear();
  runLectureErrors.clear();
  runManualCourses.clear();
  runCourseNodes.clear();
  runTaskNodes.clear();
  rerunLectureCache.clear();
  rerunOpenCourseIds.clear();
  rerunSelectedCourseIds.clear();
  rerunSelectedSubIds.clear();
  runPriorityIds = [];
  runPreferencesLoaded = false;
  runSubmitting = "";
  localRunRows = [];
  cloudRunRows = [];
  pendingCloudRuns = [];
  lastCloudCheck = 0;
  runKind = $("#run-kind").value = "process";
  $("#run-api-key").value = "";
  $("#run-course-query").value = "";
  $("#single-run-ids").value = "";
  $("#single-run-official").checked = false;
  $("#run-options").open = false;
  $("#run-priority-status").textContent = "";
  $("#rerun-course-list").replaceChildren();
  $("#run-history-list").replaceChildren();
  $("#run-library-status").textContent = "";
  runFeedback("update", "");
  runFeedback("draft", "");
  runFeedback("history", "");
  $("#refresh-runs-button").removeAttribute("aria-busy");
  setRunUndo();
  setRunCustomOpen(false);
  setRunFilter(false);
}

function setRunCustomOpen(open) {
  $("#run-custom").hidden = !open;
  $("#run-custom-toggle").setAttribute("aria-expanded", String(open));
  if (open) renderRerunView();
}

function setRunFilter(selected) {
  runSelectedOnly = selected;
  $("#run-filter-all").setAttribute("aria-pressed", String(!selected));
  $("#run-filter-selected").setAttribute("aria-pressed", String(selected));
  renderRerunView();
}

function setRunUndo(label, action) {
  const root = $("#run-undo");
  root.replaceChildren();
  runUndo = action || null;
  if (!action) return;
  root.append(label, createButton("撤销", () => {
    const restore = runUndo;
    setRunUndo();
    restore();
    renderRerunView();
  }));
}

function replaceRunSelection(set, values) {
  set.clear();
  for (const id of values) set.add(id);
}

function setRunKind(kind) {
  const previous = runKind;
  runKind = $("#run-kind").value = kind;
  runFeedback("draft", "");
  setRunUndo();
  if (previous === "rerun" && kind !== "rerun" && rerunSelectedSubIds.size) {
    const subs = [...rerunSelectedSubIds];
    rerunSelectedSubIds.clear();
    setRunUndo("已清除所选课次", () => {
      runKind = $("#run-kind").value = previous;
      replaceRunSelection(rerunSelectedSubIds, subs);
    });
  }
  renderRerunView();
}

function runCourses() {
  const rows = new Map([...runManualCourses.values(), ...subscriptionCourses, ...courseRows]
    .map(row => [String(row.course_id), row]));
  const rank = new Map(runPriorityIds.map((id, index) => [id, index]));
  return [...rows.values()].sort((a, b) =>
    (rank.get(String(a.course_id)) ?? rank.size) - (rank.get(String(b.course_id)) ?? rank.size));
}

function selectedRunCourseIds(courses = runCourses()) {
  const selected = new Set(rerunSelectedCourseIds);
  for (const [id, lectures] of rerunLectureCache) {
    if (lectures.some(row => rerunSelectedSubIds.has(String(row.sub_id)))) selected.add(id);
  }
  return courses.map(course => String(course.course_id)).filter(id => selected.has(id));
}

function moveRunPriority(id, destination) {
  const selected = selectedRunCourseIds();
  const from = selected.indexOf(id);
  if (from < 0 || destination < 0 || destination >= selected.length || from === destination) return;
  const previous = [...runPriorityIds];
  const picked = new Set(selected);
  selected.splice(destination, 0, selected.splice(from, 1)[0]);
  let index = 0;
  runPriorityIds = runCourses().map(row => {
    const cid = String(row.course_id);
    return picked.has(cid) ? selected[index++] : cid;
  });
  $("#run-priority-status").textContent = "";
  setRunUndo("已调整顺序", () => { runPriorityIds = previous; });
  renderRerunView();
}

function changeRunCourse(id, checked) {
  const wasChecked = rerunSelectedCourseIds.has(id);
  const subs = (rerunLectureCache.get(id) || []).map(row => String(row.sub_id))
    .filter(sid => rerunSelectedSubIds.has(sid));
  if (checked) rerunSelectedCourseIds.add(id);
  else rerunSelectedCourseIds.delete(id);
  subs.forEach(sid => rerunSelectedSubIds.delete(sid));
  setRunUndo(checked ? "" : "已移除选择", checked ? null : () => {
    if (wasChecked) rerunSelectedCourseIds.add(id);
    subs.forEach(sid => rerunSelectedSubIds.add(sid));
  });
  renderRerunView();
}

function clearRunSelection() {
  const courses = [...rerunSelectedCourseIds], subs = [...rerunSelectedSubIds];
  rerunSelectedCourseIds.clear();
  rerunSelectedSubIds.clear();
  setRunUndo("已清空选择", () => {
    replaceRunSelection(rerunSelectedCourseIds, courses);
    replaceRunSelection(rerunSelectedSubIds, subs);
  });
  renderRerunView();
}

async function loadRunLectures(id, refresh = false) {
  if (runLectureRequests.has(id)) return runLectureRequests.get(id);
  if (rerunLectureCache.has(id) && !refresh) return;
  const epoch = runViewEpoch;
  const request = (async () => {
    try {
      const lectures = await api(`/api/local/courses/${encodeURIComponent(id)}/lectures`);
      if (epoch !== runViewEpoch) return;
      // Keep selections usable if a refresh temporarily omits a selected lecture.
      const returned = new Set(lectures.map(row => String(row.sub_id)));
      const missing = (rerunLectureCache.get(id) || []).filter(row =>
        rerunSelectedSubIds.has(String(row.sub_id)) && !returned.has(String(row.sub_id)));
      rerunLectureCache.set(id, [...lectures, ...missing]);
      runLectureErrors.delete(id);
    } catch (error) {
      if (epoch === runViewEpoch) runLectureErrors.set(id, error.message);
    } finally {
      if (epoch === runViewEpoch) {
        runLectureRequests.delete(id);
        renderRerunView();
      }
    }
  })();
  runLectureRequests.set(id, request);
  renderRerunView();
  return request;
}

function makeRunCourse(course, selected, index, total) {
  const id = String(course.course_id);
  const checked = rerunSelectedCourseIds.has(id);
  const canExpand = runKind === "rerun";
  const expanded = canExpand && rerunOpenCourseIds.has(id);
  const lectures = rerunLectureCache.get(id) || [];
  const picked = lectures.filter(row => rerunSelectedSubIds.has(String(row.sub_id))).length;
  const row = document.createElement("div");
  row.className = "run-course";
  row.dataset.courseId = id;
  row.classList.toggle("is-selected", selected);
  const head = document.createElement("div");
  head.className = "run-course-head";
  const label = document.createElement("label");
  label.className = "run-course-check";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = checked;
  input.indeterminate = !checked && picked > 0;
  input.dataset.runFocus = "course";
  input.onchange = () => changeRunCourse(id, input.checked);
  const identity = document.createElement("span");
  identity.className = "course-identity";
  const title = document.createElement("strong");
  title.textContent = course.title || id;
  identity.append(title, createCourseMetadata(course));
  label.append(input, identity);
  head.append(label);
  if (picked) {
    const count = document.createElement("span");
    count.className = "run-caption";
    count.textContent = `${picked} 节`;
    head.append(count);
  }
  if (canExpand) {
    const toggle = createButton(expanded ? "收起" : "选课次", () => {
      if (rerunOpenCourseIds.has(id)) rerunOpenCourseIds.delete(id);
      else {
        rerunOpenCourseIds.add(id);
        loadRunLectures(id);
      }
      renderRerunView();
    });
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.setAttribute("aria-label", `${expanded ? "收起" : "选择"}${title.textContent}的课次`);
    toggle.dataset.runFocus = "expand";
    head.append(toggle);
  }
  if (runSelectedOnly) {
    const actions = document.createElement("div");
    actions.className = "run-course-actions";
    if (total > 1) {
      const grip = document.createElement("span");
      grip.className = "run-drag-grip";
      grip.textContent = "⠿";
      grip.title = "拖拽调整顺序";
      grip.setAttribute("aria-hidden", "true");
      grip.draggable = true;
      grip.ondragstart = event => {
        runDragId = id;
        event.dataTransfer.setData("application/x-sea-run-course", id);
        event.dataTransfer.effectAllowed = "move";
      };
      grip.ondragend = finishRunDrag;
      row.ondragover = event => {
        if (!runDragId || runDragId === id) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        row.classList.add("run-drop-target");
      };
      row.ondragleave = event => {
        if (!row.contains(event.relatedTarget)) row.classList.remove("run-drop-target");
      };
      row.ondrop = event => {
        if (!runDragId) return;
        event.preventDefault();
        const source = runDragId;
        finishRunDrag();
        moveRunPriority(source, index);
      };
      actions.append(grip);
    }
    for (const [offset, name, icon] of [[-1, "上移", "↑"], [1, "下移", "↓"]]) {
      const button = createButton(icon, () => moveRunPriority(id, index + offset));
      button.setAttribute("aria-label", name + title.textContent);
      button.title = name;
      button.dataset.runFocus = name;
      button.disabled = index + offset < 0 || index + offset >= total;
      actions.append(button);
    }
    const remove = createButton("移除", () => changeRunCourse(id, false));
    remove.setAttribute("aria-label", "移除" + title.textContent);
    remove.dataset.runFocus = "remove";
    actions.append(remove);
    head.append(actions);
  }
  row.append(head);
  if (!expanded) return row;
  const list = document.createElement("div");
  list.className = "run-lectures";
  if (runLectureErrors.has(id)) {
    const retry = createButton("重试", () => loadRunLectures(id, true));
    retry.dataset.runFocus = "retry";
    list.append(runLectureErrors.get(id), retry);
  } else if (!lectures.length) {
    list.textContent = rerunLectureCache.has(id) ? "暂无课次" : "正在读取课次…";
  }
  for (const lecture of lectures) {
    const sid = String(lecture.sub_id);
    const name = document.createElement("label");
    const choice = document.createElement("input");
    choice.type = "checkbox";
    choice.dataset.runFocus = "lecture:" + sid;
    choice.disabled = !Number(lecture.transcript_available) || checked;
    choice.checked = Boolean(Number(lecture.transcript_available)) && (checked || rerunSelectedSubIds.has(sid));
    choice.onchange = () => {
      if (choice.checked) {
        rerunSelectedSubIds.add(sid);
        setRunUndo();
      } else {
        rerunSelectedSubIds.delete(sid);
        setRunUndo("已移除课次", () => rerunSelectedSubIds.add(sid));
      }
      renderRerunView();
    };
    const caption = document.createElement("span");
    caption.textContent = lectureDisplayName(lecture);
    name.append(choice, caption);
    if (!Number(lecture.transcript_available)) {
      const hint = document.createElement("small");
      hint.className = "run-caption";
      hint.textContent = "无可用转录";
      name.append(hint);
    }
    list.append(name);
  }
  row.append(list);
  return row;
}

function finishRunDrag() {
  if (!runDragId) return;
  runDragId = null;
  document.querySelectorAll(".run-drop-target").forEach(row => row.classList.remove("run-drop-target"));
  renderRerunView();
}

function focusRunCourse(id) {
  runCourseNodes.get(id)?.node.querySelector("input")?.focus();
}

// Insert or move only rows whose identity or position has changed.
function reconcileRunRows(root, rows) {
  const wanted = new Set(rows);
  for (const child of [...root.children]) if (!wanted.has(child)) child.remove();
  let cursor = root.firstElementChild;
  for (const row of rows) {
    if (row === cursor) cursor = cursor.nextElementSibling;
    else root.insertBefore(row, cursor);
  }
}

function runEmpty(text) {
  const empty = document.createElement("p");
  empty.className = "run-empty";
  empty.textContent = text;
  return empty;
}

function renderRerunView() {
  updateRunControls();
  if ($("#run-custom").hidden || runDragId) return;
  const root = $("#rerun-course-list");
  const scroll = root.scrollTop;
  const focus = root.contains(document.activeElement) ? document.activeElement : null;
  const focusId = focus?.closest("[data-course-id]")?.dataset.courseId;
  const courses = runCourses();
  const selected = selectedRunCourseIds(courses);
  const ranks = new Map(selected.map((id, index) => [id, index]));
  const query = $("#run-course-query").value.trim().toLowerCase();
  const visible = courses.filter(course => {
    const id = String(course.course_id);
    return (!runSelectedOnly || ranks.has(id)) && `${course.title || ""} ${id}`.toLowerCase().includes(query);
  });
  const rows = visible.map(course => {
    const id = String(course.course_id);
    const rank = ranks.get(id);
    const lectures = rerunLectureCache.get(id) || [];
    const expanded = runKind === "rerun" && rerunOpenCourseIds.has(id);
    const signature = JSON.stringify([
      course, runKind, rerunSelectedCourseIds.has(id), runSelectedOnly, expanded,
      runSelectedOnly ? rank : undefined, runSelectedOnly ? selected.length : undefined,
      lectures.filter(row => rerunSelectedSubIds.has(String(row.sub_id))).map(row => row.sub_id),
      expanded && rerunLectureCache.has(id) ? lectures.map(lecture =>
        [lecture.sub_id, lectureDisplayName(lecture), lecture.transcript_available]) : undefined,
      expanded ? runLectureErrors.get(id) : undefined,
    ]);
    let entry = runCourseNodes.get(id);
    if (entry?.signature !== signature) {
      entry = {signature, node: makeRunCourse(course, ranks.has(id), rank, selected.length)};
      runCourseNodes.set(id, entry);
    }
    return entry.node;
  });
  if (!rows.length) rows.push(runEmpty(query ? "没有匹配的课程" : runSelectedOnly ? "尚未选择课程或课次" : "暂无课程"));
  const liveIds = new Set(courses.map(course => String(course.course_id)));
  for (const id of runCourseNodes.keys()) if (!liveIds.has(id)) runCourseNodes.delete(id);
  reconcileRunRows(root, rows);
  root.scrollTop = scroll;
  if (focus && document.activeElement !== focus) {
    const row = runCourseNodes.get(focusId)?.node;
    const replacement = row?.isConnected && [...row.querySelectorAll("[data-run-focus]")]
      .find(control => control.dataset.runFocus === focus.dataset.runFocus && !control.disabled);
    (replacement || (row?.isConnected && row.querySelector("input")) ||
      $("#run-undo button") || $("#run-course-query")).focus({preventScroll: true});
  }
}

function updateRunControls() {
  const target = $("#run-target").value;
  const localUnavailable = isPages && target === "local";
  const courses = rerunSelectedCourseIds.size;
  const subs = rerunSelectedSubIds.size;
  const count = [courses && `${courses} 门课程`, subs && `${subs} 节课次`].filter(Boolean).join(" · ");
  if ($("#run-selection-count").textContent !== (count || "未选择")) {
    $("#run-selection-count").textContent = count || "未选择";
  }
  $("#run-official-field").hidden = runKind !== "process";
  $("#run-key-field").hidden = isPages || target !== "local";
  $("#run-local-link").classList.toggle("hidden", !localUnavailable);
  $("#run-target").disabled = Boolean(runSubmitting);
  const update = $("#run-button");
  update.disabled = Boolean(runSubmitting) || localUnavailable;
  update.textContent = runSubmitting === "update" ? "正在提交…" : "更新订阅课程";
  update.setAttribute("aria-busy", String(runSubmitting === "update"));
  const submit = $("#rerun-page-submit");
  submit.disabled = Boolean(runSubmitting) || localUnavailable || !(courses || runKind === "rerun" && subs);
  submit.textContent = runSubmitting === "draft" ? "正在提交…" : "开始运行";
  submit.setAttribute("aria-busy", String(runSubmitting === "draft"));
  $("#run-clear-selection").disabled = !(courses || subs);
}

function runFeedback(area, text, action) {
  const root = $(`#run-${area}-feedback`);
  root.replaceChildren();
  if (text) root.append(text);
  if (action) root.append(createButton(action.label, action.run));
}

function modelSettingsAction() {
  return {label: "模型与 API", run: () => $("#model-button").click()};
}

function runOrder(value) {
  return ["api", "oldest", "newest"].includes(value) ? value : "api";
}

function loadRunView() {
  if (!statusState?.configured) {
    runFeedback("update", "请先连接课程资料", {label: "连接", run: () => $("#configure-button").click()});
    return Promise.resolve();
  }
  if (runViewRequest) return runViewRequest;
  const epoch = runViewEpoch;
  if (!runPreferencesLoaded) {
    let target;
    try { target = localStorage.getItem(runTargetKey()); } catch (_) {}
    $("#run-target").value = target === "local" ? "local" : "github";
  }
  updateRunControls();
  const reads = [
    api("/api/local/subscriptions").then(state => {
      if (epoch === runViewEpoch) applySubscriptionState(state);
    }),
    api("/api/local/run-preferences").then(preferences => {
      if (epoch !== runViewEpoch || runPreferencesLoaded) return;
      runPriorityIds = [...new Set([...(preferences.course_ids || []).map(String), ...runPriorityIds])];
      $("#run-lecture-order").value = runOrder(preferences.lecture_order);
      runPreferencesLoaded = true;
    }),
    loadGenerationOrder("#run-model-order", true).catch(error => {
      if (epoch === runViewEpoch) $("#run-model-order").textContent = error.message;
    }),
    refreshRunHistory(),
  ];
  runViewRequest = Promise.allSettled(reads).then(results => {
    if (epoch !== runViewEpoch) return;
    runViewRequest = null;
    if (results[0].status === "rejected") {
      runFeedback("draft", "暂时无法读取订阅课程", {label: "重试", run: loadRunView});
    }
    renderRerunView();
  });
  return runViewRequest;
}

async function runSubscriptionPayload() {
  const [state, preferences] = await Promise.all([
    api("/api/local/subscriptions"),
    api("/api/local/run-preferences"),
  ]);
  const excluded = new Set((state.paused_course_ids || []).map(String));
  for (const course of state.courses || []) {
    if (course.auto_check_stopped) excluded.add(String(course.course_id));
  }
  const eligible = new Set((state.course_ids || []).map(String).filter(id => !excluded.has(id)));
  const ids = [...new Set([...(preferences.course_ids || []).map(String), ...eligible])]
    .filter(id => eligible.has(id));
  return {kind: "process", course_ids: ids, sub_ids: [], priority_course_ids: ids,
    lecture_order: runOrder(preferences.lecture_order), use_official_transcript: false};
}

function runDraftPayload(target) {
  const priority = selectedRunCourseIds();
  const payload = {kind: runKind,
    course_ids: priority.filter(id => rerunSelectedCourseIds.has(id)),
    sub_ids: runKind === "rerun" ? [...rerunSelectedSubIds] : [],
    priority_course_ids: priority,
    lecture_order: $("#run-lecture-order").value,
    use_official_transcript: runKind === "process" && $("#single-run-official").checked};
  if (target === "local") payload.api_key = $("#run-api-key").value;
  return payload;
}

async function submitUnifiedRun(area) {
  const target = $("#run-target").value;
  if (runSubmitting || isPages && target === "local") return;
  if (!statusState?.configured) {
    runFeedback(area, "请先连接课程资料", {label: "连接", run: () => $("#configure-button").click()});
    return;
  }
  const epoch = runViewEpoch;
  const trigger = $(area === "update" ? "#run-button" : "#rerun-page-submit");
  const hadFocus = document.activeElement === trigger;
  runSubmitting = area;
  runFeedback(area, "");
  updateRunControls();
  try {
    const payload = area === "update" ? await runSubscriptionPayload() : runDraftPayload(target);
    if (epoch !== runViewEpoch) return;
    if (!payload.course_ids.length && !payload.sub_ids.length) {
      const subscription = area === "update";
      runFeedback(area, subscription ? "没有可更新的订阅课程" : "请选择课程或课次",
        subscription ? {label: "查看订阅", run: () => $('.nav-button[data-view="subscriptions"]').click()} : null);
      return;
    }
    if (target === "local") {
      const capabilities = await api("/api/local/run-capabilities");
      if (epoch !== runViewEpoch) return;
      if (!capabilities.summary_ready || payload.kind === "process" && !capabilities.process_ready) {
        const missing = [...(capabilities.missing || [])];
        if (payload.kind === "process" && capabilities.models_ready === false) missing.push("ASR 权重");
        runFeedback(area, missing.length ? `本地环境缺少 ${missing.join("、")}` : "本地运行环境未就绪",
          {label: "改用 GitHub Actions", run: () => setRunTarget("github")});
        return;
      }
    }
    if (epoch !== runViewEpoch) return;
    const started = Date.now();
    const subscription = area === "update" && target === "github";
    if (subscription && pendingCloudRuns.some(row => row.kind === "subscription" &&
        started - Date.parse(row.created_at) < 120000)) {
      runFeedback(area, "已提交订阅检查，正在等待 GitHub 返回记录。");
      return;
    }
    const request = subscription ? {target, kind: "subscription"} : {target, ...payload};
    const result = await api("/api/local/runs", {method: "POST", body: JSON.stringify(request)});
    if (epoch !== runViewEpoch) return;
    if (result.existing_run_id) {
      runFeedback(area, "已有订阅检查在运行或排队，本次没有重复提交。");
    } else if (target === "github") {
      pendingCloudRuns.push({id: String(started), created_at: new Date(started).toISOString(),
        kind: request.kind, known: new Set(cloudRunRows.map(row => String(row.id)))});
    } else if (result.job) {
      localRunRows = [result.job, ...localRunRows.filter(row => row.id !== result.job.id)];
      if (area === "draft") $("#run-api-key").value = "";
    }
    renderRunHistory();
    lastCloudCheck = 0;
    if (area === "draft") {
      setRunCustomOpen(false);
      $("#run-custom-toggle").focus({preventScroll: true});
    }
    if (activeView === "run") $("#run-history-title").scrollIntoView({block: "nearest"});
    // Submission has already succeeded. History reports refresh errors independently.
    void refreshRunHistory();
  } catch (error) {
    if (epoch !== runViewEpoch) return;
    const needsModel = /模型与 API|API Key|GitHub Key|启用模型/.test(error.message);
    const isBusy = /已有本地任务/.test(error.message);
    runFeedback(area, error.message, needsModel ? modelSettingsAction() : isBusy
      ? {label: "查看任务", run: () => $("#run-history-title").scrollIntoView({block: "nearest"})} : null);
  } finally {
    if (epoch === runViewEpoch) {
      runSubmitting = "";
      updateRunControls();
      if (activeView === "run" && hadFocus && document.activeElement === document.body && !trigger.closest("[hidden]")) {
        trigger.focus({preventScroll: true});
      }
    }
  }
}

function setRunTarget(target) {
  $("#run-target").value = target;
  try { localStorage.setItem(runTargetKey(), target); } catch (_) {}
  runFeedback("update", "");
  runFeedback("draft", "");
  updateRunControls();
}

const localRunStatusLabels = {completed: "已完成", failed: "部分失败或未完成", cancelled: "已停止"};

function taskElement(tag, className) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  return element;
}

function setTaskText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function buildRunTask(source, id) {
  const node = taskElement("article", "run-task");
  node.dataset.taskKey = `${source}:${id}`;
  const head = taskElement("div", "run-task-head");
  const title = taskElement(source === "cloud" ? "a" : "strong", "run-task-name");
  if (source === "cloud") {
    title.target = "_blank";
    title.rel = "noreferrer";
  }
  const meta = taskElement("div", "run-task-meta run-caption");
  const origin = taskElement("span");
  origin.textContent = source === "local" ? "本地" : "GitHub Actions";
  const time = taskElement("time");
  meta.append(origin, time);
  const status = taskElement("span", "run-task-state");
  head.append(title, meta, status);
  const activity = taskElement("div", "run-task-progress");
  const progress = taskElement("progress");
  progress.setAttribute("aria-label", "本地任务进度");
  const current = taskElement("div", "run-caption");
  activity.append(progress, current);
  const footer = taskElement("div", "run-task-footer");
  const details = taskElement("details");
  const summary = taskElement("summary");
  summary.textContent = source === "local" ? "运行日志" : "查看详情";
  const log = taskElement(source === "local" ? "pre" : "p");
  details.append(summary, log);
  const stop = createButton("停止本地任务", () => stopLocalRun(id, stop));
  footer.append(details, stop);
  node.append(head, activity, footer);
  return {node, title, time, status, activity, progress, current, details, log, stop, footer};
}

async function stopLocalRun(id, button) {
  const epoch = runViewEpoch;
  button.disabled = true;
  try {
    const result = await api(`/api/local/runs/${encodeURIComponent(id)}/cancel`, {method: "POST", body: "{}"});
    if (epoch !== runViewEpoch) return;
    if (result.id === id) {
      localRunRows = localRunRows.map(row => row.id === id ? result : row);
      renderRunHistory();
    }
    if ($("#run-history-feedback").dataset.refreshError !== "true") runFeedback("history", "");
    await runHistoryRequests.get("local");
    if (epoch === runViewEpoch) await refreshRunHistory(["local"]);
  } catch (error) {
    if (epoch === runViewEpoch) {
      runFeedback("history", error.message, {label: "重试停止", run: () => stopLocalRun(id, button)});
    }
  } finally {
    button.disabled = false;
  }
}

function runTime(value) {
  if (!Number.isFinite(Date.parse(value))) return "";
  return new Date(value).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function renderRunLibraryStatus() {
  const db = statusState?.database, parts = [];
  if (db?.latest_note_at) parts.push(`资料库最新课程笔记 ${runTime(db.latest_note_at)}`);
  if (statusState?.update?.state === "failed") parts.push("同步失败，显示上次资料，稍后自动重试");
  else if (statusState?.update?.state === "checking") parts.push("正在同步资料");
  else if (statusState?.update?.last_checked_at) parts.push(`上次检查 ${runTime(statusState.update.last_checked_at)}`);
  setTaskText($("#run-library-status"), parts.join(" · "));
  if (activeView === "run" && cloudRunRows.length) renderRunHistory();
}

function updateRunTask(task, source, row) {
  const local = source === "local", pending = source === "submitted";
  const status = pending ? "submitted" : row.conclusion || row.status;
  const name = source === "cloud" ? row.name || "GitHub Actions" : runKindLabels[row.kind] || "运行任务";
  setTaskText(task.title, name);
  if (source === "cloud" && task.title.getAttribute("href") !== row.html_url) task.title.href = row.html_url;
  task.time.dateTime = row.created_at || "";
  const timestamp = Date.parse(row.created_at);
  task.time.hidden = !Number.isFinite(timestamp);
  if (Number.isFinite(timestamp)) {
    setTaskText(task.time, runTime(row.created_at));
  }
  const label = (local ? localRunStatusLabels[status] : null) || RUN_STATUS_LABELS[status] || status;
  setTaskText(task.status, pending ? "已提交" : label);
  task.status.className = `run-task-state status-${status}`;
  task.activity.hidden = !local || !activeRunStatuses.has(status);
  const check = statusState?.database?.subscription_check;
  if (source === "cloud" && row.name === "iCourse Check") {
    const waiting = status === "pending" && cloudRunRows.some(other =>
      other.name === row.name && other.status === "in_progress" && !other.conclusion);
    if (waiting) setTaskText(task.status, "等待上一批结束");
    if (String(check?.run_id) === String(row.id)) {
      task.activity.hidden = false;
      task.progress.setAttribute("aria-label", "本轮已处理课次");
      const done = check.completed + check.failed;
      task.progress.max = Math.max(1, done + check.remaining);
      task.progress.value = done;
      const parts = [`第 ${check.round} 轮`, `生成 ${check.completed} 篇`];
      if (check.waiting) parts.push(`${check.waiting} 节等材料`);
      if (check.failed > check.waiting) parts.push(`${check.failed - check.waiting} 节待重试`);
      parts.push(`队列剩余 ${check.remaining} 节`, `进度保存于 ${runTime(check.updated_at)}`);
      if (check.final && check.remaining && !check.resume) parts.push("留待下次检查");
      setTaskText(task.current, parts.join(" · "));
    }
  }
  if (local) {
    const finished = row.completed || 0, failed = row.failed || 0;
    task.progress.max = row.total || 1;
    if (row.total) task.progress.value = finished + failed;
    else task.progress.removeAttribute("value");
    const counts = `${finished}/${row.total || "—"} 篇已生成${failed ? ` · ${failed} 节失败` : ""}`;
    setTaskText(task.current, [counts, row.current].filter(Boolean).join(" · "));
  }
  const errors = ["action_required", "failure", "timed_out", "startup_failure"];
  task.details.hidden = !local && !errors.includes(status);
  task.stop.hidden = !local || !activeRunStatuses.has(status);
  task.footer.hidden = task.details.hidden && task.stop.hidden;
  if (local) setTaskText(task.log, (row.logs || []).join("\n") || "暂无日志");
  else if (errors.includes(status)) setTaskText(task.log, "打开此运行记录，在 GitHub 查看原因。");
}

function renderRunHistory() {
  const root = $("#run-history-list");
  const focus = root.contains(document.activeElement) ? document.activeElement : null;
  const history = [
    ...localRunRows.map(row => ({source: "local", row})),
    ...cloudRunRows.map(row => ({source: "cloud", row})),
    ...pendingCloudRuns.map(row => ({source: "submitted", row})),
  ];
  const isActive = ({source, row}) => source === "submitted" || activeRunStatuses.has(row.status) && !row.conclusion;
  history.sort((a, b) => Number(isActive(b)) - Number(isActive(a)) ||
    (Date.parse(b.row.created_at) || 0) - (Date.parse(a.row.created_at) || 0));
  const ids = new Set();
  const rows = history.map(({source, row}) => {
    const key = `${source}:${row.id}`;
    ids.add(key);
    if (!runTaskNodes.has(key)) runTaskNodes.set(key, buildRunTask(source, row.id));
    const task = runTaskNodes.get(key);
    updateRunTask(task, source, row);
    return task.node;
  });
  for (const key of runTaskNodes.keys()) if (!ids.has(key)) runTaskNodes.delete(key);
  if (!rows.length) rows.push(runEmpty(runHistoryRequests.size ? "正在读取任务…" :
    runHistoryErrors.size ? "暂无可显示的任务记录" : "暂无任务记录"));
  reconcileRunRows(root, rows);
  if (focus && (document.activeElement !== focus || focus.closest("[hidden]"))) {
    const restore = focus.isConnected && !focus.closest("[hidden]") ? focus :
      focus.closest(".run-task")?.querySelector("details:not([hidden]) summary");
    (restore?.isConnected ? restore : $("#refresh-runs-button")).focus({preventScroll: true});
  }
}

function reconcileSubmittedRuns() {
  // The dispatch endpoint returns no run ID. Match only an unambiguous new
  // workflow of the requested kind. Scheduled checks keep their own rows.
  const cutoff = Date.now() - 120000;
  const claimed = new Set();
  pendingCloudRuns = pendingCloudRuns.filter(pending => {
    const started = Date.parse(pending.created_at);
    const candidates = cloudRunRows.filter(row => {
      const id = String(row.id), time = Date.parse(row.created_at);
      const expected = pending.kind === "subscription" ? "iCourse Check" : "Single Run";
      return !pending.known.has(id) && !claimed.has(id) && row.name === expected &&
        row.event === "workflow_dispatch" && time >= Math.floor(started / 1000) * 1000 && time <= started + 120000;
    });
    if (candidates.length === 1) {
      claimed.add(String(candidates[0].id));
      return false;
    }
    return started >= cutoff;
  });
  for (const pending of pendingCloudRuns) for (const id of claimed) pending.known.add(id);
}

function refreshRunSource(source) {
  if (runHistoryRequests.has(source)) return runHistoryRequests.get(source);
  const epoch = runViewEpoch;
  const local = source === "local";
  const existingJobs = new Set(localRunRows.map(row => row.id));
  const request = (async () => {
    try {
      const result = await api(local ? "/api/local/runs" : "/api/local/workflows");
      if (epoch !== runViewEpoch) return;
      if (local) {
        const jobs = result.jobs || [];
        const returned = new Set(jobs.map(row => row.id));
        // A request already in flight can predate a newly submitted job.
        localRunRows = [...localRunRows.filter(row => !existingJobs.has(row.id) && !returned.has(row.id)), ...jobs];
      } else {
        cloudRunRows = result;
        reconcileSubmittedRuns();
      }
      runHistoryErrors.delete(source);
    } catch (error) {
      if (epoch === runViewEpoch) runHistoryErrors.set(source, error.message);
    } finally {
      if (epoch === runViewEpoch) {
        runHistoryRequests.delete(source);
        if (activeView === "run") renderRunHistory();
      }
    }
  })();
  runHistoryRequests.set(source, request);
  return request;
}

async function refreshRunHistory(sources = isPages ? ["cloud"] : ["local", "cloud"]) {
  const epoch = runViewEpoch;
  const button = $("#refresh-runs-button");
  const requests = sources.map(refreshRunSource);
  button.setAttribute("aria-busy", "true");
  if (!runTaskNodes.size) renderRunHistory();
  await Promise.all(requests);
  if (epoch !== runViewEpoch) return;
  if (!runHistoryRequests.size) button.removeAttribute("aria-busy");
  const failed = [...runHistoryErrors.keys()];
  const feedback = $("#run-history-feedback");
  if (failed.length) {
    const names = failed.map(source => source === "local" ? "本地" : "GitHub Actions");
    const label = `无法刷新 ${names.join("与")}记录`;
    if (!feedback.textContent.startsWith(label)) {
      runFeedback("history", label, {label: "重试", run: () => refreshRunHistory(failed)});
    }
  } else if (feedback.dataset.refreshError === "true") {
    if (feedback.contains(document.activeElement)) button.focus({preventScroll: true});
    runFeedback("history", "");
  }
  feedback.dataset.refreshError = String(Boolean(failed.length));
}

async function pollRunUpdates(force = false) {
  if (!statusState?.configured || statusState.unlock_percent != null || liveRefreshBusy || document.hidden && !force) return;
  liveRefreshBusy = true;
  try {
    const checkCloud = Date.now() - lastCloudCheck >= 15000 || force;
    const sources = isPages ? [] : ["local"];
    if (checkCloud && activeView === "run") sources.push("cloud");
    if (sources.length) await refreshRunHistory(sources);
    await refreshStatus();
    if (checkCloud) {
      lastCloudCheck = Date.now();
      try { await api("/api/local/sync", {method: "POST", body: "{}"}); }
      finally { await refreshStatus(); }
    }
  } catch (_) {
    // The next poll retries note synchronization. Task reads report separately.
  } finally { liveRefreshBusy = false; }
}

$("#run-custom-toggle").onclick = () => setRunCustomOpen($("#run-custom").hidden);
$("#run-target").onchange = () => setRunTarget($("#run-target").value);
$("#run-kind").onchange = () => setRunKind($("#run-kind").value);
$("#run-filter-all").onclick = () => setRunFilter(false);
$("#run-filter-selected").onclick = () => setRunFilter(true);
$("#run-course-query").oninput = renderRerunView;
$("#run-clear-selection").onclick = clearRunSelection;
$("#run-button").onclick = () => submitUnifiedRun("update");
$("#rerun-page-submit").onclick = () => submitUnifiedRun("draft");
$("#refresh-runs-button").onclick = () => {
  if (!statusState?.configured) return loadRunView();
  void refreshRunHistory();
  void pollRunUpdates(true);
};

$("#run-add-ids").onsubmit = event => {
  event.preventDefault();
  const field = $("#single-run-ids");
  const ids = [...new Set(field.value.split(/[,，\s]+/).filter(Boolean))];
  if (!ids.length || ids.some(id => id.length > 100)) {
    runFeedback("draft", "请输入有效的课程 ID");
    return;
  }
  const known = new Set(runCourses().map(row => String(row.course_id)));
  for (const id of ids) {
    if (!known.has(id)) runManualCourses.set(id, {course_id: id, title: `课程 ${id}`});
    rerunSelectedCourseIds.add(id);
    for (const lecture of rerunLectureCache.get(id) || []) rerunSelectedSubIds.delete(String(lecture.sub_id));
  }
  field.value = "";
  runFeedback("draft", "");
  setRunUndo();
  $("#run-course-query").value = "";
  setRunFilter(true);
  focusRunCourse(ids[0]);
};

$("#run-save-priority").onclick = async () => {
  const button = $("#run-save-priority");
  const status = $("#run-priority-status");
  const epoch = runViewEpoch;
  button.disabled = true;
  status.textContent = "正在保存…";
  const selected = selectedRunCourseIds();
  const order = $("#run-lecture-order").value;
  try {
    const state = await api("/api/local/subscriptions");
    if (epoch !== runViewEpoch) return;
    const ids = (state.course_ids || []).map(String);
    const subscribed = new Set(ids);
    const ordered = selected.filter(id => subscribed.has(id));
    const picked = new Set(ordered);
    let index = 0;
    const saved = await api("/api/local/run-preferences", {method: "PUT", body: JSON.stringify({
      course_ids: ids.map(id => picked.has(id) ? ordered[index++] : id), lecture_order: order,
    })});
    if (epoch !== runViewEpoch) return;
    subscribedCourseIds = saved.course_ids;
    status.textContent = "已保存";
  } catch (error) {
    if (epoch === runViewEpoch) status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};

setInterval(pollRunUpdates, 3000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollRunUpdates(true);
});
if (location.hash === "#run") {
  showView("run");
  const openRun = () => {
    if (statusState?.configured) loadRunView();
    else if (activeView === "run") setTimeout(openRun, 1000);
  };
  openRun();
}
