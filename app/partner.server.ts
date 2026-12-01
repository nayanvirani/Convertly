// Real payment history via Shopify's Partner API — a different credential
// from the per-shop Admin API token used everywhere else in this app.
// PARTNER_API_TOKEN + PARTNER_ORG_ID are organization-level (Partner
// Dashboard → Settings → Partner API clients), not merchant-level, so
// this is the only place in the app that can see actual charge history
// from before today: the per-shop token only ever sees a shop's current
// subscription snapshot, never past transactions.
//
// Used by the admin dashboard's Revenue page (and the Total Payments stat
// on the main dashboard) — nothing merchant-facing depends on this.

export type AppTransaction = {
  id: string;
  // "sale" = a merchant's subscription charge (or Shopify-issued refund of
  // one — those come through as negative sales). "adjustment" = a
  // correction Shopify paid out separately, e.g. ReferralAdjustment
  // 846241818 (+$819.67, 12 Nov 2026) which reimbursed exactly the net
  // loss from joycetest20's refunds. Adjustments count toward gross/net
  // and Nayan's share — otherwise a refund lowers the share but the
  // reimbursement never raises it back — but not toward payment counts.
  kind: "sale" | "adjustment";
  category: string | null; // adjustments only, e.g. "TRANSFERRED_STORES"
  createdAt: string; // ISO
  grossAmount: number;
  netAmount: number;
  shopifyFee: number;
  currency: string;
  billingInterval: string | null; // "EVERY_30_DAYS" | "ANNUAL" | null
  shopName: string | null;
  shopDomain: string | null;
};

// Shopify retires API versions on a quarterly cadence (confirmed live:
// 2025-10 started returning "Invalid API version" the moment Oct 1 hit —
// same day this broke the admin.server.ts Admin API calls too). Bump
// here when it next expires.
const PARTNER_API_VERSION = "2026-07";

// Shopify reports an adjustment as one NET figure. Where it reimburses a
// known loss, record the matching GROSS here; otherwise gross (and the 15%
// share) is overstated by the Shopify fee on the original charge.
// 846241818: joycetest20, 243.02 - 530.00 - 525.64 = -812.62 gross
// (-819.67 net; the 7.05 difference is the fee on the 243.02 charge).
// Matched by amount — Shopify left the record's shop blank.
const ADJUSTMENT_GROSS: Record<string, number> = {
  "gid://partners/ReferralAdjustment/846241818": 812.62,
};

// A payment is a positive sale: not a refund, not an adjustment.
export function isPayment(t: AppTransaction): boolean {
  return t.kind === "sale" && t.grossAmount > 0;
}

async function fetchAllTransactions(): Promise<AppTransaction[]> {
  const token = process.env.PARTNER_API_TOKEN;
  const orgId = process.env.PARTNER_ORG_ID;
  if (!token || !orgId) return [];

  const all: AppTransaction[] = [];
  let after: string | null = null;

  // 100, not the connection's 250 max — the nested shop/pricing fields
  // push a 250-per-page query over Shopify's query-complexity ceiling
  // (confirmed live: 250 came back "complexity 4254 exceeds max 2500").
  // Loop until pageInfo says there's nothing left. This app's transaction
  // volume is small enough that a full walk on every (cached, see below)
  // refresh is cheap — revisit with a date-bounded query if that changes.
  for (;;) {
    const query = `
      query($after: String) {
        transactions(first: 100, after: $after, types: [APP_SUBSCRIPTION_SALE, REFERRAL_ADJUSTMENT]) {
          edges {
            cursor
            node {
              __typename
              id
              createdAt
              ... on AppSubscriptionSale {
                grossAmount { amount currencyCode }
                netAmount { amount currencyCode }
                shopifyFee { amount currencyCode }
                billingInterval
                shop { name myshopifyDomain }
              }
              ... on ReferralAdjustment {
                amount { amount currencyCode }
                category
                shop { name myshopifyDomain }
              }
            }
          }
          pageInfo { hasNextPage }
        }
      }`;
    const res = await fetch(`https://partners.shopify.com/${orgId}/api/${PARTNER_API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query, variables: { after } }),
    });
    if (!res.ok) {
      console.error("[partner] transactions HTTP", res.status);
      break;
    }
    const data: any = await res.json();
    if (data.errors) {
      console.error("[partner] transactions GraphQL errors:", JSON.stringify(data.errors));
      break;
    }
    const edges: any[] = data?.data?.transactions?.edges ?? [];
    for (const e of edges) {
      const n = e.node;
      if (n.__typename === "ReferralAdjustment" || (n.amount && !n.grossAmount)) {
        const amt = Number(n.amount?.amount ?? 0);
        all.push({
          id: n.id,
          kind: "adjustment",
          category: n.category ?? null,
          createdAt: n.createdAt,
          grossAmount: ADJUSTMENT_GROSS[n.id] ?? amt,
          netAmount: amt, // Shopify takes no fee on an adjustment
          shopifyFee: 0,
          currency: n.amount?.currencyCode ?? "USD",
          billingInterval: null,
          shopName: n.shop?.name ?? null,
          shopDomain: n.shop?.myshopifyDomain ?? null,
        });
        continue;
      }
      all.push({
        id: n.id,
        kind: "sale",
        category: null,
        createdAt: n.createdAt,
        grossAmount: Number(n.grossAmount?.amount ?? 0),
        netAmount: Number(n.netAmount?.amount ?? 0),
        shopifyFee: Number(n.shopifyFee?.amount ?? 0),
        currency: n.grossAmount?.currencyCode ?? "USD",
        billingInterval: n.billingInterval ?? null,
        shopName: n.shop?.name ?? null,
        shopDomain: n.shop?.myshopifyDomain ?? null,
      });
    }
    const hasNextPage = data?.data?.transactions?.pageInfo?.hasNextPage ?? false;
    after = edges.length ? edges[edges.length - 1].cursor : null;
    if (!hasNextPage || !after) break;
  }

  return all;
}

// A few minutes of caching so viewing the dashboard repeatedly (or the
// stat card + the Revenue page on the same load) doesn't re-walk the
// entire transaction history every time.
let cache: { at: number; data: AppTransaction[] } | null = null;
const CACHE_MS = 5 * 60 * 1000;

export async function getAppTransactions(): Promise<AppTransaction[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  try {
    const data = await fetchAllTransactions();
    cache = { at: Date.now(), data };
    return data;
  } catch (err) {
    console.error("[partner] getAppTransactions error:", err);
    return cache?.data ?? [];
  }
}

export function isPartnerApiConfigured(): boolean {
  return !!(process.env.PARTNER_API_TOKEN && process.env.PARTNER_ORG_ID);
}

export type MonthlyRevenue = {
  month: string; // "2026-09"
  count: number; // positive sales only — not refunds or adjustments
  adjustments: number; // net amount Shopify paid, already included in gross/net
  gross: number;
  net: number;
  currency: string;
};

export function groupByMonth(txs: AppTransaction[]): MonthlyRevenue[] {
  const map = new Map<string, MonthlyRevenue>();
  for (const t of txs) {
    const month = t.createdAt.slice(0, 7); // YYYY-MM, ISO dates sort as strings
    const existing = map.get(month) ?? { month, count: 0, adjustments: 0, gross: 0, net: 0, currency: t.currency };
    if (isPayment(t)) existing.count += 1;
    if (t.kind === "adjustment") existing.adjustments += t.netAmount;
    existing.gross += t.grossAmount;
    existing.net += t.netAmount;
    map.set(month, existing);
  }
  return Array.from(map.values()).sort((a, b) => b.month.localeCompare(a.month));
}
