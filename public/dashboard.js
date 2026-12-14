const { createApp, ref, reactive, onMounted } = Vue;

createApp({
  setup() {
    const authed = ref(false);
    const apiKey = ref('');
    const loginError = ref('');
    const data = ref(null);
    const log = ref([]);
    const connected = ref(false);
    const flashIds = reactive(new Set());
    let es = null;
    let refreshTimer = null;

    async function api(path, opts = {}) {
      const res = await fetch(path, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, ...opts });
      if (res.status === 401) {
        authed.value = false;
        throw new Error('signed out');
      }
      return res.json();
    }

    async function refresh() {
      data.value = await api('/api/admin/overview');
      log.value = data.value.log;
    }
    // Many events can arrive together; refresh the totals at most ~4 times a second.
    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => refresh().catch(() => {}), 250);
    }

    function connect() {
      es?.close();
      es = new EventSource('/api/admin/stream');
      es.onopen = () => {
        connected.value = true;
        refresh().catch(() => {});
      };
      es.onerror = () => (connected.value = false);
      es.addEventListener('log', (e) => {
        log.value = [JSON.parse(e.data), ...log.value].slice(0, 200);
        scheduleRefresh();
      });
      es.addEventListener('order', (e) => {
        const o = JSON.parse(e.data);
        flashIds.add(o.id);
        setTimeout(() => flashIds.delete(o.id), 1200);
        scheduleRefresh();
      });
      for (const t of ['queue', 'alert', 'faults']) es.addEventListener(t, scheduleRefresh);
    }

    async function login() {
      loginError.value = '';
      const res = await fetch('/api/admin/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: apiKey.value }) });
      if (!res.ok) return (loginError.value = 'That API key is not correct.');
      authed.value = true;
      apiKey.value = '';
      await refresh();
      connect();
    }

    async function logout() {
      await fetch('/api/admin/logout', { method: 'POST' });
      es?.close();
      authed.value = false;
      data.value = null;
    }

    const setFault = (k, v) => api('/api/admin/faults', { method: 'POST', body: JSON.stringify({ [k]: v }) }).then(refresh);
    const retry = (id) => api(`/api/admin/dead-letters/${id}/retry`, { method: 'POST' }).then(refresh);
    const retryAll = () => api('/api/admin/dead-letters/retry-all', { method: 'POST' }).then(refresh);

    const ksh = (cents) => `KSh ${(cents / 100).toLocaleString('en-KE')}`;
    const time = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '');
    const ms = (v) => (v === null || v === undefined ? '–' : `${v} ms`);
    const modeName = (m) => ({ simulated: 'Stripe test (simulated)', stripe: 'Stripe test mode', outbox: 'local outbox', sendgrid: 'SendGrid', emulated: 'emulated', google: 'Google Sheets API' })[m] || m;
    const short = (s) => (s.status === 'retrying' ? `retry ${s.attempts}` : s.status);
    const orderNumber = (id) => data.value.orders.find((o) => o.id === id)?.number || id.slice(0, 8);
    function health(k) {
      const i = data.value.integrations[k];
      if (k !== 'payment' && data.value.deadLetters.some((d) => (k === 'email' ? d.type === 'email.receipt' : d.type === 'sheets.append'))) return 'bad';
      if (k !== 'payment' && data.value.orders.some((o) => o.integrations[k].status === 'retrying')) return 'warn';
      return i ? 'ok' : 'ok';
    }

    onMounted(async () => {
      try {
        await refresh();
        authed.value = true;
        connect();
      } catch {
        authed.value = false;
      }
    });

    return { ksh, authed, apiKey, loginError, login, logout, data, log, connected, flashIds, setFault, retry, retryAll, time, ms, modeName, short, orderNumber, health };
  },
}).mount('#app');
