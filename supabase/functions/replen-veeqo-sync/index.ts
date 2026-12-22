// replen-veeqo-sync — Test page › Replenishment › "Get from Veeqo". Only READS Veeqo; writes to the Test page's job tables.
//   POST { action:'start', days }      → reads purchase orders: SKUs received in the last `days` (default 30) + open PO lines; creates a job
//   POST { action:'step', job_id }     → works through the next few SKUs (stock history, live stock, tags) and saves each line
// Per SKU: last purchase = the latest "purchase order received" in its stock history (stock after it = s0);
// sold = order allocations − de-allocations since then (includes packs and bundles, which take stock from this line);
// days = days the line had stock since the purchase; other stock changes (manual edits etc.) raise the Stock mismatch flag.
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS' };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const norm = (v: unknown) => String(v ?? '').trim().replace(/^0+/, '');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const COVER_DAYS = 25, DAY = 864e5;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  const url = Deno.env.get('SUPABASE_URL')!;
  const auth = req.headers.get('Authorization') || '';
  // only people who can use the Test page (or the service key, for checks)
  let svc = false; try { svc = JSON.parse(atob(auth.replace('Bearer ', '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role === 'service_role'; } catch (_) {}
  const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const [{ data: canTest }, { data: isAdmin }] = svc ? [{ data: true }, { data: true }] : await Promise.all([asUser.rpc('current_user_has_permission', { perm: 'test' }).then(r => r, () => ({ data: false })), asUser.rpc('current_user_is_admin').then(r => r, () => ({ data: false }))]);
  if (!svc && !canTest && !isAdmin) return json({ ok: false, error: 'Not allowed' }, 403);
  const sb = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
  const key = Deno.env.get('VEEQO_API_KEY'); if (!key) return json({ ok: false, error: 'No Veeqo key' }, 500);
  const H = { 'x-api-key': key, 'Accept': 'application/json' };
  const get = async (path: string) => {
    for (let i = 0; i < 8; i++) {
      const r = await fetch('https://api.veeqo.com' + path, { headers: H });
      if (r.status === 429) { const ra = parseFloat(r.headers.get('retry-after') || '') || (1 + i); await r.body?.cancel(); await sleep(ra * 1000); continue; }
      if (!r.ok) throw new Error(`Veeqo replied ${r.status}`);
      return { data: await r.json(), headers: r.headers };
    }
    throw new Error('Veeqo kept asking to slow down — try again in a minute');
  };
  const body = await req.json().catch(() => ({}));
  const t0 = Date.now();
  try {
    if (body.action === 'start') {
      const last: Record<string, any> = {}; const open: any[] = [];
      for (let p = 1; p <= 30; p++) {
        const { data, headers } = await get(`/purchase_orders?page=${p}&page_size=100&show_complete=true`);
        const arr = Array.isArray(data) ? data : []; if (!arr.length) break;
        for (const po of arr) for (const l of (po.purchase_order_product_variants || [])) {
          const pv = l.supplier_product_variant?.product_variant || {};
          const sku = String(pv.sku_code || '').trim(); if (!sku) continue;
          const k = norm(sku), rec = Number(l.received) || 0, qty = Number(l.quantity) || 0;
          if (rec > 0 && l.received_at && (!last[k] || l.received_at > last[k].at))
            last[k] = { sku, sellable_id: l.product_variant_id || pv.id, product_id: pv.product_id || null, at: l.received_at, qty: rec, cost: l.cost != null ? Number(l.cost) : null, po: po.number, supplier: po.supplier?.name || '' };
          if (po.state !== 'completed' && po.state !== 'draft' && qty - rec > 0)
            open.push({ sku, qty: qty - rec, expected_date: po.expected_date || null, supplier_name: po.supplier?.name || '', reference_number: po.number || '', status: po.state || '', cost: l.cost != null ? Number(l.cost) : null, currency: po.currency_code || '' });
        }
        const tp = parseInt(headers.get('x-total-pages-count') || '0'); if (arr.length < 100 || (tp && p >= tp)) break;
      }
      const winDays = Math.min(365, Math.max(7, Number(body.days) || 30));
      const since = new Date(Date.now() - winDays * DAY).toISOString();
      const items = Object.values(last).filter((x: any) => x.at >= since);
      const { data: job, error } = await sb.from('test_replen2_vq_jobs').insert({ created_by: body.by || null, items, po_lines: open, total: items.length, done: 0, status: 'running', stats: { days: winDays } }).select('id,total').single();
      if (error) throw error;
      return json({ ok: true, job_id: job.id, total: job.total, po_lines: open.length });
    }

    if (body.action === 'step') {
      const { data: job, error } = await sb.from('test_replen2_vq_jobs').select('*').eq('id', body.job_id).single();
      if (error || !job) throw error || new Error('Job not found');
      if (job.status !== 'running') return json({ ok: true, status: job.status, done: job.done, total: job.total });
      const items: any[] = job.items || [];
      const incomingBy: Record<string, number> = {}, overdueBy: Record<string, boolean> = {}, expBy: Record<string, string>= {}, supBy: Record<string, Set<string>> = {};
      const today = new Date(); today.setUTCHours(0, 0, 0, 0);
      for (const l of (job.po_lines || [])) {
        const k = norm(l.sku); incomingBy[k] = (incomingBy[k] || 0) + (Number(l.qty) || 0);
        if (l.expected_date) { if (new Date(l.expected_date) < today) overdueBy[k] = true; if (!expBy[k] || l.expected_date < expBy[k]) expBy[k] = l.expected_date; }
        (supBy[k] = supBy[k] || new Set()).add(l.supplier_name);
      }
      let i = job.done; const out: any[] = [];
      const one = async (it: any): Promise<any> => {
        const k = norm(it.sku);
        // product: live stock, tags, title, image, cost
        let prod: any = null, sel: any = null;
        if (it.product_id) { try { prod = (await get(`/products/${it.product_id}`)).data; } catch(_) { prod = null; } }
        if (!prod) { const { data } = await get(`/products?query=${encodeURIComponent(it.sku)}&page_size=10`); for (const p of (Array.isArray(data) ? data : [])) for (const v of (p.sellables || [])) if (norm(v.sku_code) === k || v.id === it.sellable_id) { prod = p; sel = v; } }
        if (prod && !sel) sel = (prod.sellables || []).find((v: any) => v.id === it.sellable_id || norm(v.sku_code) === k) || null;
        const tags = ((prod && prod.tags) || []).map((t: any) => String(t?.name ?? t)).filter(Boolean);
        const clearance = tags.some((t: string) => t.trim().toLowerCase() === 'clearance');
        const name = String(prod?.title || sel?.title || it.sku).trim();
        const image = prod?.main_image_src || prod?.images?.[0]?.src || sel?.image_url || null;
        const live = sel ? (sel.stock_entries || []).reduce((t: number, e: any) => t + (Number(e.physical_stock_level) || 0), 0) : null;
        const cost = it.cost != null ? it.cost : (sel?.cost_price != null ? Number(sel.cost_price) : null);
        if (clearance) return { sku: it.sku, line: { sku: it.sku, excluded: 'clearance', name } };
        // stock history back to the last purchase received
        const sid = sel?.id || it.sellable_id; const hist: any[] = []; let rec: any = null;
        for (let pg = 1; pg <= 80 && !rec; pg++) {
          const { data } = await get(`/stock_histories?sellable_id=${sid}&page=${pg}&per_page=100`);
          const arr = Array.isArray(data) ? data : []; if (!arr.length) break;
          for (const h of arr) {
            const nm = String(h.action?.name || '');
            if (nm === 'purchase_order_received' && h.increased) { rec = h; break; }
            hist.push(h);
          }
          if (arr.length < 100) break;
        }
        const pd = rec ? new Date(rec.created_at) : new Date(it.at);
        const s0 = rec ? Number(rec.stock_level) || 0 : null;
        const after = hist.filter(h => new Date(h.created_at) > pd).sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at) || a.id - b.id);
        let sold = 0, adj = 0, lastOrder: string | null = null; const mix: Record<string, number> = {};
        for (const h of after) {
          const nm = String(h.action?.name || ''), q = Number(h.quantity) || 0;
          if (nm === 'order_allocated') { sold += q; mix[String(q)] = (mix[String(q)] || 0) + q; if (!lastOrder || h.created_at > lastOrder) lastOrder = h.created_at; }
          else if (nm === 'order_deallocated') { sold -= q; mix[String(q)] = (mix[String(q)] || 0) - q; }
          else adj += h.increased ? q : -q;
        }
        Object.keys(mix).forEach(m => { if (mix[m] <= 0) delete mix[m]; });
        // days with stock since the purchase
        let inMs = 0, lvl = s0 ?? 0, t = +pd;
        for (const h of after) { const at = +new Date(h.created_at); if (lvl > 0) inMs += at - t; lvl = Number(h.stock_level) || 0; t = at; }
        if (lvl > 0) inMs += Date.now() - t;
        const calDays = Math.max(1, Math.round((Date.now() - +pd) / DAY));
        const days = Math.max(1, Math.round(inMs / DAY));
        const cur = live != null ? live : lvl;
        const rate = sold > 0 ? sold / days : 0;
        const daysLeft = cur <= 0 ? 0 : (rate > 0 ? cur / rate : null);
        const need = Math.ceil(rate * COVER_DAYS - 1e-9);
        const incoming = incomingBy[k] || 0;
        const order = Math.max(0, need - cur - incoming);
        const flags: string[] = [];
        if (cur <= 0) flags.push('oos');
        if (adj !== 0) flags.push('mismatch');
        if (sold <= 0) flags.push('no_sales');
        if (incoming > 0) flags.push('incoming');
        if (overdueBy[k]) flags.push('po_overdue');
        const urgency = (cur <= 0 || (daysLeft != null && daysLeft < 7)) ? 'C' : order > 0 ? 'R' : 'O';
        return { sku: it.sku, line: {
          sku: it.sku, ean: it.sku, name, image_url: image,
          purchase_date: pd.toISOString(), purchase_qty: rec ? Number(rec.quantity) || it.qty : it.qty, stock_after_purchase: s0,
          last_order_date: lastOrder, current_stock: cur,
          units_sold: sold, days, daily_rate: rate, days_left: daysLeft, need_25: need,
          incoming, order_qty: order, allocated_qty: sold, flags,
          po_expected: expBy[k] || null, po_suppliers: supBy[k] ? [...supBy[k]].filter(Boolean).join(', ') || null : null,
          urgency, report_cost: cost, cost_price: cost,
          sales_mix: Object.keys(mix).length ? mix : null,
          _calendar_days: calDays, _adjusted: adj, _stock_found: !!rec,
        } };
      };
      // 3 products at a time; stop starting new ones after ~40s so the step finishes well inside the limits
      while (i < items.length && (out.length === 0 || Date.now() - t0 < 40000)) {
        const batch = items.slice(i, i + 3);
        out.push(...await Promise.all(batch.map(one)));
        i += batch.length;
      }
      if (out.length) { const { error: e2 } = await sb.from('test_replen2_vq_lines').upsert(out.map(o => ({ job_id: job.id, sku: o.sku, line: o.line })), { onConflict: 'job_id,sku' }); if (e2) throw e2; }
      const finished = i >= items.length;
      await sb.from('test_replen2_vq_jobs').update({ done: i, status: finished ? 'done' : 'running', updated_at: new Date().toISOString() }).eq('id', job.id);
      return json({ ok: true, status: finished ? 'done' : 'running', done: i, total: items.length });
    }
    return json({ ok: false, error: 'Unknown action' }, 400);
  } catch (e) {
    const msg = (e as Error).message || String(e);
    if (body.job_id) await sb.from('test_replen2_vq_jobs').update({ error: msg, updated_at: new Date().toISOString() }).eq('id', body.job_id);
    return json({ ok: false, error: msg }, 500);
  }
});
