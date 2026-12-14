const { createApp, ref, computed, onMounted } = Vue;

createApp({
  setup() {
    const products = ref([]);
    const currency = ref('usd');
    const cart = ref(JSON.parse(localStorage.getItem('cart') || '{}'));
    const name = ref(localStorage.getItem('customerName') || '');
    const email = ref(localStorage.getItem('customerEmail') || '');
    const error = ref('');
    const busy = ref(false);
    const cancelled = new URLSearchParams(location.search).has('cancelled');

    const save = () => localStorage.setItem('cart', JSON.stringify(cart.value));
    const lines = computed(() =>
      Object.entries(cart.value).map(([id, qty]) => ({ product: products.value.find((p) => p.id === id), qty })).filter((l) => l.product)
    );
    const total = computed(() => lines.value.reduce((s, l) => s + l.product.unitCents * l.qty, 0));
    const money = (cents) => `${currency.value.toUpperCase()} ${(cents / 100).toFixed(2)}`;

    function add(p) {
      cart.value[p.id] = Math.min(20, (cart.value[p.id] || 0) + 1);
      save();
    }
    function change(p, step) {
      const n = (cart.value[p.id] || 0) + step;
      if (n <= 0) delete cart.value[p.id];
      else cart.value[p.id] = Math.min(20, n);
      save();
    }

    // Create the order on the server, then go to the payment page it returns.
    async function checkout() {
      error.value = '';
      busy.value = true;
      localStorage.setItem('customerName', name.value);
      localStorage.setItem('customerEmail', email.value);
      try {
        const res = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            customer: { name: name.value, email: email.value },
            items: lines.value.map((l) => ({ productId: l.product.id, qty: l.qty })),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Checkout failed');
        cart.value = {};
        save();
        location.href = data.checkoutUrl;
      } catch (err) {
        error.value = err.message;
        busy.value = false;
      }
    }

    onMounted(async () => {
      const data = await (await fetch('/api/products')).json();
      products.value = data.products;
      currency.value = data.currency;
    });

    return { products, lines, total, money, add, change, name, email, error, busy, checkout, cancelled };
  },
}).mount('#app');
