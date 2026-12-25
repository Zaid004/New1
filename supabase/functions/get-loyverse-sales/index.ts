import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  // verify_jwt:true means the gateway already validated the JWT.
  // Decode it locally to get the user ID (no extra network call).
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
  );
  const token = req.headers.get('Authorization')?.replace('Bearer ', '') ?? '';
  let userId: string | null = null;
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    userId = payload.sub ?? null;
  } catch { /* invalid token */ }
  if (!userId) return json({ error: 'غير مصرح' }, 401);

  // ── Loyverse token ─────────────────────────────────────────────────────────
  const loyToken = Deno.env.get('LOYVERSE_TOKEN');
  if (!loyToken) return json({ error: 'LOYVERSE_TOKEN غير مضبوط في Supabase Secrets' }, 500);

  const body = await req.json().catch(() => ({}));
  const { mode } = body;

  // ── MODE: delivery reconciliation (custom range) ───────────────────────────
  if (mode === 'delivery') {
    const { from, to } = body;
    if (!from || !to) return json({ error: 'from و to مطلوبان' }, 400);

    let deliveryTotal = 0;
    let deliveryOrders = 0;
    let cursor: string | null = null;

    // Collect all receipts first to match REFUNDs to their original SALEs
    type DeliveryReceipt = {
      receipt_number: string;
      total_money: number;
      receipt_type: string;
      refund_for?: string;
      payments: { name: string; money_amount: number }[];
    };
    const allReceipts: DeliveryReceipt[] = [];

    try {
      do {
        const params = new URLSearchParams({
          created_at_min: from,
          created_at_max: to,
          limit: '250',
        });
        if (cursor) params.set('cursor', cursor);

        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json(
            { error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` },
            502,
          );
        }

        const data = await res.json() as { receipts: DeliveryReceipt[]; cursor?: string };
        allReceipts.push(...(data.receipts ?? []));
        cursor = data.cursor ?? null;
      } while (cursor);

      // Build set of delivery SALE receipt numbers + breakdown by payment type
      const periodSaleNumbers = new Set<string>();
      const byType: Record<string, { total: number; orders: number }> = {};

      for (const r of allReceipts) {
        const dp = r.payments?.filter(p => p.name?.includes('توصيل')) ?? [];
        if (dp.length === 0 || r.receipt_type !== 'SALE') continue;
        const typeName = dp[0].name;
        if (!byType[typeName]) byType[typeName] = { total: 0, orders: 0 };
        byType[typeName].total += r.total_money ?? 0;
        byType[typeName].orders++;
        deliveryTotal += r.total_money ?? 0;
        deliveryOrders++;
        periodSaleNumbers.add(r.receipt_number);
      }

      // Only subtract REFUNDs whose original SALE is within the same period
      for (const r of allReceipts) {
        const dp = r.payments?.filter(p => p.name?.includes('توصيل')) ?? [];
        if (dp.length === 0 || r.receipt_type !== 'REFUND') continue;
        if (r.refund_for && periodSaleNumbers.has(r.refund_for)) {
          const typeName = dp[0].name;
          if (byType[typeName]) {
            byType[typeName].total -= Math.abs(r.total_money ?? 0);
            byType[typeName].orders = Math.max(0, byType[typeName].orders - 1);
          }
          deliveryTotal -= Math.abs(r.total_money ?? 0);
          deliveryOrders = Math.max(0, deliveryOrders - 1);
        }
      }

      const by_type = Object.fromEntries(
        Object.entries(byType).map(([k, v]) => [k, { total: Math.round(v.total), orders: v.orders }])
      );
      return json({ total: Math.round(deliveryTotal), orders: deliveryOrders, by_type });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // ── MODE: delivery bonus stats per POS device ─────────────────────────────
  if (mode === 'delivery_stats') {
    const { from, to, payment_filters = [] } = body as {
      from: string; to: string; payment_filters: string[];
    };
    if (!from || !to) return json({ error: 'from و to مطلوبان' }, 400);

    const BONUS_PER_ORDER = 400;

    // 1. Load employee POS mappings from DB
    const posToEmp: Record<string, { name: string }> = {};
    const { data: emps } = await supabase.from('employees').select('name, loyverse_pos_name');
    for (const e of emps ?? []) {
      if (e.loyverse_pos_name) posToEmp[e.loyverse_pos_name.toLowerCase()] = { name: e.name };
    }

    // 2. Resolve POS device IDs → { displayName, posName }
    type DevInfo = { displayName: string; posName: string };
    const deviceMap: Record<string, DevInfo> = {};
    try {
      const devRes = await fetch('https://api.loyverse.com/v1.0/pos_devices?limit=50', {
        headers: { Authorization: `Bearer ${loyToken}` },
      });
      if (devRes.ok) {
        const devData = await devRes.json() as { pos_devices?: { id: string; name: string }[] };
        for (const d of devData.pos_devices ?? []) {
          const empRecord = posToEmp[d.name.toLowerCase()];
          deviceMap[d.id] = { displayName: empRecord?.name ?? d.name, posName: d.name };
        }
      }
    } catch { /* fall back to raw device IDs */ }

    // 3. Fetch ALL receipts first, then process
    type RawReceipt = {
      receipt_number: string;
      total_money: number;
      receipt_type: string;
      pos_device_id: string;
      refund_for?: string;
      payments: { name: string; money_amount: number }[];
    };
    type DevStat = { displayName: string; posName: string; orders: number; sales_total: number };

    const allReceipts: RawReceipt[] = [];
    const stats: Record<string, DevStat> = {};
    let cursor: string | null = null;

    try {
      // Collect all receipts across pages
      do {
        const params = new URLSearchParams({ created_at_min: from, created_at_max: to, limit: '250' });
        if (cursor) params.set('cursor', cursor);

        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` }, 502);
        }

        const data = await res.json() as { receipts: RawReceipt[]; cursor?: string };
        allReceipts.push(...(data.receipts ?? []));
        cursor = data.cursor ?? null;
      } while (cursor);

      const filters = payment_filters as string[];

      // Key by posName so devices with identical names are merged automatically
      const getPosKey = (devId: string) => deviceMap[devId]?.posName ?? devId;

      // Build map: receipt_number → posKey for SALE receipts with matching payment
      const saleDeviceMap: Record<string, string> = {};
      for (const r of allReceipts) {
        if (r.receipt_type !== 'SALE') continue;
        const matched = filters.length === 0 || r.payments?.some(p => filters.some(f => p.name?.includes(f)));
        if (!matched) continue;
        saleDeviceMap[r.receipt_number] = getPosKey(r.pos_device_id ?? 'unknown');
      }

      // Process SALEs
      for (const r of allReceipts) {
        if (r.receipt_type !== 'SALE') continue;
        const matched = filters.length === 0 || r.payments?.some(p => filters.some(f => p.name?.includes(f)));
        if (!matched) continue;

        const devId = r.pos_device_id ?? 'unknown';
        const posKey = getPosKey(devId);
        const devInfo = deviceMap[devId] ?? { displayName: devId, posName: devId };
        if (!stats[posKey]) {
          stats[posKey] = { displayName: devInfo.displayName, posName: devInfo.posName, orders: 0, sales_total: 0 };
        }
        stats[posKey].orders++;
        stats[posKey].sales_total += r.total_money ?? 0;
      }

      // Process REFUNDs — deduct from the ORIGINAL seller, not the refunder
      for (const r of allReceipts) {
        if (r.receipt_type !== 'REFUND') continue;
        const matched = filters.length === 0 || r.payments?.some(p => filters.some(f => p.name?.includes(f)));
        if (!matched) continue;

        // Find original sale's posKey
        const originalPosKey = r.refund_for ? saleDeviceMap[r.refund_for] : undefined;
        const targetPosKey = originalPosKey ?? getPosKey(r.pos_device_id ?? 'unknown');

        if (stats[targetPosKey]) {
          stats[targetPosKey].orders = Math.max(0, stats[targetPosKey].orders - 1);
          stats[targetPosKey].sales_total -= Math.abs(r.total_money ?? 0);
        }
      }

      const result = Object.values(stats).map(s => ({
        employee: s.displayName,
        pos_name: s.posName,
        orders: s.orders,
        sales_total: Math.round(s.sales_total),
        bonus: s.orders * BONUS_PER_ORDER,
      }));
      const totalOrders = result.reduce((s, r) => s + r.orders, 0);
      const totalBonus  = result.reduce((s, r) => s + r.bonus,  0);

      return json({ stats: result, total_orders: totalOrders, total_bonus: totalBonus, bonus_per_order: BONUS_PER_ORDER });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // ── MODE: top items / categories stats ────────────────────────────────────
  if (mode === 'top_items') {
    const { from, to, compare } = body as { from: string; to: string; compare?: boolean };
    if (!from || !to) return json({ error: 'from و to مطلوبان' }, 400);

    const fromUTC = new Date(from).toISOString();
    const toUTC   = new Date(to).toISOString();

    type LineItem = {
      item_id: string; item_name: string;
      quantity: number; gross_total_money?: number; total_money?: number; price?: number;
    };
    type RawReceipt = {
      receipt_type: string;
      line_items: LineItem[];
      total_money?: number;
      created_at?: string;
      payments?: { name: string; money_amount: number }[];
    };

    const allReceipts: RawReceipt[] = [];
    let cursor: string | null = null;
    try {
      do {
        const params = new URLSearchParams({ created_at_min: fromUTC, created_at_max: toUTC, limit: '250' });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({
            error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}`,
          }, 502);
        }
        const data = await res.json() as { receipts: RawReceipt[]; cursor?: string };
        allReceipts.push(...(data.receipts ?? []));
        cursor = data.cursor ?? null;
      } while (cursor);

      const itemCatMap: Record<string, { cat_id: string; cat_name: string }> = {};
      try {
        const { data: prods } = await supabase.from('products').select('id, category_id, category_name');
        for (const p of prods ?? []) {
          if (p.category_id) itemCatMap[p.id] = { cat_id: p.category_id, cat_name: p.category_name ?? 'غير مصنف' };
        }
      } catch { /* ignore if products table empty */ }

      const itemMap: Record<string, { name: string; qty: number; revenue: number }> = {};
      const catMap2: Record<string, { name: string; qty: number; revenue: number }> = {};
      const payMap: Record<string, number> = {};
      let totalRevenue = 0;
      let receiptCount = 0;
      const daily: Record<string, number> = {};

      for (const r of allReceipts) {
        if (r.receipt_type === 'SALE') {
          totalRevenue += r.total_money ?? 0;
          receiptCount++;
          if (r.created_at) {
            const iraqTs = new Date(new Date(r.created_at).getTime() + 3 * 3600000);
            const ds = iraqTs.toISOString().slice(0, 10);
            daily[ds] = (daily[ds] ?? 0) + (r.total_money ?? 0);
          }
          for (const p of r.payments ?? []) {
            payMap[p.name] = (payMap[p.name] ?? 0) + (p.money_amount ?? 0);
          }
          for (const li of r.line_items ?? []) {
            const id = li.item_id ?? li.item_name;
            const rev = li.gross_total_money ?? li.total_money ?? ((li.price ?? 0) * (li.quantity ?? 0));
            if (!itemMap[id]) itemMap[id] = { name: li.item_name, qty: 0, revenue: 0 };
            itemMap[id].qty += li.quantity ?? 0;
            itemMap[id].revenue += rev;
            const catInfo = li.item_id ? itemCatMap[li.item_id] : undefined;
            if (catInfo) {
              if (!catMap2[catInfo.cat_id]) catMap2[catInfo.cat_id] = { name: catInfo.cat_name, qty: 0, revenue: 0 };
              catMap2[catInfo.cat_id].qty += li.quantity ?? 0;
              catMap2[catInfo.cat_id].revenue += rev;
            }
          }
        } else if (r.receipt_type === 'REFUND') {
          totalRevenue -= Math.abs(r.total_money ?? 0);
          if (r.created_at) {
            const iraqTs = new Date(new Date(r.created_at).getTime() + 3 * 3600000);
            const ds = iraqTs.toISOString().slice(0, 10);
            daily[ds] = (daily[ds] ?? 0) - Math.abs(r.total_money ?? 0);
          }
          for (const p of r.payments ?? []) {
            payMap[p.name] = (payMap[p.name] ?? 0) - Math.abs(p.money_amount ?? 0);
          }
        }
      }

      const payment_methods = Object.entries(payMap)
        .map(([name, total]) => ({ name, total: Math.round(total) }))
        .filter(p => p.total > 0)
        .sort((a, b) => b.total - a.total);

      for (const d in daily) daily[d] = Math.round(daily[d]);

      const top_items = Object.entries(itemMap)
        .map(([id, v]) => ({ id, name: v.name, qty: Math.round(v.qty), revenue: Math.round(v.revenue) }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 20);

      const top_categories = Object.entries(catMap2)
        .map(([id, v]) => ({ id, name: v.name, qty: Math.round(v.qty), revenue: Math.round(v.revenue) }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10);

      // Fetch previous period for comparison (same duration, shifted back)
      let prevRevenue: number | null = null;
      let prevReceipts: number | null = null;
      if (compare) {
        const fromMs = new Date(fromUTC).getTime();
        const toMs   = new Date(toUTC).getTime();
        const dur    = toMs - fromMs;
        const pFrom  = new Date(fromMs - dur).toISOString();
        const pTo    = new Date(toMs - dur).toISOString();
        let pTotal = 0, pCount = 0, pCursor: string | null = null;
        try {
          do {
            const pp = new URLSearchParams({ created_at_min: pFrom, created_at_max: pTo, limit: '250' });
            if (pCursor) pp.set('cursor', pCursor);
            const pRes = await fetch(`https://api.loyverse.com/v1.0/receipts?${pp}`, {
              headers: { Authorization: `Bearer ${loyToken}` },
            });
            if (!pRes.ok) break;
            const pd = await pRes.json() as { receipts: { total_money: number; receipt_type: string }[]; cursor?: string };
            for (const r of pd.receipts ?? []) {
              if (r.receipt_type === 'SALE')        { pTotal += r.total_money ?? 0; pCount++; }
              else if (r.receipt_type === 'REFUND') pTotal -= Math.abs(r.total_money ?? 0);
            }
            pCursor = pd.cursor ?? null;
          } while (pCursor);
          prevRevenue  = Math.round(pTotal);
          prevReceipts = pCount;
        } catch { /* ignore comparison errors */ }
      }

      return json({
        top_items,
        top_categories,
        payment_methods,
        total_revenue: Math.round(totalRevenue),
        receipt_count: receiptCount,
        avg_order: receiptCount > 0 ? Math.round(totalRevenue / receiptCount) : 0,
        daily,
        ...(prevRevenue !== null ? { prev_revenue: prevRevenue, prev_receipts: prevReceipts } : {}),
      });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // ── MODE: inventory value (current stock × selling price) ─────────────────
  if (mode === 'inventory_value') {
    const { debug } = body as { debug?: boolean };
    try {
      // 1. Fetch all items (name + variant prices)
      // Loyverse may store prices in variant.default_price OR variant.prices[].price (per-store)
      type VariantPrice = { store_id: string; price: number };
      type Variant = { id: string; default_price?: number | null; cost?: number; sku?: string; prices?: VariantPrice[] };
      type Item = { id: string; item_name: string; variants: Variant[] };
      const itemPriceMap: Record<string, number> = {};
      let iCursor: string | null = null;
      let totalItems = 0;
      let totalVariants = 0;
      let variantsWithPrice = 0;
      const sampleVariants: { id: string; price: number; name: string }[] = [];
      do {
        const params = new URLSearchParams({ limit: '250' });
        if (iCursor) params.set('cursor', iCursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/items?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse items ${res.status}` }, 502);
        }
        const data = await res.json() as { items: Item[]; cursor?: string };
        totalItems += (data.items ?? []).length;
        for (const item of data.items ?? []) {
          for (const v of item.variants ?? []) {
            totalVariants++;
            // Try default_price first; fall back to first per-store price if 0/null
            let price = v.default_price ?? 0;
            if (price <= 0 && v.prices?.length) {
              price = v.prices.find(p => (p.price ?? 0) > 0)?.price ?? 0;
            }
            itemPriceMap[v.id] = price;
            if (price > 0) variantsWithPrice++;
            if (sampleVariants.length < 5) sampleVariants.push({ id: v.id, price, name: item.item_name });
          }
        }
        iCursor = data.cursor ?? null;
      } while (iCursor);

      // 2. Fetch all inventory levels
      type InvLevel = { variant_id: string; in_stock: number; store_id: string };
      let totalValue = 0;
      let totalUnits = 0;
      let vCursor: string | null = null;
      let totalInvLevels = 0;
      let levelsWithStock = 0;
      let levelsWithMatchedPrice = 0;
      const sampleLevels: { variant_id: string; in_stock: number; price: number }[] = [];
      do {
        const params = new URLSearchParams({ limit: '250' });
        if (vCursor) params.set('cursor', vCursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/inventory?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse inventory ${res.status}` }, 502);
        }
        const data = await res.json() as { inventory_levels: InvLevel[]; cursor?: string };
        totalInvLevels += (data.inventory_levels ?? []).length;
        for (const lv of data.inventory_levels ?? []) {
          const qty = lv.in_stock ?? 0;
          if (qty > 0) {
            levelsWithStock++;
            const price = itemPriceMap[lv.variant_id] ?? 0;
            if (price > 0) levelsWithMatchedPrice++;
            if (sampleLevels.length < 5) sampleLevels.push({ variant_id: lv.variant_id, in_stock: qty, price });
            totalValue += qty * price;
            totalUnits += qty;
          }
        }
        vCursor = data.cursor ?? null;
      } while (vCursor);

      if (debug) {
        return json({
          inventory_value: Math.round(totalValue),
          inventory_units: totalUnits,
          debug: {
            total_items: totalItems,
            total_variants: totalVariants,
            variants_with_price: variantsWithPrice,
            total_inv_levels: totalInvLevels,
            levels_with_stock: levelsWithStock,
            levels_with_matched_price: levelsWithMatchedPrice,
            sample_variants: sampleVariants,
            sample_levels: sampleLevels,
          },
        });
      }

      return json({ inventory_value: Math.round(totalValue), inventory_units: totalUnits });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // ── MODE: daily total (single day, all payment methods) ───────────────────
  if (mode === 'daily_total') {
    const { date } = body as { date: string };
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'date مطلوب بصيغة YYYY-MM-DD' }, 400);
    const from = new Date(`${date}T00:00:00.000+03:00`).toISOString();
    const to   = new Date(`${date}T23:59:59.999+03:00`).toISOString();
    let total = 0, cursor: string | null = null;
    try {
      do {
        const params = new URLSearchParams({ created_at_min: from, created_at_max: to, limit: '250' });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` }, 502);
        }
        const data = await res.json() as { receipts: { total_money: number; receipt_type: string }[]; cursor?: string };
        for (const r of data.receipts ?? []) {
          if (r.receipt_type === 'SALE')        total += r.total_money ?? 0;
          else if (r.receipt_type === 'REFUND') total -= Math.abs(r.total_money ?? 0);
        }
        cursor = data.cursor ?? null;
      } while (cursor);
      return json({ total: Math.round(total) });
    } catch (e) { return json({ error: (e as Error).message }, 500); }
  }

  // ── MODE: daily breakdown (per-day totals for a month) ─────────────────────
  if (mode === 'daily_breakdown') {
    const { month: bMonth } = body as { month: string };
    if (!bMonth || !/^\d{4}-\d{2}$/.test(bMonth)) return json({ error: 'month مطلوب بصيغة YYYY-MM' }, 400);
    const [by, bm] = bMonth.split('-');
    const lastDay = new Date(parseInt(by), parseInt(bm), 0).getDate();
    const from = new Date(`${by}-${bm}-01T00:00:00.000+03:00`).toISOString();
    const to   = new Date(`${by}-${bm}-${String(lastDay).padStart(2,'0')}T23:59:59.999+03:00`).toISOString();
    type BRec = { total_money: number; receipt_type: string; created_at: string };
    const allReceipts: BRec[] = [];
    let cursor: string | null = null;
    try {
      do {
        const params = new URLSearchParams({ created_at_min: from, created_at_max: to, limit: '250' });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` }, 502);
        }
        const data = await res.json() as { receipts: BRec[]; cursor?: string };
        allReceipts.push(...(data.receipts ?? []));
        cursor = data.cursor ?? null;
      } while (cursor);
      const days: Record<string, number> = {};
      for (const r of allReceipts) {
        const iraqDate = new Date(new Date(r.created_at).getTime() + 3 * 60 * 60 * 1000);
        const ds = iraqDate.toISOString().slice(0, 10);
        if (!days[ds]) days[ds] = 0;
        if (r.receipt_type === 'SALE')        days[ds] += r.total_money ?? 0;
        else if (r.receipt_type === 'REFUND') days[ds] -= Math.abs(r.total_money ?? 0);
      }
      for (const d in days) days[d] = Math.round(days[d]);
      return json({ days });
    } catch (e) { return json({ error: (e as Error).message }, 500); }
  }

  // ── MODE: till cash (cash + طارش totals for date range) ──────────────────────
  if (mode === 'till_cash') {
    const { from, to } = body;
    if (!from || !to) return json({ error: 'from و to مطلوبان' }, 400);

    type TillReceipt = {
      receipt_number: string;
      receipt_type: string;
      created_at: string;
      refund_for?: string;
      payments: { name: string; money_amount: number }[];
    };
    const allReceipts: TillReceipt[] = [];
    let cursor: string | null = null;

    try {
      do {
        const params = new URLSearchParams({ created_at_min: from, created_at_max: to, limit: '250' });
        if (cursor) params.set('cursor', cursor);
        const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
          headers: { Authorization: `Bearer ${loyToken}` },
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          return json({ error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` }, 502);
        }
        const data = await res.json() as { receipts: TillReceipt[]; cursor?: string };
        allReceipts.push(...(data.receipts ?? []));
        cursor = data.cursor ?? null;
      } while (cursor);

      const saleNumbers = new Set<string>();
      let cashTotal = 0, tarshTotal = 0;
      const isCash = (name: string) => ['cash','نقد','كاش','نقدي'].includes((name ?? '').toLowerCase().trim());
      const isTarsh = (name: string) => (name ?? '').trim() === 'طارش';

      // Per-receipt breakdown for cash/tarsh sales
      type ReceiptDetail = { receipt_number: string; created_at: string; cash: number; tarsh: number };
      const receiptDetails: ReceiptDetail[] = [];

      for (const r of allReceipts) {
        if (r.receipt_type !== 'SALE') continue;
        saleNumbers.add(r.receipt_number);
        let rCash = 0, rTarsh = 0;
        for (const p of r.payments ?? []) {
          if (isCash(p.name)) { cashTotal += p.money_amount ?? 0; rCash += p.money_amount ?? 0; }
          else if (isTarsh(p.name)) { tarshTotal += p.money_amount ?? 0; rTarsh += p.money_amount ?? 0; }
        }
        if (rCash > 0 || rTarsh > 0) {
          receiptDetails.push({ receipt_number: r.receipt_number, created_at: r.created_at, cash: Math.round(rCash), tarsh: Math.round(rTarsh) });
        }
      }
      for (const r of allReceipts) {
        if (r.receipt_type !== 'REFUND') continue;
        if (r.refund_for && !saleNumbers.has(r.refund_for)) continue;
        for (const p of r.payments ?? []) {
          if (isCash(p.name)) cashTotal -= Math.abs(p.money_amount ?? 0);
          else if (isTarsh(p.name)) tarshTotal -= Math.abs(p.money_amount ?? 0);
        }
      }

      // Sort receipts newest first
      receiptDetails.sort((a, b) => b.created_at.localeCompare(a.created_at));

      // Collect unique payment names for debugging
      const payNames = new Set<string>();
      for (const r of allReceipts) for (const p of r.payments ?? []) payNames.add(p.name ?? '');
      return json({ cash: Math.round(cashTotal), tarsh: Math.round(tarshTotal), total: Math.round(cashTotal + tarshTotal), receipts: receiptDetails, _pay_names: [...payNames] });
    } catch (e) {
      return json({ error: (e as Error).message }, 500);
    }
  }

  // ── MODE: monthly sales (default) ──────────────────────────────────────────
  const { month } = body;
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return json({ error: 'month مطلوب بصيغة YYYY-MM' }, 400);
  }

  const [y, m] = month.split('-');
  const lastDay = new Date(parseInt(y), parseInt(m), 0).getDate();

  // Iraq is UTC+3 — boundaries in local Iraq time so no sales are missed
  const from = new Date(`${y}-${m}-01T00:00:00.000+03:00`).toISOString();
  const to   = new Date(`${y}-${m}-${String(lastDay).padStart(2, '0')}T23:59:59.999+03:00`).toISOString();

  // total_money on each SALE receipt = what the customer actually paid (already net of any
  // discount, whether stored as an explicit discount or a price override).
  let salesTotal  = 0;
  let refundTotal = 0;
  let salesCount  = 0;
  let refundCount = 0;
  let cursor: string | null = null;

  try {
    do {
      const params = new URLSearchParams({
        created_at_min: from,
        created_at_max: to,
        limit: '250',
      });
      if (cursor) params.set('cursor', cursor);

      const res = await fetch(`https://api.loyverse.com/v1.0/receipts?${params}`, {
        headers: { Authorization: `Bearer ${loyToken}` },
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return json(
          { error: (err as { errors?: { message: string }[] })?.errors?.[0]?.message ?? `Loyverse ${res.status}` },
          502,
        );
      }

      const data = await res.json() as {
        receipts: { total_money: number; receipt_type: string }[];
        cursor?: string;
      };

      for (const r of data.receipts ?? []) {
        if (r.receipt_type === 'SALE')        { salesTotal  += r.total_money ?? 0; salesCount++; }
        else if (r.receipt_type === 'REFUND') { refundTotal += Math.abs(r.total_money ?? 0); refundCount++; }
      }
      cursor = data.cursor ?? null;
    } while (cursor);

    return json({ total: Math.round(salesTotal - refundTotal), orders: Math.max(0, salesCount - refundCount) });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
