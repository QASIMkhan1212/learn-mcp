// Three small static pages for the Stripe round trip and the upgrade link. They hold no company, no data and no secret:
// coming back from Checkout changes nothing (the plan changes only when Stripe's webhook says so).
const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem}</style></head><body><h1>${title}</h1>${body}</body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } },
  );

export const isBillingPage = (path: string) => path === "/billing/success" || path === "/billing/cancel" || path === "/billing/upgrade";

export function renderBillingPage(path: string): Response {
  if (path === "/billing/success") return page("Thank you", "<p>Stripe has your payment (test mode). Your plan changes as soon as Stripe confirms it, usually within seconds.</p><p>Go back to your assistant and ask it to show your plan.</p>");
  if (path === "/billing/cancel") return page("Nothing was charged", "<p>You left the checkout without paying. Your plan has not changed. You can start again from your assistant at any time.</p>");
  return page(
    "Stockroom plans",
    "<ul><li><strong>Free</strong>: a small monthly allowance of calls. No bulk imports or sales reports.</li><li><strong>Pro</strong>: a larger allowance, plus bulk imports and sales reports.</li><li><strong>Team</strong>: the largest allowance, with everything in Pro.</li></ul><p>Only a company admin can upgrade. In your assistant, ask: <em>&ldquo;Upgrade our plan to Pro.&rdquo;</em> It opens a secure Stripe Checkout page here in your browser. Card details are entered only on Stripe's page, never in the chat.</p>",
  );
}
