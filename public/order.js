const { createApp, ref, computed, onMounted } = Vue;

createApp({
  setup() {
    const id = new URLSearchParams(location.search).get('id');
    const order = ref(null);
    const error = ref('');
    const flashed = ref(null);
    const money = (cents) => `${(order.value?.currency || 'usd').toUpperCase()} ${(cents / 100).toFixed(2)}`;

    const steps = computed(() => {
      const i = order.value.integrations;
      return [
        { key: 'payment', n: 1, title: 'Payment', text: 'Confirmed by the payment provider through a signed webhook', state: i.payment },
        { key: 'email', n: 2, title: 'Email receipt', text: 'Sent to your email address', state: i.email },
        { key: 'sheets', n: 3, title: 'Order records', text: 'Added to the shop\'s Google Sheet', state: i.sheets },
      ];
    });

    const headline = computed(() => ({
      pending_payment: 'Waiting for the payment to be confirmed…',
      paid: 'Payment received. Finishing up…',
      completed: 'All done. Your receipt is on its way.',
      payment_failed: 'The payment did not go through. You can return to the shop and try again.',
      needs_attention: 'Payment received. One step is delayed; our team has been alerted.',
    })[order.value.status] || '');

    function label(s) {
      if (s.status === 'retrying') return `retrying (attempt ${s.attempts})`;
      return { waiting: 'waiting', queued: 'in progress', pending: 'in progress', done: 'done', failed: 'delayed' }[s.status] || s.status;
    }

    function apply(next) {
      const before = order.value;
      if (before) {
        for (const k of ['payment', 'email', 'sheets']) {
          if (before.integrations[k].status !== next.integrations[k].status) {
            flashed.value = k;
            setTimeout(() => (flashed.value = null), 1200);
          }
        }
      }
      order.value = next;
    }

    onMounted(async () => {
      if (!id) return (error.value = 'No order was given.');
      const res = await fetch(`/api/orders/${encodeURIComponent(id)}`);
      if (!res.ok) return (error.value = 'Order not found.');
      apply(await res.json());
      // Live updates; the browser reconnects by itself if the connection drops.
      const es = new EventSource(`/api/stream?order=${encodeURIComponent(id)}`);
      es.addEventListener('order', (e) => apply(JSON.parse(e.data)));
      es.addEventListener('open', async () => apply(await (await fetch(`/api/orders/${encodeURIComponent(id)}`)).json()));
    });

    return { order, error, steps, headline, label, money, flashed };
  },
}).mount('#app');
