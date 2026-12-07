import React, { useEffect, useMemo, useState } from 'react';
import { X, ArrowRight, Loader2, Star, Plus, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import client from '../../api/client';

/**
 * Move / change role for someone in the Sales department. Oct 30, 2026 (Aaron).
 *
 * Shows what the person holds now, lets Admin pick the new role, department (main Zoho
 * name), who they report to, where their people / old Zoho names / orders still to act
 * on go, then PREVIEWS every switch. Nothing is saved until Apply, and Apply sends exactly
 * what was previewed. See the backend's services/salesMoveService.js.
 *
 * Dec 7, 2026: chips. Each person under them is a chip that stays or goes to its own Team Lead
 * ("Move all to…" for everyone at once); each Zoho name is a chip (★ main, Keep / Hand over to
 * someone / Leave vacant / Remove), and "Add Zoho name" searches every territory and Zoho's list.
 */

const btn = 'inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-md text-sm font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
const btnPrimary = `${btn} text-white bg-getmeds-blue hover:bg-getmeds-blue-hover shadow-sm`;
const btnGhost = `${btn} border border-slate-200 bg-white text-ink-secondary hover:bg-surface hover:text-ink-primary`;
const inputCls = 'w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-getmeds-blue/30';
const errorText = (err, fallback) => err?.response?.data?.error?.message || err?.message || fallback;

const ACTION = {
  ON: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  OFF: 'bg-red-50 text-red-700 border-red-200',
  MOVE: 'bg-sky-50 text-sky-800 border-sky-200',
  SWITCH: 'bg-indigo-50 text-indigo-800 border-indigo-200',
  KEEP: 'bg-slate-100 text-slate-600 border-slate-200',
};

const Label = ({ children }) => <p className="text-[11px] font-bold uppercase tracking-wide text-ink-secondary mb-1">{children}</p>;

const SalesMoveDialog = ({ userId, onClose, onDone }) => {
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [form, setForm] = useState(null);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    client.get(`/api/admin/users/${userId}/sales-move`)
      .then((r) => {
        const d = r.data.data;
        setInfo(d);
        setForm({
          role: d.person.role,
          primary_salesperson: (d.names.find((n) => n.primary) || d.names[0] || {}).name || '',
          names: Object.fromEntries(d.names.map((n) => [n.name, 'keep'])),
          hand: {},          // name -> user id, for names handed over
          add: [],           // names they take on
          hand_to: '',       // orders still to act on
          team_lead_id: d.person.team_lead ? String(d.person.team_lead.id) : '',
          people: Object.fromEntries(d.people.map((x) => [x.id, 'stay'])),
          lead_channel_id: '',
          orders: 'keep',
        });
      })
      .catch((err) => setLoadError(errorText(err, 'Could not load this account.')));
  }, [userId]);

  // Any change makes the preview stale: Apply only ever sends what was previewed.
  const set = (patch) => { setForm((f) => ({ ...f, ...patch })); setPreview(null); setError(null); };

  // Every name that can be added: territories by channel, then Zoho Salespersons not on the structure.
  const addable = useMemo(() => {
    if (!info) return [];
    const list = info.choices.channels.flatMap((c) => c.territories.map((t) => ({ name: t.name, where: c.name, held: t.held_by, vacant: t.vacant })));
    for (const z of info.choices.zoho_other || []) list.push({ name: z, where: 'Zoho, not on the structure', held: [], vacant: false });
    return list;
  }, [info]);
  const body = () => ({
    role: form.role,
    primary_salesperson: form.primary_salesperson || null,
    names: Object.fromEntries(Object.entries(form.names).map(([n, v]) => [n, v === 'hand' ? { hand: Number(form.hand[n]) || null } : v])),
    add_names: form.add,
    hand_to: form.hand_to ? Number(form.hand_to) : null,
    team_lead_id: form.team_lead_id ? Number(form.team_lead_id) : null,
    people: Object.fromEntries(Object.entries(form.people).map(([id, v]) => [id, v === 'stay' ? 'stay' : Number(v)])),
    ...(form.role === 'team_lead' && form.lead_channel_id ? { lead_channel_id: Number(form.lead_channel_id) } : {}),
    orders: form.orders,
  });

  const run = async (path) => {
    setBusy(true); setError(null);
    try {
      const r = await client.post(`/api/admin/users/${userId}/sales-move/${path}`, body());
      return r.data.data;
    } catch (err) {
      setError(errorText(err, 'Something went wrong.'));
      return null;
    } finally { setBusy(false); }
  };
  const doPreview = async () => { const d = await run('preview'); if (d) setPreview(d); };
  const doApply = async () => {
    const d = await run('apply');
    if (!d) return;
    toast.success(`${info.person.name} updated.`);
    onDone();
  };

  const [addQuery, setAddQuery] = useState('');
  const held = (n) => form.names[n] === 'keep';
  const finalNames = form ? [...Object.keys(form.names).filter(held), ...form.add] : [];
  const addName = (name) => {
    if (form.add.includes(name) || Object.keys(form.names).includes(name)) {
      if (form.names[name] && form.names[name] !== 'keep') set({ names: { ...form.names, [name]: 'keep' } });
    } else set({ add: [...form.add, name], ...(finalNames.length ? {} : { primary_salesperson: name }) });
    setAddQuery('');
  };
  const setNameAction = (name, v) => {
    const names = { ...form.names, [name]: v };
    const patch = { names };
    if (v !== 'keep' && form.primary_salesperson === name) patch.primary_salesperson = [...Object.keys(names).filter((n) => names[n] === 'keep'), ...form.add][0] || '';
    set(patch);
  };
  const removeAdded = (name) => {
    const add = form.add.filter((x) => x !== name);
    set({ add, ...(form.primary_salesperson === name ? { primary_salesperson: [...Object.keys(form.names).filter(held), ...add][0] || '' } : {}) });
  };
  const matchesAdd = addQuery.trim()
    ? addable.filter((t) => !finalNames.includes(t.name) && `${t.name} ${t.where} ${t.held.join(' ')}`.toLowerCase().includes(addQuery.trim().toLowerCase())).slice(0, 30)
    : [];

  const p = info?.person;
  const needsHand = form && form.orders === 'hand';
  const leadName = (id) => (info?.choices.team_leads.find((t) => String(t.id) === String(id)) || {}).name;
  const chip = 'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12.5px]';

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto p-4 sm:py-10" role="dialog" aria-modal="true" aria-labelledby="sales-move-title">
      <div className="fixed inset-0 bg-slate-900/50" onClick={() => !busy && onClose()} aria-hidden="true" />
      <div className="relative w-full max-w-2xl rounded-xl bg-white shadow-xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-4">
          <div>
            <h2 id="sales-move-title" className="text-base font-semibold text-ink-primary">Move / change role</h2>
            <p className="text-xs text-ink-secondary mt-0.5">{p ? `${p.name} · ${p.role_label}` : 'Loading…'}</p>
          </div>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-ink-primary">
            <X className="h-5 w-5" />
          </button>
        </div>

        {loadError ? <p className="px-5 py-6 text-sm text-red-700">{loadError}</p> : !info || !form ? (
          <p className="px-5 py-6 text-sm text-ink-secondary flex items-center gap-2"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</p>
        ) : (
          <div className="px-5 py-4 space-y-5">
            {/* What they hold now */}
            <section className="rounded-lg border border-slate-200 bg-slate-50/60 p-3 text-[13px] space-y-1">
              <p><span className="text-ink-secondary">Role:</span> {p.role_label}{p.sales_title ? ` · ${p.sales_title}` : ''}{p.division ? ` · Division ${p.division}` : ''}</p>
              <p><span className="text-ink-secondary">Reports to:</span> {p.team_lead ? p.team_lead.name : 'nobody'}</p>
              <p><span className="text-ink-secondary">Zoho names:</span> {info.names.length ? info.names.map((n) => `${n.name}${n.primary ? ' (main)' : ''}${n.channel ? ` · ${n.channel}` : ''}`).join('; ') : 'none'}</p>
              {info.people.length > 0 && <p><span className="text-ink-secondary">People under them:</span> {info.people.map((x) => x.name).join(', ')}</p>}
              {info.lead_rows.length > 0 && <p><span className="text-ink-secondary">Team Lead in:</span> {info.lead_rows.map((r) => r.channel).join(', ')}</p>}
              {info.head_of.length > 0 && <p><span className="text-ink-secondary">Head of:</span> {info.head_of.map((c) => c.name).join(', ')}</p>}
              <p><span className="text-ink-secondary">Orders still to act on:</span> {info.orders_to_act_on.length ? info.orders_to_act_on.map((o) => o.getmeds_order_id).join(', ') : 'none'}</p>
            </section>

            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <Label>New role</Label>
                <select className={inputCls} value={form.role} onChange={(e) => set({ role: e.target.value })} disabled={busy}>
                  <option value="medrep">MedRep</option>
                  <option value="team_lead">Team Lead</option>
                </select>
              </div>
              <div>
                <Label>Reports to</Label>
                <select className={inputCls} value={form.team_lead_id} onChange={(e) => set({ team_lead_id: e.target.value })} disabled={busy}>
                  <option value="">Nobody</option>
                  {/* Dec 5, 2026: their current Team Lead may no longer be one (e.g. made Admin). Show
                      them instead of the select silently reading "Nobody". */}
                  {p.team_lead && !info.choices.team_leads.some((t) => String(t.id) === String(p.team_lead.id)) && (
                    <option value={p.team_lead.id}>{p.team_lead.name} (no longer a Team Lead)</option>
                  )}
                  {info.choices.team_leads.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </div>
              {form.role === 'team_lead' && (
                <div>
                  <Label>Team Lead row in</Label>
                  <select className={inputCls} value={form.lead_channel_id} onChange={(e) => set({ lead_channel_id: e.target.value })} disabled={busy}>
                    <option value="">{info.lead_rows.length ? 'Keep as it is' : 'None'}</option>
                    {info.choices.channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
              )}
            </div>

            {info.people.length > 0 && (
              <div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label>The {info.people.length} {info.people.length === 1 ? 'person' : 'people'} under them</Label>
                  <select className="rounded-md border border-slate-300 px-2 py-1 text-xs mb-1" value="" disabled={busy}
                    onChange={(e) => { const v = e.target.value; if (v) set({ people: Object.fromEntries(info.people.map((x) => [x.id, v])) }); }}>
                    <option value="">Move all to…</option>
                    <option value="stay">All stay with {p.name.split(' ')[0]}</option>
                    {info.choices.team_leads.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {info.people.map((x) => {
                    const v = form.people[x.id] || 'stay';
                    const moving = v !== 'stay';
                    return (
                      <span key={x.id} className={`${chip} ${moving ? 'border-sky-300 bg-sky-50 text-sky-900' : 'border-slate-200 bg-white text-ink-primary'}`}>
                        <span className="font-medium">{x.name}</span>
                        <select aria-label={`Where ${x.name} goes`} className="rounded border-0 bg-transparent py-0 pl-0 pr-5 text-[11.5px] font-semibold text-ink-secondary focus:ring-0" value={v} disabled={busy}
                          onChange={(e) => set({ people: { ...form.people, [x.id]: e.target.value } })}>
                          <option value="stay">stays</option>
                          {info.choices.team_leads.filter((t) => t.id !== x.id).map((t) => <option key={t.id} value={t.id}>→ {t.name}</option>)}
                        </select>
                      </span>
                    );
                  })}
                </div>
                {Object.values(form.people).some((v) => v !== 'stay') && (
                  <p className="text-[11px] text-ink-secondary mt-1">Moving: {info.people.filter((x) => form.people[x.id] !== 'stay').map((x) => `${x.name} → ${leadName(form.people[x.id])}`).join(' · ')}</p>
                )}
              </div>
            )}

            <div>
              <Label>Zoho names (★ = main; it sets their division)</Label>
              <div className="flex flex-wrap gap-1.5">
                {info.names.map((n) => {
                  const v = form.names[n.name];
                  const main = form.primary_salesperson === n.name && v === 'keep';
                  const tone = v === 'keep' ? 'border-slate-200 bg-white' : v === 'hand' ? 'border-sky-300 bg-sky-50' : 'border-red-200 bg-red-50 line-through decoration-red-300';
                  return (
                    <span key={n.name} className={`${chip} ${tone}`}>
                      <button type="button" disabled={busy || v !== 'keep'} onClick={() => set({ primary_salesperson: n.name })} aria-label={`Make ${n.name} the main name`}
                        className={main ? 'text-amber-500' : 'text-slate-300 hover:text-amber-400 disabled:opacity-30'}>
                        <Star className="w-3.5 h-3.5" fill={main ? 'currentColor' : 'none'} />
                      </button>
                      <span className="font-mono text-[12px]">{n.name}</span>
                      {n.channel && <span className="text-[10.5px] text-ink-secondary no-underline">{n.channel}</span>}
                      <select aria-label={`What happens to ${n.name}`} className="rounded border-0 bg-transparent py-0 pl-0 pr-5 text-[11.5px] font-semibold text-ink-secondary focus:ring-0" value={v} disabled={busy}
                        onChange={(e) => setNameAction(n.name, e.target.value)}>
                        <option value="keep">keep</option>
                        <option value="hand">hand over…</option>
                        <option value="vacant">leave vacant</option>
                        <option value="drop">remove</option>
                      </select>
                      {v === 'hand' && (
                        <select aria-label={`Who receives ${n.name}`} className="rounded border border-sky-300 bg-white py-0 pl-1 pr-5 text-[11.5px]" value={form.hand[n.name] || ''} disabled={busy}
                          onChange={(e) => set({ hand: { ...form.hand, [n.name]: e.target.value } })}>
                          <option value="">to whom?</option>
                          {info.choices.sales_people.map((sp) => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
                        </select>
                      )}
                    </span>
                  );
                })}
                {form.add.map((name) => {
                  const main = form.primary_salesperson === name;
                  const t = addable.find((x) => x.name === name);
                  return (
                    <span key={name} className={`${chip} border-emerald-300 bg-emerald-50`}>
                      <button type="button" disabled={busy} onClick={() => set({ primary_salesperson: name })} aria-label={`Make ${name} the main name`}
                        className={main ? 'text-amber-500' : 'text-slate-300 hover:text-amber-400'}>
                        <Star className="w-3.5 h-3.5" fill={main ? 'currentColor' : 'none'} />
                      </button>
                      <span className="font-mono text-[12px]">{name}</span>
                      <span className="text-[10.5px] font-semibold text-emerald-700">new{t ? ` · ${t.where}` : ''}</span>
                      <button type="button" disabled={busy} onClick={() => removeAdded(name)} aria-label={`Do not add ${name}`} className="text-slate-400 hover:text-red-600"><X className="w-3.5 h-3.5" /></button>
                    </span>
                  );
                })}
                {!info.names.length && !form.add.length && <span className="text-xs text-ink-secondary">None yet.</span>}
              </div>
              <div className="relative mt-2">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-2.5 text-slate-400" />
                <input value={addQuery} onChange={(e) => setAddQuery(e.target.value)} disabled={busy}
                  placeholder="Add Zoho name… (search a territory, area or who holds it)" className={`${inputCls} pl-8`} />
                {matchesAdd.length > 0 && (
                  <ul className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-slate-200 bg-white shadow-lg">
                    {matchesAdd.map((t) => (
                      <li key={t.name}>
                        <button type="button" onClick={() => addName(t.name)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] hover:bg-surface">
                          <Plus className="w-3.5 h-3.5 text-emerald-600" />
                          <span className="font-mono text-[12px]">{t.name}</span>
                          <span className="text-[11px] text-ink-secondary">· {t.where}{t.held.length ? ` · held by ${t.held.join(', ')}` : t.vacant ? ' · vacant' : ''}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {info.orders_to_act_on.length > 0 && (
              <div>
                <Label>{info.orders_to_act_on.length} orders still to act on</Label>
                <select className={inputCls} value={form.orders} onChange={(e) => set({ orders: e.target.value })} disabled={busy}>
                  <option value="keep">Keep with {p.name}</option>
                  <option value="hand">Hand over</option>
                </select>
                <p className="text-[11px] text-ink-secondary mt-1">Drafts, sent back, waiting for approval, on hold, exception. Orders with Finance or Dispatch and past orders always stay.</p>
              </div>
            )}

            {needsHand && (
              <div>
                <Label>Hand over to</Label>
                <select className={inputCls} value={form.hand_to} onChange={(e) => set({ hand_to: e.target.value })} disabled={busy}>
                  <option value="">Choose a person…</option>
                  {info.choices.sales_people.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
            )}

            {preview && (
              <section className="rounded-lg border border-slate-200">
                <p className="px-3 py-2 text-[11px] font-bold uppercase tracking-wide text-ink-secondary border-b border-slate-200">What will happen</p>
                <ul className="divide-y divide-slate-100">
                  {preview.switches.map((s, i) => (
                    <li key={i} className="px-3 py-1.5 flex items-start gap-2 text-[13px]">
                      <span className={`shrink-0 inline-block w-16 text-center px-1.5 py-0.5 rounded text-[10.5px] font-bold border ${ACTION[s.action] || ACTION.KEEP}`}>{s.action}</span>
                      <span className="text-ink-primary">{s.what}{s.detail ? <span className="text-ink-secondary"> — {s.detail}</span> : null}</span>
                    </li>
                  ))}
                </ul>
                {preview.errors.length > 0 && (
                  <div className="border-t border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-800 space-y-0.5">
                    {preview.errors.map((e, i) => <p key={i}>{e}</p>)}
                  </div>
                )}
              </section>
            )}
            {error && <p className="text-sm text-red-700">{error}</p>}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-slate-200 px-5 py-4">
          <button type="button" className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
          {preview && !preview.errors.length ? (
            <button type="button" className={btnPrimary} disabled={busy} onClick={doApply}>{busy ? 'Applying…' : 'Apply change'}</button>
          ) : (
            <button type="button" className={btnPrimary} disabled={busy || !form} onClick={doPreview}>
              {busy ? 'Checking…' : <>Preview <ArrowRight className="w-4 h-4" /></>}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default SalesMoveDialog;
