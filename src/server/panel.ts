/**
 * Self-contained Human-in-the-Loop Web Control Panel.
 * Follows DeepSeek Super-agent's UI philosophy:
 * "A panel that shows only what needs a person. It lists first what waits for
 * a person. A healthy state takes no space."
 */
export function renderPanelHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Super-agent Control Panel</title>
  <style>
    :root {
      --bg: #0c0f14;
      --surface: #131822;
      --surface-2: #19202d;
      --border: #253044;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --accent: #4f8cff;
      --accent-soft: rgba(79, 140, 255, 0.14);
      --green: #22c55e;
      --green-soft: rgba(34, 197, 94, 0.14);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.15);
      --red: #ef4444;
      --red-soft: rgba(239, 68, 68, 0.15);
      --purple: #a855f7;
      --purple-soft: rgba(168, 85, 247, 0.14);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      font-size: 14px;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(12, 15, 20, 0.92);
      backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
      padding: 12px 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 16px;
      letter-spacing: -0.01em;
    }
    .brand .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 10px var(--green);
    }
    .brand .dot.paused { background: var(--amber); box-shadow: 0 0 10px var(--amber); }
    .brand .dot.error { background: var(--red); box-shadow: 0 0 10px var(--red); }
    .header-meta {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .pill.accent { background: var(--accent-soft); border-color: rgba(79,140,255,0.4); color: #9ec0ff; }
    .pill.green { background: var(--green-soft); border-color: rgba(34,197,94,0.4); color: #86efac; }
    .pill.amber { background: var(--amber-soft); border-color: rgba(245,158,11,0.4); color: #fcd34d; }
    .pill.red { background: var(--red-soft); border-color: rgba(239,68,68,0.4); color: #fca5a5; }
    .pill.purple { background: var(--purple-soft); border-color: rgba(168,85,247,0.4); color: #d8b4fe; }
    nav {
      display: flex;
      gap: 4px;
      padding: 10px 24px 0;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      overflow-x: auto;
    }
    nav button {
      background: transparent;
      border: none;
      color: var(--muted);
      padding: 10px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      border-bottom: 2px solid transparent;
      white-space: nowrap;
    }
    nav button:hover { color: var(--text); }
    nav button.active {
      color: var(--text);
      border-bottom-color: var(--accent);
    }
    main {
      max-width: 1280px;
      margin: 0 auto;
      padding: 20px 24px 60px;
    }
    .btn {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    .btn:hover { background: #232d40; border-color: #3a4a68; }
    .btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    .btn.primary:hover { background: #3b7cf5; }
    .btn.danger { background: var(--red-soft); border-color: rgba(239,68,68,0.45); color: #fca5a5; }
    .btn.danger:hover { background: rgba(239,68,68,0.28); }
    .btn.success { background: var(--green-soft); border-color: rgba(34,197,94,0.45); color: #86efac; }
    .btn.amber { background: var(--amber-soft); border-color: rgba(245,158,11,0.45); color: #fcd34d; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .card h2, .card h3 {
      margin: 0 0 10px;
      font-size: 15px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .calm-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      border-radius: 10px;
      background: var(--green-soft);
      border: 1px solid rgba(34, 197, 94, 0.3);
      color: #bbf7d0;
      margin-bottom: 16px;
      font-size: 13px;
    }
    .attention-box {
      border-left: 3px solid var(--amber);
      background: linear-gradient(90deg, rgba(245,158,11,0.08), transparent 45%), var(--surface);
    }
    .problem-box {
      border-left: 3px solid var(--red);
      background: linear-gradient(90deg, rgba(239,68,68,0.09), transparent 45%), var(--surface);
    }
    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
      gap: 16px;
    }
    .grid-4 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 12px;
      margin-bottom: 16px;
    }
    .stat {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .stat .label { color: var(--muted); font-size: 12px; }
    .stat .val { font-size: 24px; font-weight: 700; margin-top: 2px; }
    .item {
      border: 1px solid var(--border);
      background: var(--surface-2);
      border-radius: 10px;
      padding: 12px 14px;
      margin-bottom: 10px;
    }
    .item-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 6px;
    }
    .mono { font-family: var(--mono); font-size: 12px; }
    .muted { color: var(--muted); }
    .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    input, textarea, select {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 13px;
      font-family: inherit;
    }
    textarea { width: 100%; min-height: 70px; resize: vertical; }
    .log-list {
      max-height: 360px;
      overflow-y: auto;
      font-family: var(--mono);
      font-size: 12px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
    }
    .log-row {
      padding: 4px 0;
      border-bottom: 1px solid rgba(37,48,68,0.45);
      display: flex;
      gap: 8px;
    }
    .log-row:last-child { border-bottom: none; }
    .badge {
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    .b-domain { background: var(--accent-soft); color: #9ec0ff; }
    .b-router { background: var(--purple-soft); color: #d8b4fe; }
    .b-worker { background: var(--green-soft); color: #86efac; }
    .b-watchdog { background: var(--amber-soft); color: #fcd34d; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-weight: 600; font-size: 12px; }
    .hidden { display: none; }
    .scenario-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
      gap: 10px;
    }
    .scenario-btn {
      text-align: left;
      padding: 12px;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
      cursor: pointer;
    }
    .scenario-btn:hover { border-color: var(--accent); background: #1e293b; }
    .scenario-btn strong { display: block; margin-bottom: 4px; font-size: 13px; }
    .scenario-btn span { color: var(--muted); font-size: 12px; }
    .toast {
      position: fixed;
      bottom: 18px;
      right: 18px;
      background: #1e293b;
      border: 1px solid var(--accent);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 10px;
      font-size: 13px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.45);
      opacity: 0;
      transform: translateY(10px);
      transition: all 0.2s;
      pointer-events: none;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span id="statusDot" class="dot"></span>
      <span>Super-agent</span>
      <span class="muted" style="font-weight:400;font-size:13px;">Router / Worker Autonomous Runtime</span>
    </div>
    <div class="header-meta">
      <span id="providerPill" class="pill accent">LLM: ...</span>
      <span id="modePill" class="pill purple">Mode: ...</span>
      <span id="slotsPill" class="pill">Slots: 0/3</span>
      <button id="pauseBtn" class="btn amber" onclick="togglePause()">Pause</button>
      <button class="btn" onclick="pokeWatchdog()">Run Pass</button>
    </div>
  </header>

  <nav id="tabs">
    <button class="active" data-tab="overview">Overview &amp; Attention</button>
    <button data-tab="tickets">Tickets &amp; Workers</button>
    <button data-tab="policy">Policy &amp; Admission</button>
    <button data-tab="simulator">Simulator &amp; Channels</button>
    <button data-tab="watchdog">Watchdog &amp; State</button>
  </nav>

  <main>
    <!-- OVERVIEW TAB -->
    <section id="tab-overview">
      <div id="attentionSection"></div>

      <div class="grid-4" id="kpiGrid"></div>

      <div class="grid-2">
        <div class="card">
          <h2>
            <span>Observe Mode ("Would Accept")</span>
            <span class="muted mono" id="observeCount">0</span>
          </h2>
          <p class="muted" style="margin-top:0;font-size:12px;">
            In <code>observe</code> mode, proactive candidates are evaluated without taking action. Review them before switching to <code>auto</code>.
          </p>
          <div id="observeList"></div>
        </div>

        <div class="card">
          <h2>
            <span>Async Background Jobs &amp; Worker Slots</span>
            <span class="muted mono" id="jobsSummary">0 active</span>
          </h2>
          <div id="jobsList"></div>
        </div>
      </div>

      <div class="card">
        <h2>
          <span>Live Event Stream (Router · Workers · Domain · Watchdog)</span>
          <span class="pill green" id="sseStatus">SSE Live</span>
        </h2>
        <div class="log-list" id="liveLog"></div>
      </div>
    </section>

    <!-- TICKETS TAB -->
    <section id="tab-tickets" class="hidden">
      <div class="card">
        <h2><span>All Tickets</span><span class="muted mono" id="ticketsCount">0</span></h2>
        <div id="ticketsList"></div>
      </div>
    </section>

    <!-- POLICY TAB -->
    <section id="tab-policy" class="hidden">
      <div class="card">
        <h2>
          <span>Authorization Policy</span>
          <span class="mono muted" id="policyVersionLabel">v-...</span>
        </h2>
        <div class="row" style="margin-bottom:14px;">
          <label class="muted">Accept Mode:</label>
          <select id="acceptModeSelect">
            <option value="off">off (explicit requests only)</option>
            <option value="observe">observe (evaluate proactive, record "would accept")</option>
            <option value="auto">auto (execute matching proactive rules)</option>
          </select>
          <label class="muted" style="margin-left:12px;">Eval Timeout (ms):</label>
          <input id="evalTimeoutInput" type="number" style="width:110px;" />
          <button class="btn primary" onclick="savePolicy()">Save Policy</button>
        </div>

        <h3>Proactive Rules</h3>
        <div id="rulesEditor"></div>

        <h3 style="margin-top:16px;">Source Allowed Lists &amp; Admission Matrix</h3>
        <div id="sourcesPolicyView"></div>
      </div>
    </section>

    <!-- SIMULATOR TAB -->
    <section id="tab-simulator" class="hidden">
      <div class="card">
        <h2><span>One-Click Architecture Scenarios</span></h2>
        <p class="muted" style="margin-top:0;font-size:12px;">
          Fire live events through the real Engine, Router, Workers, Async Tool Runner, Outbox, and Watchdog.
        </p>
        <div class="scenario-grid">
          <button class="scenario-btn" onclick="runScenario('explicit_task')">
            <strong>1. Explicit Request</strong>
            <span>@super-agent from allowed sender &rarr; Router accepts &rarr; isolated Worker writes &amp; verifies artifact.</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('pr_review')">
            <strong>2. Pull Request Lifecycle</strong>
            <span>Opens a PR ticket &rarr; enters <code>person/review</code> awaiting merge/close.</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('attention_question')">
            <strong>3. Structured Attention Question</strong>
            <span>Ambiguous requirement &rarr; Worker asks 1 concrete question &rarr; surfaces in Attention queue.</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('async_background_job')">
            <strong>4. Async Background Shell Job</strong>
            <span>Slow command auto-demotes to background job &rarr; yields turn &rarr; wakes Worker on completion.</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('proactive_ci_failure')">
            <strong>5. Proactive GitHub CI Failure</strong>
            <span>Unmentioned CI webhook &rarr; Gate infers &rarr; Observe records "would accept" (Auto executes!).</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('proactive_bug_chat')">
            <strong>6. Proactive Bug in Team Chat</strong>
            <span>Unmentioned bug report &rarr; Router runs rule Assessment against enabled Policy rules.</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('chitchat_ignore')">
            <strong>7. Chit-Chat Noise Filter</strong>
            <span>Unmentioned casual chat &rarr; Router ignores from card (<code>ignoredFromCard</code>).</span>
          </button>
          <button class="scenario-btn" onclick="runScenario('unlisted_denied')">
            <strong>8. Unauthorized Sender Blocked</strong>
            <span>Unlisted person &rarr; deterministic Layer-1 Gate blocks before touching LLM.</span>
          </button>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h2><span>Custom Trigger Composer</span></h2>
          <div class="row" style="margin-bottom:8px;">
            <input id="simThread" placeholder="Thread ID (e.g. thread-1)" value="demo-thread" style="flex:1;" />
            <input id="simActor" placeholder="Actor ID (e.g. alice)" value="alice" style="width:140px;" />
            <select id="simAddressing">
              <option value="mention">@mention</option>
              <option value="direct">direct</option>
              <option value="none">unaddressed</option>
            </select>
          </div>
          <textarea id="simText" placeholder="Enter message text...">@super-agent Investigate latency spike in checkout worker and draft a fix</textarea>
          <div class="row" style="margin-top:8px;justify-content:flex-end;">
            <button class="btn primary" onclick="sendCustomTrigger()">Ingest Trigger</button>
          </div>
        </div>

        <div class="card">
          <h2><span>Channel Outbox Replies</span><span class="muted mono" id="repliesCount">0</span></h2>
          <div id="repliesList" style="max-height:280px;overflow-y:auto;"></div>
        </div>
      </div>
    </section>

    <!-- WATCHDOG TAB -->
    <section id="tab-watchdog" class="hidden">
      <div class="grid-2">
        <div class="card">
          <h2><span>Subsystem HealthBoard</span></h2>
          <div id="healthTable"></div>
        </div>
        <div class="card">
          <h2><span>External Watchdog Telemetry</span></h2>
          <div id="watchdogInfo"></div>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <h2><span>Durable Effects Queue</span></h2>
          <div id="effectsList"></div>
        </div>
        <div class="card">
          <h2><span>Outbox Receipts</span></h2>
          <div id="outboxList"></div>
        </div>
      </div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    let state = null;
    let activeTab = 'overview';

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      setTimeout(() => el.classList.remove('show'), 2600);
    }

    async function api(path, opts = {}) {
      const res = await fetch(path, {
        headers: { 'content-type': 'application/json' },
        ...opts,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast('Error: ' + (data.error || res.status));
        throw new Error(data.error || String(res.status));
      }
      return data;
    }

    function stageClass(stage) {
      if (stage.startsWith('person/answer') || stage.startsWith('person/review')) return 'amber';
      if (stage.startsWith('person/')) return 'red';
      if (stage.startsWith('working')) return 'accent';
      if (stage === 'idle') return 'purple';
      return 'green';
    }

    document.querySelectorAll('#tabs button').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b === btn));
        document.querySelectorAll('main > section').forEach((sec) => {
          sec.classList.toggle('hidden', sec.id !== 'tab-' + activeTab);
        });
      });
    });

    async function refresh() {
      state = await api('/api/overview');
      render();
    }

    function render() {
      if (!state) return;
      const paused = state.policy.paused;
      const hasProblems = state.problems.length > 0;

      const dot = document.getElementById('statusDot');
      dot.className = 'dot' + (hasProblems ? ' error' : paused ? ' paused' : '');
      document.getElementById('providerPill').textContent = 'LLM: ' + state.provider;
      document.getElementById('modePill').textContent = 'Mode: ' + state.policy.acceptMode;
      document.getElementById('slotsPill').textContent =
        'Slots: ' + state.slots.active.length + '/' + state.slots.maxWorkers + ' (+1 human)';
      const pBtn = document.getElementById('pauseBtn');
      pBtn.textContent = paused ? 'Resume Processing' : 'Pause Processing';
      pBtn.className = paused ? 'btn success' : 'btn amber';

      renderAttention();
      renderKPIs();
      renderObserve();
      renderJobs();
      renderLogs();
      renderTickets();
      renderPolicy();
      renderReplies();
      renderWatchdog();
    }

    function renderAttention() {
      const el = document.getElementById('attentionSection');
      const items = state.needsAttention || [];
      const probs = state.problems || [];
      const unav = state.unresolvedUnavailable || [];

      if (items.length === 0 && probs.length === 0 && unav.length === 0) {
        el.innerHTML = '<div class="calm-bar"><span><strong>All clear.</strong> Nothing waits for human attention. Healthy subsystems take no space.</span><span class="mono">Watchdog passes: ' + state.watchdog.totalPasses + '</span></div>';
        return;
      }

      let html = '';
      if (probs.length > 0) {
        html += '<div class="card problem-box"><h2><span>System Problems (' + probs.length + ')</span></h2>' +
          probs.map((p) => '<div class="item"><div class="item-head"><strong class="mono">' + esc(p.name) + '</strong><span class="pill red">' + esc(p.status) + '</span></div><div class="muted">' + esc(p.message || '') + '</div></div>').join('') +
          '</div>';
      }

      if (items.length > 0) {
        html += '<div class="card attention-box"><h2><span>Waiting for a Person (' + items.length + ')</span></h2>' +
          items.map((t) => {
            const latestRep = (t.assignments.flatMap((a) => a.reports)).slice(-1)[0];
            let actions = '';
            if (t.stage === 'person/answer' && t.attention) {
              const opts = (t.attention.options || []).map((o) =>
                '<button class="btn primary" onclick="answerAttention(\'' + esc(t.id) + '\', ' + JSON.stringify(o) + ')">' + esc(o) + '</button>'
              ).join('');
              actions = '<div style="margin-top:8px;"><strong>Question:</strong> ' + esc(t.attention.question) +
                '</div><div class="row" style="margin-top:8px;">' + opts +
                '<input id="ans-' + esc(t.id) + '" placeholder="Custom answer..." style="flex:1;min-width:160px;" />' +
                '<button class="btn" onclick="answerAttentionInput(\'' + esc(t.id) + '\')">Send</button></div>';
            } else if (t.stage === 'person/review') {
              const prFollow = (t.follows || []).find((f) => !f.closed);
              actions = '<div class="muted" style="margin-top:4px;">' + esc(latestRep?.summary || 'Ready for review') + '</div>' +
                '<div class="row" style="margin-top:8px;">' +
                (prFollow ? '<button class="btn success" onclick="closeThread(\'' + esc(prFollow.threadKey) + '\', \'merged\')">Simulate Merge PR</button>' : '') +
                '<button class="btn danger" onclick="stopTicket(\'' + esc(t.id) + '\')">Stop</button></div>';
            } else {
              actions = '<div class="muted" style="margin-top:4px;">' + esc(t.deliveryError?.error || latestRep?.summary || t.stage) + '</div>' +
                '<div class="row" style="margin-top:8px;">' +
                '<button class="btn primary" onclick="retryTicket(\'' + esc(t.id) + '\')">Retry Assignment</button>' +
                '<button class="btn danger" onclick="stopTicket(\'' + esc(t.id) + '\')">Stop</button></div>';
            }
            return '<div class="item"><div class="item-head"><div><strong>' + esc(t.title) + '</strong> <span class="mono muted">' + esc(t.id) + '</span></div><span class="pill ' + stageClass(t.stage) + '">' + esc(t.stage) + '</span></div>' + actions + '</div>';
          }).join('') +
          '</div>';
      }

      if (unav.length > 0) {
        html += '<div class="card problem-box"><h2><span>Unavailable Evaluations (' + unav.length + ')</span></h2>' +
          unav.map((d) => '<div class="item"><div class="item-head"><span class="mono">' + esc(d.threadKey) + '</span><div class="row">' +
            (d.triggerIds[0] ? '<button class="btn" onclick="reevalTrigger(\'' + esc(d.triggerIds[0]) + '\')">Re-evaluate</button>' : '') +
            '<button class="btn" onclick="dismissDecision(\'' + esc(d.id) + '\')">Dismiss</button></div></div><div class="muted">' + esc(d.reasons.map((r) => r.text).join('; ')) + '</div></div>').join('') +
          '</div>';
      }

      el.innerHTML = html;
    }

    function renderKPIs() {
      const c = state.counts;
      document.getElementById('kpiGrid').innerHTML = [
        ['Needs Person', c.needsAttention, c.needsAttention > 0 ? 'var(--amber)' : 'var(--green)'],
        ['Working / Queued', c.working, 'var(--accent)'],
        ['Idle (Subscribed)', c.idle, 'var(--purple)'],
        ['Ended Tickets', c.ended, 'var(--text)'],
        ['Threads / Triggers', c.threads + ' / ' + c.triggers, 'var(--muted)'],
      ].map(([label, val, color]) =>
        '<div class="stat"><div class="label">' + label + '</div><div class="val" style="color:' + color + '">' + val + '</div></div>'
      ).join('');
    }

    function renderObserve() {
      const list = state.observeWouldAccept || [];
      document.getElementById('observeCount').textContent = String(list.length);
      const el = document.getElementById('observeList');
      if (list.length === 0) {
        el.innerHTML = '<div class="muted">No observe-mode proactive candidates yet. Try scenarios #5 or #6 in Simulator!</div>';
        return;
      }
      el.innerHTML = list.map((d) =>
        '<div class="item"><div class="item-head"><span class="mono">' + esc(d.threadKey) + '</span><span class="pill purple">would accept</span></div>' +
        '<div style="font-size:12px;">' + esc(d.reasons.map((r) => r.text).join('; ')) + '</div>' +
        '<div class="muted mono" style="margin-top:4px;">' + esc(d.at) + '</div></div>'
      ).join('');
    }

    function renderJobs() {
      const jobs = state.allJobs || [];
      document.getElementById('jobsSummary').textContent = state.activeJobs.length + ' active / ' + jobs.length + ' total';
      const el = document.getElementById('jobsList');
      if (jobs.length === 0) {
        el.innerHTML = '<div class="muted">No shell jobs executed yet.</div>';
        return;
      }
      el.innerHTML = jobs.slice(0, 8).map((j) =>
        '<div class="item"><div class="item-head"><span class="mono">' + esc(j.id) + ' (' + esc(j.ticketId || 'router') + ')</span>' +
        '<span class="pill ' + (j.status === 'running' ? 'accent' : j.status === 'completed' ? 'green' : 'red') + '">' + esc(j.status) + '</span></div>' +
        '<div class="mono muted" style="word-break:break-all;">$ ' + esc(j.command) + '</div>' +
        (j.stdout ? '<div class="mono" style="margin-top:4px;color:#86efac;">' + esc(j.stdout.trim().slice(0, 140)) + '</div>' : '') +
        '</div>'
      ).join('');
    }

    function renderLogs() {
      const el = document.getElementById('liveLog');
      el.innerHTML = (state.logs || []).map((l) =>
        '<div class="log-row"><span class="muted">' + esc(l.at.slice(11, 19)) + '</span>' +
        '<span class="badge b-' + esc(l.category) + '">' + esc(l.category) + '</span>' +
        '<span>' + esc(l.summary) + '</span></div>'
      ).join('') || '<div class="muted">Waiting for activity...</div>';
    }

    function renderTickets() {
      const list = state.tickets || [];
      document.getElementById('ticketsCount').textContent = String(list.length);
      const el = document.getElementById('ticketsList');
      if (list.length === 0) {
        el.innerHTML = '<div class="muted">No tickets yet. Use the Simulator tab to trigger events!</div>';
        return;
      }
      el.innerHTML = list.map((t) => {
        const latestRep = (t.assignments.flatMap((a) => a.reports)).slice(-1)[0];
        const isLive = !t.ended;
        return '<div class="item">' +
          '<div class="item-head"><div><strong>' + esc(t.title) + '</strong> <span class="mono muted">' + esc(t.id) + '</span></div>' +
          '<div class="row"><span class="pill">' + esc(t.mandate.strength) + '</span><span class="pill ' + stageClass(t.stage) + '">' + esc(t.stage) + '</span></div></div>' +
          '<div class="muted" style="font-size:12px;">Threads: <span class="mono">' + esc(t.threads.join(', ')) + '</span> · Assignments: ' + t.assignments.length + ' · Inputs: ' + t.inputs.length + '</div>' +
          (latestRep ? '<div style="margin-top:6px;font-size:13px;"><strong>Latest report (' + esc(latestRep.kind) + '):</strong> ' + esc(latestRep.summary) + '</div>' : '') +
          (t.ended ? '<div class="muted" style="margin-top:4px;font-size:12px;">Ended (' + esc(t.ended.outcome) + '): ' + esc(t.ended.reason) + '</div>' : '') +
          '<div class="row" style="margin-top:10px;">' +
          '<input id="fu-' + esc(t.id) + '" placeholder="Send follow-up on ticket thread (try: out of scope / stop / continue)..." style="flex:1;min-width:220px;" />' +
          '<button class="btn" onclick="sendFollowup(\'' + esc(t.id) + '\')">Send Follow-up</button>' +
          (isLive ? '<button class="btn" onclick="simulateStall(\'' + esc(t.id) + '\')">Simulate Stall</button>' : '') +
          (isLive ? '<button class="btn danger" onclick="stopTicket(\'' + esc(t.id) + '\')">Stop</button>' : '') +
          '</div></div>';
      }).join('');
    }

    function renderPolicy() {
      const p = state.policy;
      document.getElementById('policyVersionLabel').textContent = 'Policy v:' + state.policyVersion;
      document.getElementById('acceptModeSelect').value = p.acceptMode;
      document.getElementById('evalTimeoutInput').value = p.evalTimeoutMs;

      document.getElementById('rulesEditor').innerHTML = p.rules.map((r, idx) =>
        '<div class="item"><div class="item-head"><label class="row"><input type="checkbox" data-rule-idx="' + idx + '" ' + (r.enabled ? 'checked' : '') + ' /><strong>' + esc(r.name) + '</strong> <span class="mono muted">' + esc(r.id) + '</span></label>' +
        (r.silentAck ? '<span class="pill">silentAck</span>' : '') + '</div>' +
        '<div class="muted" style="font-size:12px;">' + esc(r.description) + '</div>' +
        '<div style="font-size:12px;margin-top:4px;">' + esc(r.instructions) + '</div></div>'
      ).join('');

      const rows = Object.entries(p.sources).map(([sid, sp]) =>
        '<tr><td class="mono">' + esc(sid) + '</td><td class="mono">' + esc(sp.allowedSenders.join(', ') || '-') +
        '</td><td class="mono">' + esc(sp.allowedBots.join(', ') || '-') +
        '</td><td class="mono">' + esc(Object.keys(sp.admission).join(', ')) + '</td></tr>'
      ).join('');
      document.getElementById('sourcesPolicyView').innerHTML =
        '<table><thead><tr><th>Source</th><th>Allowed Senders</th><th>Allowed Bots</th><th>Admission Scopes</th></tr></thead><tbody>' + rows + '</tbody></table>';
    }

    function renderReplies() {
      const reps = state.localReplies || [];
      document.getElementById('repliesCount').textContent = String(reps.length);
      document.getElementById('repliesList').innerHTML = reps.map((r) =>
        '<div class="item"><div class="item-head"><span class="pill accent">' + esc(r.message.purpose) + '</span><span class="mono muted">#' + esc(r.message.channel.target) + ' · ' + esc(r.sentAt.slice(11, 19)) + '</span></div>' +
        '<div>' + esc(r.message.text) + '</div></div>'
      ).join('') || '<div class="muted">No outbound channel replies yet.</div>';
    }

    function renderWatchdog() {
      document.getElementById('healthTable').innerHTML =
        '<table><thead><tr><th>Component</th><th>Status</th><th>Detail</th></tr></thead><tbody>' +
        (state.health || []).map((h) =>
          '<tr><td class="mono">' + esc(h.name) + '</td><td><span class="pill ' + (h.status === 'ok' ? 'green' : 'red') + '">' + esc(h.status) + '</span></td><td class="muted">' + esc(h.message || 'healthy') + '</td></tr>'
        ).join('') + '</tbody></table>';

      const wd = state.watchdog;
      document.getElementById('watchdogInfo').innerHTML =
        '<div class="row" style="margin-bottom:10px;"><span class="pill green">Running: ' + wd.running + '</span><span class="pill">Passes: ' + wd.totalPasses + '</span><span class="pill">Stall Cap: ' + Math.round(wd.workerStallMs / 1000) + 's</span></div>' +
        ((wd.recentEvents || []).map((e) =>
          '<div class="item"><div class="item-head"><span class="pill amber">' + esc(e.kind) + '</span><span class="mono muted">' + esc(e.at.slice(11, 19)) + '</span></div><div style="font-size:12px;">' + esc(e.message) + '</div></div>'
        ).join('') || '<div class="muted">No watchdog recovery interventions needed so far.</div>');

      document.getElementById('effectsList').innerHTML = (state.pendingEffects || []).map((e) =>
        '<div class="item mono">' + esc(e.kind) + ' / ' + esc(e.key) + ' (attempts=' + e.attempts + ')</div>'
      ).join('') || '<div class="muted">All durable side effects drained.</div>';

      document.getElementById('outboxList').innerHTML = (state.outbox || []).slice(0, 12).map((o) =>
        '<div class="item"><div class="item-head"><span class="mono">' + esc(o.conversationKey) + ' (' + esc(o.purpose) + ')</span><span class="pill ' + (o.status === 'sent' ? 'green' : o.status === 'dropped' ? 'red' : 'amber') + '">' + esc(o.status) + '</span></div>' +
        '<div class="muted" style="font-size:12px;">' + esc(o.message.text.slice(0, 120)) + '</div></div>'
      ).join('') || '<div class="muted">No outbox receipts yet.</div>';
    }

    async function togglePause() {
      await api('/api/pause', { method: 'POST', body: JSON.stringify({ paused: !state.policy.paused }) });
      toast(state.policy.paused ? 'Processing resumed' : 'Processing paused');
      await refresh();
    }

    async function pokeWatchdog() {
      await api('/api/watchdog/poke', { method: 'POST', body: '{}' });
      toast('Watchdog pass executed');
      await refresh();
    }

    async function savePolicy() {
      const next = structuredClone(state.policy);
      next.acceptMode = document.getElementById('acceptModeSelect').value;
      next.evalTimeoutMs = Number(document.getElementById('evalTimeoutInput').value) || 120000;
      document.querySelectorAll('[data-rule-idx]').forEach((cb) => {
        const idx = Number(cb.dataset.ruleIdx);
        if (next.rules[idx]) next.rules[idx].enabled = cb.checked;
      });
      await api('/api/policy', { method: 'PUT', body: JSON.stringify(next) });
      toast('Policy saved & versioned');
      await refresh();
    }

    async function runScenario(name) {
      await api('/api/simulate/scenario', { method: 'POST', body: JSON.stringify({ scenario: name }) });
      toast('Triggered scenario: ' + name);
      setTimeout(refresh, 350);
      setTimeout(refresh, 1200);
    }

    async function sendCustomTrigger() {
      await api('/webhooks/local', {
        method: 'POST',
        body: JSON.stringify({
          threadId: document.getElementById('simThread').value.trim() || 'demo-thread',
          actorId: document.getElementById('simActor').value.trim() || 'alice',
          addressing: document.getElementById('simAddressing').value,
          text: document.getElementById('simText').value,
        }),
      });
      toast('Trigger ingested');
      setTimeout(refresh, 350);
    }

    async function answerAttention(ticketId, answer) {
      await api('/api/tickets/' + encodeURIComponent(ticketId) + '/answer', {
        method: 'POST',
        body: JSON.stringify({ answer }),
      });
      toast('Answer delivered to Worker');
      setTimeout(refresh, 350);
    }

    function answerAttentionInput(ticketId) {
      const val = document.getElementById('ans-' + ticketId).value.trim();
      if (!val) return;
      answerAttention(ticketId, val);
    }

    async function stopTicket(ticketId) {
      await api('/api/tickets/' + encodeURIComponent(ticketId) + '/stop', { method: 'POST', body: '{}' });
      toast('Ticket stopped & Mandate withdrawn');
      await refresh();
    }

    async function retryTicket(ticketId) {
      await api('/api/tickets/' + encodeURIComponent(ticketId) + '/retry', { method: 'POST', body: '{}' });
      toast('Replacement Assignment started');
      setTimeout(refresh, 350);
    }

    async function sendFollowup(ticketId) {
      const val = document.getElementById('fu-' + ticketId).value.trim();
      if (!val) return;
      await api('/api/tickets/' + encodeURIComponent(ticketId) + '/followup', {
        method: 'POST',
        body: JSON.stringify({ actorId: 'alice', text: val }),
      });
      document.getElementById('fu-' + ticketId).value = '';
      toast('Follow-up sent on Ticket thread');
      setTimeout(refresh, 400);
    }

    async function closeThread(threadKey, outcome) {
      await api('/api/threads/' + encodeURIComponent(threadKey) + '/close', {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      toast('PR thread marked ' + outcome);
      await refresh();
    }

    async function simulateStall(ticketId) {
      await api('/api/watchdog/simulate-stall/' + encodeURIComponent(ticketId), { method: 'POST', body: '{}' });
      toast('Simulated stall; Watchdog self-recovery triggered');
      setTimeout(refresh, 400);
    }

    async function dismissDecision(id) {
      await api('/api/decisions/' + encodeURIComponent(id) + '/dismiss', { method: 'POST', body: '{}' });
      await refresh();
    }

    async function reevalTrigger(id) {
      await api('/api/triggers/' + encodeURIComponent(id) + '/reevaluate', { method: 'POST', body: '{}' });
      toast('Trigger requeued for fresh Eval');
      setTimeout(refresh, 350);
    }

    // Live Server-Sent Events stream
    const es = new EventSource('/api/events');
    es.onmessage = () => { refresh(); };
    es.onerror = () => {
      document.getElementById('sseStatus').textContent = 'Reconnecting...';
      document.getElementById('sseStatus').className = 'pill amber';
    };
    es.onopen = () => {
      document.getElementById('sseStatus').textContent = 'SSE Live';
      document.getElementById('sseStatus').className = 'pill green';
    };

    refresh();
    setInterval(refresh, 4000);
  </script>
</body>
</html>`;
}
