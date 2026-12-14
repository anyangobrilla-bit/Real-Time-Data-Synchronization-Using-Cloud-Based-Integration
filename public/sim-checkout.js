// Simulated Stripe Checkout page. The server sends the signed webhook after
// payment, exactly as Stripe would; this page only collects the card.
const id = location.pathname.split('/').pop();
const $ = (sel) => document.querySelector(sel);

fetch(`/api/sim-checkout/${encodeURIComponent(id)}`)
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .then((s) => {
    $('#amount').textContent = `${s.currency.toUpperCase()} ${(s.amountCents / 100).toFixed(2)}`;
    $('#email').textContent = s.email;
    $('#cancel').href = s.cancelUrl;
    if (s.status !== 'open') {
      $('#payBtn').disabled = true;
      $('#error').hidden = false;
      $('#error').textContent = 'This checkout has already been completed.';
    }
  })
  .catch(() => {
    $('#amount').textContent = 'Checkout not found';
    $('#payBtn').disabled = true;
  });

$('#form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#payBtn').disabled = true;
  $('#payBtn').textContent = 'Processing…';
  $('#error').hidden = true;
  const res = await fetch(`/api/sim-checkout/${encodeURIComponent(id)}/pay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ card: $('#card').value }),
  });
  const out = await res.json();
  if (out.ok) {
    location.href = out.redirect;
    return;
  }
  $('#error').hidden = false;
  $('#error').textContent = out.error;
  $('#payBtn').disabled = false;
  $('#payBtn').textContent = 'Pay';
});
